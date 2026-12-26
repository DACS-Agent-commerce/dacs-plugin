import assert from 'node:assert/strict';
import test from 'node:test';
import { deriveDispatchHistory } from '../public/portal/embedded-wallet/dispatch-history.mjs';
import { deriveDispatchHistory as walletHistory } from '../public/portal/embedded-wallet/effect-records.mjs';

test('the wallet exports the same history reader used for recovery', () => {
  assert.equal(walletHistory, deriveDispatchHistory);
});

test('each outcome answers one intent in an immutable lane with a reused pass id', () => {
  const event = (stage, phase) => Object.freeze({ kind: stage + '-' + phase, stage, passId: 'pass' });
  const signed = [Object.freeze({ kind: 'signing-started' }), Object.freeze({ kind: 'signed' })];
  const confirmation = [event('confirm', 'started'), event('confirm', 'acknowledged')];
  const send = event('broadcast', 'started');
  const withheld = event('broadcast', 'withheld');
  const read = records => deriveDispatchHistory(Object.freeze(records));
  const ready = { signed: true, neverDispatched: true, confirmation: 'acknowledged', mayBroadcast: true };
  assert.deepEqual(read([...signed, ...confirmation, send, withheld]), ready);
  assert.deepEqual(read([...signed, ...confirmation, send, send, withheld]), { ...ready, neverDispatched: false, mayBroadcast: false });
  assert.deepEqual(read([...signed, event('confirm', 'started'), ...confirmation]),
    { ...ready, confirmation: 'unknown', mayBroadcast: false });
});
