// Pre-sign checks for a testnet-tp1 Agreement CREATE before signing-started is saved:
// an earlier wallet order must be released (broadcast-accepted, same lane, anchorReceipt object,
// observation === 'native-read-visible', and a lower safe-integer nonce), and the record must fit
// the bound journal before the lane records signing-started. A refusal signs, saves and sends nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { transactionWallet } from '../helpers/tp1-transaction-wallet.mjs';
import { createDurableRecordStore, MAX_LANE_RECORDS } from '../../public/portal/embedded-wallet/effect-records.mjs';

const EARLIER_JOB = '9'.repeat(26), EARLIER_AGREEMENT = 'dacs3:agreement:' + EARLIER_JOB;
const releasedEarlier = (w, overrides = {}) => ({
  lane: w.nonceLane,
  stage: 'broadcast-accepted',
  nonce: 0,
  hash: 'c'.repeat(64),
  approved: { jobId: EARLIER_JOB, logicalAddress: EARLIER_AGREEMENT },
  signedTransaction: { hash: 'c'.repeat(64), content: { data: ['storageProgram', { metadata: { logicalAddress: EARLIER_AGREEMENT } }] } },
  anchorReceipt: { receiptVersion: '1', substrate: 'demos' },
  observation: 'native-read-visible',
  ...overrides,
});

const fillLane = async (w, count) => {
  const store = createDurableRecordStore({ indexedDB: w.indexedDB, locks: w.locks });
  const base = { operationId: 'purchase', lane: w.lane, pinVersion: w.binding.pinVersion, approvalRevision: 'rev', passId: 'pass-a' };
  await store.append(w.lane, 0, { ...base, kind: 'signed', workflow: 'dispatch', bytes: new Uint8Array([1]) });
  for (let rev = 1; rev < count; rev += 1) {
    await store.append(w.lane, rev, { ...base, kind: 'observed' });
  }
};

test('create: an unreleased earlier order refuses before signing-started, and the CREATE is signed once it is released', async (t) => {
  const cases = [
    ['missing receipt and observation', { anchorReceipt: undefined, observation: undefined }],
    ['pending observation', { observation: 'sr2-readback-pending' }],
    ['missing receipt', { anchorReceipt: undefined }],
    ['wrong lane', { lane: 'other-lane' }],
    ['equal nonce', { nonce: 1 }],
    ['higher nonce', { nonce: 2 }],
    ['missing nonce', { nonce: undefined }],
  ];
  for (const [label, overrides] of cases) {
    const w = await transactionWallet(t, 'create');
    w.journal.put(w.nonceLane, releasedEarlier(w, overrides));
    const refused = await w.send();
    assert.equal(refused.success, false, label);
    assert.equal(refused.error.code, 'tp1_earlier_order_pending', `${label}: ${JSON.stringify(refused)}`);
    assert.equal(refused.error.message, "This purchase can't go on because of an earlier order from this wallet. Nothing was signed or sent. You can start a new purchase when that earlier order is finished.", label);
    assert.equal(refused.data.state, 'held', label);
    assert.deepEqual([refused.data.hash, refused.data.nonce], [undefined, undefined], label);
    assert.deepEqual(w.rows(), [], `${label}: signing-started was not saved`);
    assert.equal(w.inputs.length, 0, `${label}: nothing was signed`);
    assert.deepEqual(w.posts, [], `${label}: nothing was sent`);

    // Once the earlier order is released and visible with a lower nonce, the same purchase succeeds.
    w.journal.put(w.nonceLane, releasedEarlier(w));
    const sent = await w.send();
    assert.equal(sent.success, true, `${label}: ${JSON.stringify(sent)}`);
    assert.equal(w.inputs.length, 1, label);
    assert.deepEqual(w.posts.map(({ extra }) => extra), ['confirmTx', 'broadcastTx'], label);
    w.restore();
  }
});

test('create: a released earlier order with receipt, native-read-visible observation and lower nonce proceeds', async (t) => {
  const w = await transactionWallet(t, 'create');
  w.journal.put(w.nonceLane, releasedEarlier(w));
  const answer = await w.send();
  assert.equal(answer.success, true, JSON.stringify(answer));
  assert.equal(w.inputs.length, 1);
  assert.deepEqual(w.posts.map(({ extra }) => extra), ['confirmTx', 'broadcastTx']);
  w.restore();
});

test('create: an effect lane whose saved signed record cannot be read is answered as unknown before the approval; its records stay and nothing is signed or sent', async (t) => {
  const w = await transactionWallet(t, 'create');
  await fillLane(w, MAX_LANE_RECORDS);
  const before = w.rows();
  const answer = await w.send();
  assert.equal(answer.success, false);
  assert.equal(answer.error.code, 'outcome_unknown', JSON.stringify(answer));
  assert.equal(answer.data.state, 'unknown', JSON.stringify(answer));
  assert.deepEqual(w.rows(), before);
  assert.deepEqual(w.prompts, [], 'no approval was asked');
  assert.equal(w.inputs.length, 0);
  assert.deepEqual(w.posts, []);
  w.restore();
});
