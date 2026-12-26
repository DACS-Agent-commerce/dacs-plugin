import test from 'node:test';
import assert from 'node:assert/strict';
import { SCOPES } from '../src/auth/scopes.mjs';
import { createMcpServerFactory } from '../src/mcp/server.mjs';
import { CHAIN_UNPROVEN_TEXT, NODE_CHANGED_TEXT } from '../src/sdk/purchase-refusals.mjs';

test('verify_deal uses the current observation and keeps the changed-node warning on a held purchase', async (t) => {
  const operation = { id: 'TEST', accountId: 'owner', status: 'broadcast_reported', termsHash: 'a'.repeat(64),
    terms: { network: 'testnet', rail: 'demos-native:DEM', buyer: { wallet: 'buyer' }, seller: { claim: 'seller', payee: 'payee' },
      listing: { listingId: 'listing', version: 1, contentHash: 'b'.repeat(64) }, price: { amount: '1', amountOs: '1000000000' },
      approvalExpiresAt: new Date(0).toISOString() } };
  const shown = Object.freeze({ status: operation.status, held: true, nodeChanged: true, chainUnproven: true });
  let verification;
  const server = createMcpServerFactory({
    config: { publicOrigin: 'https://plugin.test' }, logger: { info() {}, error() {} },
    services: { accounts: { resolveFromToken: () => ({ id: operation.accountId }) }, ops: { get: () => operation },
      shownPurchase: () => shown, purchases: { verifyDeal: async () => ({ operation, verification }) } },
  })();
  t.after(() => server.close());
  const auth = { http: { authInfo: { scopes: [SCOPES.PURCHASES_WRITE], extra: { issuer: 'TEST', subject: 'TEST' } } } };
  async function verify(result, priorNotice) {
    verification = result;
    const reply = await server._registeredTools.verify_deal.handler({ operationId: operation.id }, auth);
    assert.equal(reply.isError, undefined, reply.content[0].text);
    const text = reply.content[0].text;
    for (const line of [reply.structuredContent.next, text]) {
      assert.equal(line.split(NODE_CHANGED_TEXT).length, 2, line);
      assert.equal(line.split(CHAIN_UNPROVEN_TEXT).length, priorNotice ? 2 : 1, line);
    }
    assert.match(text, /Payment status: unknown/);
    return text;
  }
  const outcome = 'readback_only';
  const included = await verify({ outcome, observation: { status: 'included' }, termsMatch: true }, false);
  assert.match(included, /This payment matches your purchase, but it is not saved on it yet/);
  await verify({ outcome, observation: { status: 'pending' } }, false);
  await verify({ outcome, observation: { status: 'unavailable' } }, true);
  await verify({ outcome }, true);
});
