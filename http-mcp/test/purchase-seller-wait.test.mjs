import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
import { createMcpServerFactory } from '../src/mcp/server.mjs';
import { openDatabase } from '../src/store/database.mjs';
import { createOperationStore } from '../src/operations.mjs';
import { shownPurchase } from '../src/sdk/unsent-agreement.mjs';
import { config, ctx, logger, setup } from './fixtures/mcp-seller-content.mjs';

test('preparation replay and purchase reads describe the same saved proposal beyond the seller answer window', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  let at = Date.now();
  const clock = () => new Date(at).toISOString();
  const { operation, services } = setup();
  const ops = createOperationStore({ db, handoffSecret: 'TEST'.repeat(10), now: () => at });
  db.prepare('INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, ?, ?, ?)').run('account', 'fixture', 'fixture', clock());
  const expiresAt = new Date(at + 3_600_000).toISOString();
  const terms = { ...operation.terms, approvalExpiresAt: expiresAt, protocol: { profile: 'test', jobId: 'TEST-job' } };
  const status = 'agreement_pending', key = { idempotencyKey: 'TEST-repeated' };
  const planned = { draft: { terms: { deadline: at + 3_600_000 } }, plan: { agreementHash: 'TEST-plan' } };
  const protocol = { stage: 'agreement-signing', planned };
  services.ops = ops;
  services.purchases.prepare = async ({ accountId, idempotencyKey }) => {
    const { operation: row, created } = ops.createIdempotent({ accountId, idempotencyKey, kind: 'purchase', request: key,
      status, terms, termsHash: 'TEST-terms', state: { protocol }, expiresAt });
    return { operation: row, created, approvalUrl: null };
  };
  services.purchases.status = (account, id) => ({ operation: ops.get(account, id), approval: null, history: ops.history(id), approvalUrl: null });
  services.purchases.verifyDeal = async ({ accountId, operationId }) => ({ operation: ops.get(accountId, operationId), verification: { outcome: 'readback_only' } });
  const server = createMcpServerFactory({ config, services, logger })();
  t.after(() => server.close());
  const call = (name, args) => server._registeredTools[name].handler(args, ctx);
  const first = await call('prepare_purchase', key);
  assert.match(first.content[0].text, /Review and sign/);
  const { operationId } = first.structuredContent;
  const path = '/dacs/v1/agreements/proposals', bytes = Buffer.from(JSON.stringify({ proposal: { agreementHash: planned.plan.agreementHash } }));
  const request = { path, bodyB64: bytes.toString('base64url'), bodyHash: sha256Hex(bytes), attemptId: 'TEST-attempt', attempts: 1, clearAttempts: 0 };
  const saved = { ...protocol, signatures: { agreement: 'TEST-signed' }, sellerRequests: { [path]: request } };
  ops.transition(operationId, status, status, { state: { protocol: saved }, event: 'protocol_proposal_started' });
  const before = ops.history(operationId);
  at += 301_000;
  assert.ok(at - Date.parse(before.at(-1).at) > 300_000);
  for (const [name, args] of [['prepare_purchase', key], ['get_purchase_status', { operationId }], ['verify_deal', { operationId }]]) {
    const reply = await call(name, args), result = reply.structuredContent;
    assert.equal(result?.operationId, operationId, reply.content[0].text);
    if (name === 'prepare_purchase') assert.equal(result.created, false);
    for (const text of [reply.content[0].text, result.next, result.protocol.next]) {
      assert.match(text, /signature is saved.*seller has not answered yet/i);
      assert.doesNotMatch(text, /nothing signed|sign the (original )?Agreement|TEST-signed/i);
    }
  }
  assert.deepEqual(ops.history(operationId), before);
  for (const extra of [{ proposalResult: {} }, { walletAnchor: {} }, { walletAnchorClaimed: true }]) {
    ops.transition(operationId, status, status, { state: { protocol: { ...saved, ...extra } } });
    const text = (await call('prepare_purchase', key)).content[0].text;
    assert.doesNotMatch(text, /nothing signed|sign the (original )?Agreement|seller has not answered yet/i);
  }
});

test('tools describe incomplete Agreement signature records as unknown', async t => {
  const { services, operation } = setup({ current: true });
  const server = createMcpServerFactory({ config, services, logger })();
  t.after(() => server.close());
  operation.status = 'agreement_pending';
  for (const signatures of [{}, { agreement: '' }, { agreement: 123 }, { agreement: 'TEST-unsigned-plan' }]) {
    operation.state.protocol = { stage: 'agreement-signing', signatures };
    const answer = await server._registeredTools.prepare_purchase.handler({ idempotencyKey: 'TEST' }, ctx);
    assert.match(answer.content[0].text, /Agreement signature status is unknown/);
    assert.doesNotMatch(answer.structuredContent.protocol.next, /signature is saved|seller has not answered|sign the Agreement/i);
  }
});

test('the saved order determines the Agreement guidance across purchase tools', async t => {
  const { operation, services } = setup({ current: true });
  const server = createMcpServerFactory({ config, services, logger })();
  t.after(() => server.close());
  operation.status = 'agreement_pending';
  operation.expiresAt = new Date(Date.now() + 60_000).toISOString();
  const planned = { draft: {} }, signatures = { agreement: 'TEST-signed' };
  let saved;
  const delivery = { releaseRecord: ({ operationId }) => ({ operationId, complete: true, delivery: saved }) };
  services.shownPurchase = args => shownPurchase({ ...args, ops: { get: () => operation }, delivery, now: Date.now });
  for (const state of ['issued', 'claimed', 'retired']) for (const record of [{ planned, signatures }, { planned }, { signatures }, { signatures: {} }]) {
    operation.state.protocol = { stage: 'agreement-signing', ...record };
    saved = { state, requestHash: 'a'.repeat(64) };
    for (const [name, args] of [['prepare_purchase', { idempotencyKey: 'TEST' }], ['get_purchase_status', { operationId: operation.id }], ['verify_deal', { operationId: operation.id }]]) {
      const answer = await server._registeredTools[name].handler(args, ctx);
      for (const text of [answer.content[0].text, answer.structuredContent.next, answer.structuredContent.protocol.next]) {
        assert.match(text, record.planned && record.signatures ? /saved order status/i : /signature status is unknown/i);
        assert.doesNotMatch(text, /seller has not answered|nothing signed|review and sign|TEST-signed/iu);
      }
    }
  }
});

test('preparation describes the unpaid Agreement after earlier Start signatures', async t => {
  const { operation, services } = setup({ current: true });
  const server = createMcpServerFactory({ config, services, logger })();
  t.after(() => server.close());
  operation.status = 'agreement_pending';
  for (const step of [{ sessionDelegation: { signature: 'TEST' } }, { buyerBundle: {} }, { stage: 'agreement-signing' }]) {
    operation.state.protocol = { stage: 'identity', ...step };
    const answer = await server._registeredTools.prepare_purchase.handler({ idempotencyKey: 'TEST' }, ctx);
    assert.match(answer.content[0].text, /awaiting the Agreement.*not paid/);
    assert.doesNotMatch(answer.content[0].text, /nothing signed/i);
  }
});
