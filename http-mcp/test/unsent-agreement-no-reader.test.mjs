// Without a signed-lane reader, endAgreement, endRetired and releaseUnsentAgreement end nothing and free nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

const { endAgreement, endRetired, releaseUnsentAgreement } = await import('../src/sdk/unsent-agreement.mjs');

const ACCOUNT = 'acc_no_reader';
const PURCHASE = 'pur_no_reader';
const WALLET = '0x' + '1'.repeat(64);
const HASH = 'a'.repeat(64);

test('without a signed-lane reader nothing ends and nothing is freed', async (t) => {
  const now = () => Date.parse('2026-12-01T12:00:00.000Z');
  const operation = Object.freeze({
    id: PURCHASE,
    kind: 'purchase',
    status: 'agreement_pending',
    expiresAt: '2026-12-01T11:00:00.000Z',
    terms: { buyer: { wallet: WALLET } },
    state: { protocol: {} },
  });
  let transitions = 0;
  let ends = 0;
  let acts = 0;
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const ops = {
    get: (accountId, operationId) => (accountId === ACCOUNT && operationId === PURCHASE ? operation : null),
    listPurchasesOfWallet: (accountId, wallet) => (accountId === ACCOUNT && wallet === WALLET ? [operation] : []),
    history: () => [{ seq: 1, at: '2026-12-01T10:00:00.000Z', type: 'protocol_wallet_anchor_intent', data: {} }],
    transition() { transitions += 1; throw new Error('unexpected transition'); },
  };
  const delivery = {
    releaseRecord: ({ operationId }) => ({ operationId, complete: true, delivery: { state: 'issued', requestHash: HASH } }),
  };

  for (const laneOption of [{}, { signedLane: undefined }, { signedLane: null }]) {
    for (const why of ['start', 'agreement', 'expired', 'withdrawn']) {
      const ended = endAgreement({ db, ops, delivery, ...laneOption, accountId: ACCOUNT, operationId: PURCHASE, why, now });
      assert.deepEqual(ended, { state: 'record-unreadable', page: 'agreement' });
    }
    assert.equal(endRetired({ ops, ...laneOption, accountId: ACCOUNT, operationId: PURCHASE, now }), false);
    const released = await releaseUnsentAgreement({
      act: async () => { acts += 1; return { retired: true }; },
      end: () => { ends += 1; return { state: 'ended' }; },
      delivery,
      ...laneOption,
      ops,
      accountId: ACCOUNT,
      wallet: WALLET,
      now,
      pathHeld: () => false,
      stopped: () => false,
    });
    assert.deepEqual(released, { state: 'record-unreadable', purchaseId: PURCHASE });
  }
  assert.deepEqual([transitions, ends, acts], [0, 0, 0]);
});
