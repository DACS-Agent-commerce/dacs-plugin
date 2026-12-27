import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize } from '@kynesyslabs/dacs';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { createPurchaseEvidenceRecorder } from '@kynesyslabs/dacs-client/purchase/evidence-recorder';
import { CREATE_JOURNAL_HEADER } from '../src/portal/agreement-create-delivery.mjs';
import { createAgreementCreateEvidenceRouter } from '../src/portal/agreement-create-evidence.mjs';
import { walletLane } from '../src/portal/agreement-create-lane.mjs';
import { createAgreementCreateRouter } from '../src/portal/agreement-create-routes.mjs';
import { createPortalRouter } from '../src/portal/routes.mjs';
import { deliveryWorld, signedHistory, SIGNED_HASH } from './helpers/create-delivery-world.mjs';
import { testCreateAdmission } from './helpers/create-grant.mjs';
import { TEST_FEE_LIMIT } from './helpers/fee-limits.mjs';
import { startHarness } from './helpers/harness.mjs';
import { testClock } from './helpers/relay-world.mjs';
import { saveTermsHash } from './helpers/saved-terms-hash.mjs';
import { seedHandoffPurchase } from './helpers/switch-on-world.mjs';
import { databaseRows, tenant } from './helpers/two-tenants.mjs';
import { linkSession } from './helpers/wallet-link.mjs';

const foreign = { origin: 'https://other.example', 'sec-fetch-site': 'cross-site' };
const json = 'application/json';
const plain = 'text/plain';
const form = 'application/x-www-form-urlencoded';

async function browserCookies(h, buyer) {
  const link = await buyer.call('start_wallet_link');
  assert.ok(link.ok);
  const opened = await linkSession(h.origin, link.value);
  // Include even the cookies scoped to the issuer and the link page.
  const cookies = [...buyer.jar.cookies.values(), ...opened.jar.cookies.values()];
  for (const name of ['_session', '_session.sig', 'dacs-wallet-link']) {
    assert.ok(cookies.some(entry => entry.name === name && entry.value), name);
  }
  return cookies.map(({ name, value }) => name + '=' + value).join('; ');
}

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agreement-create-'));
  const path = join(dir, 'app.sqlite');
  const w = deliveryWorld({ path, seed: false, clock: testClock(Date.now()), jobId: '1'.repeat(26) });
  const journal = openDurableWalletJournal({ path: join(dir, 'journal.sqlite'), mode: 'create' });
  const recorder = createPurchaseEvidenceRecorder({ admission: { binding: {}, currentLocal: () => null }, journal });
  let h;
  t.after(async () => {
    await h?.close();
    journal.close();
    w.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const calls = { purchase: 0, journal: 0, recorder: 0 };
  function counted(key, fn) {
    return (...args) => { calls[key]++; return fn(...args); };
  }
  const observed = { ...journal };
  for (const name of ['get', 'put', 'withWalletLock']) observed[name] = counted('journal', journal[name]);
  // Both routers use the app's passive handoff reader. The isolated delivery
  // fixture shares its database with the app and has no purchase transport.
  let readPurchase;
  const routerFactories = {
    portal: createPortalRouter,
    evidence(options) {
      readPurchase = counted('purchase', options.readPurchase);
      return createAgreementCreateEvidenceRouter({ ...options, readPurchase, journal: observed, recorder: {
        recordWalletResult: counted('recorder', recorder.recordWalletResult),
        resultHistory: counted('recorder', recorder.resultHistory),
      } });
    },
    agreementCreate(options) {
      return createAgreementCreateRouter({ ...options, delivery: w.delivery, starts: w.starts, challenges: w.challenges,
        relayAccess: w.relayAccess, signedAdmission: testCreateAdmission({ ...w, now: w.clock.now }).admission, purchases: { ...options.purchases, portalOperation: readPurchase } });
    },
  };
  h = await startHarness({ env: { DACS_DATABASE_PATH: path, DACS_INTENT_APPROVAL: 'on', DACS_SDK_PURCHASES: 'off' },
    appOptions: { routerFactories, now: w.clock.now } });
  assert.equal(h.app.services.switchOn, null);
  const buyer = await tenant(h, { wallet: w.wallet });
  const cookie = await browserCookies(h, buyer);
  const { network, jobId, contentHash, envelopeHash, logicalAddress } = w.request;
  const { id, token } = seedHandoffPurchase(h, { accountId: buyer.accountId, wallet: buyer.address, jobId,
    status: 'agreement_pending', terms: { network },
    state: { protocol: { stage: 'agreement-signing', planned: { plan: { agreementHash: 'agreement' } } } } });
  saveTermsHash(w.db, id);
  const operation = h.app.services.ops.get(buyer.accountId, id);
  const chainIdentity = 'c1'.repeat(32), nonce = 1;
  const request = { ...w.request, transaction: { content: { chainIdentity, nonce } } };
  const handoff = w.delivery.walletFactoryFor(id)();
  const queued = await handoff.request({ method: 'sendTransaction', params: [request] }, TEST_FEE_LIMIT);
  assert.equal(queued.error.code, 'outcome_unknown');
  const lane = walletLane({ network, chainIdentity, address: buyer.address });
  const record = { lane, stage: 'broadcast-started', hash: SIGNED_HASH, nonce, approved: { nonce, contentHash, envelopeHash, logicalAddress },
    signedTransaction: { hash: SIGNED_HASH, content: 'fixture' } };
  async function snapshot() {
    return { rows: databaseRows(h.app.db), entries: await journal.entries(), events: await recorder.resultHistory(jobId) };
  }
  return { check: requests({ h, cookie, id, token, calls, snapshot }), w, operation, lane, record, journal, recorder };
}

function requests({ h, cookie, id, token, calls, snapshot }) {
  const same = { origin: h.origin, 'sec-fetch-site': 'same-origin' };
  async function send(action, headers, body) {
    const response = await fetch(h.origin + '/portal/api/purchase/' + id + '/agreement-create/' + action, {
      method: body === undefined ? 'OPTIONS' : 'POST', redirect: 'manual', headers: { connection: 'close', ...headers }, body,
    });
    const text = await response.text();
    for (const header of ['access-control-allow-origin', 'access-control-allow-headers',
      'access-control-allow-credentials', 'access-control-allow-methods']) {
      assert.equal(response.headers.get(header), null, action + ' ' + header);
    }
    return { status: response.status, body: body === undefined ? text : JSON.parse(text) };
  }

  return async function check(action, fields, capability, refusal = null) {
    const header = value => value === undefined ? {} : { [CREATE_JOURNAL_HEADER]: value };
    async function refused(label, headers, body, status, expected, reads) {
      const before = await snapshot();
      const counts = { ...calls };
      const answer = await send(action, { ...foreign, ...headers }, body);
      const context = action + ' ' + label;
      assert.deepEqual(answer, { status, body: expected }, context);
      assert.deepEqual(calls, { ...counts, purchase: counts.purchase + reads }, context);
      assert.deepEqual(await snapshot(), before, context);
    }
    await refused('preflight', {
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'content-type, ' + CREATE_JOURNAL_HEADER,
    }, undefined, 200, 'POST', 0);

    const invalid = { error: 'invalid_request', message: 'invalid_request' };
    const missing = { error: 'not_found', message: 'not_found' };
    const evidence = ['journal', 'result', 'retire'].includes(action);
    const valid = canonicalize({ ...fields, token });
    for (const type of [json, plain, form]) {
      const headers = { cookie, 'content-type': type };
      // The raw parsers check canonical bytes independently of the media type.
      await refused(type + ' omitted token', headers, canonicalize(fields), 400, invalid, 0);
      for (const [label, value] of [['empty', ''], ['different', 'x'.repeat(token.length)]]) {
        const body = canonicalize({ ...fields, token: value });
        await refused(type + ' ' + label + ' token', headers, body, 404, missing, evidence ? 0 : 1);
        if (capability) await refused(type + ' ' + label + ' token with header', { ...headers, ...header(capability) }, body, 404, missing, 1);
      }
      if (capability) {
        await refused(type + ' omitted token with header', { ...headers, ...header(capability) }, canonicalize(fields), 400, invalid, 0);
        for (const [label, value] of [['omitted', undefined], ['empty', ''], ['different', 'x'.repeat(capability.length)]]) {
          await refused(type + ' ' + label + ' capability', { ...headers, ...header(value) }, valid, 404, missing, evidence ? 0 : 1);
        }
      }
    }
    await refused('encoded form', { cookie, 'content-type': form }, new URLSearchParams(fields).toString(), 400, invalid, 0);
    await refused('encoded form with credentials', { cookie, 'content-type': form, ...header(capability) },
      new URLSearchParams({ ...fields, token }).toString(), 400, invalid, 0);

    const before = { ...calls }, rows = refusal && await snapshot();
    const answer = await send(action, { ...same, cookie, 'content-type': json, ...header(capability) }, valid);
    if (refusal) {
      assert.deepEqual([answer, await snapshot()], [refusal, rows], action);
      assert.ok(calls.purchase > before.purchase, action);
      return answer.body;
    }
    assert.equal(answer.status, 200, action + ' ' + answer.body.error);
    assert.ok(calls.purchase > before.purchase, action);
    if (action === 'journal') assert.ok(calls.journal > before.journal);
    if (action === 'result' || action === 'retire') assert.ok(calls.recorder > before.recorder);
    return answer.body;
  };
}

async function claimed(t) {
  const world = await setup(t);
  const { check, w, operation } = world;
  const start = w.starts.issue(operation, w.wallet.address);
  const challenge = await check('challenge', { start: start.id });
  assert.ok(challenge.challengeId);
  const claim = await check('claim', { challengeId: challenge.challengeId,
    signature: w.wallet.signHex(challenge.message), feeCeilingOs: challenge.delivery.feeCeilingOs });
  assert.ok(claim.request);
  const capability = claim.journalCapability;
  assert.match(capability, /^[A-Za-z0-9_-]{43}$/);
  return { ...world, capability, deliveryId: claim.delivery.id };
}

test('Agreement CREATE checks the handoff and journal credentials with signed-in and wallet link cookies', async t => {
  const { check, w, operation, record, recorder, capability } = await claimed(t);
  const recovery = { ...w.starts.issue(operation, w.wallet.address), recovery: true };
  w.starts.current = () => recovery;
  w.starts.get = id => id === recovery.id ? recovery : null;
  assert.deepEqual(await check('resume', { start: recovery.id }, capability), { resumed: true });
  const signed = { hash: SIGNED_HASH, history: signedHistory };
  const pass = await check('pass', { start: recovery.id, ...signed }, capability);
  assert.ok(pass.pass.seq > 0);
  assert.ok(pass.relayAccess);

  // The pass above names a signature, so its request is not retired.
  await check('retire', signed, capability, { status: 409, body: { error: 'signed_relay_recovery_unavailable', message: 'signed_relay_recovery_unavailable' } });
  const result = await check('result', { hash: record.hash, nonce: record.nonce, state: 'unknown' }, capability);
  assert.deepEqual(result, { recorded: true, count: 1 });
  assert.equal((await recorder.resultHistory(w.request.jobId)).length, 1);
});

test('Agreement CREATE journal reads and updates require the purchase token and journal header', async t => {
  const { check, w, lane, record, journal, capability, deliveryId } = await claimed(t);
  const { stage, hash, nonce } = record;
  w.delivery.appendEvent({ deliveryId, kind: 'browser-stage', body: { stage, hash, nonce, lane, record } });
  const key = 'sr2/wallet/' + lane;
  await journal.withWalletLock(key, () => journal.put(key, record));
  assert.deepEqual(await check('journal', { lane, op: 'get' }, capability), { record });
  const accepted = { ...record, stage: 'broadcast-accepted' };
  const pending = { ...record, stage: 'sr2-readback-pending' };
  assert.deepEqual(await check('journal', { lane, op: 'put', record: accepted }, capability), { record: pending, stored: true });
  assert.deepEqual(w.delivery.events(deliveryId).at(-1).body.record, accepted);
  assert.deepEqual(await journal.get(key), pending);
});
