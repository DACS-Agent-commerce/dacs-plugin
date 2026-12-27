// Exercise the client's approval comparison with real native projections on either side of a new block.
import assert from 'node:assert/strict';
import test from 'node:test';
import { NODE_VERSION } from '../helpers/node-version.mjs';

const client = import.meta.resolve('@kynesyslabs/dacs-client');
const { createPaidApproval } = await import(new URL('./wallet/paid-approval.mjs', client).href);
const { EmbeddedWalletError, projectPaidWrite, TRANSPORT_PROFILE } = await import(new URL('./public/portal/embedded-wallet/sdk-provider.mjs', client).href);
const address = '0x' + '1'.repeat(64), recipient = '0x' + '2'.repeat(64);
const feeCeilingOs = '10000000000';

function approval() {
  let now = 1_800_000_000_000, request, calls = 0;
  const node = {
    getNetworkInfo: { chainId: 1, nodeVersion: NODE_VERSION, forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } } },
    getNetworkParameters: { networkFee: 1, rpcFee: 0 }, getAddressNonce: 0, getLastBlockNumber: 1,
  };
  const transaction = (to, amount) => ({ method: 'sendTransaction', params: [{ hash: '', content: {
    type: 'native', from: address, to, amount, data: ['native', { nativeOperation: 'send', args: [to, amount] }], nonce: 1, timestamp: now,
  } }] });
  request = transaction(recipient, '1000000000');
  const wallet = createPaidApproval({
    session: { getPublicAccount: () => ({ address }) }, clock: { now: () => now }, feeCeilingOs, EmbeddedWalletError,
    transactionTransport: { profile: TRANSPORT_PROFILE, network: 'testnet', rpcUrl: 'https://example.invalid' },
    transport: {
      pins: { network: 'testnet' }, inspectWalletNonceLane: () => null, observeBinding: () => ({}),
      readRpc: (_, { params }) => ({ result: 200, response: node[params[0].message] }),
    },
    // The client freezes the source request. Vary only the input to its planner on the second projection.
    projectPaidWrite(input) {
      calls++;
      return projectPaidWrite({ ...input, request, transaction: request.params[0] });
    },
  }).viewFor(null, () => assert.fail('unexpected send'));
  return {
    node, wallet, calls: () => calls, preview: () => wallet.preparePaidWrite(request, { feeCeilingOs }),
    amount() { request = transaction(recipient, '2000000000'); },
    payee() { request = transaction('0x' + '3'.repeat(64), '1000000000'); },
    nonce() { node.getAddressNonce++; },
    fee() { node.getNetworkParameters.networkFee++; },
    expiry(end) { now = end + 1; },
  };
}

for (const field of ['amount', 'payee', 'nonce', 'fee', 'expiry']) {
  test(`a new block preserves the payment approval check for ${field}`, async () => {
    const world = approval(), { content, prepared, expiresAt } = await world.preview();
    assert.equal(Object.hasOwn(content.content, 'referenceBlock'), false);
    world.node.getLastBlockNumber++;
    world[field](expiresAt);
    await assert.rejects(world.wallet.authorizePaidWrite(prepared, content), { code: field === 'expiry' ? 'paid_approval_expired' : 'paid_approval_stale' });
    assert.equal(world.calls(), field === 'expiry' ? 1 : 2);
    if (field !== 'expiry') await assert.rejects(world.wallet.authorizePaidWrite(prepared, content), { code: 'paid_approval_used' });
  });
}

test('two blocks give the same approval and distinct transaction heights', async () => {
  const world = approval(), first = await world.preview();
  world.node.getLastBlockNumber++;
  const second = await world.preview();
  assert.deepEqual(second.content, first.content);
  assert.deepEqual([first.signedContent.reference_block, second.signedContent.reference_block], [1, 2]);
  assert.ok(await world.wallet.authorizePaidWrite(first.prepared, second.content));
});
