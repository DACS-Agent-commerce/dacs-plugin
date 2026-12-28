import test from 'node:test';
import { savedAgreement } from './helpers/saved-agreement.mjs';
import assert from 'node:assert/strict';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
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
  const planned = savedAgreement({ generatedAt: at });
  const terms = { ...operation.terms, approvalExpiresAt: expiresAt, protocol: { profile: 'test', jobId: planned.draft.jobId } };
  const status = 'agreement_pending', key = { idempotencyKey: 'TEST-repeated' };
  const protocol = { stage: 'agreement-signing', revision: 1, planned };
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
  const planned = savedAgreement(), signatures = { agreement: 'TEST-signed' };
  operation.terms.protocol.jobId = planned.draft.jobId;
  let saved;
  const delivery = { releaseRecord: ({ operationId }) => ({ operationId, complete: true, delivery: saved }) };
  services.shownPurchase = args => shownPurchase({ ...args, ops: { get: () => operation }, delivery, now: Date.now });
  saved = { state: 'issued', requestHash: 'a'.repeat(64) };
  operation.state.protocol = { stage: 'agreement-signing', revision: 1, planned, signatures, walletAnchorClaimed: true };
  const issued = await server._registeredTools.get_purchase_status.handler({ operationId: operation.id }, ctx);
  assert.match(issued.structuredContent.next, /one request for this Agreement CREATE was made and is never made again/);
  assert.equal(issued.structuredContent.next, services.purchases.portalEvidence(operation).protocol.next);
  for (const state of ['issued', 'claimed', 'retired']) for (const record of [{ planned, signatures }, { planned }, { signatures }, { signatures: {} }]) {
    operation.state.protocol = { stage: 'agreement-signing', revision: 1, ...record };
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
  const planned = savedAgreement();
  operation.terms.protocol.jobId = planned.draft.jobId;
  for (const step of [{ sessionDelegation: { signature: 'TEST' } }, { buyerBundle: {} }, { stage: 'agreement-signing', planned, revision: 1 }]) {
    operation.state.protocol = { stage: 'identity', ...step };
    const answer = await server._registeredTools.prepare_purchase.handler({ idempotencyKey: 'TEST' }, ctx);
    assert.match(answer.content[0].text, /awaiting the Agreement.*not paid/);
    assert.doesNotMatch(answer.content[0].text, /nothing signed/i);
  }
});

test('chat holds missing, contradictory and later proposal records on every read', async t => {
  const { operation, services } = setup({ current: true });
  const server = createMcpServerFactory({ config, services, logger })();
  t.after(() => server.close());
  operation.status = 'agreement_pending';
  const planned = savedAgreement(), revision = 9;
  operation.terms.protocol.jobId = planned.draft.jobId;
  const path = '/dacs/v1/agreements/proposals';
  const requests = agreementHash => {
    const bytes = Buffer.from(JSON.stringify({ proposal: { agreementHash } }));
    return { [path]: { path, bodyB64: bytes.toString('base64url'), bodyHash: sha256Hex(bytes),
      attemptId: 'TEST-attempt', attempts: 1, clearAttempts: 0 } };
  };
  const signatures = { agreement: 'TEST-signed' }, sellerRequests = requests(planned.plan.agreementHash);
  const base = { stage: 'agreement-signing', planned, revision };
  const read = async (patch, expected) => {
    operation.state.protocol = { ...base, ...patch };
    for (const [name, args] of [['prepare_purchase', { idempotencyKey: 'TEST' }], ['get_purchase_status', { operationId: operation.id }], ['verify_deal', { operationId: operation.id }]]) {
      const answer = await server._registeredTools[name].handler(args, ctx);
      for (const text of [answer.content[0].text, answer.structuredContent.next, answer.structuredContent.protocol.next]) {
        assert.match(text, expected, name);
        assert.doesNotMatch(text, /review and sign|sign the (original )?Agreement|nothing signed|TEST-signed/i);
      }
    }
  };
  await read({ signatures, sellerRequests }, /signature is saved.*seller has not answered/i);
  const { plan } = planned, { agreementHash, planHash } = plan;
  const { buyer, seller } = Object.fromEntries(plan.requiredSigners.map(s => [s.role, s.party]));
  const value = Buffer.alloc(64, 1).toString('base64url');
  const hash = data => sha256Hex(canonicalize(data));
  const contribution = { contributionVersion: '1', planHash, role: 'buyer', party: buyer, signature: { party: buyer, algorithm: 'ed25519', value } };
  const material = { proposalVersion: '1', plan, buyerContribution: { ...contribution, contributionHash: hash(contribution) } };
  const proposalHash = hash(material);
  const transportIdentity = { jobId: planned.draft.jobId, agreementHash, planHash, buyer, seller, proposalHash };
  const bytes = Buffer.from(JSON.stringify({ proposal: { ...material, proposalHash }, transportIdentity }));
  const record = { ...sellerRequests[path], bodyB64: bytes.toString('base64url'), bodyHash: sha256Hex(bytes) };
  const full = { agreementTransportIdentity: transportIdentity, sellerRequests: { [path]: record }, signatures: { agreement: value } };
  await read(full, /signature is saved.*seller has not answered/i);
  await read({ ...full, signatures: { agreement: Buffer.alloc(64, 2).toString('base64url') } }, /on hold/i);
  await read({ ...full, sellerRequests: { [path]: { ...record, bodyHash: 'other' } } }, /on hold/i);
  await read({ signatures, sellerRequests, walletAnchorClaimed: true }, /saved order status/i);
  for (const patch of [
    { sellerRequests, walletAnchorClaimed: true }, { sellerRequests }, { planned: undefined }, { revision: '9' },
    { signatures, planned: { ...planned, agreementMessage: undefined } }, { signatures, planned: { draft: planned.draft } },
    { signatures, sellerRequests: requests('other') }, { signatures, sellerRequests: { [path]: { ...sellerRequests[path], attemptId: ' ' } } },
    { signatures: { agreement: ' ' } }, { signatures, walletAnchorClaimed: 'true' },
    { stage: 'identity', sellerRequests }, { stage: 'agreement-anchored', planned: undefined },
    { agreementTransportIdentity: { agreementHash: ' ' } }, { walletAnchorReceipt: {} },
  ]) await read(patch, /on hold.*check the saved purchase/i);
  services.ops.history = () => [{ type: 'protocol_agreement_signed' }];
  await read({}, /on hold.*check the saved purchase/i);
});
