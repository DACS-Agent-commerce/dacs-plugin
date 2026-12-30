/**
 * Canonical JSON serialization (RFC 8785 JCS) with the CF-1 pre-pass for generic receipts,
 * approval digests, mandate hashes, and chain transaction data comparison:
 *   - every string value is NFC-normalized (member names are left as received);
 *   - unpaired UTF-16 surrogates are rejected (no reproducible UTF-8 form);
 *   - JSON numbers outside the IEEE-754 safe-integer range are rejected.
 */
import canonicalizeMod from 'canonicalize';
import { sha256 } from '@noble/hashes/sha256';

// canonicalize is CJS (module.exports = fn); normalize the default-import shape across loaders
const canonicalizeLibrary = ((canonicalizeMod as unknown as { default?: unknown }).default ?? canonicalizeMod) as (v: unknown) => string | undefined;

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const OMIT = Symbol('omit');

function noSurrogate(s: string): string {
  if (LONE_SURROGATE.test(s)) throw new Error('JCS: unpaired UTF-16 surrogate has no canonical form');
  return s;
}

function prepare(v: unknown): unknown {
  if (v === undefined || typeof v === 'function' || typeof v === 'symbol') return OMIT;
  if (typeof v === 'bigint') throw new Error('JCS: bigint is not JSON; carry large quantities as decimal strings (CORE §B.2)');
  if (typeof v === 'string') return noSurrogate(v.normalize('NFC'));
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || Math.abs(v) > Number.MAX_SAFE_INTEGER) {
      throw new Error(`JCS: number ${v} outside the safe-integer range (CORE §B.2)`);
    }
    return v;
  }
  if (Array.isArray(v)) {
    return Array.from(v, (x) => {
      const p = prepare(x);
      return p === OMIT ? null : p;
    });
  }
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = Object.create(null);
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      noSurrogate(k);
      const p = prepare(x);
      if (p !== OMIT) out[k] = p;
    }
    return out;
  }
  return v; // null, boolean
}

// thin-plugin-waiver primitive:canonical-json -- serializes generic receipts, approval digests, mandate hashes and chain comparison data
export function canonicalBytes(value: unknown): Uint8Array {
  const p = prepare(value);
  const s = canonicalizeLibrary(p === OMIT ? undefined : p);
  if (s === undefined) throw new Error('JCS: value is not JSON-encodable');
  return new TextEncoder().encode(s);
}

export function sha256Hex(bytes: Uint8Array): string {
  return Buffer.from(sha256(bytes)).toString('hex');
}
