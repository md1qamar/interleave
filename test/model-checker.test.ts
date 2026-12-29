import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canonicalizeValue,
  checkModel,
  compileJsonModelSpec,
  defineModel,
  type JsonModelSpec,
} from '../src/index.js';

test('canonicalizeValue hashes objects regardless of key insertion order', () => {
  const a = { paid: 18, nested: { b: 2, a: 1 }, tags: new Set(['x', 'y']) };
  const b = { tags: new Set(['y', 'x']), nested: { a: 1, b: 2 }, paid: 18 };
  assert.equal(canonicalizeValue(a), canonicalizeValue(b));
});

test('BFS finds shortest double-refund counterexample while fixed atomic model passes', () => {
  const buggyRefundModel = defineModel({
    name: 'refund-worker-buggy',
    initial: { paid: 18, refunded: 0, w1: 'idle', w2: 'idle' },
    actions: [
      {
        name: 'w1-check',
        actor: 'w1',
        guard: (s) => s.w1 === 'idle' && s.refunded + 18 <= s.paid,
        step: (s) => ({ ...s, w1: 'checked' }),
      },
      {
        name: 'w1-commit',
        actor: 'w1',
        guard: (s) => s.w1 === 'checked',
        step: (s) => ({ ...s, refunded: s.refunded + 18, w1: 'done' }),
      },
      {
        name: 'w1-skip',
        actor: 'w1',
        guard: (s) => s.w1 === 'idle' && s.refunded + 18 > s.paid,
        step: (s) => ({ ...s, w1: 'done' }),
      },
      {
        name: 'w2-check',
        actor: 'w2',
        guard: (s) => s.w2 === 'idle' && s.refunded + 18 <= s.paid,
        step: (s) => ({ ...s, w2: 'checked' }),
      },
      {
        name: 'w2-commit',
        actor: 'w2',
        guard: (s) => s.w2 === 'checked',
        step: (s) => ({ ...s, refunded: s.refunded + 18, w2: 'done' }),
      },
      {
        name: 'w2-skip',
        actor: 'w2',
        guard: (s) => s.w2 === 'idle' && s.refunded + 18 > s.paid,
        step: (s) => ({ ...s, w2: 'done' }),
      },
    ],
    invariants: [
      {
        name: 'no-over-refund',
        description: 'refunded must never exceed paid amount',
        check: (s) => s.refunded <= s.paid,
      },
    ],
    isTerminal: (s) => s.w1 === 'done' && s.w2 === 'done',
  });

  const buggyResult = checkModel(buggyRefundModel, { strategy: 'bfs' });
  assert.equal(buggyResult.status, 'violated');
  assert.ok(buggyResult.counterexample);
  assert.equal(buggyResult.counterexample.violated.name, 'no-over-refund');
  assert.equal(buggyResult.counterexample.steps.length, 4);
  assert.equal(buggyResult.counterexample.steps.at(-1)?.stateAfter.refunded, 36);

  const fixedRefundModel = defineModel({
    name: 'refund-worker-atomic',
    initial: { paid: 18, refunded: 0, w1: 'idle', w2: 'idle' },
    actions: [
      {
        name: 'w1-atomic-refund',
        actor: 'w1',
        guard: (s) => s.w1 === 'idle',
        step: (s) => ({
          ...s,
          refunded: s.refunded + 18 <= s.paid ? s.refunded + 18 : s.refunded,
          w1: 'done',
        }),
      },
      {
        name: 'w2-atomic-refund',
        actor: 'w2',
        guard: (s) => s.w2 === 'idle',
        step: (s) => ({
          ...s,
          refunded: s.refunded + 18 <= s.paid ? s.refunded + 18 : s.refunded,
          w2: 'done',
        }),
      },
    ],
    invariants: buggyRefundModel.invariants,
    isTerminal: (s) => s.w1 === 'done' && s.w2 === 'done',
  });

  const fixedResult = checkModel(fixedRefundModel, { strategy: 'bfs' });
  assert.equal(fixedResult.status, 'passed');
  assert.equal(fixedResult.distinctStates, 4);
});

test('detects deadlocks and liveness violations on state graphs', () => {
  const deadlockModel = defineModel({
    name: 'ab-ba-deadlock',
    initial: { lockA: null as string | null, lockB: null as string | null, p1: 'start', p2: 'start' },
    actions: [
      {
        name: 'p1-lock-a',
        actor: 'p1',
        guard: (s) => s.p1 === 'start' && s.lockA === null,
        step: (s) => ({ ...s, lockA: 'p1', p1: 'hasA' }),
      },
      {
        name: 'p1-lock-b',
        actor: 'p1',
        guard: (s) => s.p1 === 'hasA' && s.lockB === null,
        step: (s) => ({ ...s, lockB: 'p1', p1: 'done', lockA: null }),
      },
      {
        name: 'p2-lock-b',
        actor: 'p2',
        guard: (s) => s.p2 === 'start' && s.lockB === null,
        step: (s) => ({ ...s, lockB: 'p2', p2: 'hasB' }),
      },
      {
        name: 'p2-lock-a',
        actor: 'p2',
        guard: (s) => s.p2 === 'hasB' && s.lockA === null,
        step: (s) => ({ ...s, lockA: 'p2', p2: 'done', lockB: null }),
      },
    ],
    invariants: [],
    isTerminal: (s) => s.p1 === 'done' && s.p2 === 'done',
  });

  const res = checkModel(deadlockModel, { strategy: 'bfs' });
  assert.equal(res.status, 'violated');
  assert.equal(res.counterexample?.violated.kind, 'deadlock');
  assert.equal(res.counterexample?.steps.length, 2);

  const livenessFailModel = defineModel({
    name: 'liveness-trap',
    initial: { step: 'init' },
    actions: [
      {
        name: 'enter-retry-loop',
        guard: (s) => s.step === 'init',
        step: () => ({ step: 'stuck-loop' }),
      },
      {
        name: 'spin',
        guard: (s) => s.step === 'stuck-loop',
        step: () => ({ step: 'stuck-loop' }),
      },
    ],
    invariants: [],
    checkDeadlocks: false,
    liveness: [{ name: 'must-reach-done', eventually: (s) => s.step === 'done' }],
  });

  const liveRes = checkModel(livenessFailModel, { strategy: 'bfs' });
  assert.equal(liveRes.status, 'violated');
  assert.equal(liveRes.counterexample?.violated.kind, 'liveness');
});

test('compileJsonModelSpec compiles parameterized JSON models and rejects unsafe expressions', () => {
  const jsonSpec: JsonModelSpec = {
    kind: 'interleave-model',
    name: 'json-counter-cas',
    initial: { count: 0, w1Done: false, w2Done: false },
    actions: [
      {
        name: 'inc',
        forEach: { varName: 'w', values: ['w1Done', 'w2Done'] },
        guard: '!state[w]',
        assign: { count: 'state.count + 1', '[w]': 'true' },
      },
    ],
    invariants: [{ name: 'bounded', expr: 'state.count <= 2' }],
  };
  assert.throws(
    () =>
      compileJsonModelSpec({
        ...jsonSpec,
        invariants: [{ name: 'bad', expr: 'process.exit(1)' }],
      }),
    /Unsafe token/
  );

  const compiled = compileJsonModelSpec({
    kind: 'interleave-model',
    name: 'json-safe-mutex',
    initial: { held: false, entered: 0 },
    actions: [
      {
        name: 'acquire',
        actor: 'w1',
        guard: '!state.held',
        assign: { held: 'true', entered: 'state.entered + 1' },
      },
      {
        name: 'release',
        actor: 'w1',
        guard: 'state.held',
        assign: { held: 'false' },
      },
    ],
    invariants: [{ name: 'bounded', expr: 'state.entered >= 0' }],
    checkDeadlocks: false,
  });

  const res = checkModel(compiled, { maxDepth: 4 });
  assert.equal(res.status, 'truncated');
});
