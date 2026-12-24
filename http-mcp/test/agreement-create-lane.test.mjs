import test from 'node:test';
import assert from 'node:assert/strict';
import { createLaneView, walletLane } from '../src/portal/agreement-create-lane.mjs';

const lane = '["testnet","chain","buyer"]';
const key = 'sr2/wallet/' + lane;

test('the wallet lane uses the network, chain identity and address in order', () => {
  assert.equal(walletLane({ network: 'testnet', chainIdentity: 'chain', address: 'buyer' }), lane);
});

test('missing and present reads use the same key as the wallet lock and return the work result', async () => {
  const receipt = { stage: 'broadcast-accepted', anchorReceipt: {} };
  const journal = {
    withWalletLock(k, work) { assert.equal(k, key); return work(); },
    get(k) { assert.equal(k, key); return this.value; },
  };
  const view = createLaneView({ journal });
  assert.equal(await view.get(lane), undefined);
  journal.value = receipt;
  assert.deepEqual(await view.withWalletLock(lane, () => view.get(lane)), receipt);
});

test('a busy wallet lock prevents work and preserves the cause for the route', async () => {
  const busy = Object.assign(new Error('busy'), { code: 'journal-busy' });
  const journal = { async withWalletLock(k) { assert.equal(k, key); throw busy; } };
  await assert.rejects(createLaneView({ journal }).withWalletLock(lane, assert.fail), error => error === busy);
});

for (const [stage, stored] of [['broadcast-started', 'broadcast-started'], ['broadcast-accepted', 'sr2-readback-pending']]) {
  test(`a ${stage} put writes and reads back the wallet key without changing the browser record`, async () => {
    const calls = [];
    const journal = {
      async put(k, value) { calls.push(['put', k, value]); this.value = structuredClone(value); },
      async get(k) { calls.push(['get', k]); return this.value; },
    };
    const record = Object.freeze({ lane, stage, nonce: 1 });
    await createLaneView({ journal }).put(lane, record);
    assert.deepEqual(calls, [['put', key, { lane, stage: stored, nonce: 1 }], ['get', key]]);
  });
}

test('absent, changed or reordered wallet readback rejects the write', async () => {
  const record = { lane, stage: 'broadcast-started', nonce: 1 };
  for (const value of [undefined, { ...record, nonce: 2 }, { nonce: 1, lane, stage: record.stage }]) {
    const view = createLaneView({ journal: { put() {}, get: () => value } });
    await assert.rejects(view.put(lane, record), { code: 'journal-error' });
  }
});
