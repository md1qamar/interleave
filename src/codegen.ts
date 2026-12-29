import path from 'node:path';
import type { CounterexampleTrace } from './types.js';

export interface EmitTestOptions {
  targetImportPath: string;
  exportName?: string;
  testFilePath?: string;
}

/**
 * Generates a standalone `node:test` regression test file that deterministically replays
 * a counterexample schedule and fails if the invariant breaks again.
 */
export function emitRegressionTest(trace: CounterexampleTrace, options: EmitTestOptions): string {
  const relImport = options.targetImportPath.replace(/\\/g, '/');
  const exportName = options.exportName ?? 'scenario';
  const scheduleJson = JSON.stringify(trace.schedule);
  const safeName = trace.name.replace(/'/g, "\\'");

  if (trace.kind === 'model') {
    if (relImport.toLowerCase().endsWith('.json')) {
      return `import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { loadTarget, replayModelTrace } from 'interleave';

const COUNTEREXAMPLE_TRACE = ${JSON.stringify(trace, null, 2)};

test('regression: ${safeName} blocks counterexample (${trace.violated.name})', async () => {
  const loaded = await loadTarget(fileURLToPath(new URL('${relImport}', import.meta.url)));
  assert.equal(loaded.kind, 'model');
  const replay = replayModelTrace(loaded.spec, COUNTEREXAMPLE_TRACE, { verifyFix: true });
  assert.equal(replay.reproduced, false, 'Original counterexample must not reproduce');
  assert.equal(replay.secondarySearch?.status, 'passed', 'No secondary interleaving may break the fix');
});
`;
    }

    return `import test from 'node:test';
import assert from 'node:assert/strict';
import { replayModelTrace } from 'interleave';
import * as targetModule from '${relImport}';

const COUNTEREXAMPLE_TRACE = ${JSON.stringify(trace, null, 2)};

test('regression: ${safeName} blocks counterexample (${trace.violated.name})', () => {
  const mod = targetModule as Record<string, unknown>;
  const model = (mod.${exportName} ?? mod.default ?? mod.model) as Parameters<typeof replayModelTrace>[0];
  assert.ok(model, 'Expected exported model from ${relImport}');
  const replay = replayModelTrace(model, COUNTEREXAMPLE_TRACE, { verifyFix: true });
  assert.equal(replay.reproduced, false, 'Original counterexample must not reproduce');
  assert.equal(replay.secondarySearch?.status, 'passed', 'No secondary interleaving may break the fix');
});
`;
  }

  const testTitle = `regression: ${safeName} resists interleaving [${trace.schedule.join(',')}] (${trace.violated.name})`;
  return `import test from 'node:test';
import assert from 'node:assert/strict';
import { replayScenarioTrace } from 'interleave';
import * as targetModule from '${relImport}';

const COUNTEREXAMPLE_TRACE = ${JSON.stringify(trace, null, 2)};

test('${testTitle.replace(/'/g, "\\'")}', async () => {
  const mod = targetModule as Record<string, unknown>;
  const rawSpec = mod.${exportName} ?? mod.createScenario ?? mod.default;
  const spec = (typeof rawSpec === 'function' ? rawSpec() : rawSpec) as Parameters<typeof replayScenarioTrace>[0];
  assert.ok(spec, 'Expected exported scenario or createScenario() from ${relImport}');
  // Deterministic schedule captured by interleave: ${scheduleJson}
  const replay = await replayScenarioTrace(spec, COUNTEREXAMPLE_TRACE, { verifyFix: true });
  assert.equal(replay.reproduced, false, 'Original interleaving counterexample must not reproduce');
  assert.equal(
    replay.secondarySearch?.status,
    'passed',
    'Re-exploration must not discover a secondary breaking interleaving'
  );
});
`;
}

export function suggestTestFileName(tracePath: string): string {
  const base = path.basename(tracePath, path.extname(tracePath)).replace(/\.trace$/, '');
  return `${base}.regression.test.mjs`;
}
