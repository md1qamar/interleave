#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { auditProject } from './auditor.js';
import { emitRegressionTest, suggestTestFileName } from './codegen.js';
import { loadTarget } from './loader.js';
import { checkModel } from './model-checker.js';
import {
  formatAuditSarif,
  formatAuditText,
  formatExploreResultText,
  formatModelResultText,
  formatReplayResultText,
  renderTraceHtmlReport,
  writeOutputFile,
} from './report.js';
import { exploreScenario } from './scheduler.js';
import { loadTrace, replayModelTrace, replayScenarioTrace, saveTrace } from './trace.js';
import type { AuditSeverity, CounterexampleTrace } from './types.js';

const HELP_TEXT = `interleave — Explicit-state model checker, deterministic async interleaving explorer, and TOCTOU AST auditor

Usage:
  interleave audit <path> [--format text|json|sarif] [--fail-on error|warning|none] [--ignore <substr>] [--out <file>]
  interleave check <model.json|scenario.ts|mjs> [--strategy bfs|dfs|exhaustive|pct] [--max-preemptions <n>]
                   [--max-runs <n>] [--max-states <n>] [--max-depth <n>] [--seed <n>] [--no-shrink]
                   [--out-trace <file>] [--html <file>] [--format text|json]
  interleave replay <model.json|scenario.ts|mjs> --trace <trace.json> [--verify-fix] [--max-preemptions <n>] [--format text|json]
  interleave emit-test <trace.json> [--target <importPath>] [--export <name>] [--out <file>]
  interleave init [--template refund|lock|workflow] [--dir <path>]
  interleave --help
`;

interface ParsedArgs {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '-h' || arg === '--help') {
      flags.help = true;
    } else if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const eqIdx = key.indexOf('=');
      if (eqIdx !== -1) {
        flags[key.slice(0, eqIdx)] = key.slice(eqIdx + 1);
      } else if (key.startsWith('no-')) {
        flags[key] = true;
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }

  return {
    command: positionals[0] ?? '',
    positionals: positionals.slice(1),
    flags,
  };
}

function getStringFlag(flags: Record<string, string | boolean>, name: string): string | undefined {
  const val = flags[name];
  return typeof val === 'string' ? val : undefined;
}

function getNumberFlag(flags: Record<string, string | boolean>, name: string): number | undefined {
  const val = getStringFlag(flags, name);
  if (val === undefined) return undefined;
  const num = Number(val);
  if (!Number.isFinite(num)) {
    throw new Error(`Invalid numeric value for --${name}: "${val}"`);
  }
  return num;
}

function shouldFailAudit(
  findings: Array<{ severity: AuditSeverity }>,
  failOn: string
): boolean {
  if (failOn === 'none') return false;
  if (failOn === 'warning') {
    return findings.some((f) => f.severity === 'error' || f.severity === 'warning');
  }
  return findings.some((f) => f.severity === 'error');
}

function buildInitTemplate(template: string): { fileName: string; content: string } {
  if (template === 'lock') {
    return {
      fileName: 'lock-race.model.json',
      content:
        JSON.stringify(
          {
            kind: 'interleave-model',
            name: 'two-worker-non-atomic-lock',
            initial: { lockOwner: null, inCritical: 0, w1: 'idle', w2: 'idle' },
            actions: [
              {
                name: 'w1Check',
                actor: 'w1',
                guard: 'state.w1 === "idle" && state.lockOwner === null',
                assign: { w1: '"checked"' },
              },
              {
                name: 'w1Acquire',
                actor: 'w1',
                guard: 'state.w1 === "checked"',
                assign: { lockOwner: '"w1"', inCritical: 'state.inCritical + 1', w1: '"inside"' },
              },
              {
                name: 'w1Release',
                actor: 'w1',
                guard: 'state.w1 === "inside"',
                assign: { lockOwner: 'null', inCritical: 'state.inCritical - 1', w1: '"done"' },
              },
              {
                name: 'w2Check',
                actor: 'w2',
                guard: 'state.w2 === "idle" && state.lockOwner === null',
                assign: { w2: '"checked"' },
              },
              {
                name: 'w2Acquire',
                actor: 'w2',
                guard: 'state.w2 === "checked"',
                assign: { lockOwner: '"w2"', inCritical: 'state.inCritical + 1', w2: '"inside"' },
              },
              {
                name: 'w2Release',
                actor: 'w2',
                guard: 'state.w2 === "inside"',
                assign: { lockOwner: 'null', inCritical: 'state.inCritical - 1', w2: '"done"' },
              },
            ],
            invariants: [
              {
                name: 'mutual-exclusion',
                description: 'At most one worker may enter the critical section simultaneously',
                expr: 'state.inCritical <= 1',
              },
            ],
            terminalWhen: 'state.w1 === "done" && state.w2 === "done"',
          },
          null,
          2
        ) + '\n',
    };
  }

  if (template === 'workflow') {
    return {
      fileName: 'job-scorer.scenario.mjs',
      content: `export const scenario = {
  name: 'job-scorer-postcondition',
  setup: () => ({
    jobs: ['j1', 'j2', 'j3'],
    scored: [],
    submitted: [],
    status: 'pending',
  }),
  actors: (state) => [
    {
      id: 'scorer',
      run: async (ctx) => {
        await ctx.yield('score-jobs');
        for (const id of state.jobs) {
          state.scored.push({ id, score: 0.9 });
        }
      },
    },
    {
      id: 'submitter',
      run: async (ctx) => {
        await ctx.yield('read-scored');
        const batch = [...state.scored];
        await ctx.yield('submit-batch');
        state.submitted = batch;
        state.status = 'success';
      },
    },
  ],
  invariants: [],
  postcondition: (state) => {
    if (state.status === 'success' && state.jobs.length > 0 && state.submitted.length === 0) {
      return {
        name: 'non-empty-commit',
        kind: 'postcondition',
        message: 'Workflow reported status=success while submitting 0 of ' + state.jobs.length + ' jobs',
      };
    }
    return null;
  },
};
`,
    };
  }

  return {
    fileName: 'refund-worker.scenario.mjs',
    content: `export const scenario = {
  name: 'double-refund-race',
  setup: () => ({
    paid: 18,
    refunded: 0,
  }),
  actors: (state) =>
    ['worker-1', 'worker-2'].map((id) => ({
      id,
      run: async (ctx) => {
        await ctx.yield('read-refunded');
        const canRefund = state.refunded + 18 <= state.paid;
        if (!canRefund) return 'skipped';
        await ctx.yield('apply-refund');
        state.refunded += 18;
        return 'refunded';
      },
    })),
  invariants: [
    {
      name: 'refund-never-exceeds-paid',
      check: (state) => state.refunded <= state.paid,
    },
  ],
};
`,
  };
}

export async function runCli(argv: string[]): Promise<number> {
  const parsed = parseArgs(argv);
  if (parsed.flags.help || !parsed.command) {
    process.stdout.write(HELP_TEXT);
    return 0;
  }

  const format = getStringFlag(parsed.flags, 'format') ?? 'text';

  if (parsed.command === 'audit') {
    const target = parsed.positionals[0] ?? '.';
    const failOn = getStringFlag(parsed.flags, 'fail-on') ?? 'error';
    const ignoreFlag = getStringFlag(parsed.flags, 'ignore');
    const ignore = ignoreFlag ? ignoreFlag.split(',').map((s) => s.trim()) : [];
    const report = auditProject(target, { ignore });

    let rendered: string;
    if (format === 'json') rendered = JSON.stringify(report, null, 2);
    else if (format === 'sarif') rendered = formatAuditSarif(report);
    else rendered = formatAuditText(report);

    const outFile = getStringFlag(parsed.flags, 'out');
    if (outFile) {
      writeOutputFile(outFile, rendered + '\n');
    } else {
      process.stdout.write(rendered + '\n');
    }
    return shouldFailAudit(report.findings, failOn) ? 1 : 0;
  }

  if (parsed.command === 'check') {
    const targetPath = parsed.positionals[0];
    if (!targetPath) {
      throw new Error('Missing target path. Usage: interleave check <model.json|scenario.ts|mjs>');
    }
    const loaded = await loadTarget(targetPath);
    const outTrace = getStringFlag(parsed.flags, 'out-trace');
    const htmlPath = getStringFlag(parsed.flags, 'html');
    let trace: CounterexampleTrace | undefined;

    if (loaded.kind === 'model') {
      const strategyFlag = getStringFlag(parsed.flags, 'strategy');
      const strategy = strategyFlag === 'dfs' ? 'dfs' : 'bfs';
      const maxStates = getNumberFlag(parsed.flags, 'max-states');
      const maxDepth = getNumberFlag(parsed.flags, 'max-depth');
      const result = checkModel(loaded.spec, {
        strategy,
        ...(maxStates !== undefined ? { maxStates } : {}),
        ...(maxDepth !== undefined ? { maxDepth } : {}),
      });
      trace = result.counterexample;

      if (trace && outTrace) saveTrace(trace, outTrace);
      if (trace && htmlPath) writeOutputFile(htmlPath, renderTraceHtmlReport(trace));

      process.stdout.write(
        (format === 'json' ? JSON.stringify(result, null, 2) : formatModelResultText(result)) + '\n'
      );
      return result.status === 'passed' ? 0 : 1;
    }

    const strategyFlag = getStringFlag(parsed.flags, 'strategy');
    const strategy = strategyFlag === 'pct' ? 'pct' : 'exhaustive';
    const maxPreemptions = getNumberFlag(parsed.flags, 'max-preemptions');
    const maxRuns = getNumberFlag(parsed.flags, 'max-runs');
    const seed = getNumberFlag(parsed.flags, 'seed');
    const noShrink = Boolean(parsed.flags['no-shrink']);

    const result = await exploreScenario(loaded.spec, {
      strategy,
      shrink: !noShrink,
      ...(maxPreemptions !== undefined ? { maxPreemptions } : {}),
      ...(maxRuns !== undefined ? { maxRuns } : {}),
      ...(seed !== undefined ? { seed } : {}),
    });
    trace = result.counterexample;

    if (trace && outTrace) saveTrace(trace, outTrace);
    if (trace && htmlPath) writeOutputFile(htmlPath, renderTraceHtmlReport(trace));

    process.stdout.write(
      (format === 'json' ? JSON.stringify(result, null, 2) : formatExploreResultText(result)) + '\n'
    );
    return result.status === 'passed' ? 0 : 1;
  }

  if (parsed.command === 'replay') {
    const targetPath = parsed.positionals[0];
    const tracePath = getStringFlag(parsed.flags, 'trace');
    if (!targetPath || !tracePath) {
      throw new Error('Usage: interleave replay <model.json|scenario.ts|mjs> --trace <trace.json>');
    }
    const loaded = await loadTarget(targetPath);
    const trace = loadTrace(tracePath);
    const verifyFix = Boolean(parsed.flags['verify-fix']);
    const maxPreemptions = getNumberFlag(parsed.flags, 'max-preemptions');

    const result =
      loaded.kind === 'model'
        ? replayModelTrace(loaded.spec, trace, { verifyFix })
        : await replayScenarioTrace(loaded.spec, trace, {
            verifyFix,
            ...(maxPreemptions !== undefined ? { exploreOptions: { maxPreemptions } } : {}),
          });

    process.stdout.write(
      (format === 'json' ? JSON.stringify(result, null, 2) : formatReplayResultText(result)) + '\n'
    );
    if (result.reproduced) return 1;
    if (result.secondarySearch && result.secondarySearch.status !== 'passed') return 1;
    return 0;
  }

  if (parsed.command === 'emit-test') {
    const tracePath = parsed.positionals[0];
    if (!tracePath) {
      throw new Error('Usage: interleave emit-test <trace.json> [--target <importPath>] [--out <file>]');
    }
    const trace = loadTrace(tracePath);
    const targetImportPath = getStringFlag(parsed.flags, 'target') ?? './scenario.js';
    const exportName = getStringFlag(parsed.flags, 'export');
    const outFile = getStringFlag(parsed.flags, 'out');
    const code = emitRegressionTest(trace, {
      targetImportPath,
      ...(exportName ? { exportName } : {}),
    });
    if (outFile) {
      const saved = writeOutputFile(outFile, code);
      process.stdout.write(`Wrote regression test: ${saved}\n`);
    } else {
      const fallbackName = suggestTestFileName(tracePath);
      process.stdout.write(code);
      if (process.stderr.isTTY) {
        process.stderr.write(`\n# Suggested filename: ${fallbackName}\n`);
      }
    }
    return 0;
  }

  if (parsed.command === 'init') {
    const template = getStringFlag(parsed.flags, 'template') ?? 'refund';
    const dir = path.resolve(getStringFlag(parsed.flags, 'dir') ?? '.');
    const generated = buildInitTemplate(template);
    const dest = path.join(dir, generated.fileName);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, generated.content, 'utf8');
    process.stdout.write(`Created ${dest}\n`);
    return 0;
  }

  throw new Error(`Unknown command "${parsed.command}". Run "interleave --help" for usage.`);
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`interleave error: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 2;
    });
}
