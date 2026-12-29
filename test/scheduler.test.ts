import assert from 'node:assert/strict';
import test from 'node:test';
import {
  checkpoint,
  defineScenario,
  executeSchedule,
  exploreScenario,
} from '../src/index.js';

function createBuggyRefundScenario() {
  return defineScenario({
    name: 'async-double-refund',
    setup: () => ({ paid: 18, refunded: 0, attempts: 0 }),
    actors: (state) =>
      ['worker-1', 'worker-2'].map((id) => ({
        id,
        run: async (ctx) => {
          state.attempts++;
          await ctx.yield('read-balance');
          const remaining = state.paid - state.refunded;
          if (remaining < 18) return 'rejected';
          await ctx.yield('write-refund');
          state.refunded += 18;
          return 'refunded';
        },
      })),
    invariants: [
      {
        name: 'refunded-within-paid',
        check: (s) => s.refunded <= s.paid,
      },
    ],
  });
}

test('exhaustive interleaving catches double-refund race missed by sequential schedule', async () => {
  const scenario = createBuggyRefundScenario();

  // Sequential execution (worker-1 runs completely, then worker-2) passes!
  const sequential = await executeSchedule(scenario, [0, 0, 0, 1, 1, 1]);
  assert.equal(sequential.violated, null);

  // Exhaustive exploration with preemption bound 1 finds the interleaved $36 refund!
  const explored = await exploreScenario(scenario, {
    strategy: 'exhaustive',
    maxPreemptions: 1,
    shrink: true,
  });
  assert.equal(explored.status, 'violated');
  assert.ok(explored.counterexample);
  assert.equal(explored.counterexample.violated.name, 'refunded-within-paid');
  assert.equal(explored.counterexample.steps.at(-1)?.stateAfter.refunded, 36);
  assert.ok(explored.counterexample.preemptions >= 1);
});

test('checkpoint() works via AsyncLocalStorage inside normal functions and is a no-op outside', async () => {
  async function processWithCheckpoint(ledger: { stock: number }): Promise<boolean> {
    await checkpoint('read-stock');
    if (ledger.stock <= 0) return false;
    await checkpoint('decrement-stock');
    ledger.stock -= 1;
    return true;
  }

  // Outside scheduler: resolves cleanly with zero side effects
  const standalone = { stock: 1 };
  assert.equal(await processWithCheckpoint(standalone), true);
  assert.equal(standalone.stock, 0);

  const scenario = defineScenario({
    name: 'oversell-via-checkpoint',
    setup: () => ({ stock: 1 }),
    actors: (state) => [
      { id: 'buyer-a', run: () => processWithCheckpoint(state) },
      { id: 'buyer-b', run: () => processWithCheckpoint(state) },
    ],
    invariants: [{ name: 'non-negative-stock', check: (s) => s.stock >= 0 }],
  });

  const explored = await exploreScenario(scenario, {
    strategy: 'exhaustive',
    maxPreemptions: 1,
  });
  assert.equal(explored.status, 'violated');
  assert.equal(explored.counterexample?.violated.name, 'non-negative-stock');
});

test('seeded PCT exploration is deterministic and catches silent empty-success postcondition bugs', async () => {
  const workflowScenario = defineScenario({
    name: 'scored-10-jobs-submitted-empty',
    setup: () => ({
      jobs: ['j1', 'j2', 'j3'],
      scored: [] as string[],
      submitted: [] as string[],
      status: 'pending',
    }),
    actors: (state) => [
      {
        id: 'scorer',
        run: async (ctx) => {
          await ctx.yield('score-all');
          state.scored.push(...state.jobs);
        },
      },
      {
        id: 'submitter',
        run: async (ctx) => {
          await ctx.yield('snapshot-scored');
          const snapshot = [...state.scored];
          await ctx.yield('commit-status');
          state.submitted = snapshot;
          state.status = 'success';
        },
      },
    ],
    postcondition: (state) => {
      if (state.status === 'success' && state.jobs.length > 0 && state.submitted.length === 0) {
        return {
          name: 'empty-commit-on-success',
          kind: 'postcondition',
          message: 'Submitted empty job list while reporting status=success',
        };
      }
      return null;
    },
  });

  const runA = await exploreScenario(workflowScenario, {
    strategy: 'pct',
    maxPreemptions: 2,
    maxRuns: 40,
    seed: 42,
  });
  const runB = await exploreScenario(workflowScenario, {
    strategy: 'pct',
    maxPreemptions: 2,
    maxRuns: 40,
    seed: 42,
  });

  assert.equal(runA.status, 'violated');
  assert.equal(runA.counterexample?.violated.name, 'empty-commit-on-success');
  assert.deepEqual(runA.counterexample?.schedule, runB.counterexample?.schedule);
});
