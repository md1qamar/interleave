import type { StateDiffEntry, StateRecord } from './types.js';

/**
 * Produces a deterministic canonical JSON string for any state value so isomorphic
 * objects with different key insertion orders hash identically.
 */
export function canonicalizeValue(value: unknown): string {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'string') return JSON.stringify(value);
  if (t === 'number') {
    if (Number.isNaN(value)) return '"__NaN__"';
    if (!Number.isFinite(value)) return value === Infinity ? '"__Inf__"' : '"__-Inf__"';
    return Object.is(value, -0) ? '0' : String(value);
  }
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'undefined') return '"__undefined__"';
  if (t === 'bigint') return `"${String(value)}n"`;

  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeValue(item)).join(',')}]`;
  }
  if (value instanceof Set) {
    const items = [...value].map((item) => canonicalizeValue(item)).sort();
    return `Set[${items.join(',')}]`;
  }
  if (value instanceof Map) {
    const entries = [...value.entries()]
      .map(([k, v]) => `${canonicalizeValue(k)}:${canonicalizeValue(v)}`)
      .sort();
    return `Map{${entries.join(',')}}`;
  }
  if (t === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const parts: string[] = [];
    for (const key of keys) {
      const val = record[key];
      if (val === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${canonicalizeValue(val)}`);
    }
    return `{${parts.join(',')}}`;
  }
  return JSON.stringify(String(value));
}

/**
 * Creates a deep clone safe for plain JSON objects, arrays, Maps, Sets, and primitives.
 */
export function cloneState<T>(value: T): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => cloneState(item)) as unknown as T;
  }
  if (value instanceof Set) {
    return new Set([...value].map((item) => cloneState(item))) as unknown as T;
  }
  if (value instanceof Map) {
    return new Map(
      [...value.entries()].map(([k, v]) => [cloneState(k), cloneState(v)])
    ) as unknown as T;
  }
  if (value instanceof Date) {
    return new Date(value.getTime()) as unknown as T;
  }
  const copy: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    copy[key] = cloneState(val);
  }
  return copy as T;
}

/**
 * Converts a potentially rich JS state object (containing Maps/Sets/functions) into
 * a JSON-safe snapshot for traces and diffs.
 */
export function snapshotState(state: StateRecord): StateRecord {
  const toPlain = (val: unknown): unknown => {
    if (val === null || typeof val === 'boolean' || typeof val === 'number' || typeof val === 'string') {
      return val;
    }
    if (typeof val === 'bigint') return `${val}n`;
    if (val === undefined) return null;
    if (typeof val === 'function') return `[Function ${val.name || 'anonymous'}]`;
    if (Array.isArray(val)) return val.map((item) => toPlain(item));
    if (val instanceof Set) return [...val].map((item) => toPlain(item));
    if (val instanceof Map) {
      const obj: Record<string, unknown> = {};
      for (const [k, v] of val.entries()) {
        obj[String(k)] = toPlain(v);
      }
      return obj;
    }
    if (typeof val === 'object') {
      const obj: Record<string, unknown> = {};
      for (const key of Object.keys(val as Record<string, unknown>).sort()) {
        const inner = (val as Record<string, unknown>)[key];
        if (inner === undefined || typeof inner === 'function') continue;
        obj[key] = toPlain(inner);
      }
      return obj;
    }
    return String(val);
  };

  return toPlain(state) as StateRecord;
}

/**
 * Computes leaf-level diffs between two snapshots for human and HTML trace inspection.
 */
export function diffStates(before: StateRecord, after: StateRecord, prefix = ''): StateDiffEntry[] {
  const diffs: StateDiffEntry[] = [];
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);

  for (const key of [...keys].sort()) {
    const path = prefix ? `${prefix}.${key}` : key;
    const prevVal = before[key];
    const nextVal = after[key];

    if (canonicalizeValue(prevVal) === canonicalizeValue(nextVal)) {
      continue;
    }

    const bothPlainObjects =
      prevVal !== null &&
      nextVal !== null &&
      typeof prevVal === 'object' &&
      typeof nextVal === 'object' &&
      !Array.isArray(prevVal) &&
      !Array.isArray(nextVal);

    if (bothPlainObjects) {
      diffs.push(...diffStates(prevVal as StateRecord, nextVal as StateRecord, path));
    } else {
      diffs.push({
        path,
        before: prevVal === undefined ? null : cloneState(prevVal),
        after: nextVal === undefined ? null : cloneState(nextVal),
      });
    }
  }

  return diffs;
}
