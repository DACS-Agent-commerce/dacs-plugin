// One projection for every portal answer built from the client's saved state; it never throws on saved data.
import { escapeJson, SELLER_REPORT_MAX, verifiedReportTarget } from '../mcp/seller-content.mjs';
import { purchasedReportView } from '../../public/portal/purchased-report.mjs';

/** The longest saved string an answer repeats; a longer one is cut and marked. */
export const SAVED_STRING_LIMIT = 4096;
/** Maximum saved children visited per container, including omitted signing fields. */
export const SAVED_ENTRIES_LIMIT = 4096;
const TRUNCATED = '…[truncated]';
const MAX_DEPTH = 8;
const DROPPED = new Set(['signature', 'signedTransaction', 'signedBytes', 'privateKey', 'seed', 'mnemonic', 'capability', 'token', 'replay']);

function bounded(value, depth) {
  if (typeof value === 'string') return value.length > SAVED_STRING_LIMIT ? value.slice(0, SAVED_STRING_LIMIT) + TRUNCATED : value;
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return undefined;
  if (Array.isArray(value)) {
    const items = [];
    for (let i = 0; i < Math.min(value.length, SAVED_ENTRIES_LIMIT); i++) items.push(bounded(value[i], depth + 1));
    if (value.length > SAVED_ENTRIES_LIMIT) items.push(TRUNCATED);
    return items;
  }
  const keys = Reflect.ownKeys(value), entries = [];
  for (let i = 0; i < Math.min(keys.length, SAVED_ENTRIES_LIMIT); i++) {
    const name = keys[i];
    if (typeof name === 'string' && !DROPPED.has(name) && Object.getOwnPropertyDescriptor(value, name)?.enumerable) {
      entries.push([name, bounded(value[name], depth + 1)]);
    }
  }
  if (keys.length > SAVED_ENTRIES_LIMIT) entries.push([TRUNCATED, true]);
  return Object.fromEntries(entries);
}

/** Bound a complete saved field at depth zero. Mark overlong strings and wide containers. */
export const savedField = value => bounded(value, 0);

/**
 * Returns a new plain object holding only `members` of `value` (dotted paths name nested members), each bounded:
 * members named as signing or replay material are dropped at any depth, strings over SAVED_STRING_LIMIT are cut,
 * wide containers are marked and anything nested deeper than eight levels is left out. A missing member is left out.
 */
export function savedStateView(value, members) {
  const view = {};
  for (const path of members) {
    const names = path.split('.');
    let source = value;
    for (const name of names) source = source !== null && typeof source === 'object' && !DROPPED.has(name) ? source[name] : undefined;
    if (source === undefined) continue;
    let target = view;
    for (const name of names.slice(0, -1)) target = target[name] ??= {};
    target[names.at(-1)] = bounded(source, names.length);
  }
  return view;
}

/**
 * savedStateView of a purchase's evidence, with the delivered report whole: the page shows it only if it hashes to its
 * SHA-256. Of the members dropped elsewhere, that hash leaves out only a top-level `signature`, so only that one is dropped.
 * A report over SELLER_REPORT_MAX is left out; `reportOmitted` names why ('preview', 'too-long' or 'hash-mismatch').
 * A whole report whose bytes do not match is marked 'hash-mismatch' too, so that the page calls nothing delivered with it.
 */
export function savedEvidenceView(evidence, members) {
  const view = savedStateView(evidence, members), delivery = view.protocol?.delivery, saved = evidence?.protocol?.delivery?.report;
  if (!delivery || typeof delivery !== 'object' || Array.isArray(delivery)) return view;
  delete delivery.reportOmitted;
  if (saved === null || typeof saved !== 'object' || Array.isArray(saved)) return view;
  delete delivery.report;
  try {
    if (escapeJson(saved).length <= SELLER_REPORT_MAX) {
      delivery.report = { ...saved };
      delete delivery.report.signature;
      if (purchasedReportView(evidence.protocol).hashMismatch) delivery.reportOmitted = 'hash-mismatch';
    } else {
      const report = purchasedReportView(evidence.protocol);
      if (report.available) delivery.reportOmitted = verifiedReportTarget(evidence.protocol) ? 'preview' : 'too-long';
      else if (report.hashMismatch) delivery.reportOmitted = 'hash-mismatch';
    }
  } catch { /* A report that cannot be written as JSON is left out. */ }
  return view;
}
