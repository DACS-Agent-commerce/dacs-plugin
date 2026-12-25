import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtempSync, renameSync, rmSync, truncateSync, writeFileSync, appendFileSync, mkdirSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as timeline from '../src/ops/purchase-timeline.mjs';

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
  assert.deepEqual(singleTail, { text: '', truncated: true });
  assert.equal(timeline.formatTimeline(singleTail.text, singleTail), 'older purchase lines were not read');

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

test('concurrent append, file replacement, and in-place truncation never produce a mixed or wrong purchase', (t) => {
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
