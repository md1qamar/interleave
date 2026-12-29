import { canonicalizeValue, cloneState, diffStates, snapshotState } from './state.js';
import type {
  CounterexampleTrace,
  InvariantFailure,
  JsonModelSpec,
  ModelAction,
  ModelCheckOptions,
  ModelCheckResult,
  ModelSpec,
  StateRecord,
  TraceStep,
} from './types.js';

interface FrontierNode<S extends StateRecord> {
  id: number;
  state: S;
  hash: string;
  depth: number;
  parentId: number | null;
  viaActor: string;
  viaAction: string;
}

const DISALLOWED_EXPR_TOKENS =
  /\b(process|require|import|globalThis|global|Function|eval|fetch|Buffer|child_process|fs|module|exports|window)\b/;

function compileSafePredicate<S extends StateRecord>(
  expr: string,
  extraVars: string[] = []
): (state: Readonly<S>, env?: Record<string, unknown>) => boolean {
  if (DISALLOWED_EXPR_TOKENS.test(expr)) {
    throw new Error(`Unsafe token in model expression: "${expr}"`);
  }
  const argNames = ['state', ...extraVars];
  const fn = new Function(...argNames, `"use strict"; return Boolean(${expr});`);
  return (state, env = {}) => {
    const args: unknown[] = [state, ...extraVars.map((v) => env[v])];
    return Boolean(fn(...args));
  };
}

function compileSafeValueExpr<S extends StateRecord>(
  expr: string,
  extraVars: string[] = []
): (state: Readonly<S>, env?: Record<string, unknown>) => unknown {
  if (DISALLOWED_EXPR_TOKENS.test(expr)) {
    throw new Error(`Unsafe token in model expression: "${expr}"`);
  }
  const argNames = ['state', ...extraVars];
  const fn = new Function(...argNames, `"use strict"; return (${expr});`);
  return (state, env = {}) => {
    const args: unknown[] = [state, ...extraVars.map((v) => env[v])];
    return fn(...args);
  };
}

function setNestedProperty(target: StateRecord, dottedPath: string, value: unknown): void {
  const parts = dottedPath.split('.');
  let cursor: Record<string, unknown> = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i]!;
    const next = cursor[part];
    if (next === null || typeof next !== 'object' || Array.isArray(next)) {
      cursor[part] = {};
    }
    cursor = cursor[part] as Record<string, unknown>;
  }
  const leaf = parts[parts.length - 1];
  if (leaf) {
    cursor[leaf] = value;
  }
}

/**
 * Compiles a declarative `.model.json` specification into an executable `ModelSpec`.
 */
export function compileJsonModelSpec(raw: JsonModelSpec): ModelSpec<StateRecord> {
  if (raw.kind !== 'interleave-model') {
    throw new Error(`Unsupported model kind "${String((raw as { kind?: unknown }).kind)}"; expected "interleave-model".`);
  }

  const actions: ModelAction<StateRecord>[] = [];
  for (const act of raw.actions) {
    const parameterList: Array<{ labelSuffix: string; env: Record<string, unknown>; vars: string[] }> = act.forEach
      ? act.forEach.values.map((v) => ({
          labelSuffix: `(${String(v)})`,
          env: { [act.forEach!.varName]: v },
          vars: [act.forEach!.varName],
        }))
      : [{ labelSuffix: '', env: {}, vars: [] }];

    for (const item of parameterList) {
      const guardFn = act.guard ? compileSafePredicate(act.guard, item.vars) : undefined;
      const assignPairs = Object.entries(act.assign ?? {}).map(([k, expr]) => ({
        path: k,
        evalFn: compileSafeValueExpr(expr, item.vars),
      }));

      const compiledAction: ModelAction<StateRecord> = {
        name: `${act.name}${item.labelSuffix}`,
        actor: act.actor ?? (act.forEach ? String(item.env[act.forEach.varName]) : 'model'),
        step: (state) => {
          const next = cloneState(state);
          for (const pair of assignPairs) {
            setNestedProperty(next, pair.path, pair.evalFn(state, item.env));
          }
          return next;
        },
      };
      if (guardFn) {
        compiledAction.guard = (state) => guardFn(state, item.env);
      }
      actions.push(compiledAction);
    }
  }

  const invariants = raw.invariants.map((inv) => {
    const checkFn = compileSafePredicate(inv.expr);
    return {
      name: inv.name,
      ...(inv.description ? { description: inv.description } : {}),
      check: (state: Readonly<StateRecord>) => checkFn(state),
    };
  });

  const liveness = (raw.liveness ?? []).map((prop) => {
    const goalFn = compileSafePredicate(prop.eventually);
    return {
      name: prop.name,
      ...(prop.description ? { description: prop.description } : {}),
      eventually: (state: Readonly<StateRecord>) => goalFn(state),
    };
  });

  const spec: ModelSpec<StateRecord> = {
    name: raw.name,
    initial: cloneState(raw.initial),
    actions,
    invariants,
    checkDeadlocks: raw.checkDeadlocks ?? true,
  };
  if (liveness.length > 0) spec.liveness = liveness;
  if (raw.terminalWhen) {
    const termFn = compileSafePredicate(raw.terminalWhen);
    spec.isTerminal = (state) => termFn(state);
  }
  return spec;
}

function buildModelCounterexample<S extends StateRecord>(
  modelName: string,
  strategy: 'bfs' | 'dfs',
  nodes: FrontierNode<S>[],
  violatedNode: FrontierNode<S>,
  violated: InvariantFailure
): CounterexampleTrace {
  const chain: FrontierNode<S>[] = [];
  let cursor: FrontierNode<S> | undefined = violatedNode;
  while (cursor) {
    chain.push(cursor);
    cursor = cursor.parentId === null ? undefined : nodes[cursor.parentId];
  }
  chain.reverse();

  const initialSnap = snapshotState(chain[0]!.state);
  const steps: TraceStep[] = [];
  let prevActor = '';
  let preemptions = 0;

  for (let i = 1; i < chain.length; i++) {
    const prev = chain[i - 1]!;
    const curr = chain[i]!;
    const beforeSnap = snapshotState(prev.state);
    const afterSnap = snapshotState(curr.state);
    const preempted = prevActor !== '' && prevActor !== curr.viaActor;
    if (preempted) preemptions++;
    prevActor = curr.viaActor;

    steps.push({
      stepIndex: i - 1,
      actor: curr.viaActor,
      action: curr.viaAction,
      label: curr.viaAction,
      preempted,
      stateBefore: beforeSnap,
      stateAfter: afterSnap,
      diff: diffStates(beforeSnap, afterSnap),
    });
  }

  return {
    version: '1.0',
    kind: 'model',
    name: modelName,
    createdAt: new Date().toISOString(),
    strategy,
    preemptions,
    violated,
    initialState: initialSnap,
    steps,
    schedule: steps.map((_, idx) => idx),
  };
}

/**
 * Verifies a finite-state model using BFS (guaranteed shortest counterexample) or DFS,
 * checking safety invariants, deadlock-freedom, and finite-graph liveness properties.
 */
export function checkModel<S extends StateRecord>(
  spec: ModelSpec<S>,
  options: ModelCheckOptions = {}
): ModelCheckResult {
  const startedAt = Date.now();
  const strategy = options.strategy ?? 'bfs';
  const maxStates = options.maxStates ?? 25_000;
  const maxDepth = options.maxDepth ?? 64;
  const checkDeadlocks = spec.checkDeadlocks ?? true;

  const initialStates = typeof spec.initial === 'function' ? spec.initial() : [spec.initial];
  const nodes: FrontierNode<S>[] = [];
  const visited = new Map<string, number>();
  const adjacency = new Map<number, number[]>();
  const frontier: number[] = [];

  let statesExplored = 0;
  let transitionsEvaluated = 0;
  let maxDepthReached = 0;
  let truncatedReason: string | undefined;

  const checkInvariants = (state: S): InvariantFailure | null => {
    for (const inv of spec.invariants) {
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
          message: inv.description
            ? `${inv.name} violated: ${inv.description}`
            : `Safety invariant "${inv.name}" violated`,
        };
      }
    }
    return null;
  };

  for (const init of initialStates) {
    const cloned = cloneState(init);
    const hash = canonicalizeValue(cloned);
    if (visited.has(hash)) continue;
    const node: FrontierNode<S> = {
      id: nodes.length,
      state: cloned,
      hash,
      depth: 0,
      parentId: null,
      viaActor: 'init',
      viaAction: 'init',
    };
    nodes.push(node);
    visited.set(hash, node.id);
    adjacency.set(node.id, []);
    frontier.push(node.id);

    const failure = checkInvariants(cloned);
    if (failure) {
      return {
        status: 'violated',
        modelName: spec.name,
        strategy,
        statesExplored: 1,
        distinctStates: visited.size,
        transitionsEvaluated: 0,
        maxDepthReached: 0,
        durationMs: Date.now() - startedAt,
        counterexample: buildModelCounterexample(spec.name, strategy, nodes, node, failure),
      };
    }
  }

  while (frontier.length > 0) {
    const nodeId = strategy === 'bfs' ? frontier.shift()! : frontier.pop()!;
    const current = nodes[nodeId]!;
    statesExplored++;
    if (current.depth > maxDepthReached) {
      maxDepthReached = current.depth;
    }

    if (current.depth >= maxDepth) {
      truncatedReason = `Reached maxDepth=${maxDepth} before exploring all reachable states`;
      continue;
    }

    let enabledCount = 0;
    const edges = adjacency.get(current.id)!;

    for (const action of spec.actions) {
      const enabled = action.guard ? action.guard(current.state) : true;
      if (!enabled) continue;
      enabledCount++;

      const outcomesRaw = action.step(cloneState(current.state));
      const outcomes = Array.isArray(outcomesRaw) ? outcomesRaw : [outcomesRaw];
      const actorName = action.actor ?? action.name;

      for (const nextState of outcomes) {
        transitionsEvaluated++;
        const nextCloned = cloneState(nextState);
        const nextHash = canonicalizeValue(nextCloned);

        const existingId = visited.get(nextHash);
        if (existingId !== undefined) {
          edges.push(existingId);
          continue;
        }

        if (nodes.length >= maxStates) {
          truncatedReason = `Reached maxStates=${maxStates}`;
          return {
            status: 'truncated',
            modelName: spec.name,
            strategy,
            statesExplored,
            distinctStates: visited.size,
            transitionsEvaluated,
            maxDepthReached,
            durationMs: Date.now() - startedAt,
            reason: truncatedReason,
          };
        }

        const nextNode: FrontierNode<S> = {
          id: nodes.length,
          state: nextCloned,
          hash: nextHash,
          depth: current.depth + 1,
          parentId: current.id,
          viaActor: actorName,
          viaAction: action.name,
        };
        nodes.push(nextNode);
        visited.set(nextHash, nextNode.id);
        adjacency.set(nextNode.id, []);
        edges.push(nextNode.id);
        frontier.push(nextNode.id);

        const invFailure = checkInvariants(nextCloned);
        if (invFailure) {
          return {
            status: 'violated',
            modelName: spec.name,
            strategy,
            statesExplored,
            distinctStates: visited.size,
            transitionsEvaluated,
            maxDepthReached: Math.max(maxDepthReached, nextNode.depth),
            durationMs: Date.now() - startedAt,
            counterexample: buildModelCounterexample(spec.name, strategy, nodes, nextNode, invFailure),
          };
        }
      }
    }

    if (enabledCount === 0 && checkDeadlocks) {
      const isExpectedTerminal = spec.isTerminal ? spec.isTerminal(current.state) : false;
      if (!isExpectedTerminal) {
        return {
          status: 'violated',
          modelName: spec.name,
          strategy,
          statesExplored,
          distinctStates: visited.size,
          transitionsEvaluated,
          maxDepthReached,
          durationMs: Date.now() - startedAt,
          counterexample: buildModelCounterexample(spec.name, strategy, nodes, current, {
            name: 'deadlock-freedom',
            kind: 'deadlock',
            message: `Deadlock reached at depth ${current.depth}: no actions enabled in non-terminal state`,
          }),
        };
      }
    }
  }

  // Verify liveness properties over the full explored state graph when not truncated.
  if (!truncatedReason && spec.liveness && spec.liveness.length > 0) {
    for (const prop of spec.liveness) {
      const goalNodes = new Set<number>();
      for (const node of nodes) {
        if (prop.eventually(node.state)) goalNodes.add(node.id);
      }

      // Reverse BFS from goalNodes: any state that cannot reach a goal state violates liveness.
      const reverseAdj = new Map<number, number[]>();
      for (const node of nodes) reverseAdj.set(node.id, []);
      for (const [fromId, targets] of adjacency.entries()) {
        for (const toId of targets) {
          reverseAdj.get(toId)!.push(fromId);
        }
      }

      const canReachGoal = new Set<number>(goalNodes);
      const revQueue = [...goalNodes];
      while (revQueue.length > 0) {
        const cur = revQueue.shift()!;
        for (const prev of reverseAdj.get(cur) ?? []) {
          if (!canReachGoal.has(prev)) {
            canReachGoal.add(prev);
            revQueue.push(prev);
          }
        }
      }

      const badNode = nodes.find((n) => !canReachGoal.has(n.id));
      if (badNode) {
        return {
          status: 'violated',
          modelName: spec.name,
          strategy,
          statesExplored,
          distinctStates: visited.size,
          transitionsEvaluated,
          maxDepthReached,
          durationMs: Date.now() - startedAt,
          counterexample: buildModelCounterexample(spec.name, strategy, nodes, badNode, {
            name: prop.name,
            kind: 'liveness',
            message: prop.description
              ? `Liveness "${prop.name}" violated: ${prop.description} is unreachable from depth ${badNode.depth}`
              : `Liveness "${prop.name}" violated: goal state unreachable from depth ${badNode.depth}`,
          }),
        };
      }
    }
  }

  if (truncatedReason) {
    return {
      status: 'truncated',
      modelName: spec.name,
      strategy,
      statesExplored,
      distinctStates: visited.size,
      transitionsEvaluated,
      maxDepthReached,
      durationMs: Date.now() - startedAt,
      reason: truncatedReason,
    };
  }

  return {
    status: 'passed',
    modelName: spec.name,
    strategy,
    statesExplored,
    distinctStates: visited.size,
    transitionsEvaluated,
    maxDepthReached,
    durationMs: Date.now() - startedAt,
  };
}
