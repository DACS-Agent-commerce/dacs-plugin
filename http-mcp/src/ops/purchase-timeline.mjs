import { displayText } from '../util/display-text.mjs';
import { OPERATOR_ENTRIES_MAX, OPERATOR_LINES_MAX, OPERATOR_UNITS_MAX, operatorLine as line } from './output-text.mjs';
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

export const MAX_TIMELINE_LOG_BYTES = 4 * 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;
const MAX_CUT_IDS = 1024;
const OLDER_OMITTED_LINE = 'older purchase lines were not read';
const CUT_OFF_LABEL = '(cut off: earlier lines omitted)';
const DAMAGED_PURCHASE_RE = /"event"\s*:\s*"purchase_/;
const DAMAGED = Symbol('damaged');

const valid = (event) => Number.isSafeInteger(event?.timestampMs) && typeof event.purchaseId === 'string';

function parsePurchaseLine(line) {
  const at = line.indexOf('{');
  if (at < 0) return DAMAGED_PURCHASE_RE.test(line) ? DAMAGED : null;
  let entry;
  try { entry = JSON.parse(line.slice(at)); } catch { return DAMAGED_PURCHASE_RE.test(line) ? DAMAGED : null; /* mixed server logs */ }
  if (entry?.event === 'purchase_step') return valid(entry) ? entry : DAMAGED;
  if (entry?.event === 'purchase_timeline') return (typeof entry.purchaseId === 'string' && Array.isArray(entry.steps)) ? entry : DAMAGED;
  return null;
}

// Reads one opened file descriptor in bounded chunks, keeping only the newest
// purchase lines that fit within maxBytes so non-purchase traffic never hides purchases.
export function readLogTail(path, { maxBytes = MAX_TIMELINE_LOG_BYTES } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError('maxBytes must be a positive safe integer');
  const isStdin = path === '/dev/stdin';
  const fd = isStdin ? 0 : openSync(path, 'r');
  try {
    const before = fstatSync(fd), isFile = before.isFile(), isPipe = before.isFIFO() || (isStdin && before.isSocket());
    if (!isFile && !isPipe) throw new Error('log path is not a regular file');
    if (isFile && before.size === 0) return { text: '', truncated: false };
    const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, maxBytes));
    let kept = [], keptHead = 0;
    const keptCounts = new Map(), cutPurchases = new Set(), recentEvicted = new Set();
    let carry = Buffer.alloc(0), skipLong = false, keptBytes = 0, olderOmitted = false, tooLongLines = 0, damagedPurchaseLines = 0, pos = 0;
    const markCut = (id) => {
      olderOmitted = true;
      const left = keptCounts.get(id) - 1;
      if (left > 0) {
        keptCounts.set(id, left);
        cutPurchases.add(id);
      } else {
        keptCounts.delete(id);
        cutPurchases.delete(id);
        recentEvicted.delete(id);
        if (recentEvicted.size >= MAX_CUT_IDS) recentEvicted.delete(recentEvicted.values().next().value);
        recentEvicted.add(id);
      }
    };
    const handleLine = (buf) => {
      const line = buf.toString('utf8');
      const entry = parsePurchaseLine(line);
      if (!entry) return;
      if (entry === DAMAGED) { damagedPurchaseLines += 1; return; }
      while (kept.length > keptHead && keptBytes + 1 + buf.length > maxBytes) {
        const old = kept[keptHead];
        kept[keptHead] = undefined;
        keptHead += 1;
        keptBytes = kept.length > keptHead ? keptBytes - old.bytes - 1 : 0;
        markCut(old.id);
      }
      if (keptHead >= 1024 && keptHead * 2 >= kept.length) {
        kept = kept.slice(keptHead);
        keptHead = 0;
      }
      keptBytes += (kept.length > keptHead ? 1 : 0) + buf.length;
      kept.push({ id: entry.purchaseId, line, bytes: buf.length });
      keptCounts.set(entry.purchaseId, (keptCounts.get(entry.purchaseId) ?? 0) + 1);
      if (recentEvicted.delete(entry.purchaseId)) cutPurchases.add(entry.purchaseId);
    };
    const pushPart = (part, ended) => {
      if (skipLong) { if (ended) skipLong = false; return; }
      if (carry.length + part.length > maxBytes) {
        carry = Buffer.alloc(0);
        skipLong = !ended;
        tooLongLines += 1;
        return;
      }
      if (ended) { handleLine(carry.length ? Buffer.concat([carry, part]) : part); carry = Buffer.alloc(0); }
      else if (part.length) carry = carry.length ? Buffer.concat([carry, part]) : Buffer.from(part);
    };
    while (isPipe || pos < before.size) {
      const read = readSync(fd, chunk, 0, isPipe ? chunk.length : Math.min(chunk.length, before.size - pos), isPipe ? null : pos);
      if (read === 0) break;
      if (isFile) pos += read;
      let start = 0;
      while (start < read) {
        const nl = chunk.indexOf(0x0a, start);
        if (nl === -1 || nl >= read) { pushPart(chunk.subarray(start, read), false); break; }
        pushPart(chunk.subarray(start, nl), true);
        start = nl + 1;
      }
    }
    if (isFile) {
      const after = fstatSync(fd);
      if (after.size < before.size || pos < before.size) throw new Error('log file changed while reading');
    }
    if (!skipLong && carry.length) handleLine(carry);
    const truncated = olderOmitted || tooLongLines > 0 || damagedPurchaseLines > 0;
    const lines = [];
    for (let i = keptHead; i < kept.length; i += 1) lines.push(kept[i].line);
    const result = { text: lines.join('\n'), truncated };
    if (olderOmitted) result.olderOmitted = true;
    if (tooLongLines > 0) result.tooLongLines = tooLongLines;
    if (damagedPurchaseLines > 0) result.damagedPurchaseLines = damagedPurchaseLines;
    if (olderOmitted && cutPurchases.size) Object.defineProperty(result, 'cutPurchases', { value: cutPurchases });
    return result;
  } finally {
    if (!isStdin) closeSync(fd);
  }
}

// Reads a server log at info or debug level. At info the server writes one
// `purchase_timeline` line per purchase stage carrying that stage's steps; at
// debug it also writes every step as its own `purchase_step` line. For each
// purchase the per-step lines are used when the log is complete or covers the
// full span; when a log is truncated and the summary holds steps that the
// per-step lines do not, the summary is paired with any newer per-step lines
// so nothing is shown twice and the newest read step is always kept.
const stepKey = (event) => JSON.stringify([
  event.step ?? '',
  event.phase ?? '',
  event.action ?? '',
  event.stage ?? '',
  event.hash ?? '',
  event.artifactKind ?? '',
]);

export function purchaseTimeline(log, { truncated = false, cutPurchases } = {}) {
  const steps=new Map(),summaries=new Map(),order=new Set();
  const add=(map,event)=>{const rows=map.get(event.purchaseId) ?? [];rows.push(event);map.set(event.purchaseId,rows);};
  for(const line of log.split('\n')) {
    const entry = parsePurchaseLine(line);
    if (!entry || entry === DAMAGED) continue;
    order.delete(entry.purchaseId);
    order.add(entry.purchaseId);
    if(entry.event==='purchase_step')add(steps,entry);
    else {
      for(const step of entry.steps){const event={...step,event:'purchase_step',purchaseId:entry.purchaseId,jobId:entry.jobId ?? null};if(valid(event))add(summaries,event);}
    }
  }
  const purchases=new Map();
  if (truncated) Object.defineProperty(purchases, 'truncated', { value: true });
  for(const id of order) {
    const rows=[], stepRows=steps.get(id), summaryRows=summaries.get(id);
    if (!stepRows && !summaryRows) continue;
    let chosen;
    if (truncated && summaryRows && !stepRows) {
      chosen = summaryRows;
    } else if (truncated && summaryRows && stepRows) {
      let summaryFirstAt = Infinity, summaryLastAt = -Infinity;
      for (const event of summaryRows) {
        if (event.timestampMs < summaryFirstAt) summaryFirstAt = event.timestampMs;
        const end = event.lastTimestampMs ?? event.timestampMs;
        if (end > summaryLastAt) summaryLastAt = end;
      }
      let stepFirstAt = Infinity, stepLastAt = -Infinity;
      for (const event of stepRows) {
        if (event.timestampMs < stepFirstAt) stepFirstAt = event.timestampMs;
        const end = event.lastTimestampMs ?? event.timestampMs;
        if (end > stepLastAt) stepLastAt = end;
      }
      if (summaryRows.length > stepRows.length || summaryFirstAt < stepFirstAt || summaryLastAt > stepLastAt) {
        const atSummaryLast = new Set(summaryRows.filter((event) => (event.lastTimestampMs ?? event.timestampMs) === summaryLastAt).map(stepKey));
        const newerSteps = stepRows.filter((event) => event.timestampMs > summaryLastAt || (event.timestampMs === summaryLastAt && !atSummaryLast.has(stepKey(event))));
        chosen = [...summaryRows, ...newerSteps];
      } else {
        chosen = stepRows;
      }
    } else {
      chosen = stepRows ?? summaryRows;
    }
    for(const event of [...chosen].sort((a,b)=>a.timestampMs-b.timestampMs)) {
      const previous=rows.at(-1),previousAt=previous?(previous.lastTimestampMs ?? previous.timestampMs):0;
      rows.push({...event,gapMs:previous?Math.max(0,event.timestampMs-(event.durationMs ?? 0)-previousAt):0});
    }
    if (cutPurchases?.has(id)) Object.defineProperty(rows, 'truncated', { value: true });
    purchases.set(id,rows);
  }
  return purchases;
}

function* logNotices({ truncated = false, olderOmitted, tooLongLines = 0, damagedPurchaseLines = 0 }) {
  const showOlder = olderOmitted ?? (truncated && !tooLongLines && !damagedPurchaseLines);
  if (showOlder) yield (OLDER_OMITTED_LINE);
  if (tooLongLines > 0) yield (tooLongLines === 1 ? '1 line was too long and was left out' : `${tooLongLines} lines were too long and were left out`);
  if (damagedPurchaseLines > 0) yield (damagedPurchaseLines === 1 ? '1 damaged or incomplete purchase line was left out' : `${damagedPurchaseLines} damaged or incomplete purchase lines were left out`);
}

const LOG_LINES_MAX = 4096;
/** Read newest first so a bounded number of reads reaches the end of the log. */
export function* stringLineSource(text) {
  for (let end = text.endsWith('\n') ? text.length - 1 : text.length; end > 0;) {
    const start = text.lastIndexOf('\n', end - 1) + 1;
    yield text.slice(start, end);
    end = start - 1;
  }
}

const cell=(value,width)=>displayText(value).padStart(width),optional=(value)=>value?line` ${value}`:'';
const stepLine=(event,first)=>`  ${cell(event.timestampMs-first.timestampMs,10)} | ${cell(event.durationMs ?? '—',11)} | ${cell(event.gapMs,6)} | `
  +(event.artifactKind?line`${event.artifactKind} `:'')+line`${event.step} ${event.phase}`+optional(event.action)+optional(event.stage)+optional(event.hash&&String(event.hash).slice(0,12))
  +(event.count>1?line` x${event.count} over ${event.lastTimestampMs-event.timestampMs} ms`:'');
function timelineText(purchases, cut, options) {
  const notices = [...logNotices(options)], lines = [];
  let units = notices.reduce((n, text) => n + text.length + 1, 0);
  if (purchases.size > OPERATOR_ENTRIES_MAX) cut = true;
  for (const [id, events] of [...purchases].slice(-OPERATOR_ENTRIES_MAX).reverse()) {
    // Reserve the heading before taking steps so every visible step has a purchase.
    const title = displayText(id) + (events.truncated ? ' ' + CUT_OFF_LABEL : '');
    const header = '  elapsed ms | duration ms | gap ms | step';
    const separator = lines.length ? 1 : 0;
    units += title.length + header.length + 2 + separator;
    const steps = [];
    const count = Math.min(events.length, OPERATOR_ENTRIES_MAX);
    for (let i = 1; i <= count; i++) {
      const step = stepLine(events.at(-i), events[0]);
      if (notices.length + lines.length + separator + 2 + i > OPERATOR_LINES_MAX || units + step.length + 1 > OPERATOR_UNITS_MAX) break;
      steps.push(step);
      units += step.length + 1;
    }
    if (steps.length < events.length) cut = true;
    if (steps.length) {
      if (separator) lines.push('');
      lines.push(...steps, header, title);
    }
    if (steps.length < count) break;
  }
  if (cut) notices.push('…');
  return notices.concat(lines.reverse()).join('\n');
}
/** Take up to 4,096 complete lines from a newest-first source and display them in log order. */
export function formatTimelineSource(source,options={}) {
  const lines = [];
  let bytes = 0, next = source.next();
  while (!next.done && lines.length < LOG_LINES_MAX) {
    bytes += Buffer.byteLength(next.value) + (lines.length ? 1 : 0);
    if (bytes > MAX_TIMELINE_LOG_BYTES) break;
    lines.push(next.value);
    next = source.next();
  }
  const cut = !next.done || next.value === true;
  const purchases = purchaseTimeline(lines.reverse().join('\n'), cut ? { ...options, truncated: true } : options);
  return timelineText(purchases, cut, options);
}
export function formatTimeline(log,options) { return formatTimelineSource(stringLineSource(log),options); }
