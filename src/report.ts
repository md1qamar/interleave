import fs from 'node:fs';
import path from 'node:path';
import type {
  AuditReport,
  CounterexampleTrace,
  ExploreResult,
  ModelCheckResult,
  ReplayResult,
} from './types.js';

function escapeHtml(value: unknown): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function formatCounterexampleText(trace: CounterexampleTrace): string {
  const lines: string[] = [
    `Counterexample [${trace.kind}] "${trace.name}"`,
    `  Violated : ${trace.violated.name} (${trace.violated.kind}) - ${trace.violated.message}`,
    `  Strategy : ${trace.strategy}${trace.seed !== undefined ? ` (seed ${trace.seed})` : ''}`,
    `  Steps    : ${trace.steps.length} | Preemptions: ${trace.preemptions}`,
    `  Schedule : [${trace.schedule.join(', ')}]`,
    '',
    '  Timeline:',
  ];

  for (const step of trace.steps) {
    const tag = step.preempted ? ' [PREEMPT]' : '';
    const diffSummary =
      step.diff.length === 0
        ? '(no state change)'
        : step.diff
            .slice(0, 4)
            .map((d) => `${d.path}: ${JSON.stringify(d.before)} -> ${JSON.stringify(d.after)}`)
            .join('; ');
    lines.push(
      `    #${step.stepIndex} [${step.actor}] ${step.label}${tag} => ${diffSummary}`
    );
  }
  return lines.join('\n');
}

export function formatModelResultText(result: ModelCheckResult): string {
  const header = `[${result.status.toUpperCase()}] Model "${result.modelName}" (${result.strategy}, ${result.durationMs}ms)`;
  const stats = `  States explored: ${result.statesExplored} | Distinct: ${result.distinctStates} | Transitions: ${result.transitionsEvaluated} | Max depth: ${result.maxDepthReached}`;
  if (result.counterexample) {
    return `${header}\n${stats}\n\n${formatCounterexampleText(result.counterexample)}`;
  }
  if (result.reason) {
    return `${header}\n${stats}\n  Note: ${result.reason}`;
  }
  return `${header}\n${stats}`;
}

export function formatExploreResultText(result: ExploreResult): string {
  const header = `[${result.status.toUpperCase()}] Scenario "${result.scenarioName}" (${result.strategy}, ${result.durationMs}ms)`;
  const shrinkInfo = result.shrunkFromSteps
    ? ` | Shrunk: ${result.shrunkFromSteps} -> ${result.counterexample?.steps.length ?? 0} steps`
    : '';
  const stats = `  Runs: ${result.runsExecuted} | Unique schedules: ${result.uniqueSchedules} | Preemption bound: ${result.preemptionsLimit}${shrinkInfo}`;
  if (result.counterexample) {
    return `${header}\n${stats}\n\n${formatCounterexampleText(result.counterexample)}`;
  }
  if (result.reason) {
    return `${header}\n${stats}\n  Note: ${result.reason}`;
  }
  return `${header}\n${stats}`;
}

export function formatReplayResultText(result: ReplayResult): string {
  const status = result.reproduced ? 'REPRODUCED (FAIL)' : 'BLOCKED (PASS)';
  const lines = [
    `[${status}] Replay "${result.scenarioName}" (${result.stepsExecuted}/${result.expectedSteps} steps)`,
  ];
  if (result.violated) {
    lines.push(`  Violated: ${result.violated.name} - ${result.violated.message}`);
  }
  if (result.secondarySearch) {
    lines.push(
      `  Verify-fix search: ${result.secondarySearch.status.toUpperCase()} (${result.secondarySearch.runsExecuted} runs)`
    );
    if (result.secondarySearch.counterexample) {
      lines.push('');
      lines.push(formatCounterexampleText(result.secondarySearch.counterexample));
    }
  }
  return lines.join('\n');
}

export function formatAuditText(report: AuditReport): string {
  const lines = [
    `interleave audit: ${report.target}`,
    `Scanned ${report.summary.filesScanned} file(s) | ${report.summary.totalFindings} finding(s) (${report.summary.errors} error, ${report.summary.warnings} warning, ${report.summary.info} info)`,
  ];

  for (const f of report.findings) {
    lines.push('');
    lines.push(`[${f.severity.toUpperCase()}] ${f.ruleId} ${f.title} (${f.file}:${f.line}:${f.column})`);
    lines.push(`  ${f.message}`);
    if (f.snippet) lines.push(`  Code: ${f.snippet}`);
    lines.push(`  Fix : ${f.remediation}`);
  }
  return lines.join('\n');
}

/**
 * Generates a SARIF 2.1.0 report from static AST audit findings.
 */
export function formatAuditSarif(report: AuditReport): string {
  const rulesMap = new Map<string, { id: string; name: string; shortDescription: { text: string } }>();
  for (const f of report.findings) {
    if (!rulesMap.has(f.ruleId)) {
      rulesMap.set(f.ruleId, {
        id: f.ruleId,
        name: f.title,
        shortDescription: { text: f.title },
      });
    }
  }

  const sarif = {
    $schema: 'https://raw.githubusercontent.com/oasis-tcs/sarif-spec/master/Schemata/sarif-schema-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'interleave',
            informationUri: 'https://github.com/md1qamar/interleave',
            rules: [...rulesMap.values()],
          },
        },
        results: report.findings.map((f) => ({
          ruleId: f.ruleId,
          level: f.severity === 'error' ? 'error' : f.severity === 'warning' ? 'warning' : 'note',
          message: { text: `${f.message} Fix: ${f.remediation}` },
          locations: [
            {
              physicalLocation: {
                artifactLocation: {
                  uri: path.relative(report.target, f.file).replace(/\\/g, '/') || path.basename(f.file),
                },
                region: {
                  startLine: f.line,
                  startColumn: f.column,
                  endLine: f.endLine,
                  endColumn: f.endColumn,
                },
              },
            },
          ],
        })),
      },
    ],
  };

  return JSON.stringify(sarif, null, 2);
}

/**
 * Generates a self-contained interactive HTML swimlane & state-diff trace explorer.
 */
export function renderTraceHtmlReport(trace: CounterexampleTrace): string {
  const actors = [...new Set(trace.steps.map((s) => s.actor))];
  const serialized = JSON.stringify(trace).replace(/</g, '\\u003c');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>interleave trace — ${escapeHtml(trace.name)}</title>
<style>
  :root { color-scheme: dark; --bg: #0b1020; --panel: #131a2e; --border: #253152; --text: #e6ecff; --muted: #93a1c8; --danger: #ff5d73; --warn: #ffb454; --ok: #4ce0b3; --accent: #7aa2f7; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); padding: 24px; }
  .wrap { max-width: 1120px; margin: 0 auto; display: grid; gap: 16px; }
  .card { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 16px; }
  .badge { display: inline-block; padding: 3px 9px; border-radius: 999px; font-size: 12px; font-weight: 600; background: rgba(255,93,115,0.16); color: var(--danger); border: 1px solid rgba(255,93,115,0.4); }
  .meta { color: var(--muted); font-size: 13px; margin-top: 8px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); }
  tr { cursor: pointer; }
  tr.active { background: rgba(122,162,247,0.16); }
  .preempt { color: var(--warn); font-weight: 700; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
  pre { margin: 0; background: #080c18; border: 1px solid var(--border); border-radius: 8px; padding: 12px; overflow: auto; font-size: 12px; line-height: 1.45; }
  button { background: var(--panel); color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 6px 12px; cursor: pointer; }
  button:hover { border-color: var(--accent); }
  .controls { display: flex; gap: 8px; align-items: center; margin-bottom: 10px; }
</style>
</head>
<body>
<div class="wrap">
  <div class="card">
    <span class="badge">VIOLATION: ${escapeHtml(trace.violated.name)}</span>
    <h1 style="margin:10px 0 4px;font-size:20px;">${escapeHtml(trace.name)}</h1>
    <div class="meta">
      ${escapeHtml(trace.violated.message)}<br/>
      Strategy: <b>${escapeHtml(trace.strategy)}</b> · Steps: <b>${trace.steps.length}</b> · Preemptions: <b>${trace.preemptions}</b> · Actors: <b>${escapeHtml(actors.join(', '))}</b>
    </div>
  </div>
  <div class="card">
    <div class="controls">
      <button id="prevBtn">← Prev</button>
      <button id="nextBtn">Next →</button>
      <span id="stepLabel" class="meta" style="margin:0;"></span>
    </div>
    <table>
      <thead><tr><th>#</th><th>Actor</th><th>Action / Yield</th><th>Preempt</th><th>Changed Keys</th></tr></thead>
      <tbody id="rows"></tbody>
    </table>
  </div>
  <div class="grid">
    <div class="card"><h3 style="margin-top:0;font-size:14px;">State Diff</h3><pre id="diffView"></pre></div>
    <div class="card"><h3 style="margin-top:0;font-size:14px;">State After Step</h3><pre id="stateView"></pre></div>
  </div>
</div>
<script>
const trace = ${serialized};
let idx = Math.max(0, trace.steps.length - 1);
const rowsEl = document.getElementById('rows');
const diffEl = document.getElementById('diffView');
const stateEl = document.getElementById('stateView');
const labelEl = document.getElementById('stepLabel');
function render() {
  rowsEl.innerHTML = '';
  trace.steps.forEach((s, i) => {
    const tr = document.createElement('tr');
    if (i === idx) tr.className = 'active';
    tr.innerHTML = '<td>' + s.stepIndex + '</td><td>' + s.actor + '</td><td>' + s.label + '</td><td class="' + (s.preempted ? 'preempt' : '') + '">' + (s.preempted ? 'YES' : 'no') + '</td><td>' + (s.diff.map(d => d.path).join(', ') || '—') + '</td>';
    tr.onclick = () => { idx = i; render(); };
    rowsEl.appendChild(tr);
  });
  const step = trace.steps[idx];
  if (step) {
    labelEl.textContent = 'Step ' + step.stepIndex + ' of ' + Math.max(0, trace.steps.length - 1);
    diffEl.textContent = JSON.stringify(step.diff, null, 2);
    stateEl.textContent = JSON.stringify(step.stateAfter, null, 2);
  }
}
document.getElementById('prevBtn').onclick = () => { if (idx > 0) { idx--; render(); } };
document.getElementById('nextBtn').onclick = () => { if (idx < trace.steps.length - 1) { idx++; render(); } };
document.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowLeft' && idx > 0) { idx--; render(); }
  if (e.key === 'ArrowRight' && idx < trace.steps.length - 1) { idx++; render(); }
});
render();
</script>
</body>
</html>
`;
}

export function writeOutputFile(filePath: string, content: string): string {
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, content, 'utf8');
  return resolved;
}
