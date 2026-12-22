import test from 'node:test';
import assert from 'node:assert/strict';
import { messages } from '../helpers/tp1-messages.mjs';
import { createDurableRecordStore } from '../../public/portal/embedded-wallet/effect-records.mjs';
import { chromeSkipReason } from '../helpers/embedded-wallet-fixtures.mjs';
import { openPortal, testBrowser, transport } from '../helpers/portal-tp1.mjs';

test('a final stop withholds dispatch and a duplicate completion keeps its original history', async (t) => {
  const w = await messages(t, 'completion');
  w.stop = (n) => Response.json({ stopped: n === 5 });
  assert.equal((await w.sign()).error.code, 'writes_stopped');
  assert.equal(w.rows().at(-1).kind, 'dispatch-withheld');
  await w.reload();
  assert.equal(w.sent.length, 0);
  assert.equal((await w.resume()).success, true);
  const original = w.rows();
  const duplicate = await w.sign();
  assert.deepEqual(duplicate, { success: false, data: null, error: { code: 'eb_lane_not_empty', message: 'The wallet refused this request.' } });
  assert.deepEqual(w.rows(), original);
  assert.deepEqual([w.signatures.length, w.sent.length], [1, 1]);
  let approved = true;
  w.stops = 0;
  w.stop = (n) => { if (n === 5) approved = false; };
  const revoked = await w.sign({ operationId: 'other', approval: () => approved || 'approval_consumed' });
  assert.equal(revoked.error.code, 'approval_consumed');
  assert.equal(w.sent.length, 1);
  const identity = { operationId: 'purchase', approvalRevision: 'terms', pinVersion: w.profile.pinVersion };
  const hash = 'b'.repeat(64);
  for (const lane of ['["pay","purchase",1]', '["create","purchase"]']) {
    await createDurableRecordStore(w).append(lane, 0, { ...identity, lane, passId: 'pass', kind: 'signed',
      workflow: 'confirm-broadcast', bytes: new TextEncoder().encode(JSON.stringify({ hash })) });
    assert.deepEqual((await w.history(lane)).data, { lane, identity, hash, records: [{ seq: 1, kind: 'signed', passId: 'pass' }] });
    assert.equal((await w.resume({}, lane)).error.code, 'held_for_review');
  }
});

test("readEffectHistory on a never-signed lane answers the named empty shape and writes nothing", async (t) => {
  const w = await messages(t);
  for (const lane of [w.lane, '["create","purchase"]']) {
    const before = w.indexedDB.committedRecords(lane);
    assert.deepEqual((await w.history(lane)).data, { lane, identity: null, hash: null, records: [] });
    assert.deepEqual(w.indexedDB.committedRecords(lane), before);
  }
  for (const lane of ['bad', '{}', '["msg"]', '["create",""]', '["pay","op",null]']) assert.equal((await w.history(lane)).error.code, 'invalid_params');
  assert.equal(w.signatures.length + w.requests.length, 0);
  await w.sign();
  const { data } = await w.history();
  assert.equal(data.hash, JSON.parse(w.lane)[3]);
  assert.equal(data.identity.operationId, 'purchase');
  assert.equal(data.records.length, 3);
  assert.ok(!JSON.stringify(data).includes('bytes'));
});

test("portal call sites under testnet-tp1: the identity-with-delegation, Agreement-with-anchor, broker-authentication and completion pairs sign nothing and post nothing", { skip: chromeSkipReason() || false }, async (t) => {
  const { page } = await openPortal(t, await testBrowser(t));
  let held = true;
  const posts = [];
  await page.route('**/purchase/example/**', (route) => {
    const path = route.request().url().split('/').at(-1);
    posts.push(path);
    if (path === 'request' && held) return route.fulfill({ status: 409, json: { error: 'native_completion_held' } });
    return route.fulfill({ json: { status: 'agreement_pending', evidence: { protocol: { stage: 'agreement-signing' } },
      signRequest: { message: 'presentation', agreementMessage: 'terms', summary: {}, anchorMessage: 'anchor', bundleMessage: 'completion' } } });
  });
  const invoke = (name) => page.evaluate(async ({ name, network, chainIdentity }) => {
    const t = { domain: { mode: 'public-chain-read', network, chainIdentity }, buyer: { wallet: (await window.wallet.request({ method: 'connect' })).data } };
    try {
      if (name === 'broker') await window.walletSign('broker authentication');
      else if (name === 'planAgreement') await window.planAgreement(t);
      else if (name === 'signAgreement') await window.signAgreement(t);
      else await window.countersign(t);
    } catch (error) { return error.code ?? error.message; }
  }, { name, ...transport() });
  assert.equal(await invoke('countersign'), 'native_completion_held');
  held = false;
  for (const site of ['planAgreement', 'signAgreement', 'broker', 'countersign']) assert.equal(await invoke(site), 'tp1_effect_context_required');
  assert.deepEqual(posts, ['request', 'identity', 'view', 'plan', 'request']);
  assert.equal(await page.evaluate(() => window.primitives), 0);
});
