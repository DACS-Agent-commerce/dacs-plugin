import assert from 'node:assert/strict';
import test from 'node:test';
import { NODE_VERSION } from '../helpers/node-version.mjs';

const client = import.meta.resolve('@kynesyslabs/dacs-client');
const { buildNativeTransferPayload } = await import(new URL('./dacs/wallet-transactions.mjs', client));
const { createPaidApproval } = await import(new URL('./wallet/paid-approval.mjs', client));
const { EmbeddedWalletError, projectPaidWrite, TRANSPORT_PROFILE } = await import(new URL('./public/portal/embedded-wallet/sdk-provider.mjs', client));

// Vary one input to the client's planner on recheck. The client's saved request and the buyer's answer stay frozen.
for (const field of ['height only', 'amount', 'payee', 'nonce', 'fee', 'expiry']) {
  test(`paid approval at the next block with ${field}`, async () => {
    const payment = { from: '0x' + 'a'.repeat(64), to: '0x' + 'b'.repeat(64), amountOs: '1000000000', nonce: 2, timestamp: 1000, encoding: 'os-string' };
    const request = () => ({ method: 'sendTransaction', params: [buildNativeTransferPayload(payment)] });
    const feeCeilingOs = '5000000000', fee = { networkFee: 1, rpcFee: 0 };
    let now = 1000, height = 7, projections = 0, sends = 0;
    const approval = createPaidApproval({
      session: { getPublicAccount: () => ({ address: payment.from }) },
      transport: {
        pins: { network: 'testnet', chainIdentity: 'c'.repeat(64) },
        inspectWalletNonceLane: () => null, observeBinding: () => null,
        readRpc: (_, { params: [{ message }] }) => ({ result: 200, response: {
          getNetworkInfo: { chainId: 1, nodeVersion: NODE_VERSION, forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } } },
          getLastBlockNumber: height, getAddressNonce: payment.nonce - 1, getNetworkParameters: fee,
        }[message] }),
      },
      transactionTransport: { profile: TRANSPORT_PROFILE, network: 'testnet', rpcUrl: 'http://127.0.0.1/' },
      clock: { now: () => now }, feeCeilingOs, EmbeddedWalletError,
      projectPaidWrite(input) {
        projections++;
        if (projections === 1) return projectPaidWrite(input);
        const next = request();
        return projectPaidWrite({ ...input, request: next, transaction: next.params[0] });
      },
    });
    const view = approval.viewFor(null, () => { sends++; });
    const preview = await view.preparePaidWrite(request(), { feeCeilingOs });
    assert.equal(Object.hasOwn(preview.content.content, 'referenceBlock'), false);
    assert.equal(preview.signedContent.reference_block, height);
    height++;
    if (field === 'amount') payment.amountOs = '2000000000';
    if (field === 'payee') payment.to = '0x' + 'd'.repeat(64);
    if (field === 'nonce') payment.nonce++;
    if (field === 'fee') fee.networkFee++;
    if (field === 'expiry') now = preview.expiresAt + 1;
    const permit = view.authorizePaidWrite(preview.prepared, preview.content);
    if (field === 'height only') assert.ok(await permit);
    else await assert.rejects(permit, { code: field === 'expiry' ? 'paid_approval_expired' : 'paid_approval_stale' });
    assert.equal(projections, field === 'expiry' ? 1 : 2);
    assert.equal(sends, 0);
  });
}
