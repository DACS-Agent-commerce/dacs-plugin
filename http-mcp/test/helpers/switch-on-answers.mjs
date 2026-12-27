// Gets every answer of the routes that a server with SDK purchases on adds: its startup state, the testnet authority and the
// Agreement CREATE delivery. The servers and routes are real. The node, the wallet and the clock are the test's own.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import * as recorderNamespace from '@kynesyslabs/dacs-client/purchase/evidence-recorder';
import { loadConfig } from '../../src/config.mjs';
import { createWalletRpcRouter } from '../../src/portal/wallet-rpc.mjs';
import { HOSTILE, freshFetch } from './hostile-text.mjs';
import { START_ROUTES, startBody } from './start-routes.mjs';
import { FIXTURE_CHAIN, accountOf, postJson, seedHandoffPurchase, switchOnHarness, tp1Node } from './switch-on-world.mjs';
import { testCreateAdmission } from './create-grant.mjs';
import { SIGNED_HASH, deliveryWorld, serveDelivery, signedHistory } from './create-delivery-world.mjs';
import { claimEvidence, mountEvidence } from './create-evidence-world.mjs';
import { linkedUser } from './flows.mjs';
import { testClock } from './relay-world.mjs';

const purchase = 'portal:POST /portal/api/purchase/:id/', create = purchase + 'agreement-create/';
const health = 'portal:GET /health', authority = 'portal:GET /portal/api/tp1/authority', profile = 'portal:POST /portal/api/embedded-wallet/profile';
const env = { DACS_INTENT_APPROVAL: 'on' }, settings = { embeddedWallet: { writes: 'testnet-tp1', githubApiOrigin: null } };
const read = async (origin, path, init) => { const response = await freshFetch(origin + path, init); return { status: response.status, body: await response.json() }; };
/** The answer of one helper that puts the status among the members. */
const apart = ({ status, ...body }) => ({ status, body });

export async function openSwitchOn(t) {
  const clock = testClock();
  return { clock, ...await switchOnHarness(t, { settings, env, appOptions: { recorderNamespace, now: clock.now } }) };
}

/** `see(id, { status, body }, label)` takes each answer. `label` names one of several answers with the same members. */
export async function driveSwitchOn(t, { h, node, clock }, see) {
  see(health, await read(h.origin, '/health'));
  see(profile, await postJson(h, '/portal/api/embedded-wallet/profile', {}));
  see(authority, await read(h.origin, '/portal/api/tp1/authority'));
  // The node's answer takes longer than an observation may be old.
  node.mode = 'gated';
  node.reset();
  const late = read(h.origin, '/portal/api/tp1/authority');
  await node.requested;
  clock.at += 3_600_000;
  node.mode = 'answer';
  node.release();
  see(authority, await late, '409-error-1');
  node.mode = 'unreachable';
  see(authority, await read(h.origin, '/portal/api/tp1/authority'));
  node.mode = 'answer';

  const { switchOn, clientJournal, accounts } = h.app.services, ports = switchOn.createSwitchOnEvidencePorts({ journal: clientJournal });
  const first = await claimEvidence({ h, clock, ports }), journal = async request => see(create + 'journal', apart(await request));
  const record = { ...first.first, signedTransaction: { hash: first.hash, content: HOSTILE.instruction } };
  await journal(first.get());
  // The first record, the same one again, and the one that follows it.
  for (const next of [record, record, { ...record, stage: 'broadcast-accepted' }]) await journal(first.put(next));
  await journal(first.get());
  see(create + 'result', apart(await first.result()));
  const second = await claimEvidence({ h, clock, ports }, { nonce: 2 });
  see(create + 'retire', apart(await second.send('retire', { hash: null, history: [] })));
  for (const recorder of [null, { recordWalletResult: async () => ({ status: 'evidence_limit', count: 8 }) }]) {
    const origin = await mountEvidence(t, { ...ports, journal: null, accounts, recorder, now: clock.now });
    see(create + 'result', apart(await first.send('result', first.report, first.capability, origin)));
  }
  const errors = [await first.send('journal', { op: 'get', lane: first.lane }, 'wrong'), await first.send('journal', '{'), await first.send('result', ' '.repeat(300_000))];
  assert.deepEqual(errors.map(answer => answer.status), [404, 400, 413]);
  for (const answer of errors) see('portal:delivery-error', apart(answer));

  h.app.db.prepare = () => { throw new Error('closed'); };
  try { see(health, await read(h.origin, '/health')); } finally { delete h.app.db.prepare; }
  await driveRefused(t, see);
  await driveHeld(t, see);
}

/** A server whose node shows another chain refuses each route that reads the purchase first, with the code of its start. */
async function driveRefused(t, see) {
  const { h } = await switchOnHarness(t, { node: tp1Node({ chainIdentity: FIXTURE_CHAIN }), settings, env, appOptions: { recorderNamespace } });
  const user = await linkedUser(h), { id, token } = seedHandoffPurchase(h, { accountId: accountOf(h, user), wallet: user.wallet.address });
  const shown = await read(h.origin, '/health');
  assert.equal(shown.body.sdkPurchases.binding.state, 'refused');
  see(health, shown);
  for (const route of ['protocol/recheck', ...START_ROUTES]) {
    const body = START_ROUTES.includes(route) ? startBody(route, { token, address: user.wallet.address }) : { token };
    const answer = await postJson(h, '/portal/api/purchase/' + id + '/' + route, body);
    assert.deepEqual([answer.status, answer.body.error], [409, shown.body.sdkPurchases.binding.code], route);
    see('portal:error-body', answer);
  }
  // Nothing records a wallet's report on this server.
  const report = await postJson(h, '/portal/api/purchase/' + id + '/report', { token, walletError: 'declined' });
  assert.deepEqual([report.status, report.body.error, report.body.details.reason], [503, 'not_configured', shown.body.sdkPurchases.binding.code]);
  see('portal:error-body', report);
}

/** The held testnet profile, which announces a network and writes nothing. */
async function driveHeld(t, see) {
  const config = loadConfig({ DACS_PUBLIC_ORIGIN: 'https://plugin.test', DACS_OAUTH_COOKIE_KEYS: 'k'.repeat(64), DACS_DATA_DIR: '/TEST-not-opened', DACS_EMBEDDED_WALLET_WRITES: 'testnet-held',
    DACS_CHAIN_RPC_URL: 'https://node.test', DACS_CHAIN_NETWORK: 'demos-testnet' });
  const server = express().use(createWalletRpcRouter({ config })).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  see(profile, await read('http://127.0.0.1:' + server.address().port, '/portal/api/embedded-wallet/profile', { method: 'POST' }));
}

/** The challenge, claim and recovery pass of one CREATE delivery, and one refusal of them. */
export async function driveDelivery(t, see) {
  const world = deliveryWorld(), token = 'purchase';
  world.signedAdmission = testCreateAdmission({ ...world, now: world.clock.now }).admission;
  t.after(() => world.close());
  assert.equal((await world.send()).error.code, 'outcome_unknown');
  const post = await serveDelivery(t, world), { feeCeilingOs } = world.delivery.forOperation('purchase');
  const late = await post('claim', { token, challengeId: 'none', signature: 'none', feeCeilingOs });
  assert.deepEqual([late.status, late.body.delivery.state], [409, 'expired']);
  see(create + 'claim', late);
  const start = world.start(), { portalOperation } = world.purchases;
  world.purchases.portalOperation = () => { throw Object.assign(new Error('TEST'), { code: 'not_configured' }); };
  const unread = await post('challenge', { token, start: start.id });
  world.purchases.portalOperation = portalOperation;
  assert.deepEqual(unread, { status: 503, body: { error: 'not_configured', message: 'not_configured' } });
  see('portal:delivery-error', unread);
  world.gateState.cause = 'binding_unreadable';
  const refused = await post('challenge', { token, start: start.id });
  world.gateState.cause = null;
  assert.deepEqual([refused.status, refused.body.cause], [409, 'binding_unreadable']);
  see('portal:delivery-error', refused);
  const challenge = await post('challenge', { token, start: start.id });
  see(create + 'challenge', challenge);
  const claim = { token, challengeId: challenge.body.challengeId, signature: world.wallet.signHex(challenge.body.message), feeCeilingOs: challenge.body.delivery.feeCeilingOs };
  const claimed = await post('claim', claim);
  see(create + 'claim', claimed);
  // The same claim again says only where the delivery stands.
  see(create + 'claim', await post('claim', claim));
  const recovery = { ...world.starts.issue(world.load(), world.wallet.address), recovery: true };
  Object.assign(world.starts, { get: () => recovery, current: () => recovery });
  const { journalCapability: journal } = claimed.body;
  const pass = await post('pass', { token, start: recovery.id, hash: SIGNED_HASH, history: signedHistory }, { journal });
  assert.equal(pass.status, 200, pass.body.error);
  see(create + 'pass', pass);
  see(create + 'resume', await post('resume', { token, start: recovery.id }, { journal }));
}
