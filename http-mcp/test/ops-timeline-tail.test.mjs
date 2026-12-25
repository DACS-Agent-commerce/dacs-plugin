import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtempSync, renameSync, rmSync, truncateSync, writeFileSync, appendFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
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

test('tail read returns only the newest part of a long log, stays bounded, and marks purchases as cut off', (t) => {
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
  let bytesRead = 0;
  fs.readSync = (...args) => {
    const n = originalReadSync(...args);
    bytesRead += n;
    return n;
  };
  syncBuiltinESMExports();
  let tail;
  try {
    tail = timeline.readLogTail(logPath);
  } finally {
    fs.readSync = originalReadSync;
    syncBuiltinESMExports();
  }
  assert.ok(bytesRead <= timeline.MAX_TIMELINE_LOG_BYTES, `read ${bytesRead} bytes`);
  assert.equal(tail.truncated, true);
  const parsed = timeline.purchaseTimeline(tail.text, { truncated: tail.truncated });
  assert.equal(parsed.has('pur_old'), false);
  assert.equal(parsed.has('pur_new'), true);
  assert.equal(parsed.truncated, true);
  assert.equal(parsed.get('pur_new').truncated, true);

  const cliOutput = execFileSync(process.execPath, ['scripts/purchase-timeline.mjs', logPath], { encoding: 'utf8' });
  assert.equal(cliOutput.includes('pur_old'), false);
  assert.ok(cliOutput.includes('pur_new'));
  assert.match(cliOutput, /pur_new \(cut off: earlier lines omitted\)/);
});

test('a cut line, a single oversized line, and an empty file yield no wrong purchase', (t) => {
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
  assert.match(timeline.formatTimeline(singleTail.text, { truncated: singleTail.truncated }), /cut off: earlier lines omitted/);

  const cutMidPath = join(dir, 'cut-mid.log');
  const innerStep = JSON.stringify({ event: 'purchase_step', purchaseId: 'pur_fragment', timestampMs: 1770000001000, step: 'sign', phase: 'complete' });
  const wholeSummary = summaryLine('pur_good', 1770000002000, [{ timestampMs: 1770000002000, step: 'broadcast', phase: 'complete' }]);
  const halfEnd = stepLine('pur_half', 1770000003000).slice(0, 60);
  writeFileSync(cutMidPath, `,"steps":[${innerStep}]}\n${wholeSummary}\n${halfEnd}`);
  const midTail = timeline.readLogTail(cutMidPath, { maxBytes: 4096 });
  const parsed = timeline.purchaseTimeline(midTail.text, { truncated: midTail.truncated });
  assert.equal(parsed.has('pur_fragment'), false);
  assert.equal(parsed.has('pur_half'), false);
  assert.equal(parsed.has('pur_good'), true);
});

test('a log truncated at the tail boundary drops its partial first line and marks surviving purchases cut off', (t) => {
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
  const parsed = timeline.purchaseTimeline(tail.text, { truncated: tail.truncated });
  assert.equal(parsed.has('pur_cut'), false);
  assert.equal(parsed.has('pur_kept'), true);
  assert.equal(parsed.truncated, true);
  assert.match(timeline.formatTimeline(tail.text, { truncated: tail.truncated }), /pur_kept \(cut off: earlier lines omitted\)/);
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
