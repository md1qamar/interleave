import assert from 'node:assert/strict';
import test from 'node:test';
import { auditSourceText, formatAuditSarif } from '../src/index.js';

test('detects TOCTOU check-then-act and lost read-modify-write across await (INTLV001 & INTLV002)', () => {
  const buggyCode = `
    export async function issueRefund(store: any, id: string, amount: number) {
      const account = await store.get(id);
      if (account.refunded + amount <= account.paid) {
        await store.auditLog(id, amount);
        account.refunded = account.refunded + amount;
      }
    }

    export async function incrementCounter(db: any, key: string) {
      const cur = await db.read(key);
      await db.notify(key);
      db.set(key, cur + 1);
    }
  `;

  const findings = auditSourceText('refund.ts', buggyCode);
  const rules = new Set(findings.map((f) => f.ruleId));
  assert.ok(rules.has('INTLV001'), `Expected INTLV001, got ${[...rules].join(',')}`);
  assert.ok(rules.has('INTLV002'), `Expected INTLV002, got ${[...rules].join(',')}`);
});

test('does not false-positive when protected by transaction/lock helpers', () => {
  const safeCode = `
    export async function safeRefund(db: any, id: string, amount: number) {
      return await db.transaction(async (tx: any) => {
        const account = await tx.get(id);
        if (account.refunded + amount <= account.paid) {
          await tx.auditLog(id, amount);
          account.refunded = account.refunded + amount;
        }
      });
    }
  `;
  const findings = auditSourceText('safe-refund.ts', safeCode);
  assert.equal(findings.filter((f) => f.ruleId === 'INTLV001' || f.ruleId === 'INTLV002').length, 0);
});

test('detects unawaited mutations (INTLV003), missing finally release (INTLV004), silent empty-success (INTLV005), and Promise.all outer mutation (INTLV006)', () => {
  const code = `
    async function persistAudit(entry: string) {
      return entry;
    }

    export async function runPipeline(lock: any, items: string[]) {
      await lock.acquire();
      const scored: string[] = [];
      await Promise.all(
        items.map(async (item) => {
          const score = await Promise.resolve(item.length);
          if (score > 0) scored.push(item);
        })
      );
      persistAudit('done');
      lock.release();

      try {
        if (items.length === 0) return { status: 'error' };
      } catch (err) {
        console.warn(err);
      }
      return { status: 'success', submitted: scored };
    }
  `;

  const findings = auditSourceText('pipeline.ts', code);
  const rules = new Set(findings.map((f) => f.ruleId));
  assert.ok(rules.has('INTLV003'), 'Expected INTLV003 for unawaited persistAudit');
  assert.ok(rules.has('INTLV004'), 'Expected INTLV004 for lock.release outside finally');
  assert.ok(rules.has('INTLV005'), 'Expected INTLV005 for swallowed catch returning status=success');
  assert.ok(rules.has('INTLV006'), 'Expected INTLV006 for Promise.all mutating outer scored array');

  const sarifJson = formatAuditSarif({
    target: process.cwd(),
    scannedAt: new Date().toISOString(),
    summary: {
      filesScanned: 1,
      totalFindings: findings.length,
      errors: findings.filter((f) => f.severity === 'error').length,
      warnings: findings.filter((f) => f.severity === 'warning').length,
      info: 0,
    },
    findings,
  });
  const parsed = JSON.parse(sarifJson) as { version: string; runs: Array<{ results: unknown[] }> };
  assert.equal(parsed.version, '2.1.0');
  assert.equal(parsed.runs[0]?.results.length, findings.length);
});
