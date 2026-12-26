// A server whose signed relay couldn't be built prepares no purchase and gives no wallet a claim challenge or the saved request, and its
// log names the code of the error. Over the enabled app, its tools, its routes and its database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as installedClient from '@kynesyslabs/dacs-client';
import './helpers/lift-purchase-hold.mjs';

const { bindStart, releaseWorld, strandedAgreement } = await import('./helpers/stranded-agreement.mjs');
const { post } = await import('./helpers/spent-request.mjs');
const { toolRaw } = await import('./helpers/flows.mjs');
const { LISTING, SELLER } = await import('./helpers/admitted-session.mjs');
const { OFFLINE_AGREEMENT_MODE, OperationError } = installedClient;

const KEY = 'ab'.repeat(32), TEXT = `no relay for 0x${KEY} with the key ${KEY}`, CODE = 'keyless_relay_options_invalid';
const REFUSED = [503, 'not_configured'];

/** The app with a client whose relay factory is `relay.build`, or the installed one while that is null. */
async function world(t, build = null) {
  const relay = { build }, base = { ...installedClient, createKeylessSignedRelayTransport: options => (relay.build ?? installedClient.createKeylessSignedRelayTransport)(options) };
  const w = await releaseWorld(t, { settings: { intentApproval: 'on' }, base });
  return { w, relay, relayLog: () => w.h.logs.map(line => JSON.parse(line, (key, value) => (key === 'at' ? undefined : value))).filter(line => line.event.startsWith('signed_relay')) };
}
const prepare = (w, buyer) => toolRaw(w.h, buyer.user, 'prepare_purchase', { listingId: LISTING.listingId, version: LISTING.listingVersion, seller: SELLER.claim, idempotencyKey: 'relay-order-1', protocol: OFFLINE_AGREEMENT_MODE });

test('a server that cannot build its signed relay prepares no purchase, and logs a code and no text', async t => {
  const failures = {
    'a refusal with a code': [() => { throw new OperationError(CODE, TEXT); }, CODE],
    'an error without a code': [() => { throw new Error(TEXT); }, 'unknown'],
    'an error whose code is an address': [() => { throw Object.assign(new Error(TEXT), { code: `0x${KEY}` }); }, 'unknown'],
    'an error whose code is a key': [() => { throw Object.assign(new Error(TEXT), { code: KEY }); }, 'unknown'],
  };
  for (const [name, [build, code]] of Object.entries(failures)) await t.test(name, async t => {
    const { w, relayLog } = await world(t, build), buyer = await w.linkBuyer(), before = await w.saved();
    assert.deepEqual(relayLog(), [{ level: 'warn', event: 'signed_relay_unavailable', cause: code }, { level: 'warn', event: 'signed_relay_admission_unavailable', cause: 'signed_relay_input_invalid' }]);
    assert.ok(!w.h.logs.some(line => line.includes(KEY)), 'no address and no key');
    const answer = await prepare(w, buyer);
    assert.deepEqual([answer.isError, answer.content[0].text.includes('not_configured')], [true, true], answer.content[0].text);
    assert.equal(await w.saved(), before, 'nothing was saved');
  });
});

test('a relay without its transport prepares no purchase either', async t => {
  const { w, relayLog } = await world(t, () => ({ nativeTransport: null })), buyer = await w.linkBuyer(), before = await w.saved();
  assert.deepEqual(relayLog().map(line => line.event), ['signed_relay_admission_unavailable']);
  assert.match((await prepare(w, buyer)).content[0].text, /not_configured/);
  assert.equal(await w.saved(), before);
});

test('without the signed relay or an admission over it a challenge and a claim are refused and use nothing up, and the same challenge is good with both', async t => {
  const { w } = await world(t), sdk = () => w.h.app.services.switchOn, buyer = await w.linkBuyer(), purchase = await strandedAgreement(w, buyer, { read: null }), start = bindStart(w, buyer, purchase);
  const challenge = await post(w, purchase, 'agreement-create/challenge', { start: start.id });
  assert.equal(challenge.http, 200, JSON.stringify(challenge));
  const claim = { challengeId: challenge.challengeId, signature: buyer.user.wallet.signHex(challenge.message), feeCeilingOs: challenge.delivery.feeCeilingOs };
  const before = await w.saved(), { tp1Relay } = sdk();
  // The admission takes no list as its transport.
  for (const [name, given] of [['no relay', null], ['no admission', Object.freeze({ ...tp1Relay, nativeTransport: [] })]]) {
    assert.equal(sdk().createSignedAdmission({ tp1Relay: given }), null);
    for (const [route, body] of [['challenge', { start: start.id }], ['claim', claim]]) {
      const answer = await post(w, purchase, `agreement-create/${route}`, body);
      assert.deepEqual([answer.http, answer.error, answer.request], [...REFUSED, undefined], `${name}: ${route}`);
      assert.equal(await w.saved(), before, `${name}: ${route} saved nothing`);
    }
  }
  assert.ok(sdk().createSignedAdmission({ tp1Relay }));
  const answer = await post(w, purchase, 'agreement-create/claim', claim);
  assert.deepEqual([answer.http, answer.delivery.state], [200, 'claimed']);
});

test('a server that starts again without its signed relay gives out no saved request', async t => {
  const { w, relay } = await world(t), buyer = await w.linkBuyer(), purchase = await strandedAgreement(w, buyer, { read: null });
  bindStart(w, buyer, purchase);
  relay.build = () => { throw new OperationError(CODE, TEXT); };
  await w.restart();
  // The page's Start in the new process.
  const start = w.h.app.services.switchOn.starts.issue(w.stored(buyer, purchase), buyer.wallet), before = await w.saved();
  const answer = await post(w, purchase, 'agreement-create/challenge', { start: start.id });
  assert.deepEqual([answer.http, answer.error], REFUSED);
  assert.deepEqual([await w.saved(), w.delivered(purchase).state], [before, 'issued']);
});
