import fs from 'node:fs';
import path from 'node:path';
import { checkModel } from './model-checker.js';
import { executeSchedule, exploreScenario } from './scheduler.js';
import type {
  CounterexampleTrace,
  ExploreOptions,
  ModelSpec,
  ReplayResult,
  ScenarioSpec,
  StateRecord,
} from './types.js';

export function saveTrace(trace: CounterexampleTrace, outPath: string): string {
  const resolved = path.resolve(outPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, JSON.stringify(trace, null, 2) + '\n', 'utf8');
  return resolved;
}

export function loadTrace(tracePath: string): CounterexampleTrace {
  const resolved = path.resolve(tracePath);
  const raw = JSON.parse(fs.readFileSync(resolved, 'utf8')) as CounterexampleTrace;
  if (raw.version !== '1.0' || !Array.isArray(raw.steps) || !Array.isArray(raw.schedule)) {
    throw new Error(`Invalid interleave trace file: ${resolved}`);
  }
  return raw;
}

/**
 * Replays a saved schedule trace against a ScenarioSpec, verifying whether the original
 * counterexample reproduces and optionally re-exploring to detect secondary interleaving breaks.
 */
export async function replayScenarioTrace<S extends StateRecord>(
  spec: ScenarioSpec<S>,
  trace: CounterexampleTrace,
  options: { verifyFix?: boolean; exploreOptions?: ExploreOptions } = {}
): Promise<ReplayResult> {
  const outcome = await executeSchedule(spec, trace.schedule);
  const result: ReplayResult = {
    reproduced: outcome.violated !== null,
    scenarioName: spec.name,
    stepsExecuted: outcome.trace ? outcome.trace.steps.length : outcome.schedule.length,
    expectedSteps: trace.steps.length,
    ...(outcome.violated ? { violated: outcome.violated } : {}),
    actualTrace: outcome.trace,
  };

  if (options.verifyFix && !result.reproduced) {
    result.secondarySearch = await exploreScenario(spec, {
      strategy: 'exhaustive',
      maxPreemptions: Math.max(2, trace.preemptions + 1),
      ...(options.exploreOptions ?? {}),
    });
  }

  return result;
}

/**
 * Replays a model counterexample step-by-step against a ModelSpec by executing the exact action names.
 */
export function replayModelTrace<S extends StateRecord>(
  spec: ModelSpec<S>,
  trace: CounterexampleTrace,
  options: { verifyFix?: boolean } = {}
): ReplayResult {
  const initialStates = typeof spec.initial === 'function' ? spec.initial() : [spec.initial];
  let current = initialStates[0];
  if (!current) {
    throw new Error(`Model "${spec.name}" has no initial state.`);
  }

  let stepsExecuted = 0;
  let failure: ReplayResult['violated'] | undefined;

  for (const step of trace.steps) {
    const action = spec.actions.find((a) => a.name === step.action);
    if (!action) {
      failure = {
        name: 'missing-action',
        kind: 'error',
        message: `Trace action "${step.action}" no longer exists or is unavailable`,
      };
      break;
    }
    if (action.guard && !action.guard(current)) {
      // Guard prevented the old counterexample transition — fix blocked this path!
      break;
    }
    const nextRaw = action.step(current);
    const nextStates = Array.isArray(nextRaw) ? nextRaw : [nextRaw];
    const next = nextStates[0];
    if (!next) break;
    current = next;
    stepsExecuted++;

    for (const inv of spec.invariants) {
      if (!inv.check(current)) {
        failure = {
          name: inv.name,
          kind: 'invariant',
          message: inv.description
            ? `${inv.name} violated: ${inv.description}`
            : `Safety invariant "${inv.name}" violated`,
        };
        break;
      }
    }
    if (failure) break;
  }

  const res: ReplayResult = {
    reproduced: failure !== undefined,
    scenarioName: spec.name,
    stepsExecuted,
    expectedSteps: trace.steps.length,
    ...(failure ? { violated: failure } : {}),
    actualTrace: failure ? trace : null,
  };

  if (options.verifyFix && !res.reproduced) {
    const recheck = checkModel(spec);
    if (recheck.status === 'violated' && recheck.counterexample) {
      res.secondarySearch = {
        status: 'violated',
        scenarioName: spec.name,
        strategy: 'exhaustive',
        runsExecuted: recheck.statesExplored,
        uniqueSchedules: recheck.distinctStates,
        preemptionsLimit: 0,
        durationMs: recheck.durationMs,
        counterexample: recheck.counterexample,
      };
    } else {
      res.secondarySearch = {
        status: recheck.status === 'passed' ? 'passed' : 'truncated',
        scenarioName: spec.name,
        strategy: 'exhaustive',
        runsExecuted: recheck.statesExplored,
        uniqueSchedules: recheck.distinctStates,
        preemptionsLimit: 0,
        durationMs: recheck.durationMs,
        ...(recheck.reason ? { reason: recheck.reason } : {}),
      };
    }
  }

  return res;
}
