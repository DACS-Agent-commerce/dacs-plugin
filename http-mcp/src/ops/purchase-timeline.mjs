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
  const steps=new Map(),summaries=new Map();
  const add=(map,event)=>{const rows=map.get(event.purchaseId) ?? [];rows.push(event);map.set(event.purchaseId,rows);};
  for(const line of log.split('\n')) {
    const entry = parsePurchaseLine(line);
    if (!entry || entry === DAMAGED) continue;
    if(entry.event==='purchase_step')add(steps,entry);
    else {
      for(const step of entry.steps){const event={...step,event:'purchase_step',purchaseId:entry.purchaseId,jobId:entry.jobId ?? null};if(valid(event))add(summaries,event);}
    }
  }
  const purchases=new Map();
  if (truncated) Object.defineProperty(purchases, 'truncated', { value: true });
  for(const id of new Set([...steps.keys(),...summaries.keys()])) {
    const rows=[], stepRows=steps.get(id), summaryRows=summaries.get(id);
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

export function formatTimeline(log, { truncated = false, cutPurchases, olderOmitted, tooLongLines = 0, damagedPurchaseLines = 0 } = {}) {
  const purchases = purchaseTimeline(log, { truncated, cutPurchases });
  const notices = [];
  const showOlder = olderOmitted ?? (truncated && !tooLongLines && !damagedPurchaseLines);
  if (showOlder) notices.push(OLDER_OMITTED_LINE);
  if (tooLongLines > 0) notices.push(tooLongLines === 1 ? '1 line was too long and was left out' : `${tooLongLines} lines were too long and were left out`);
  if (damagedPurchaseLines > 0) notices.push(damagedPurchaseLines === 1 ? '1 damaged or incomplete purchase line was left out' : `${damagedPurchaseLines} damaged or incomplete purchase lines were left out`);
  if (purchases.size === 0) return notices.join('\n');
  const heading = (id, events) => events.truncated ? `${id} ${CUT_OFF_LABEL}` : id;
  const body = [...purchases].map(([id,events])=>[heading(id, events),'  elapsed ms | duration ms | gap ms | step',...events.map(event=>`  ${String(event.timestampMs-events[0].timestampMs).padStart(10)} | ${String(event.durationMs ?? '—').padStart(11)} | ${String(event.gapMs).padStart(6)} | ${event.artifactKind ? `${event.artifactKind} ` : ''}${event.step} ${event.phase}${event.action ? ` ${event.action}` : ''}${event.stage ? ` ${event.stage}` : ''}${event.hash ? ` ${event.hash.slice(0,12)}` : ''}${event.count>1 ? ` x${event.count} over ${event.lastTimestampMs-event.timestampMs} ms` : ''}`)].join('\n')).join('\n\n');
  return notices.length ? `${notices.join('\n')}\n${body}` : body;
}
