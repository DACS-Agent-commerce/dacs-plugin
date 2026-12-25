import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtempSync, renameSync, rmSync, truncateSync, writeFileSync, appendFileSync, mkdirSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as timeline from '../src/ops/purchase-timeline.mjs';
import { createLogger } from '../src/util/log.mjs';
import { createPurchaseStepLog } from '../src/util/purchase-step-log.mjs';

const stepLine = (purchaseId, timestampMs, extra = {}) => JSON.stringify({
  at: new Date(timestampMs).toISOString(),
  level: 'debug',
  event: 'purchase_step',
  purchaseId,
  timestampMs,
  step: 'page-action-received',
  phase: 'complete',
  durationMs: 0,
  ...extra,
});

const summaryLine = (purchaseId, timestampMs, steps) => JSON.stringify({
  at: new Date(timestampMs).toISOString(),
  level: 'info',
  event: 'purchase_timeline',
  purchaseId,
  jobId: null,
  steps,
});

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ops-timeline-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('non-purchase lines do not count toward the limit and reads use bounded chunks', (t) => {
  const dir = tempDir(t);
  const logPath = join(dir, 'server.log');
  assert.equal(typeof timeline.MAX_TIMELINE_LOG_BYTES, 'number');
  assert.ok(timeline.MAX_TIMELINE_LOG_BYTES > 0);
  const filler = `${JSON.stringify({ event: 'http', pad: 'x'.repeat(200) })}\n`;
  const oldLine = `${stepLine('pur_old', 1770000000000, { step: 'stage-change', stage: 'completed' })}\n`;
  const newStart = `${stepLine('pur_new', 1770000001000, { step: 'sign' })}\n`;
  const newEnd = `${stepLine('pur_new', 1770000002000, { step: 'stage-change', stage: 'delivery-ready' })}\n`;
  const target = timeline.MAX_TIMELINE_LOG_BYTES + 1024;
  const repeats = Math.ceil((target - oldLine.length - newEnd.length) / filler.length);
  const content = oldLine + newStart + filler.repeat(repeats) + newEnd;
  writeFileSync(logPath, content);

  const originalReadSync = fs.readSync;
  let maxChunk = 0;
  fs.readSync = (fd, buffer, offset, length, position) => {
    maxChunk = Math.max(maxChunk, length);
    return originalReadSync(fd, buffer, offset, length, position);
  };
  syncBuiltinESMExports();
  let tail;
  try {
    tail = timeline.readLogTail(logPath);
  } finally {
    fs.readSync = originalReadSync;
    syncBuiltinESMExports();
  }
  assert.ok(maxChunk <= 64 * 1024, `read chunk was ${maxChunk} bytes`);
  assert.equal(tail.truncated, false);
  const parsed = timeline.purchaseTimeline(tail.text, { truncated: tail.truncated, cutPurchases: tail.cutPurchases });
  assert.equal(parsed.has('pur_old'), true);
  assert.equal(parsed.has('pur_new'), true);
  assert.equal(parsed.truncated, undefined);

  const cliOutput = execFileSync(process.execPath, ['scripts/purchase-timeline.mjs', logPath], { encoding: 'utf8' });
  assert.ok(cliOutput.includes('pur_old'));
  assert.ok(cliOutput.includes('pur_new'));
  assert.equal(cliOutput.includes('older purchase lines were not read'), false);
  assert.equal(cliOutput.includes('cut off: earlier lines omitted'), false);
});

test('when purchase lines exceed the limit, the first line says so and only cut purchases are labelled', (t) => {
  const dir = tempDir(t);
  const logPath = join(dir, 'purchases.log');
  const oldOnly = `${stepLine('pur_old', 1770000000000, { step: 'sign' })}\n`;
  const midFirst = `${stepLine('pur_mid', 1770000001000, { step: 'sign' })}\n`;
  const midSecond = `${stepLine('pur_mid', 1770000002000, { step: 'broadcast' })}\n`;
  const whole = `${stepLine('pur_whole', 1770000003000, { step: 'stage-change', stage: 'completed' })}\n`;
  writeFileSync(logPath, oldOnly + midFirst + midSecond + whole);
  const maxBytes = midSecond.length + whole.length;
  const tail = timeline.readLogTail(logPath, { maxBytes });
  assert.equal(tail.truncated, true);
  assert.ok(Buffer.byteLength(tail.text, 'utf8') <= maxBytes);
  const parsed = timeline.purchaseTimeline(tail.text, tail);
  assert.equal(parsed.has('pur_old'), false);
  assert.equal(parsed.has('pur_mid'), true);
  assert.equal(parsed.has('pur_whole'), true);
  assert.equal(parsed.truncated, true);
  assert.equal(parsed.get('pur_mid').truncated, true);
  assert.equal(parsed.get('pur_whole').truncated, undefined);

  const formatted = timeline.formatTimeline(tail.text, tail);
  assert.equal(formatted.split('\n')[0], 'older purchase lines were not read');
  assert.match(formatted, /pur_mid \(cut off: earlier lines omitted\)/);
  assert.equal(formatted.includes('pur_whole (cut off: earlier lines omitted)'), false);
});

test('collector-prefixed lines are shown, and empty, oversized or incomplete lines yield no wrong purchase', (t) => {
  const dir = tempDir(t);
  const emptyPath = join(dir, 'empty.log');
  writeFileSync(emptyPath, '');
  const emptyTail = timeline.readLogTail(emptyPath);
  assert.deepEqual(emptyTail, { text: '', truncated: false });
  assert.equal(timeline.purchaseTimeline(emptyTail.text).size, 0);
  assert.equal(timeline.formatTimeline(emptyTail.text), '');
  assert.equal(execFileSync(process.execPath, ['scripts/purchase-timeline.mjs', emptyPath], { encoding: 'utf8' }), '\n');

  const singlePath = join(dir, 'single.log');
  writeFileSync(singlePath, JSON.stringify({ event: 'http', pad: 'y'.repeat(500) }));
  const singleTail = timeline.readLogTail(singlePath, { maxBytes: 120 });
  assert.deepEqual(singleTail, { text: '', truncated: true, tooLongLines: 1 });
  assert.equal(timeline.formatTimeline(singleTail.text, singleTail), '1 line was too long and was left out');

  const prefixedPath = join(dir, 'prefixed.log');
  const commaPrefixed = `2026-12-25T00:00:00Z,web-1,${stepLine('pur_comma', 1770000001000, { step: 'sign' })}`;
  const bracketPrefixed = `2026-12-25T00:00:00Z [${stepLine('pur_bracket', 1770000001500, { step: 'sign' })}`;
  const wholeSummary = summaryLine('pur_good', 1770000002000, [{ timestampMs: 1770000002000, step: 'broadcast', phase: 'complete' }]);
  const halfEnd = stepLine('pur_half', 1770000003000).slice(0, 60);
  writeFileSync(prefixedPath, `${commaPrefixed}\n${bracketPrefixed}\n${wholeSummary}\n${halfEnd}`);
  const midTail = timeline.readLogTail(prefixedPath, { maxBytes: 4096 });
  const parsed = timeline.purchaseTimeline(midTail.text, midTail);
  assert.equal(parsed.has('pur_comma'), true);
  assert.equal(parsed.has('pur_bracket'), true);
  assert.equal(parsed.has('pur_half'), false);
  assert.equal(parsed.has('pur_good'), true);
});

test('a log over the purchase limit drops older purchases and prints a notice without labelling uncut purchases', (t) => {
  const dir = tempDir(t);
  const logPath = join(dir, 'tail-cut.log');
  const first = `${summaryLine('pur_cut', 1770000001000, [
    { timestampMs: 1770000001000, step: 'sign', phase: 'complete' },
    { timestampMs: 1770000002000, step: 'broadcast', phase: 'complete' },
  ])}\n`;
  const second = `${stepLine('pur_kept', 1770000003000)}\n`;
  writeFileSync(logPath, first + second);
  const maxBytes = second.length + 120;
  const tail = timeline.readLogTail(logPath, { maxBytes });
  assert.equal(tail.truncated, true);
  const parsed = timeline.purchaseTimeline(tail.text, tail);
  assert.equal(parsed.has('pur_cut'), false);
  assert.equal(parsed.has('pur_kept'), true);
  assert.equal(parsed.truncated, true);
  assert.equal(parsed.get('pur_kept').truncated, undefined);
  const formatted = timeline.formatTimeline(tail.text, tail);
  assert.equal(formatted.split('\n')[0], 'older purchase lines were not read');
  assert.equal(formatted.includes('pur_kept (cut off: earlier lines omitted)'), false);
});

test('concurrent append, path replacement, and shrinking during reading do not mix bytes', (t) => {
  const dir = tempDir(t);
  const logPath = join(dir, 'live.log');
  const replacementPath = join(dir, 'next.log');
  const lineA = `${stepLine('pur_a', 1770000001000)}\n`;
  const lineB = `${stepLine('pur_b', 1770000002000)}\n`;
  writeFileSync(logPath, lineA + lineB);
  writeFileSync(replacementPath, `${stepLine('pur_new_file', 1770000009000)}\n`);

  const originalReadSync = fs.readSync;
  let calls = 0;
  fs.readSync = (fd, buffer, offset, length, position) => {
    calls += 1;
    if (calls === 1) {
      appendFileSync(logPath, stepLine('pur_appended', 1770000005000).slice(0, 50));
      renameSync(replacementPath, logPath);
      return originalReadSync(fd, buffer, offset, Math.min(length, 10), position);
    }
    return originalReadSync(fd, buffer, offset, length, position);
  };
  syncBuiltinESMExports();
  let tail;
  try {
    tail = timeline.readLogTail(logPath, { maxBytes: 4096 });
  } finally {
    fs.readSync = originalReadSync;
    syncBuiltinESMExports();
  }
  const parsed = timeline.purchaseTimeline(tail.text, { truncated: tail.truncated });
  assert.deepEqual([...parsed.keys()].sort(), ['pur_a', 'pur_b']);

  const shrinkPath = join(dir, 'shrink.log');
  writeFileSync(shrinkPath, lineA + lineB);
  calls = 0;
  fs.readSync = (fd, buffer, offset, length, position) => {
    calls += 1;
    if (calls === 1) {
      truncateSync(shrinkPath, 10);
      return originalReadSync(fd, buffer, offset, Math.min(length, 10), position);
    }
    return originalReadSync(fd, buffer, offset, length, position);
  };
  syncBuiltinESMExports();
  try {
    assert.throws(() => timeline.readLogTail(shrinkPath, { maxBytes: 4096 }), /changed while reading/);
  } finally {
    fs.readSync = originalReadSync;
    syncBuiltinESMExports();
  }
});

test('non-regular paths and invalid maxBytes are refused, and extra sensitive fields are not printed', (t) => {
  const dir = tempDir(t);
  const sub = join(dir, 'folder');
  mkdirSync(sub);
  assert.throws(() => timeline.readLogTail(sub), /not a regular file/);
  const logPath = join(dir, 'extra.log');
  writeFileSync(logPath, `${stepLine('pur_safe', 1770000001000, {
    wallet: '0x' + 'a'.repeat(64),
    privateKey: 'secret-key-sample',
    capability: 'cap-sample',
    token: 'tok-sample',
    sellerText: 'seller-sample',
  })}\n`);
  assert.throws(() => timeline.readLogTail(logPath, { maxBytes: 0 }), RangeError);
  const output = execFileSync(process.execPath, ['scripts/purchase-timeline.mjs', logPath], { encoding: 'utf8' });
  assert.ok(output.includes('pur_safe'));
  for (const hidden of ['0x' + 'a'.repeat(64), 'secret-key-sample', 'cap-sample', 'tok-sample', 'seller-sample']) {
    assert.equal(output.includes(hidden), false, hidden);
  }
});

test('when a log is truncated, the source with more steps is used for each purchase', () => {
  const oneStep = stepLine('pur_more', 1770000003000, { step: 'broadcast' });
  const fullerSummary = summaryLine('pur_more', 1770000003000, [
    { timestampMs: 1770000001000, step: 'sign', phase: 'complete' },
    { timestampMs: 1770000002000, step: 'validate', phase: 'complete' },
    { timestampMs: 1770000003000, step: 'broadcast', phase: 'complete' },
  ]);
  const log = `${oneStep}\n${fullerSummary}\n`;
  const cut = timeline.purchaseTimeline(log, { truncated: true });
  assert.deepEqual(cut.get('pur_more').map((e) => e.step), ['sign', 'validate', 'broadcast']);
  const uncut = timeline.purchaseTimeline(log, { truncated: false });
  assert.deepEqual(uncut.get('pur_more').map((e) => e.step), ['broadcast']);
});

test('piped logs are read with the same purchase-line bound', () => {
  const input = `${stepLine('pur_pipe', 1770000001000, { step: 'sign' })}\n`;
  const ok = spawnSync(process.execPath, ['scripts/purchase-timeline.mjs', '/dev/stdin'], { input, encoding: 'utf8', timeout: 10000 });
  assert.equal(ok.status, 0, ok.stderr);
  assert.ok(ok.stdout.includes('pur_pipe'));
  assert.equal(ok.stdout.includes('older purchase lines were not read'), false);

  const firstLine = `${stepLine('pur_pipe_first', 1769999999000, { step: 'sign' })}\n`;
  const oldLine = `${stepLine('pur_pipe_old', 1770000000000, { step: 'sign', pad: 'x'.repeat(2000) })}\n`;
  const count = Math.ceil((timeline.MAX_TIMELINE_LOG_BYTES + 4096) / oldLine.length);
  const newLine = `${stepLine('pur_pipe_new', 1770000002000, { step: 'stage-change', stage: 'completed' })}\n`;
  const big = spawnSync(process.execPath, ['scripts/purchase-timeline.mjs', '/dev/stdin'], { input: firstLine + oldLine.repeat(count) + newLine, encoding: 'utf8', timeout: 10000 });
  assert.equal(big.status, 0, big.stderr);
  assert.equal(big.stdout.split('\n')[0], 'older purchase lines were not read');
  assert.equal(big.stdout.includes('pur_pipe_first'), false);
  assert.match(big.stdout, /pur_pipe_old \(cut off: earlier lines omitted\)/);
  assert.ok(big.stdout.includes('pur_pipe_new'));
  assert.equal(big.stdout.includes('pur_pipe_new (cut off: earlier lines omitted)'), false);
});

test('when a truncated debug log has a summary followed by newer steps, all are shown without duplicates', (t) => {
  const dir = tempDir(t);
  const lines = [];
  const timers = {
    setTimer() { return {}; },
    clearTimer() {},
  };
  const stepLog = createPurchaseStepLog({
    logger: createLogger({ level: 'debug', sink: (line) => lines.push(line) }),
    ...timers,
  });
  const base = 1770000000000;
  stepLog.record({ purchaseId: 'pur_live', jobId: 'job-1', timestampMs: base + 1000, step: 'page-action-received', phase: 'complete', durationMs: 0, action: 'view' });
  stepLog.record({ purchaseId: 'pur_live', jobId: 'job-1', timestampMs: base + 2000, step: 'page-action-received', phase: 'complete', durationMs: 0, action: 'approve' });
  stepLog.record({ purchaseId: 'pur_live', jobId: 'job-1', timestampMs: base + 3000, step: 'validate', phase: 'complete', durationMs: 10 });
  stepLog.record({ purchaseId: 'pur_live', jobId: 'job-1', timestampMs: base + 4000, step: 'prepare', phase: 'complete', durationMs: 10 });
  stepLog.record({ purchaseId: 'pur_live', jobId: 'job-1', timestampMs: base + 5000, step: 'stage-change', phase: 'complete', durationMs: 0, stage: 'payment_ready' });
  stepLog.record({ purchaseId: 'pur_live', jobId: 'job-1', timestampMs: base + 6000, step: 'sign', phase: 'complete', durationMs: 20 });
  stepLog.record({ purchaseId: 'pur_live', jobId: 'job-1', timestampMs: base + 7000, step: 'broadcast', phase: 'complete', durationMs: 30 });

  // Cut after step 4 so the tail starts at step 5 (stage-change), includes the summary (steps 1-5), then sign and broadcast.
  const keptLines = lines.slice(4);
  const logPath = join(dir, 'cut-debug.log');
  writeFileSync(logPath, `${lines.join('\n')}\n`);
  const maxBytes = Buffer.byteLength(keptLines.join('\n'), 'utf8');
  const tail = timeline.readLogTail(logPath, { maxBytes });
  assert.equal(tail.truncated, true);
  const parsed = timeline.purchaseTimeline(tail.text, tail);
  assert.deepEqual(
    parsed.get('pur_live').map((e) => e.step),
    ['page-action-received', 'page-action-received', 'validate', 'prepare', 'stage-change', 'sign', 'broadcast'],
  );
  const formatted = timeline.formatTimeline(tail.text, tail);
  assert.match(formatted, /sign complete/);
  assert.match(formatted, /broadcast complete/);

  // Summary with fewer rows than step rows, but older steps only exist in the summary.
  const earlierSummary = summaryLine('pur_span', base + 3000, [
    { timestampMs: base + 1000, step: 'validate', phase: 'complete' },
    { timestampMs: base + 2000, step: 'prepare', phase: 'complete' },
    { timestampMs: base + 3000, step: 'stage-change', phase: 'complete', stage: 'payment_ready' },
  ]);
  const spanLog = [
    earlierSummary,
    stepLine('pur_span', base + 4000, { step: 'sign' }),
    stepLine('pur_span', base + 5000, { step: 'broadcast' }),
    stepLine('pur_span', base + 6000, { step: 'readback' }),
    stepLine('pur_span', base + 7000, { step: 'stage-change', stage: 'completed' }),
  ].join('\n');
  const spanParsed = timeline.purchaseTimeline(spanLog, { truncated: true });
  assert.deepEqual(
    spanParsed.get('pur_span').map((e) => e.step),
    ['validate', 'prepare', 'stage-change', 'sign', 'broadcast', 'readback', 'stage-change'],
  );

  // Coalesced poll in summary followed by a raw poll at lastTimestampMs and a newer distinct step at lastTimestampMs.
  const coalescedLog = [
    summaryLine('pur_same_ms', base + 5000, [
      { timestampMs: base + 1000, lastTimestampMs: base + 5000, count: 5, step: 'page-action-received', phase: 'complete', action: 'protocol/recheck' },
    ]),
    stepLine('pur_same_ms', base + 5000, { step: 'page-action-received', phase: 'complete', action: 'protocol/recheck' }),
    stepLine('pur_same_ms', base + 5000, { step: 'sign', phase: 'complete' }),
  ].join('\n');
  const coalescedParsed = timeline.purchaseTimeline(coalescedLog, { truncated: true });
  assert.deepEqual(
    coalescedParsed.get('pur_same_ms').map((e) => e.step),
    ['page-action-received', 'sign'],
  );
  assert.equal(coalescedParsed.get('pur_same_ms')[0].count, 5);
});

test('cut labels stay on purchases with cut lines even after more than 1024 evicted purchases, while cutPurchases stays bounded', (t) => {
  const dir = tempDir(t);
  const logPath = join(dir, 'many-purchases.log');
  const lines = [];
  for (let i = 0; i < 2000; i += 1) {
    lines.push(`${stepLine(`pur_old_${i}`, 1770000000000 + i, { step: 'sign' })}\n`);
  }
  const boundaryFirst = `${stepLine('pur_boundary', 1770000010000, { step: 'sign' })}\n`;
  const boundarySecond = `${stepLine('pur_boundary', 1770000011000, { step: 'broadcast' })}\n`;
  const whole = `${stepLine('pur_whole', 1770000012000, { step: 'stage-change', stage: 'completed' })}\n`;
  lines.push(boundaryFirst, boundarySecond, whole);
  writeFileSync(logPath, lines.join(''));

  const maxBytes = Buffer.byteLength(boundarySecond + whole, 'utf8');
  const tail = timeline.readLogTail(logPath, { maxBytes });
  assert.equal(tail.truncated, true);
  assert.ok(tail.cutPurchases.size <= 2, `expected bounded cutPurchases for kept ids, got ${tail.cutPurchases.size}`);
  const parsed = timeline.purchaseTimeline(tail.text, tail);
  assert.equal(parsed.has('pur_boundary'), true);
  assert.equal(parsed.get('pur_boundary').truncated, true);
  assert.equal(parsed.get('pur_whole').truncated, undefined);
  const formatted = timeline.formatTimeline(tail.text, tail);
  assert.match(formatted, /pur_boundary \(cut off: earlier lines omitted\)/);
  assert.equal(formatted.includes('pur_whole (cut off: earlier lines omitted)'), false);

  // A purchase evicted completely and reappearing within recent history is still labelled.
  const reappearPath = join(dir, 'reappear.log');
  const reappearFirst = `${stepLine('pur_reappear', 1770000000000, { step: 'sign' })}\n`;
  const filler = `${stepLine('pur_mid_a', 1770000001000, { step: 'sign' })}\n`;
  const reappearSecond = `${stepLine('pur_reappear', 1770000002000, { step: 'broadcast' })}\n`;
  writeFileSync(reappearPath, reappearFirst + filler + reappearSecond);
  const rTail = timeline.readLogTail(reappearPath, { maxBytes: Buffer.byteLength(reappearSecond, 'utf8') });
  assert.equal(rTail.truncated, true);
  const rParsed = timeline.purchaseTimeline(rTail.text, rTail);
  assert.equal(rParsed.get('pur_reappear').truncated, true);
  assert.match(timeline.formatTimeline(rTail.text, rTail), /pur_reappear \(cut off: earlier lines omitted\)/);
});

test('too-long, damaged, and incomplete purchase lines are counted and reported in the leading lines', (t) => {
  const dir = tempDir(t);
  const logPath = join(dir, 'counts.log');
  const good = `${stepLine('pur_ok', 1770000001000, { step: 'sign' })}\n`;
  const damaged = '{"at":"2026-12-25T00:00:00Z","event":"purchase_step","purchaseId":"pur_damaged",corrupt\n';
  const badShape = `${JSON.stringify({ event: 'purchase_step', purchaseId: 'pur_bad_shape' })}\n`;
  const half = '{"at":"2026-12-25T00:00:00Z","event":"purchase_timeline","purchaseId":"pur_half"';
  const nonPurchaseDamaged = '{"event":"http","msg":"broken\n';
  writeFileSync(logPath, good + damaged + badShape + nonPurchaseDamaged + half);

  const tail = timeline.readLogTail(logPath, { maxBytes: 4096 });
  assert.equal(tail.truncated, true);
  assert.equal(tail.olderOmitted, undefined);
  assert.equal(tail.tooLongLines, undefined);
  assert.equal(tail.damagedPurchaseLines, 3);
  const formatted = timeline.formatTimeline(tail.text, tail);
  assert.equal(formatted.split('\n')[0], '3 damaged or incomplete purchase lines were left out');
  assert.equal(formatted.includes('older purchase lines were not read'), false);
  assert.ok(formatted.includes('pur_ok'));

  // Combined older omission, too-long lines, and damaged purchase line.
  const combinedPath = join(dir, 'combined.log');
  const old = `${stepLine('pur_old', 1770000000000, { step: 'sign' })}\n`;
  const longLine = `${JSON.stringify({ event: 'http', pad: 'z'.repeat(600) })}\n`;
  const keep = `${stepLine('pur_keep', 1770000002000, { step: 'broadcast' })}\n`;
  writeFileSync(combinedPath, old + old + longLine + damaged + keep);
  const cTail = timeline.readLogTail(combinedPath, { maxBytes: Buffer.byteLength(keep, 'utf8') + 20 });
  assert.equal(cTail.truncated, true);
  assert.equal(cTail.olderOmitted, true);
  assert.equal(cTail.tooLongLines, 1);
  assert.equal(cTail.damagedPurchaseLines, 1);
  const lines = timeline.formatTimeline(cTail.text, cTail).split('\n');
  assert.equal(lines[0], 'older purchase lines were not read');
  assert.equal(lines[1], '1 line was too long and was left out');
  assert.equal(lines[2], '1 damaged or incomplete purchase line was left out');
  assert.ok(lines[3].startsWith('pur_keep'));
});

test('dropping older purchase lines does not shift the kept array and preserves exact tail across compaction', (t) => {
  const dir = tempDir(t);
  const logPath = join(dir, 'many-short.log');
  const total = 3000;
  const rows = [];
  for (let i = 0; i < total; i += 1) {
    rows.push(stepLine(`pur_s_${String(i).padStart(4, '0')}`, 1770000000000 + i, { step: 'sign' }));
  }
  const keepCount = 500;
  const expected = rows.slice(total - keepCount);
  const maxBytes = Buffer.byteLength(expected.join('\n'), 'utf8');
  writeFileSync(logPath, `${rows.join('\n')}\n`);

  const originalShift = Array.prototype.shift;
  let shifts = 0;
  Array.prototype.shift = function shiftSpy() {
    shifts += 1;
    return originalShift.apply(this, arguments);
  };
  let tail;
  try {
    tail = timeline.readLogTail(logPath, { maxBytes });
  } finally {
    Array.prototype.shift = originalShift;
  }
  assert.equal(shifts, 0, `expected no Array.prototype.shift calls, got ${shifts}`);
  assert.equal(tail.truncated, true);
  assert.equal(tail.olderOmitted, true);
  const parsed = timeline.purchaseTimeline(tail.text, tail);
  assert.equal(parsed.size, keepCount);
  assert.equal(parsed.has('pur_s_0000'), false);
  assert.equal(parsed.has(`pur_s_${String(total - keepCount).padStart(4, '0')}`), true);
  assert.equal(parsed.has(`pur_s_${String(total - 1).padStart(4, '0')}`), true);
});

test('a real shell pipe between two processes reads /dev/stdin with the purchase-line bound', (t) => {
  const dir = tempDir(t);
  const logPath = join(dir, 'shell-pipe.log');
  const firstLine = `${stepLine('pur_sh_first', 1769999999000, { step: 'sign' })}\n`;
  const oldLine = `${stepLine('pur_sh_old', 1770000000000, { step: 'sign', pad: 'x'.repeat(2000) })}\n`;
  const count = Math.ceil((timeline.MAX_TIMELINE_LOG_BYTES + 4096) / oldLine.length);
  const newLine = `${stepLine('pur_sh_new', 1770000002000, { step: 'stage-change', stage: 'completed' })}\n`;
  writeFileSync(logPath, firstLine + oldLine.repeat(count) + newLine);

  const run = spawnSync('sh', ['-c', 'cat "$1" | "$2" scripts/purchase-timeline.mjs /dev/stdin', 'sh', logPath, process.execPath], { encoding: 'utf8', timeout: 10000 });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.split('\n')[0], 'older purchase lines were not read');
  assert.equal(run.stdout.includes('pur_sh_first'), false);
  assert.match(run.stdout, /pur_sh_old \(cut off: earlier lines omitted\)/);
  assert.ok(run.stdout.includes('pur_sh_new'));
  assert.equal(run.stdout.includes('pur_sh_new (cut off: earlier lines omitted)'), false);
});

test('a complete last line without a trailing newline is kept', (t) => {
  const dir = tempDir(t);
  const logPath = join(dir, 'no-eol.log');
  const first = `${stepLine('pur_first', 1770000001000, { step: 'sign' })}\n`;
  const last = stepLine('pur_no_eol', 1770000002000, { step: 'broadcast' });
  writeFileSync(logPath, first + last);

  const tail = timeline.readLogTail(logPath, { maxBytes: 4096 });
  assert.equal(tail.truncated, false);
  const parsed = timeline.purchaseTimeline(tail.text, tail);
  assert.deepEqual([...parsed.keys()].sort(), ['pur_first', 'pur_no_eol']);

  const cliOutput = execFileSync(process.execPath, ['scripts/purchase-timeline.mjs', logPath], { encoding: 'utf8' });
  assert.ok(cliOutput.includes('pur_no_eol'));
});

test('a purchase line embedded in the tail of an over-long line is skipped while the following line is read', (t) => {
  const dir = tempDir(t);
  const logPath = join(dir, 'after-long.log');
  const maxBytes = 300;
  const hidden = stepLine('pur_inside_long', 1770000001000, { step: 'sign' });
  const open = '{"event":"http","pad":"';
  const close = '"}';
  const longLine = `${open}${'a'.repeat(2 * maxBytes - open.length - close.length)}${close}${hidden}\n`;
  const nextLine = `${stepLine('pur_after_long', 1770000002000, { step: 'broadcast' })}\n`;
  writeFileSync(logPath, longLine + nextLine);

  const tail = timeline.readLogTail(logPath, { maxBytes });
  assert.equal(tail.truncated, true);
  assert.equal(tail.tooLongLines, 1);
  assert.equal(tail.olderOmitted, undefined);
  const parsed = timeline.purchaseTimeline(tail.text, tail);
  assert.equal(parsed.has('pur_inside_long'), false);
  assert.equal(parsed.has('pur_after_long'), true);
});
