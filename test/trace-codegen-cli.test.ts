import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  defineScenario,
  emitRegressionTest,
  exploreScenario,
  loadTrace,
  renderTraceHtmlReport,
  replayScenarioTrace,
  saveTrace,
} from '../src/index.js';
import { runCli } from '../src/cli.js';

function captureStdout(fn: () => Promise<number>): Promise<{ code: number; stdout: string }> {
  const chunks: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;

  return fn()
    .then((code) => ({ code, stdout: chunks.join('') }))
    .finally(() => {
      process.stdout.write = origWrite;
    });
}

test('replayScenarioTrace catches naive fix via --verify-fix and passes true atomic fix', async () => {
  const buggy = defineScenario({
    name: 'refund-fix-progression',
    setup: () => ({ paid: 18, refunded: 0, lock: false }),
    actors: (state) =>
      ['w1', 'w2'].map((id) => ({
        id,
        run: async (ctx) => {
          await ctx.yield('check');
          if (state.refunded + 18 > state.paid) return;
          await ctx.yield('apply');
          state.refunded += 18;
        },
      })),
    invariants: [{ name: 'no-double-refund', check: (s) => s.refunded <= s.paid }],
  });

  const explored = await exploreScenario(buggy, { strategy: 'exhaustive', maxPreemptions: 1 });
  assert.equal(explored.status, 'violated');
  const trace = explored.counterexample!;

  // A naive fix acquires a lock during check, preventing the original 2-yield schedule,
  // but prematurely releases the lock before applying the refund—still vulnerable to a deeper interleaving!
  const naiveFix = defineScenario({
    name: 'refund-fix-progression',
    setup: () => ({ paid: 18, refunded: 0, lock: false }),
    actors: (state) =>
      ['w1', 'w2'].map((id) => ({
        id,
        run: async (ctx) => {
          await ctx.yield('acquire-and-check');
          if (state.lock || state.refunded + 18 > state.paid) return;
          state.lock = true;
          await ctx.yield('audit-before-commit');
          state.lock = false;
          await ctx.yield('apply');
          state.refunded += 18;
        },
      })),
    invariants: [{ name: 'no-double-refund', check: (s) => s.refunded <= s.paid }],
  });

  const naiveReplay = await replayScenarioTrace(naiveFix, trace, { verifyFix: true });
  assert.equal(naiveReplay.reproduced, false, 'Old 2-yield trace is blocked by new yield shape');
  assert.equal(
    naiveReplay.secondarySearch?.status,
    'violated',
    'verify-fix search must uncover the new lock-acquisition race!'
  );

  // True atomic CAS fix passes both original replay and full verify-fix exploration.
  const trueFix = defineScenario({
    name: 'refund-fix-progression',
    setup: () => ({ paid: 18, refunded: 0, lock: false }),
    actors: (state) =>
      ['w1', 'w2'].map((id) => ({
        id,
        run: async (ctx) => {
          await ctx.yield('attempt-atomic-refund');
          ctx.atomic('cas-refund', (s) => {
            if (s.refunded + 18 <= s.paid) {
              s.refunded += 18;
            }
          });
        },
      })),
    invariants: [{ name: 'no-double-refund', check: (s) => s.refunded <= s.paid }],
  });

  const fixedReplay = await replayScenarioTrace(trueFix, trace, { verifyFix: true });
  assert.equal(fixedReplay.reproduced, false);
  assert.equal(fixedReplay.secondarySearch?.status, 'passed');

  // Verify trace save/load, HTML export, and regression codegen
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'interleave-test-'));
  try {
    const traceFile = saveTrace(trace, path.join(tmpDir, 'refund.trace.json'));
    const loaded = loadTrace(traceFile);
    assert.deepEqual(loaded.schedule, trace.schedule);

    const html = renderTraceHtmlReport(loaded);
    assert.ok(html.includes('VIOLATION: no-double-refund'));
    assert.ok(html.includes('State After Step'));

    const testCode = emitRegressionTest(loaded, { targetImportPath: './refund.scenario.mjs' });
    assert.ok(testCode.includes('replayScenarioTrace'));
    assert.ok(testCode.includes('verifyFix: true'));

    const modelTraceCode = emitRegressionTest(
      { ...loaded, kind: 'model' },
      { targetImportPath: './lock-race.model.json' }
    );
    assert.ok(modelTraceCode.includes('loadTarget'));
    assert.ok(modelTraceCode.includes('replayModelTrace'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CLI workflow: init -> check (.mjs and .ts) -> replay -> emit-test -> audit', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'interleave-cli-'));
  try {
    const initRes = await captureStdout(() =>
      runCli(['init', '--template', 'refund', '--dir', tmpDir])
    );
    assert.equal(initRes.code, 0);
    const scenarioPath = path.join(tmpDir, 'refund-worker.scenario.mjs');
    assert.ok(fs.existsSync(scenarioPath));

    const traceOut = path.join(tmpDir, 'counterexample.trace.json');
    const htmlOut = path.join(tmpDir, 'counterexample.html');
    const checkRes = await captureStdout(() =>
      runCli([
        'check',
        scenarioPath,
        '--strategy',
        'exhaustive',
        '--max-preemptions',
        '1',
        '--out-trace',
        traceOut,
        '--html',
        htmlOut,
      ])
    );
    assert.equal(checkRes.code, 1);
    assert.ok(checkRes.stdout.includes('[VIOLATED]'));
    assert.ok(fs.existsSync(traceOut));
    assert.ok(fs.existsSync(htmlOut));

    // Replay against still-buggy scenario reproduces (exit 1)
    const replayBuggy = await captureStdout(() =>
      runCli(['replay', scenarioPath, '--trace', traceOut])
    );
    assert.equal(replayBuggy.code, 1);
    assert.ok(replayBuggy.stdout.includes('REPRODUCED'));

    // Emit regression test file
    const generatedTest = path.join(tmpDir, 'refund.regression.test.mjs');
    const emitRes = await captureStdout(() =>
      runCli(['emit-test', traceOut, '--target', './refund-worker.scenario.mjs', '--out', generatedTest])
    );
    assert.equal(emitRes.code, 0);
    assert.ok(fs.existsSync(generatedTest));

    // Verify TypeScript scenario loading & audit command
    const tsFile = path.join(tmpDir, 'toctou.ts');
    fs.writeFileSync(
      tsFile,
      `export async function debit(acct: { bal: number }, n: number) {
        const cur = acct.bal;
        if (cur >= n) {
          await Promise.resolve();
          acct.bal = cur - n;
        }
      }\n`,
      'utf8'
    );
    const auditRes = await captureStdout(() =>
      runCli(['audit', tmpDir, '--format', 'sarif', '--fail-on', 'error'])
    );
    assert.equal(auditRes.code, 1);
    const sarif = JSON.parse(auditRes.stdout) as { version: string; runs: Array<{ results: unknown[] }> };
    assert.equal(sarif.version, '2.1.0');
    assert.ok((sarif.runs[0]?.results.length ?? 0) >= 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
