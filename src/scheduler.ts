import { AsyncLocalStorage } from 'node:async_hooks';
import { diffStates, snapshotState } from './state.js';
import type {
  ActorContext,
  CounterexampleTrace,
  ExploreOptions,
  ExploreResult,
  InvariantFailure,
  ScenarioSpec,
  StateRecord,
  TraceStep,
} from './types.js';

interface ActiveYieldGate {
  yieldPoint: (label: string) => Promise<void>;
}

const activeSchedulerStorage = new AsyncLocalStorage<ActiveYieldGate>();

/**
 * Cooperative scheduling hook usable anywhere in async application code.
 * Under `interleave`, pauses deterministically so the scheduler can switch actors;
 * outside `interleave`, resolves immediately as a near-zero-cost no-op.
 */
export async function checkpoint(label: string): Promise<void> {
  const gate = activeSchedulerStorage.getStore();
  if (gate) {
    await gate.yieldPoint(label);
  }
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface ActorRuntime {
  id: string;
  index: number;
  done: boolean;
  waitingLabel: string;
  resume: (() => void) | null;
  result: unknown;
  error: unknown;
}

interface SingleRunOutcome {
  violated: InvariantFailure | null;
  trace: CounterexampleTrace | null;
  schedule: number[];
  preemptions: number;
  terminatedByLimit: boolean;
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function runWithDecisionProvider<S extends StateRecord>(
  spec: ScenarioSpec<S>,
  strategy: 'exhaustive' | 'pct' | 'replay',
  chooseActor: (
    runnableIndices: number[],
    stepIndex: number,
    lastActorIndex: number | null
  ) => number,
  options: { maxStepsPerRun: number; seed?: number }
): Promise<SingleRunOutcome> {
  const state = spec.setup();
  const initialSnapshot = snapshotState(state);
  const actorDefs = spec.actors(state);
  const invariants = spec.invariants ?? [];

  const runtimes: ActorRuntime[] = actorDefs.map((def, idx) => ({
    id: def.id,
    index: idx,
    done: false,
    waitingLabel: 'start',
    resume: null,
    result: undefined,
    error: undefined,
  }));

  const steps: TraceStep[] = [];
  const schedule: number[] = [];
  let prevActorIdx: number | null = null;
  let preemptions = 0;

  const checkAllInvariants = (): InvariantFailure | null => {
    for (const inv of invariants) {
      let ok = false;
      try {
        ok = inv.check(state);
      } catch (err) {
        return {
          name: inv.name,
          kind: 'error',
          message: `Invariant "${inv.name}" threw: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      if (!ok) {
        return {
          name: inv.name,
          kind: 'invariant',
          message: `Safety invariant "${inv.name}" violated`,
        };
      }
    }
    return null;
  };

  const buildTrace = (violated: InvariantFailure): CounterexampleTrace => ({
    version: '1.0',
    kind: 'schedule',
    name: spec.name,
    createdAt: new Date().toISOString(),
    strategy,
    ...(options.seed !== undefined ? { seed: options.seed } : {}),
    preemptions,
    violated,
    initialState: initialSnapshot,
    steps,
    schedule,
  });

  // Launch every actor paused at its initial gate so actor[0] doesn't race ahead unscheduled.
  const actorPromises = actorDefs.map((def, idx) => {
    const rt = runtimes[idx]!;
    const yieldGate = async (label: string): Promise<void> => {
      rt.waitingLabel = label;
      await new Promise<void>((resolve) => {
        rt.resume = resolve;
      });
    };

    const ctx: ActorContext<S> = {
      actorId: def.id,
      actorIndex: idx,
      state,
      yield: yieldGate,
      step: async <T>(label: string, fn: (s: S) => T | Promise<T>): Promise<T> => {
        await yieldGate(label);
        return await fn(state);
      },
      atomic: <T>(_label: string, fn: (s: S) => T): T => fn(state),
    };

    return activeSchedulerStorage.run({ yieldPoint: yieldGate }, async () => {
      await yieldGate('start');
      try {
        rt.result = await def.run(ctx);
      } catch (err) {
        rt.error = err;
      } finally {
        rt.done = true;
      }
    });
  });

  await flushMicrotasks();

  const initialFailure = checkAllInvariants();
  if (initialFailure) {
    for (const rt of runtimes) rt.resume?.();
    await Promise.allSettled(actorPromises);
    return {
      violated: initialFailure,
      trace: buildTrace(initialFailure),
      schedule,
      preemptions,
      terminatedByLimit: false,
    };
  }

  let terminatedByLimit = false;
  let stepIndex = 0;

  while (runtimes.some((rt) => !rt.done)) {
    if (stepIndex >= options.maxStepsPerRun) {
      terminatedByLimit = true;
      break;
    }

    const runnable = runtimes
      .filter((rt) => !rt.done && rt.resume !== null)
      .map((rt) => rt.index);

    if (runnable.length === 0) {
      // Allow pending internal Promises within the active actor to settle.
      await flushMicrotasks();
      const retryRunnable = runtimes
        .filter((rt) => !rt.done && rt.resume !== null)
        .map((rt) => rt.index);
      if (retryRunnable.length === 0) {
        if (runtimes.some((rt) => !rt.done)) {
          const stalled: InvariantFailure = {
            name: 'scheduler-deadlock',
            kind: 'deadlock',
            message: 'Scenario deadlocked: unfinished actors have no resumable yield point',
          };
          return {
            violated: stalled,
            trace: buildTrace(stalled),
            schedule,
            preemptions,
            terminatedByLimit: false,
          };
        }
        break;
      }
    }

    const currentRunnable = runtimes
      .filter((rt) => !rt.done && rt.resume !== null)
      .map((rt) => rt.index);
    if (currentRunnable.length === 0) break;

    const chosenIdx = chooseActor(currentRunnable, stepIndex, prevActorIdx);
    const chosen = runtimes[chosenIdx];
    if (!chosen || !chosen.resume) {
      throw new Error(`Scheduler selected non-runnable actor index ${chosenIdx}`);
    }

    const preempted =
      prevActorIdx !== null &&
      prevActorIdx !== chosenIdx &&
      currentRunnable.includes(prevActorIdx);
    if (preempted) preemptions++;

    const stateBefore = snapshotState(state);
    const actionLabel = chosen.waitingLabel;
    const resumeFn = chosen.resume;
    chosen.resume = null;
    prevActorIdx = chosenIdx;
    schedule.push(chosenIdx);

    resumeFn();
    await flushMicrotasks();

    // Wait briefly if the actor is executing synchronous/microtask work before hitting its next yield or completion.
    let settleTicks = 0;
    while (!chosen.done && chosen.resume === null && settleTicks < 32) {
      await flushMicrotasks();
      settleTicks++;
    }

    const stateAfter = snapshotState(state);
    steps.push({
      stepIndex,
      actor: chosen.id,
      action: actionLabel,
      label: actionLabel,
      preempted,
      stateBefore,
      stateAfter,
      diff: diffStates(stateBefore, stateAfter),
    });
    stepIndex++;

    if (chosen.error !== undefined) {
      const errFailure: InvariantFailure = {
        name: 'unhandled-actor-error',
        kind: 'error',
        message: `Actor "${chosen.id}" threw: ${
          chosen.error instanceof Error ? chosen.error.message : String(chosen.error)
        }`,
      };
      for (const rt of runtimes) rt.resume?.();
      await Promise.allSettled(actorPromises);
      return {
        violated: errFailure,
        trace: buildTrace(errFailure),
        schedule,
        preemptions,
        terminatedByLimit: false,
      };
    }

    const invFailure = checkAllInvariants();
    if (invFailure) {
      for (const rt of runtimes) rt.resume?.();
      await Promise.allSettled(actorPromises);
      return {
        violated: invFailure,
        trace: buildTrace(invFailure),
        schedule,
        preemptions,
        terminatedByLimit: false,
      };
    }
  }

  for (const rt of runtimes) rt.resume?.();
  await Promise.allSettled(actorPromises);

  if (terminatedByLimit) {
    return {
      violated: null,
      trace: null,
      schedule,
      preemptions,
      terminatedByLimit: true,
    };
  }

  if (spec.postcondition) {
    const postFailure = spec.postcondition(
      state,
      runtimes.map((rt) => rt.result)
    );
    if (postFailure) {
      return {
        violated: postFailure,
        trace: buildTrace(postFailure),
        schedule,
        preemptions,
        terminatedByLimit: false,
      };
    }
  }

  return {
    violated: null,
    trace: null,
    schedule,
    preemptions,
    terminatedByLimit: false,
  };
}

/**
 * Replays an exact actor-index schedule deterministically against a scenario.
 */
export async function executeSchedule<S extends StateRecord>(
  spec: ScenarioSpec<S>,
  schedule: number[],
  maxStepsPerRun = 256
): Promise<SingleRunOutcome> {
  let cursor = 0;
  return runWithDecisionProvider(
    spec,
    'replay',
    (runnable) => {
      const preferred = schedule[cursor++];
      if (preferred !== undefined && runnable.includes(preferred)) {
        return preferred;
      }
      return runnable[0]!;
    },
    { maxStepsPerRun }
  );
}

/**
 * Minimizes a failing interleaving schedule by reducing unnecessary actor switches
 * while ensuring the exact invariant violation still reproduces.
 */
export async function shrinkSchedule<S extends StateRecord>(
  spec: ScenarioSpec<S>,
  failingSchedule: number[],
  maxStepsPerRun = 256
): Promise<CounterexampleTrace | null> {
  let bestSchedule = [...failingSchedule];
  const initial = await executeSchedule(spec, bestSchedule, maxStepsPerRun);
  let bestTrace = initial.trace;
  if (!bestTrace) return null;

  let improved = true;
  let attempts = 0;
  const maxShrinkAttempts = 120;

  while (improved && attempts < maxShrinkAttempts) {
    improved = false;
    // Try coalescing isolated context switches into contiguous runs of the preceding or following actor.
    for (let i = 1; i < bestSchedule.length && attempts < maxShrinkAttempts; i++) {
      const prev = bestSchedule[i - 1]!;
      const curr = bestSchedule[i]!;
      if (curr === prev) continue;

      const candidate = [...bestSchedule];
      candidate[i] = prev;
      attempts++;
      const res = await executeSchedule(spec, candidate, maxStepsPerRun);
      if (
        res.violated &&
        res.trace &&
        (res.trace.preemptions < bestTrace.preemptions ||
          res.trace.steps.length < bestTrace.steps.length)
      ) {
        bestSchedule = res.trace.schedule;
        bestTrace = res.trace;
        improved = true;
        break;
      }
    }
  }

  return bestTrace;
}

/**
 * Explores concurrent actor interleavings systematically using preemption-bounded
 * exhaustive DFS or seeded Probabilistic Concurrency Testing (PCT).
 */
export async function exploreScenario<S extends StateRecord>(
  spec: ScenarioSpec<S>,
  options: ExploreOptions = {}
): Promise<ExploreResult> {
  const startedAt = Date.now();
  const strategy = options.strategy ?? 'exhaustive';
  const maxPreemptions = options.maxPreemptions ?? 2;
  const maxRuns = options.maxRuns ?? (strategy === 'exhaustive' ? 500 : 200);
  const maxStepsPerRun = options.maxStepsPerRun ?? 256;
  const shrink = options.shrink ?? true;
  const baseSeed = options.seed ?? 1337;

  let runsExecuted = 0;
  const seenSchedules = new Set<string>();
  let truncatedReason: string | undefined;

  if (strategy === 'exhaustive') {
    interface PathCursor {
      prefix: number[];
    }
    const queue: PathCursor[] = [{ prefix: [] }];

    while (queue.length > 0) {
      if (runsExecuted >= maxRuns) {
        truncatedReason = `Reached maxRuns=${maxRuns} during exhaustive exploration`;
        break;
      }
      const current = queue.shift()!;
      const recordedChoices: Array<{ runnable: number[]; chosen: number; preemptionsSoFar: number }> = [];
      let preemptionsUsed = 0;

      runsExecuted++;
      const outcome = await runWithDecisionProvider(
        spec,
        'exhaustive',
        (runnable, stepIdx, lastActor) => {
          let chosen: number;
          if (stepIdx < current.prefix.length) {
            const pinned = current.prefix[stepIdx]!;
            chosen = runnable.includes(pinned) ? pinned : runnable[0]!;
          } else {
            // Default branch continues with lastActor if still runnable (0 preemption cost).
            chosen =
              lastActor !== null && runnable.includes(lastActor) ? lastActor : runnable[0]!;
          }
          const isPreempt =
            lastActor !== null && lastActor !== chosen && runnable.includes(lastActor);
          if (stepIdx >= current.prefix.length) {
            recordedChoices.push({
              runnable: [...runnable],
              chosen,
              preemptionsSoFar: preemptionsUsed,
            });
          }
          if (isPreempt) preemptionsUsed++;
          return chosen;
        },
        { maxStepsPerRun }
      );

      seenSchedules.add(outcome.schedule.join(','));

      if (outcome.violated && outcome.trace) {
        const originalLen = outcome.trace.steps.length;
        const finalTrace = shrink
          ? (await shrinkSchedule(spec, outcome.trace.schedule, maxStepsPerRun)) ?? outcome.trace
          : outcome.trace;
        return {
          status: 'violated',
          scenarioName: spec.name,
          strategy,
          runsExecuted,
          uniqueSchedules: seenSchedules.size,
          preemptionsLimit: maxPreemptions,
          durationMs: Date.now() - startedAt,
          counterexample: finalTrace,
          ...(finalTrace.steps.length < originalLen ? { shrunkFromSteps: originalLen } : {}),
        };
      }

      if (outcome.terminatedByLimit) {
        truncatedReason = `Run exceeded maxStepsPerRun=${maxStepsPerRun}`;
        continue;
      }

      // Expand branch alternatives only at steps observed beyond the pinned prefix.
      for (let offset = 0; offset < recordedChoices.length; offset++) {
        const rec = recordedChoices[offset]!;
        if (rec.runnable.length <= 1) continue;
        const stepIdx = current.prefix.length + offset;
        const prefixUpToHere = outcome.schedule.slice(0, stepIdx);
        for (const alt of rec.runnable) {
          if (alt === rec.chosen) continue;
          const nextPreemptions = rec.preemptionsSoFar + 1;
          if (nextPreemptions > maxPreemptions) continue;
          queue.push({ prefix: [...prefixUpToHere, alt] });
        }
      }
    }
  } else {
    // Seeded PCT-style randomized priority scheduling with bounded priority inversions.
    for (let run = 0; run < maxRuns; run++) {
      const runSeed = baseSeed + run * 7919;
      const rand = createMulberry32(runSeed);
      const actorCount = spec.actors(spec.setup()).length;
      const priorities = Array.from({ length: actorCount }, (_, idx) => ({
        idx,
        prio: rand() + idx * 1e-6,
      }))
        .sort((a, b) => b.prio - a.prio)
        .map((p) => p.idx);

      const changePoints = new Set<number>();
      for (let k = 0; k < maxPreemptions; k++) {
        changePoints.add(Math.floor(rand() * 24));
      }

      runsExecuted++;
      const outcome = await runWithDecisionProvider(
        spec,
        'pct',
        (runnable, stepIdx) => {
          if (changePoints.has(stepIdx) && runnable.length > 1) {
            // Lower current top runnable actor's priority to force deterministic inversion.
            const top = priorities.find((id) => runnable.includes(id));
            if (top !== undefined) {
              const pos = priorities.indexOf(top);
              priorities.splice(pos, 1);
              priorities.push(top);
            }
          }
          for (const actorId of priorities) {
            if (runnable.includes(actorId)) return actorId;
          }
          return runnable[0]!;
        },
        { maxStepsPerRun, seed: runSeed }
      );

      seenSchedules.add(outcome.schedule.join(','));

      if (outcome.violated && outcome.trace) {
        const originalLen = outcome.trace.steps.length;
        const finalTrace = shrink
          ? (await shrinkSchedule(spec, outcome.trace.schedule, maxStepsPerRun)) ?? outcome.trace
          : outcome.trace;
        return {
          status: 'violated',
          scenarioName: spec.name,
          strategy,
          runsExecuted,
          uniqueSchedules: seenSchedules.size,
          preemptionsLimit: maxPreemptions,
          durationMs: Date.now() - startedAt,
          counterexample: finalTrace,
          ...(finalTrace.steps.length < originalLen ? { shrunkFromSteps: originalLen } : {}),
        };
      }
    }
  }

  if (truncatedReason) {
    return {
      status: 'truncated',
      scenarioName: spec.name,
      strategy,
      runsExecuted,
      uniqueSchedules: seenSchedules.size,
      preemptionsLimit: maxPreemptions,
      durationMs: Date.now() - startedAt,
      reason: truncatedReason,
    };
  }

  return {
    status: 'passed',
    scenarioName: spec.name,
    strategy,
    runsExecuted,
    uniqueSchedules: seenSchedules.size,
    preemptionsLimit: maxPreemptions,
    durationMs: Date.now() - startedAt,
  };
}
