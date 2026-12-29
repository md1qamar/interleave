import type { ModelSpec, ScenarioSpec, StateRecord } from './types.js';

export type {
  ActorContext,
  AuditFinding,
  AuditReport,
  AuditSeverity,
  AuditSummary,
  CounterexampleTrace,
  ExploreOptions,
  ExploreResult,
  InvariantFailure,
  JsonModelAction,
  JsonModelSpec,
  ModelAction,
  ModelCheckOptions,
  ModelCheckResult,
  ModelInvariant,
  ModelLivenessProperty,
  ModelSpec,
  ReplayResult,
  ScenarioActor,
  ScenarioInvariant,
  ScenarioSpec,
  StateDiffEntry,
  StateRecord,
  TraceStep,
} from './types.js';

export { canonicalizeValue, cloneState, diffStates, snapshotState } from './state.js';
export { checkModel, compileJsonModelSpec } from './model-checker.js';
export { checkpoint, executeSchedule, exploreScenario, shrinkSchedule } from './scheduler.js';
export { auditProject, auditSourceText } from './auditor.js';
export { loadTrace, replayModelTrace, replayScenarioTrace, saveTrace } from './trace.js';
export { emitRegressionTest, suggestTestFileName } from './codegen.js';
export {
  formatAuditSarif,
  formatAuditText,
  formatCounterexampleText,
  formatExploreResultText,
  formatModelResultText,
  formatReplayResultText,
  renderTraceHtmlReport,
  writeOutputFile,
} from './report.js';
export { loadTarget } from './loader.js';

export function defineModel<S extends StateRecord>(spec: ModelSpec<S>): ModelSpec<S> {
  return spec;
}

export function defineScenario<S extends StateRecord>(spec: ScenarioSpec<S>): ScenarioSpec<S> {
  return spec;
}
