import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { compileJsonModelSpec } from './model-checker.js';
import type { JsonModelSpec, ModelSpec, ScenarioSpec, StateRecord } from './types.js';

export type LoadedTarget =
  | { kind: 'model'; spec: ModelSpec<StateRecord> }
  | { kind: 'scenario'; spec: ScenarioSpec<StateRecord> };

function isModelSpec(obj: unknown): obj is ModelSpec<StateRecord> {
  return (
    obj !== null &&
    typeof obj === 'object' &&
    Array.isArray((obj as ModelSpec).actions) &&
    Array.isArray((obj as ModelSpec).invariants) &&
    'initial' in (obj as object)
  );
}

function isScenarioSpec(obj: unknown): obj is ScenarioSpec<StateRecord> {
  return (
    obj !== null &&
    typeof obj === 'object' &&
    typeof (obj as ScenarioSpec).setup === 'function' &&
    typeof (obj as ScenarioSpec).actors === 'function'
  );
}

async function importTypeScriptOrJsModule(filePath: string): Promise<Record<string, unknown>> {
  const resolved = path.resolve(filePath);
  const ext = path.extname(resolved).toLowerCase();
  if (ext !== '.ts' && ext !== '.tsx') {
    return (await import(pathToFileURL(resolved).href)) as Record<string, unknown>;
  }

  const source = fs.readFileSync(resolved, 'utf8');
  const transpiled = ts.transpileModule(source, {
    fileName: resolved,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      esModuleInterop: true,
    },
  });

  // Write adjacent temp file in os.tmpdir() with rewritten relative imports? If relative imports exist,
  // writing next to source with a hidden temp suffix preserves relative resolution and is cleaned up in finally.
  const tempFile = path.join(
    path.dirname(resolved),
    `.interleave-tmp-${process.pid}-${Date.now()}.mjs`
  );
  fs.writeFileSync(tempFile, transpiled.outputText, 'utf8');
  try {
    return (await import(pathToFileURL(tempFile).href)) as Record<string, unknown>;
  } finally {
    try {
      fs.unlinkSync(tempFile);
    } catch {
      // Ignore cleanup errors on locked handles.
    }
  }
}

/**
 * Loads a `.model.json` spec, or a `.ts`/`.mjs`/`.js` module exporting `model`, `scenario`, `createScenario()`, or `default`.
 */
export async function loadTarget(targetPath: string): Promise<LoadedTarget> {
  const resolved = path.resolve(targetPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Target file not found: ${resolved}`);
  }

  if (resolved.toLowerCase().endsWith('.json')) {
    const raw = JSON.parse(fs.readFileSync(resolved, 'utf8')) as JsonModelSpec;
    return { kind: 'model', spec: compileJsonModelSpec(raw) };
  }

  const mod = await importTypeScriptOrJsModule(resolved);
  const candidates = [
    mod.scenario,
    typeof mod.createScenario === 'function' ? (mod.createScenario as () => unknown)() : undefined,
    mod.model,
    typeof mod.createModel === 'function' ? (mod.createModel as () => unknown)() : undefined,
    mod.default,
  ];

  for (const candidate of candidates) {
    if (isScenarioSpec(candidate)) {
      return { kind: 'scenario', spec: candidate };
    }
    if (isModelSpec(candidate)) {
      return { kind: 'model', spec: candidate };
    }
  }

  throw new Error(
    `Module "${resolved}" must export a ScenarioSpec (scenario / createScenario / default) or ModelSpec (model / default).`
  );
}
