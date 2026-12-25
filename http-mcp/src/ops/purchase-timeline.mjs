import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

export const MAX_TIMELINE_LOG_BYTES = 4 * 1024 * 1024;
const CUT_OFF_LABEL = '(cut off: earlier lines omitted)';

// Reads at most maxBytes from the end of one opened file descriptor so
// concurrent appends or path replacements never mix bytes from two files.
export function readLogTail(path, { maxBytes = MAX_TIMELINE_LOG_BYTES } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError('maxBytes must be a positive safe integer');
  const fd = openSync(path, 'r');
  try {
    const before = fstatSync(fd);
    if (!before.isFile()) throw new Error('log path is not a regular file');
    if (before.size === 0) return { text: '', truncated: false };
    const truncated = before.size > maxBytes, start = truncated ? before.size - maxBytes : 0;
    const buffer = Buffer.allocUnsafe(before.size - start);
    let offset = 0;
    while (offset < buffer.length) {
      const read = readSync(fd, buffer, offset, buffer.length - offset, start + offset);
      if (read === 0) break;
      offset += read;
    }
    const after = fstatSync(fd);
    if (after.size < before.size || offset < buffer.length) throw new Error('log file changed while reading');
    let slice = buffer.subarray(0, offset);
    if (truncated) {
      const newline = slice.indexOf(0x0a);
      slice = newline === -1 ? Buffer.alloc(0) : slice.subarray(newline + 1);
    }
    return { text: slice.toString('utf8'), truncated };
  } finally {
    closeSync(fd);
  }
}

// Reads a server log at info or debug level. At info the server writes one
// `purchase_timeline` line per purchase stage carrying that stage's steps; at
// debug it also writes every step as its own `purchase_step` line. For each
// purchase the per-step lines are used when the log has any, otherwise the
// steps from its timeline lines, so no step is counted twice.
export function purchaseTimeline(log, { truncated = false } = {}) {
  const steps=new Map(),summaries=new Map();
  const add=(map,event)=>{const rows=map.get(event.purchaseId) ?? [];rows.push(event);map.set(event.purchaseId,rows);};
  const valid=(event)=>Number.isSafeInteger(event?.timestampMs)&&typeof event.purchaseId==='string';
  for(const line of log.split('\n')) {
    const at = line.indexOf('{');
    if (at < 0 || (at > 0 && /[,[{]/.test(line.slice(0, at).trimEnd().at(-1) ?? ''))) continue;
    let entry;
    try { entry=JSON.parse(line.slice(at)); } catch { continue; /* mixed server logs */ }
    if(entry?.event==='purchase_step'&&valid(entry))add(steps,entry);
    else if(entry?.event==='purchase_timeline'&&typeof entry.purchaseId==='string'&&Array.isArray(entry.steps)) {
      for(const step of entry.steps){const event={...step,event:'purchase_step',purchaseId:entry.purchaseId,jobId:entry.jobId ?? null};if(valid(event))add(summaries,event);}
    }
  }
  const purchases=new Map();
  if (truncated) Object.defineProperty(purchases, 'truncated', { value: true });
  for(const id of new Set([...steps.keys(),...summaries.keys()])) {
    const rows=[];
    for(const event of [...(steps.get(id) ?? summaries.get(id))].sort((a,b)=>a.timestampMs-b.timestampMs)) {
      const previous=rows.at(-1),previousAt=previous?(previous.lastTimestampMs ?? previous.timestampMs):0;
      rows.push({...event,gapMs:previous?Math.max(0,event.timestampMs-(event.durationMs ?? 0)-previousAt):0});
    }
    if (truncated) Object.defineProperty(rows, 'truncated', { value: true });
    purchases.set(id,rows);
  }
  return purchases;
}

export function formatTimeline(log, { truncated = false } = {}) {
  const purchases = purchaseTimeline(log, { truncated });
  if (truncated && purchases.size === 0) return CUT_OFF_LABEL;
  const heading = (id) => truncated ? `${id} ${CUT_OFF_LABEL}` : id;
  return [...purchases].map(([id,events])=>[heading(id),'  elapsed ms | duration ms | gap ms | step',...events.map(event=>`  ${String(event.timestampMs-events[0].timestampMs).padStart(10)} | ${String(event.durationMs ?? '—').padStart(11)} | ${String(event.gapMs).padStart(6)} | ${event.artifactKind ? `${event.artifactKind} ` : ''}${event.step} ${event.phase}${event.action ? ` ${event.action}` : ''}${event.stage ? ` ${event.stage}` : ''}${event.hash ? ` ${event.hash.slice(0,12)}` : ''}${event.count>1 ? ` x${event.count} over ${event.lastTimestampMs-event.timestampMs} ms` : ''}`)].join('\n')).join('\n\n');
}
