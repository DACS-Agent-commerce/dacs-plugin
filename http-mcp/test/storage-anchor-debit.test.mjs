import test from 'node:test';
import assert from 'node:assert/strict';
import { createSdkWalletSession } from '../public/portal/embedded-wallet/sdk-provider.mjs';
import { anchorRequest, memoryAnchorJournal, startAnchorFixture } from './helpers/dacs-storage-anchor-wallet-fixture.mjs';
import { installLoopbackOnlyGuard } from './helpers/embedded-wallet-flow-fixtures.mjs';

installLoopbackOnlyGuard();
globalThis.window ??= globalThis;
globalThis.document ??= { baseURI: 'http://127.0.0.1/portal/assets/embedded-wallet/', currentScript: null };
globalThis.location ??= new URL('http://127.0.0.1/portal/assets/embedded-wallet/index.html');
const { Demos, Identities, validateMnemonic } = await import('../public/portal/embedded-wallet/demos-runtime.mjs');

for (const postFork of [false, true]) {
  test(`the anchor journal keeps the complete approved debit in OS for both stages (${postFork ? 'post' : 'pre'}-fork)`, async t => {
    const chain = await startAnchorFixture({ postFork, networkFee: 2, rpcFee: postFork ? 0 : 3 });
    t.after(() => chain.close());
    const journal = memoryAnchorJournal();
    const writes = [];
    const network = 'testnet';
    let displayedTotal;
    const session = createSdkWalletSession({
      DemosCtor: Demos, IdentitiesCtor: Identities, validateMnemonic,
      approve: async ({ content }) => {
        displayedTotal = content.debit.totalOs;
        return true;
      },
      transactionTransport: { profile: 'simulated-loopback', network, rpcUrl: chain.url + '/portal/api/wallet-rpc' },
      anchorJournal: { ...journal, put(lane, record) {
        writes.push(structuredClone(record));
        return journal.put(lane, record);
      } },
    });
    t.after(() => session.lock());
    const { address } = await session.create();
    const result = await session.request({ method: 'sendTransaction', params: [anchorRequest(address, network)] });
    assert.equal(result.success, true, result.error?.message);
    assert.deepEqual(writes.map(record => record.stage), ['broadcast-started', 'broadcast-accepted']);
    for (const { stage, approved } of writes) {
      await t.test(stage, () => {
        assert.deepEqual(approved.debit, {
          storageFeeOs: '1000000000', gasOs: '1000000000', networkFeeOs: '2000000000',
          rpcFeeOs: postFork ? '0' : '3000000000', additionalFeeOs: '0', totalOs: postFork ? '4000000000' : '7000000000',
        });
        assert.equal(approved.debit.totalOs, displayedTotal);
        assert.equal(approved.debit.storageFeeOs, approved.storageFeeOs);
      });
    }
  });
}
