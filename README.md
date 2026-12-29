# interleave

Zero-LLM explicit-state model checker, deterministic async interleaving explorer, TOCTOU & silent-empty-success AST auditor, and counterexample replay test synthesizer for TypeScript and Node.js.

## Why interleave?

AI coding agents and developers routinely write stateful async workers, refund handlers, distributed locks, and multi-step pipelines whose **sequential happy-path unit tests pass 100%**, yet break under concurrent interleavings:

- Two refund workers read `refunded = 0`, yield on an `await`, and both issue `$18` refunds (`$36` refunded on an `$18` charge).
- A naive fix acquires a non-atomic lock or releases it before commit — blocking the original bug trace while failing under a deeper interleaving.
- An async pipeline catches an exception silently and returns `{ status: "success", submitted: [] }` after processing 10 items.

`interleave` brings TLA+-style state exploration and Tokio-Loom-style deterministic async scheduling directly to TypeScript/JavaScript with **zero JVM setup, zero paid API keys, and 100% deterministic local execution**.

## Features

- **Explicit-State Model Checker (`check` / `checkModel`)**: BFS (shortest counterexample) and DFS finite-state exploration with canonical order-independent state hashing, safety invariants, deadlock detection, and finite-graph liveness reachability. Supports both TypeScript `defineModel()` and declarative `.model.json` specs.
- **Deterministic Async Interleaving Scheduler (`check` / `exploreScenario`)**: Controls concurrent actors at `ctx.yield()`, `ctx.step()`, or production-safe `checkpoint()` hooks (`AsyncLocalStorage`). Runs preemption-bounded exhaustive search (`--strategy exhaustive`) or reproducible seeded PCT fuzzing (`--strategy pct`) and shrinks failing schedules.
- **Counterexample Replay & Fix Verification (`replay --verify-fix`)**: Replays saved `.trace.json` schedules deterministically to verify fixes and re-explores to detect secondary interleavings that break partial fixes.
- **Static AST Concurrency Auditor (`audit`)**: TypeScript Compiler API scanner detecting TOCTOU check-then-act across `await` (`INTLV001`), lost read-modify-write updates (`INTLV002`), unawaited async mutations (`INTLV003`), missing `try...finally` lock releases (`INTLV004`), silent empty-success traps (`INTLV005`), and `Promise.all` shared outer mutations (`INTLV006`), with text, JSON, and SARIF 2.1.0 outputs.
- **Regression Test Synthesis & HTML Trace Explorer (`emit-test`, `--html`)**: Compiles any counterexample trace into a standalone `node:test` regression file or a self-contained interactive HTML timeline & state-diff viewer.

## Quick Start

```bash
npm install
npm run typecheck
npm test
```

### 1. Scaffold and explore a concurrent refund race

```bash
node dist/cli.js init --template refund --dir ./demo
node dist/cli.js check ./demo/refund-worker.scenario.mjs --strategy exhaustive --max-preemptions 1 --out-trace ./demo/refund.trace.json --html ./demo/refund.html
```

Observed output:

```text
[VIOLATED] Scenario "double-refund-race" (exhaustive, 10ms)
  Runs: 4 | Unique schedules: 4 | Preemption bound: 1

Counterexample [schedule] "double-refund-race"
  Violated : refund-never-exceeds-paid (invariant) - Safety invariant "refund-never-exceeds-paid" violated
  Strategy : replay
  Steps    : 6 | Preemptions: 1
  Schedule : [0, 0, 1, 1, 1, 0]

  Timeline:
    #0 [worker-1] start => (no state change)
    #1 [worker-1] read-refunded => (no state change)
    #2 [worker-2] start [PREEMPT] => (no state change)
    #3 [worker-2] read-refunded => (no state change)
    #4 [worker-2] apply-refund => refunded: 0 -> 18
    #5 [worker-1] apply-refund => refunded: 18 -> 36
```

### 2. Model check a declarative `.model.json` state machine

```bash
node dist/cli.js init --template lock --dir ./demo
node dist/cli.js check ./demo/lock-race.model.json --strategy bfs --out-trace ./demo/lock.trace.json
```

Observed output:

```text
[VIOLATED] Model "two-worker-non-atomic-lock" (bfs, 1ms)
  States explored: 8 | Distinct: 12 | Transitions: 13 | Max depth: 4

Counterexample [model] "two-worker-non-atomic-lock"
  Violated : mutual-exclusion (invariant) - mutual-exclusion violated: At most one worker may enter the critical section simultaneously
  Strategy : bfs
  Steps    : 4 | Preemptions: 3
  Schedule : [0, 1, 2, 3]

  Timeline:
    #0 [w1] w1Check => w1: "idle" -> "checked"
    #1 [w2] w2Check [PREEMPT] => w2: "idle" -> "checked"
    #2 [w1] w1Acquire [PREEMPT] => inCritical: 0 -> 1; lockOwner: null -> "w1"; w1: "checked" -> "inside"
    #3 [w2] w2Acquire [PREEMPT] => inCritical: 1 -> 2; lockOwner: "w1" -> "w2"; w2: "checked" -> "inside"
```

### 3. Replay counterexamples, verify fixes, and emit CI tests

```bash
# Confirm the saved trace reproduces before patching (exit 1), then verify your fix (exit 0)
node dist/cli.js replay ./demo/refund-worker.scenario.mjs --trace ./demo/refund.trace.json --verify-fix

# Emit a standalone node:test regression test
node dist/cli.js emit-test ./demo/refund.trace.json --target ./refund-worker.scenario.mjs --out ./demo/refund.regression.test.mjs

# Static AST audit (text or SARIF 2.1.0)
node dist/cli.js audit src/ --format sarif
```

## Static Audit Rules

| Rule | Severity | Description |
| :--- | :--- | :--- |
| `INTLV001` | `error` | TOCTOU check-then-act across an `await` boundary without transaction/CAS protection |
| `INTLV002` | `error` | Lost-update read-modify-write across `await` |
| `INTLV003` | `warning` | Unawaited async state mutation inside an `async` function |
| `INTLV004` | `error` | Lock/transaction acquire paired with release outside `try...finally` |
| `INTLV005` | `warning` | Swallowed `catch` returning `{ status: "success" }` / `{ ok: true }` without post-catch output guard |
| `INTLV006` | `warning` | `Promise.all` / `Promise.allSettled` callback mutating an outer binding across `await` |

## Architecture

- [`src/state.ts`](src/state.ts) — Order-independent canonical state hashing, deep cloning, JSON snapshots, and structured diffs.
- [`src/model-checker.ts`](src/model-checker.ts) — Explicit-state BFS/DFS explorer, safe `.model.json` compiler, deadlock & finite-graph liveness checker.
- [`src/scheduler.ts`](src/scheduler.ts) — Cooperative `AsyncLocalStorage` `checkpoint()` hook, preemption-bounded exhaustive DFS, seeded PCT fuzzer, and schedule shrinker.
- [`src/auditor.ts`](src/auditor.ts) — TypeScript AST static analyzer (`INTLV001`–`INTLV006`).
- [`src/trace.ts`](src/trace.ts) & [`src/codegen.ts`](src/codegen.ts) — Portable `.trace.json` replay, `--verify-fix` re-exploration, and `node:test` code generation.
- [`src/report.ts`](src/report.ts) — Terminal, JSON, SARIF 2.1.0, and self-contained interactive HTML trace explorer.
- [`src/loader.ts`](src/loader.ts) & [`src/cli.ts`](src/cli.ts) — Dynamic `.model.json` / `.mjs` / `.ts` target loader and CLI entry point.

## License

MIT License — Copyright (c) 2026 md1qamar
