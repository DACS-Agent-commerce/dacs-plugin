import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFileSync, unlinkSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {endingTexts, nameKept, ownStartTexts, sayStart} from '../../src/outcomes.mjs';
import {walletBlockedText} from '../../src/purchase-gates.mjs';
import {filesOf} from './approval-archive-child.mjs';
import {id, issued, open, refuse} from './issued-order.mjs';

function child(mode, dir, expected) {
  const script = fileURLToPath(new URL('./fixtures/issued-order-child.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script, mode, dir], {timeout: 90_000, encoding: 'utf8'});
  assert.ifError(result.error);
  assert.equal(result.status, expected, result.stderr);
  return result.pid;
}

test('a process stopping after retirement leaves the same request for a single closing save', async t => {
  const state = await issued(t), {lock, journal} = filesOf(state.dir);
  const bytes = () => readFileSync(journal, 'utf8'), before = bytes();
  const pid = child('retire', state.dir, 23);
  assert.equal(bytes(), before);
  assert.equal(JSON.parse(readFileSync(lock, 'utf8')).pid, pid);
  unlinkSync(lock);
  const w = await open(state, ask => {
    assert.equal(ask().delivery.requestHash, readFileSync(join(state.dir, 'retired'), 'utf8'));
    return {retired: true};
  });
  await w.start();
  const closed = await w.check(true);
  assert.equal(closed.revision, JSON.parse(before).revision + 1);
  await w.repeat();
  assert.deepEqual(await w.check(true), closed);
  assert.equal(state.attempts, 1);
});

test('one process owns the journal throughout the client check and closing save', async t => {
  const state = await issued(t), w = await open(state, ask => {
    assert.equal(ask().delivery.requestHash, state.requestHash);
    child('locked', state.dir, 0);
    assert.equal(ask().delivery.requestHash, state.requestHash);
    return {retired: true};
  });
  await w.start();
  await w.check(true);
  assert.equal(state.attempts, 1);
});

test('the purchase names its next check and both linked amounts on their original UTC day', async t => {
  const state = await issued(t), w = await open(state, () => {
    if (state.attempts === 1) refuse('agreement_handoff_issued');
    if (state.attempts === 2) refuse('other_code');
    return {retired: true};
  });
  async function message(snapshot) {
    const {operation, history} = state, {status} = operation, rejected = status === 'agreement_rejected';
    const view = nameKept({purchaseId: id, status, outcome: {code: rejected ? status : 'ended_record_unknown'},
      message: rejected ? null : endingTexts(id)[2]}, true);
    const shown = await sayStart(view, () => ({operation, history, snapshot}));
    assert.deepEqual(ownStartTexts(shown), [shown.message]);
    assert.doesNotMatch(shown.message, /other_code|amounts? (?:are|is) (?:free|available)/i);
    return shown.message;
  }
  await w.start();
  for (const status of ['cancelled', 'agreement_rejected']) {
    state.operation.status = status;
    const snapshot = await w.check(false), held = await message(snapshot);
    assert.match(held, /unknown/i);
    assert.match(held, /wallet .*blocked/i);
    assert.match(held, /check again when you ask to buy again with (its|this) purchase ID or after a restart/i);
    assert.match(held, /both .*amounts .*count .*UTC day .*reserved/i);
    for (const stage of ['anchor', 'payment']) {
      const reservations = snapshot.reservations.filter(row => row.stage !== stage);
      const partial = await message({...snapshot, reservations});
      assert.match(partial, /unknown.*blocked/i);
      assert.doesNotMatch(partial, /both/i);
    }
    await w.repeat();
  }
  const closed = await w.check(true);
  state.operation.status = 'expired';
  const done = await message({...closed, entries: {...closed.entries, pur_0000000000000003: {payment: 'issued'}}});
  assert.match(done, /this purchase no longer blocks the wallet/i);
  assert.doesNotMatch(done, /wallet is free/i);
  assert.match(done, /both .*amounts .*count .*UTC day .*reserved/i);
  assert.match(walletBlockedText(id, 'anchor', false), /check again/i);
});
