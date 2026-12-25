// What the server answers about a purchase whose payment is confirmed: the history names the confirmed hash, and the saved
// signed copy stays in the database. The chat's tools, the purchase page and the log are read over the real stores, the
// installed client's purchase service, the chat server and the page's router.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import './helpers/lift-purchase-hold.mjs';

const { sha256Hex } = await import('@kynesyslabs/dacs');
const { createAccountService } = await import('../src/accounts.mjs');
const { SCOPES } = await import('../src/auth/scopes.mjs');
const { createMcpServerFactory } = await import('../src/mcp/server.mjs');
const { sellerContentForModel } = await import('../src/mcp/seller-content.mjs');
const { createPortalRouter } = await import('../src/portal/routes.mjs');
const { RelayAccessError } = await import('../src/wallet/relay-access.mjs');
const { createSignedLaneReader } = await import('../src/wallet/signed-relay-admission.mjs');
const { sellerValue } = await import('./helpers/model-report.mjs');
const { PUBLIC_ORIGIN } = await import('./helpers/relay-world.mjs');
const { signedWorld } = await import('./helpers/signed-relay-world.mjs');
const { COPY_EVENT, buildChainReader, completeTerms, confirmWithoutBroadcast, copyEvents, digest, makePurchaseService } = await import('./helpers/confirmed-copy-world.mjs');

const READ_ONLY = { http: { authInfo: { scopes: [SCOPES.ACCOUNT_READ], extra: { issuer: 'wallet', subject: 'acct-relay' } } } };
const VIEWS = [{}, { showcaseLedger: true }, { showcaseReportView: true }];
// No answer about a purchase repeats this many characters of the signed content in a row; an address alone is shorter.
const RUN = 90;

/** Fails when `answer` holds the signature, a member of the saved record or a run of the signed content, escaped or not. */
function assertNoCopy(answer, { tx, relay }, label) {
  const text = (typeof answer === 'string' ? answer : JSON.stringify(answer)).replaceAll('\\', '');
  const signature = tx.signature.data, content = JSON.stringify(tx.content);
  for (let at = 0; at < signature.length; at += 16) assert.ok(!text.includes(signature.slice(at, at + 16)), `${label}: a part of the signature`);
  for (const name of ['transaction', 'capabilityHash', 'canonicalHash', ...Object.keys(tx.content).filter((key) => /_/.test(key))]) {
    assert.ok(!text.includes(`"${name}"`), `${label}: the member ${name}`);
  }
  for (const [name, value] of Object.entries({ capability: relay.capability, capabilityHash: relay.capabilityHash, canonicalHash: digest(tx) })) {
    assert.ok(!text.includes(value), `${label}: the value of ${name}`);
  }
  for (let at = 0; at + RUN <= content.length; at += 1) assert.ok(!text.includes(content.slice(at, at + RUN)), `${label}: signed content`);
}

/** Opens the purchase page's token for the seeded purchase, whose saved token hash belongs to the test world. */
function openPage(s) {
  const token = s.w.ops.handoffTokenFor('purchase');
  s.w.db.prepare("UPDATE operations SET handoff_token_hash=? WHERE id='purchase'").run(sha256Hex(`dacs-handoff-hash:${token}`));
  return token;
}

/** The chat's read-only tools and the page's reads over the world as it is open now, all writing to the world's log. */
async function surfaces(t, s) {
  const { reader, close } = await buildChainReader(s, { useRealSource: true });
  t.after(close);
  const { service: client } = makePurchaseService(s, reader), accounts = createAccountService({ db: s.w.db }), token = openPage(s);
  // As the composition does, the evidence of a purchase is read by its id and its own token.
  const service = { ...client, portalEvidence: ({ id }) => client.portalEvidence(id, s.w.ops.handoffTokenFor(id)) };
  const chat = async (view, name, args) => {
    const server = createMcpServerFactory({ config: { publicOrigin: PUBLIC_ORIGIN, authMode: 'fixture', ...view }, logger: s.logger,
      services: { accounts, agents: { list: () => [] }, purchases: service, ops: s.w.ops } })();
    try {
      const result = await server._registeredTools[name].handler(args, READ_ONLY);
      assert.ok(!result.isError, JSON.stringify(result));
      return result;
    } finally { await server.close(); }
  };
  const app = express().use(createPortalRouter({ config: { publicOrigin: PUBLIC_ORIGIN, showcaseLedger: true, portalAutoAdvance: 'on' }, db: s.w.db, accounts,
    purchases: service, operations: s.w.ops, logger: s.logger, relayAccess: s.w.relayAccess, createDelivery: s.w.delivery, requestAccount: async () => s.state.account,
    nativeTransportFor: async () => { throw new RelayAccessError(); }, nativeProfile: {}, signedAdmission: s.w.admission, signedTransport: s.w.nativeTransport, signedLane: createSignedLaneReader({ db: s.w.db }), now: s.clock.now }));
  const listening = http.createServer(app);
  await new Promise((resolve) => listening.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { listening.close(resolve); listening.closeAllConnections(); }));
  const page = async (path, body = {}) => {
    const response = await fetch(`http://127.0.0.1:${listening.address().port}/portal/api/purchase/purchase/${path}`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, ...body }) });
    const answer = await response.json();
    assert.equal(response.status, 200, JSON.stringify(answer));
    return answer;
  };
  return { chat, page };
}

/** Reads every surface once and checks each answer, the history the chat gets and the stored record. */
async function readAll(s, p, { chat, page }, label) {
  for (const view of VIEWS) {
    const named = `${label}, ${Object.keys(view)[0] ?? 'plain'}`;
    const status = await chat(view, 'get_purchase_status', { operationId: 'purchase' });
    assertNoCopy(status, p, `${named}: get_purchase_status`);
    const { history } = status.structuredContent;
    assert.deepEqual(history.map(({ seq }) => seq), history.map((_event, index) => index + 1), `${named}: every event keeps its place`);
    assert.deepEqual(history.filter(({ type }) => type === COPY_EVENT).map(({ data }) => data), [{ confirmedHash: p.tx.hash }], named);
    const listed = await chat(view, 'get_account_status', {});
    assert.deepEqual(listed.structuredContent.purchases.map(({ operationId }) => operationId), ['purchase']);
    assertNoCopy(listed, p, `${named}: get_account_status`);
  }
  assertNoCopy(await page('view'), p, `${label}: the page's view`);
  const [saved, ...more] = copyEvents(s.w.db);
  assert.deepEqual([more.length, JSON.parse(saved.data).transaction], [0, p.tx], `${label}: the stored record is whole`);
}

test('the chat, the purchase list, the page and the log name a confirmed payment by its hash only, also after a restart and after it is settled', async (t) => {
  const s = await signedWorld(t);
  const { p } = await confirmWithoutBroadcast(s);
  completeTerms(s.w.db, { seller: { claim: 'did:demos:agent:' + 'c2'.repeat(32), payee: p.tx.content.to }, price: { amount: '25', amountOs: p.tx.content.amount },
    approvalExpiresAt: new Date(s.clock.now() + 3600_000).toISOString() });
  await readAll(s, p, await surfaces(t, s), 'confirmed');

  await s.restart();
  const restarted = await surfaces(t, s);
  await readAll(s, p, restarted, 'after a restart');

  s.node.applied.set(p.tx.hash, p.tx);
  const settled = await restarted.page('auto/recheck', { txHash: p.tx.hash });
  assert.equal(settled.status, 'settled_verified', JSON.stringify(settled));
  assertNoCopy(settled, p, 'the page\'s recheck');
  await readAll(s, p, restarted, 'settled');

  const lines = [...s.logger.lines, ...s.w.logger.lines];
  assert.ok(lines.some((line) => line.includes('mcp_tool')), 'the log was written');
  assertNoCopy(lines.join('\n'), p, 'the log');
});

test('the chat shows a confirmed hash as it is only when it is 64 lowercase hex characters, as it does a transaction hash', () => {
  const shown = (value) => sellerContentForModel({ history: [{ seq: 1, at: new Date(0).toISOString(), type: COPY_EVENT, data: { confirmedHash: value, txHash: value } }] },
    { purchase: true }).history[0].data;
  assert.deepEqual(shown('ab'.repeat(32)), { confirmedHash: 'ab'.repeat(32), txHash: 'ab'.repeat(32) });
  for (const value of ['ab'.repeat(31), 'AB'.repeat(32), `0x${'ab'.repeat(32)}`, 'pay again', 7, { hash: 'ab'.repeat(32) }]) {
    const { confirmedHash, txHash } = shown(value);
    assert.notDeepEqual(confirmedHash, value);
    assert.deepEqual(confirmedHash, txHash);
    assert.deepEqual(sellerValue(confirmedHash), value);
  }
});

test('the history of the operation store gives the confirmed copy\'s event with its hash only and every other event whole', async (t) => {
  const s = await signedWorld(t);
  const { p } = await confirmWithoutBroadcast(s);
  const rows = s.w.db.prepare("SELECT seq, at, type, data FROM operation_events WHERE operation_id='purchase' ORDER BY seq").all();
  assert.equal(rows.filter(({ type }) => type === COPY_EVENT).length, 1);
  assert.deepEqual(s.w.ops.history('purchase'), rows.map(({ seq, at, type, data }) => ({ seq, at, type, data: type === COPY_EVENT ? { confirmedHash: p.tx.hash } : JSON.parse(data) })));
});
