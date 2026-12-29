export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type StateRecord = Record<string, unknown>;

export interface StateDiffEntry {
  path: string;
  before: unknown;
  after: unknown;
}

export interface TraceStep {
  stepIndex: number;
  actor: string;
  action: string;
  label: string;
  preempted: boolean;
  stateBefore: StateRecord;
  stateAfter: StateRecord;
  diff: StateDiffEntry[];
}

export interface InvariantFailure {
  name: string;
  kind: 'invariant' | 'postcondition' | 'deadlock' | 'liveness' | 'error';
  message: string;
}

export interface CounterexampleTrace {
  version: '1.0';
  kind: 'model' | 'schedule';
  name: string;
  createdAt: string;
  strategy: 'bfs' | 'dfs' | 'exhaustive' | 'pct' | 'replay';
  seed?: number;
  preemptions: number;
  violated: InvariantFailure;
  initialState: StateRecord;
  steps: TraceStep[];
  schedule: number[];
}

export interface ModelAction<S extends StateRecord = StateRecord> {
  name: string;
  actor?: string;
  guard?: (state: Readonly<S>) => boolean;
  step: (state: Readonly<S>) => S | S[];
}

export interface ModelInvariant<S extends StateRecord = StateRecord> {
  name: string;
  description?: string;
  check: (state: Readonly<S>) => boolean;
}

export interface ModelLivenessProperty<S extends StateRecord = StateRecord> {
  name: string;
  description?: string;
  /** Terminal states or goal states that must remain reachable from every state (or satisfied on all terminal paths). */
  eventually: (state: Readonly<S>) => boolean;
}

export interface ModelSpec<S extends StateRecord = StateRecord> {
  name: string;
  initial: S | (() => S[]);
  actions: ModelAction<S>[];
  invariants: ModelInvariant<S>[];
  liveness?: ModelLivenessProperty<S>[];
  checkDeadlocks?: boolean;
  isTerminal?: (state: Readonly<S>) => boolean;
}

export interface JsonModelAction {
  name: string;
  actor?: string;
  /** JS expression evaluated against `state` (and loop variable if `forEach` is provided). */
  guard?: string;
  /** Object mapping state keys to JS expressions or nested partial assignments. */
  assign?: Record<string, string>;
  /** Optional binding name and finite list for parameterized actions. */
  forEach?: { varName: string; values: JsonValue[] };
}

export interface JsonModelSpec {
  kind: 'interleave-model';
  name: string;
  initial: StateRecord;
  actions: JsonModelAction[];
  invariants: Array<{ name: string; expr: string; description?: string }>;
  liveness?: Array<{ name: string; eventually: string; description?: string }>;
  checkDeadlocks?: boolean;
  terminalWhen?: string;
}

export interface ModelCheckOptions {
  strategy?: 'bfs' | 'dfs';
  maxStates?: number;
  maxDepth?: number;
}

export interface ModelCheckResult {
  status: 'passed' | 'violated' | 'truncated';
  modelName: string;
  strategy: 'bfs' | 'dfs';
  statesExplored: number;
  distinctStates: number;
  transitionsEvaluated: number;
  maxDepthReached: number;
  durationMs: number;
  counterexample?: CounterexampleTrace;
  reason?: string;
}

export interface ActorContext<S extends StateRecord = StateRecord> {
  readonly actorId: string;
  readonly actorIndex: number;
  readonly state: S;
  yield: (label: string) => Promise<void>;
  step: <T>(label: string, fn: (state: S) => T | Promise<T>) => Promise<T>;
  atomic: <T>(label: string, fn: (state: S) => T) => T;
}

export interface ScenarioActor<S extends StateRecord = StateRecord> {
  id: string;
  run: (ctx: ActorContext<S>) => Promise<unknown>;
}

export interface ScenarioInvariant<S extends StateRecord = StateRecord> {
  name: string;
  check: (state: Readonly<S>) => boolean;
}

export interface ScenarioSpec<S extends StateRecord = StateRecord> {
  name: string;
  setup: () => S;
  actors: (state: S) => ScenarioActor<S>[];
  invariants?: ScenarioInvariant<S>[];
  postcondition?: (state: Readonly<S>, results: unknown[]) => InvariantFailure | null | undefined;
}

export interface ExploreOptions {
  strategy?: 'exhaustive' | 'pct';
  maxPreemptions?: number;
  maxRuns?: number;
  maxStepsPerRun?: number;
  seed?: number;
  shrink?: boolean;
}

export interface ExploreResult {
  status: 'passed' | 'violated' | 'truncated';
  scenarioName: string;
  strategy: 'exhaustive' | 'pct';
  runsExecuted: number;
  uniqueSchedules: number;
  preemptionsLimit: number;
  durationMs: number;
  counterexample?: CounterexampleTrace;
  shrunkFromSteps?: number;
  reason?: string;
}

export interface ReplayResult {
  reproduced: boolean;
  scenarioName: string;
  stepsExecuted: number;
  expectedSteps: number;
  violated?: InvariantFailure;
  actualTrace: CounterexampleTrace | null;
  secondarySearch?: ExploreResult;
}

export type AuditSeverity = 'error' | 'warning' | 'info';

export interface AuditFinding {
  ruleId: string;
  severity: AuditSeverity;
  title: string;
  message: string;
  remediation: string;
  file: string;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  snippet: string;
}

export interface AuditSummary {
  filesScanned: number;
  totalFindings: number;
  errors: number;
  warnings: number;
  info: number;
}

export interface AuditReport {
  target: string;
  scannedAt: string;
  summary: AuditSummary;
  findings: AuditFinding[];
}
