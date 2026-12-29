import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import type { AuditFinding, AuditReport, AuditSeverity } from './types.js';

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'dist-test',
  'build',
  'coverage',
  '.next',
  '.turbo',
  '.interleave',
]);

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.jsx']);

const MUTATING_METHOD_NAMES = new Set([
  'set',
  'add',
  'delete',
  'remove',
  'push',
  'pop',
  'splice',
  'shift',
  'unshift',
  'update',
  'save',
  'persist',
  'write',
  'commit',
  'refund',
  'debit',
  'credit',
  'transfer',
  'release',
  'unlock',
  'decrement',
  'increment',
]);

const FIRE_AND_FORGET_NAMES = new Set([
  'save',
  'commit',
  'persist',
  'refund',
  'transfer',
  'release',
  'unlock',
  'write',
  'update',
  'flush',
  'rollback',
  'submit',
  'publish',
  'record',
]);

const LOCK_ACQUIRE_NAMES = new Set([
  'acquire',
  'lock',
  'acquireLock',
  'beginTransaction',
  'startTransaction',
  'checkout',
]);

const LOCK_RELEASE_NAMES = new Set([
  'release',
  'unlock',
  'releaseLock',
  'endTransaction',
  'commit',
  'rollback',
]);

function walkSourceFiles(targetPath: string, ignoreSubstrings: string[]): string[] {
  const resolved = path.resolve(targetPath);
  if (!fs.existsSync(resolved)) return [];
  const stat = fs.statSync(resolved);
  if (stat.isFile()) return [resolved];

  const files: string[] = [];
  const walk = (dir: string): void => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const normalized = full.replace(/\\/g, '/');
      if (ignoreSubstrings.some((ig) => ig && normalized.includes(ig))) continue;
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (SOURCE_EXTENSIONS.has(ext) && !entry.name.endsWith('.d.ts')) {
          files.push(full);
        }
      }
    }
  };
  walk(resolved);
  return files.sort();
}

function getScriptKind(filePath: string): ts.ScriptKind {
  switch (path.extname(filePath).toLowerCase()) {
    case '.tsx':
      return ts.ScriptKind.TSX;
    case '.jsx':
      return ts.ScriptKind.JSX;
    case '.js':
    case '.mjs':
    case '.cjs':
      return ts.ScriptKind.JS;
    default:
      return ts.ScriptKind.TS;
  }
}

function makeFinding(
  sf: ts.SourceFile,
  node: ts.Node,
  ruleId: string,
  severity: AuditSeverity,
  title: string,
  message: string,
  remediation: string
): AuditFinding {
  const start = sf.getLineAndCharacterOfPosition(node.getStart(sf));
  const end = sf.getLineAndCharacterOfPosition(node.getEnd());
  const text = sf.text.split(/\r?\n/)[start.line] ?? '';
  return {
    ruleId,
    severity,
    title,
    message,
    remediation,
    file: sf.fileName,
    line: start.line + 1,
    column: start.character + 1,
    endLine: end.line + 1,
    endColumn: end.character + 1,
    snippet: text.trim().slice(0, 140),
  };
}

function isExecutableFunctionLike(node: ts.Node): node is ts.FunctionLikeDeclaration {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node)
  );
}

function isAsyncFunctionLike(node: ts.Node): node is ts.FunctionLikeDeclaration {
  if (!isExecutableFunctionLike(node)) return false;
  return Boolean(ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Async);
}

function containsAwait(node: ts.Node): boolean {
  let found = false;
  const visit = (cur: ts.Node): void => {
    if (found) return;
    if (cur !== node && ts.isFunctionLike(cur)) return;
    if (ts.isAwaitExpression(cur)) {
      found = true;
      return;
    }
    ts.forEachChild(cur, visit);
  };
  visit(node);
  return found;
}

function collectIdentifiers(node: ts.Node, out = new Set<string>()): Set<string> {
  const visit = (cur: ts.Node): void => {
    if (ts.isIdentifier(cur)) {
      out.add(cur.text);
    }
    ts.forEachChild(cur, visit);
  };
  visit(node);
  return out;
}

function collectRootIdentifiers(node: ts.Node): Set<string> {
  const roots = new Set<string>();
  const visit = (cur: ts.Node): void => {
    if (ts.isPropertyAccessExpression(cur)) {
      let base: ts.Expression = cur.expression;
      while (ts.isPropertyAccessExpression(base)) base = base.expression;
      if (ts.isIdentifier(base)) roots.add(base.text);
      else if (base.kind === ts.SyntaxKind.ThisKeyword) roots.add('this');
      return;
    }
    if (ts.isIdentifier(cur)) {
      roots.add(cur.text);
      return;
    }
    ts.forEachChild(cur, visit);
  };
  visit(node);
  return roots;
}

function extractWriteTargetName(expr: ts.Expression): string | null {
  if (ts.isBinaryExpression(expr)) {
    const op = expr.operatorToken.kind;
    const isAssign =
      op === ts.SyntaxKind.EqualsToken ||
      op === ts.SyntaxKind.PlusEqualsToken ||
      op === ts.SyntaxKind.MinusEqualsToken;
    if (isAssign) {
      const roots = collectRootIdentifiers(expr.left);
      return [...roots][0] ?? null;
    }
  }
  if (ts.isPrefixUnaryExpression(expr) || ts.isPostfixUnaryExpression(expr)) {
    const op = expr.operator;
    if (op === ts.SyntaxKind.PlusPlusToken || op === ts.SyntaxKind.MinusMinusToken) {
      const roots = collectRootIdentifiers(expr.operand);
      return [...roots][0] ?? null;
    }
  }
  if (ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression)) {
    const method = expr.expression.name.text;
    if (MUTATING_METHOD_NAMES.has(method)) {
      const roots = collectRootIdentifiers(expr.expression.expression);
      return [...roots][0] ?? null;
    }
  }
  return null;
}

function getCalledName(call: ts.CallExpression): string | null {
  if (ts.isIdentifier(call.expression)) return call.expression.text;
  if (ts.isPropertyAccessExpression(call.expression)) return call.expression.name.text;
  return null;
}

function hasAtomicProtection(fnNode: ts.FunctionLikeDeclaration, bodyText: string): boolean {
  if (/\b(withLock|transaction|serializable|SELECT\s+.*FOR\s+UPDATE|compareAndSwap|CAS|mutex)\b/i.test(bodyText)) {
    return true;
  }
  if (fnNode.parent && ts.isCallExpression(fnNode.parent)) {
    const callerText = fnNode.parent.expression.getText();
    if (/\b(withLock|transaction|runExclusive|synchronize|mutex)\b/i.test(callerText)) {
      return true;
    }
  }
  return false;
}

function analyzeAsyncBody(
  sf: ts.SourceFile,
  fnNode: ts.FunctionLikeDeclaration,
  localAsyncNames: Set<string>,
  findings: AuditFinding[]
): void {
  if (!fnNode.body || !ts.isBlock(fnNode.body)) return;
  const statements = fnNode.body.statements;
  const fnText = fnNode.body.getText(sf);
  const bodyEnd = fnNode.body.getEnd();

  // Track variable bindings initialized before an await, along with their dependency roots.
  const preAwaitReads = new Map<string, { pos: number; roots: Set<string>; hasAwaitInit: boolean }>();
  let latestAwaitPos = -1;

  interface GuardRecord {
    pos: number;
    endPos: number;
    roots: Set<string>;
    node: ts.Node;
  }
  const guards: GuardRecord[] = [];

  const blockHasEarlyExit = (block: ts.Statement): boolean => {
    let exits = false;
    const scan = (n: ts.Node): void => {
      if (exits || ts.isFunctionLike(n)) return;
      if (ts.isReturnStatement(n) || ts.isThrowStatement(n)) {
        exits = true;
        return;
      }
      ts.forEachChild(n, scan);
    };
    scan(block);
    return exits;
  };

  const scanStatementSequence = (stmts: readonly ts.Statement[]): void => {
    for (const stmt of stmts) {
      const stmtPos = stmt.getStart(sf);

      // INTLV001/002: Track bindings before awaits
      if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.initializer) {
            const initAwait = containsAwait(decl.initializer);
            const roots = collectRootIdentifiers(decl.initializer);
            roots.add(decl.name.text);
            preAwaitReads.set(decl.name.text, {
              pos: stmtPos,
              roots,
              hasAwaitInit: initAwait,
            });
            if (initAwait) {
              latestAwaitPos = Math.max(latestAwaitPos, stmtPos);
            }
          }
        }
      }

      if (ts.isIfStatement(stmt)) {
        const condIds = collectIdentifiers(stmt.expression);
        const condRoots = collectRootIdentifiers(stmt.expression);
        const allCond = new Set([...condIds, ...condRoots]);
        for (const id of condIds) {
          const rec = preAwaitReads.get(id);
          if (rec) {
            for (const r of rec.roots) allCond.add(r);
          }
        }
        guards.push({
          pos: stmtPos,
          endPos: blockHasEarlyExit(stmt.thenStatement) ? bodyEnd : stmt.getEnd(),
          roots: allCond,
          node: stmt.expression,
        });
        if (containsAwait(stmt.expression)) {
          latestAwaitPos = Math.max(latestAwaitPos, stmtPos);
        }
        if (ts.isBlock(stmt.thenStatement)) {
          scanStatementSequence(stmt.thenStatement.statements);
        }
        if (stmt.elseStatement && ts.isBlock(stmt.elseStatement)) {
          scanStatementSequence(stmt.elseStatement.statements);
        }
      }

      // Track writes before advancing latestAwaitPos for an await inside this very statement.
      if (ts.isExpressionStatement(stmt)) {
        const writeTarget = extractWriteTargetName(stmt.expression);
        if (writeTarget && !hasAtomicProtection(fnNode, fnText)) {
          const matchedGuard = guards.find(
            (g) =>
              g.pos < stmtPos &&
              stmtPos <= g.endPos &&
              (g.roots.has(writeTarget) || [...g.roots].some((r) => preAwaitReads.get(r)?.roots.has(writeTarget))) &&
              latestAwaitPos > g.pos &&
              latestAwaitPos < stmtPos
          );
          if (matchedGuard) {
            findings.push(
              makeFinding(
                sf,
                stmt,
                'INTLV001',
                'error',
                'TOCTOU check-then-act across await boundary',
                `Condition checked "${[...matchedGuard.roots].slice(0, 3).join(', ')}" before an await, then mutated "${writeTarget}" after yielding.`,
                'Re-check the guard inside an atomic transaction, compare-and-swap (CAS), or serialized critical section before mutating state.'
              )
            );
          } else if (latestAwaitPos > -1) {
            // Check for Read-Modify-Write across await (INTLV002)
            const rhsIds = ts.isBinaryExpression(stmt.expression)
              ? collectIdentifiers(stmt.expression.right)
              : ts.isCallExpression(stmt.expression)
              ? collectIdentifiers(stmt.expression)
              : new Set<string>();

            const staleBinding = [...rhsIds].find((id) => {
              const rec = preAwaitReads.get(id);
              return rec && rec.pos < latestAwaitPos && (rec.roots.has(writeTarget) || id === writeTarget);
            });

            if (staleBinding) {
              findings.push(
                makeFinding(
                  sf,
                  stmt,
                  'INTLV002',
                  'error',
                  'Lost-update read-modify-write across await',
                  `Binding "${staleBinding}" was read before an await and used to overwrite "${writeTarget}" after resuming.`,
                  'Use an atomic increment/decrement, conditional UPDATE with version check, or read-and-write inside a single lock/transaction.'
                )
              );
            }
          }
        }
      }

      if (containsAwait(stmt)) {
        latestAwaitPos = Math.max(latestAwaitPos, stmtPos);
      }
    }
  };

  scanStatementSequence(statements);

  // INTLV003: Unawaited async mutation calls inside async function
  const visitForUnawaited = (cur: ts.Node): void => {
    if (cur !== fnNode && ts.isFunctionLike(cur)) return;
    if (ts.isExpressionStatement(cur) && ts.isCallExpression(cur.expression)) {
      const callName = getCalledName(cur.expression);
      const receiverText = ts.isPropertyAccessExpression(cur.expression.expression)
        ? cur.expression.expression.expression.getText(sf)
        : '';
      const isSyncStreamOrBuiltIn = /^(process\.(stdout|stderr)|console|fs)$/.test(receiverText);
      if (
        callName &&
        !isSyncStreamOrBuiltIn &&
        (localAsyncNames.has(callName) || FIRE_AND_FORGET_NAMES.has(callName))
      ) {
        findings.push(
          makeFinding(
            sf,
            cur,
            'INTLV003',
            'warning',
            'Potentially unawaited async state mutation',
            `Call to "${callName}()" inside an async function is not awaited or returned.`,
            'Await the returned Promise (or explicitly void/track it) so failures and ordering races are not silently dropped.'
          )
        );
      }
    }
    ts.forEachChild(cur, visitForUnawaited);
  };
  visitForUnawaited(fnNode.body);

  // INTLV004: Lock/transaction acquire without try...finally release
  let acquireNode: ts.CallExpression | null = null;
  let releaseNode: ts.CallExpression | null = null;
  let releaseInsideFinally = false;

  const visitLocks = (cur: ts.Node, inFinally: boolean): void => {
    if (cur !== fnNode && ts.isFunctionLike(cur)) return;
    if (ts.isTryStatement(cur)) {
      if (cur.tryBlock) visitLocks(cur.tryBlock, inFinally);
      if (cur.catchClause) visitLocks(cur.catchClause, inFinally);
      if (cur.finallyBlock) visitLocks(cur.finallyBlock, true);
      return;
    }
    if (ts.isCallExpression(cur)) {
      const name = getCalledName(cur);
      if (name && LOCK_ACQUIRE_NAMES.has(name) && !acquireNode) {
        acquireNode = cur;
      } else if (name && LOCK_RELEASE_NAMES.has(name)) {
        releaseNode = cur;
        if (inFinally) releaseInsideFinally = true;
      }
    }
    ts.forEachChild(cur, (child) => visitLocks(child, inFinally));
  };
  visitLocks(fnNode.body, false);

  if (acquireNode && releaseNode && !releaseInsideFinally) {
    findings.push(
      makeFinding(
        sf,
        acquireNode,
        'INTLV004',
        'error',
        'Lock or transaction release missing from finally block',
        `Acquired resource with "${getCalledName(acquireNode)}()" and released via "${getCalledName(releaseNode)}()" outside try...finally.`,
        'Wrap the critical section in try { ... } finally { release(); } so errors or early returns cannot deadlock concurrent waiters.'
      )
    );
  }
}

function checkSilentEmptySuccess(sf: ts.SourceFile, fnNode: ts.FunctionLikeDeclaration, findings: AuditFinding[]): void {
  if (!fnNode.body || !ts.isBlock(fnNode.body)) return;

  let swallowingCatchPos = -1;
  let hasEmptyGuardAfterCatch = false;

  const findCatch = (cur: ts.Node): void => {
    if (cur !== fnNode && ts.isFunctionLike(cur)) return;
    if (ts.isCatchClause(cur)) {
      const catchText = cur.block.getText(sf);
      const rethrowsOrFails = /\bthrow\b|status\s*:\s*['"](?:error|failed)['"]|ok\s*:\s*false|success\s*:\s*false/.test(
        catchText
      );
      if (!rethrowsOrFails) {
        swallowingCatchPos = Math.max(swallowingCatchPos, cur.getEnd());
      }
    }
    ts.forEachChild(cur, findCatch);
  };
  findCatch(fnNode.body);

  if (swallowingCatchPos === -1) return;

  const findPostCatchGuards = (cur: ts.Node): void => {
    if (cur !== fnNode && ts.isFunctionLike(cur)) return;
    if (ts.isIfStatement(cur) && cur.getStart(sf) >= swallowingCatchPos) {
      const condText = cur.expression.getText(sf);
      if (/\.length\s*(?:===|==|<=|<)\s*[01]\b|\berrors?\.length\s*>\s*0\b|\bfailed\s*>\s*0\b/.test(condText)) {
        hasEmptyGuardAfterCatch = true;
      }
    }
    ts.forEachChild(cur, findPostCatchGuards);
  };
  findPostCatchGuards(fnNode.body);

  const checkReturns = (cur: ts.Node): void => {
    if (cur !== fnNode && ts.isFunctionLike(cur)) return;
    if (ts.isReturnStatement(cur) && cur.expression && ts.isObjectLiteralExpression(cur.expression)) {
      const retText = cur.expression.getText(sf);
      const claimsSuccess = /\b(ok\s*:\s*true|success\s*:\s*true|status\s*:\s*['"](?:ok|success|completed)['"])/.test(
        retText
      );
      if (claimsSuccess && !hasEmptyGuardAfterCatch) {
        findings.push(
          makeFinding(
            sf,
            cur,
            'INTLV005',
            'warning',
            'Silent empty-success postcondition hazard',
            'Function has a catch block that swallows errors and returns a success payload without checking output completeness or error counts.',
            'Enforce a postcondition guard (e.g., verify processed items > 0 or propagate error counts) before returning status: "success".'
          )
        );
      }
    }
    ts.forEachChild(cur, checkReturns);
  };
  checkReturns(fnNode.body);
}

function checkPromiseAllSharedMutation(sf: ts.SourceFile, fnNode: ts.FunctionLikeDeclaration, findings: AuditFinding[]): void {
  if (!fnNode.body) return;
  const visit = (cur: ts.Node): void => {
    if (cur !== fnNode && ts.isFunctionLike(cur)) return;
    if (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
      const baseName = ts.isIdentifier(cur.expression.expression) ? cur.expression.expression.text : '';
      const methodName = cur.expression.name.text;
      if (baseName === 'Promise' && (methodName === 'all' || methodName === 'allSettled')) {
        const arg0 = cur.arguments[0];
        if (arg0) {
          // Check if any inner callback mutates a non-local identifier across an await.
          const findInnerCallback = (n: ts.Node): void => {
            if (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) {
              if (!containsAwait(n)) return;
              const localParams = new Set(
                n.parameters.map((p) => (ts.isIdentifier(p.name) ? p.name.text : '')).filter(Boolean)
              );
              const localDecls = new Set<string>();
              const collectLocals = (inner: ts.Node): void => {
                if (ts.isVariableDeclaration(inner) && ts.isIdentifier(inner.name)) {
                  localDecls.add(inner.name.text);
                }
                ts.forEachChild(inner, collectLocals);
              };
              collectLocals(n.body);

              let mutatedOuter: string | null = null;
              const scanWrites = (inner: ts.Node): void => {
                if (mutatedOuter) return;
                if (ts.isExpressionStatement(inner)) {
                  const target = extractWriteTargetName(inner.expression);
                  if (target && !localParams.has(target) && !localDecls.has(target)) {
                    mutatedOuter = target;
                  }
                }
                ts.forEachChild(inner, scanWrites);
              };
              scanWrites(n.body);

              if (mutatedOuter) {
                findings.push(
                  makeFinding(
                    sf,
                    cur,
                    'INTLV006',
                    'warning',
                    'Promise.all callback mutates shared outer binding',
                    `Concurrent Promise.${methodName} callback awaits and mutates outer binding "${mutatedOuter}", risking order-dependent or lost updates.`,
                    'Have each concurrent task return its own pure result and merge/reduce results deterministically after Promise.all resolves.'
                  )
                );
              }
              return;
            }
            ts.forEachChild(n, findInnerCallback);
          };
          findInnerCallback(arg0);
        }
      }
    }
    ts.forEachChild(cur, visit);
  };
  visit(fnNode.body);
}

/**
 * Audits a single TypeScript or JavaScript source string for concurrency and postcondition defects.
 */
export function auditSourceText(fileName: string, content: string): AuditFinding[] {
  const sf = ts.createSourceFile(fileName, content, ts.ScriptTarget.Latest, true, getScriptKind(fileName));
  const findings: AuditFinding[] = [];

  // Collect locally declared async function names so unawaited internal calls can be flagged accurately.
  const localAsyncNames = new Set<string>();
  const collectAsyncNames = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name && isAsyncFunctionLike(node)) {
      localAsyncNames.add(node.name.text);
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      if (isAsyncFunctionLike(node.initializer)) {
        localAsyncNames.add(node.name.text);
      }
    }
    ts.forEachChild(node, collectAsyncNames);
  };
  collectAsyncNames(sf);

  const visit = (node: ts.Node): void => {
    if (isExecutableFunctionLike(node)) {
      if (isAsyncFunctionLike(node)) {
        analyzeAsyncBody(sf, node, localAsyncNames, findings);
        checkPromiseAllSharedMutation(sf, node, findings);
      }
      checkSilentEmptySuccess(sf, node, findings);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  return findings;
}

/**
 * Runs the static AST concurrency and postcondition auditor across a file or directory.
 */
export function auditProject(
  targetPath: string,
  options: { ignore?: string[] } = {}
): AuditReport {
  const files = walkSourceFiles(targetPath, options.ignore ?? []);
  const findings: AuditFinding[] = [];

  for (const filePath of files) {
    const content = fs.readFileSync(filePath, 'utf8');
    findings.push(...auditSourceText(filePath, content));
  }

  let errors = 0;
  let warnings = 0;
  let info = 0;
  for (const f of findings) {
    if (f.severity === 'error') errors++;
    else if (f.severity === 'warning') warnings++;
    else info++;
  }

  return {
    target: path.resolve(targetPath),
    scannedAt: new Date().toISOString(),
    summary: {
      filesScanned: files.length,
      totalFindings: findings.length,
      errors,
      warnings,
      info,
    },
    findings,
  };
}
