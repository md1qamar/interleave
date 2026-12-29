---
name: interleave
description: Verify stateful workflows, concurrent async handlers, and distributed state machines before shipping code. Use when an AI coding agent writes workers, locks, ledgers, sagas, caches, or multi-step pipelines to catch TOCTOU races, lost updates, silent empty-success bugs, and broken fixes via deterministic interleaving exploration and counterexample replay.
---

# interleave Skill

Run `interleave` whenever modifying concurrent async handlers, payment/refund workers, lock/transaction code, or stateful multi-step agent pipelines.

## Core Workflow

1. **Static Concurrency & Postcondition Audit**
   Scan changed TypeScript/JavaScript files for TOCTOU check-then-act across `await`, lost read-modify-write updates, unawaited async mutations, missing `try...finally` lock releases, `Promise.all` shared-state races, and silent empty-success catches:
   ```bash
   npx interleave audit src/ --format text
   ```
   Use `--format sarif` for CI uploads.

2. **Check a State Machine or Concurrent Scenario**
   Run explicit-state BFS model checking (`.model.json` or exported `model`) or deterministic async interleaving exploration (`.scenario.ts` / `.mjs`) and save any failing counterexample trace:
   ```bash
   npx interleave check path/to/refund.scenario.mjs --strategy exhaustive --max-preemptions 2 --out-trace refund.trace.json --html refund-trace.html
   ```

3. **Replay Counterexample & Verify the Fix**
   After fixing the bug, replay the saved counterexample trace **with `--verify-fix`** so `interleave` confirms both that the original interleaving no longer fails AND that no secondary interleaving breaks the naive fix:
   ```bash
   npx interleave replay path/to/refund.scenario.mjs --trace refund.trace.json --verify-fix
   ```

4. **Lock the Regression into CI**
   Compile the counterexample into a deterministic `node:test` regression test:
   ```bash
   npx interleave emit-test refund.trace.json --target ./refund.scenario.mjs --out test/refund.regression.test.mjs
   ```

## Instrumenting Real Code Safely

Import `checkpoint` from `interleave` at read/write boundaries inside async workers:
- Outside `interleave`, `await checkpoint('label')` resolves immediately as a near-zero-cost no-op.
- Under `interleave check` or `interleave replay`, the deterministic cooperative scheduler takes control at every checkpoint to explore context switches systematically.
