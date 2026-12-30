// A purchase Start over HTTP against the listening app with the purchase hold lifted in this process only: what it answers, what
// it reads and saves, and what a second, an invalid and a refused Start leave as they were. Real: the app, its routes, the
// installed client, its wallet journal and its seller connector. The node is scripted, the Listing's verifier is the shared
// boot's, and every call to a seller is counted and refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installSellerConnectorHooks } from './helpers/seller-connector-scope.mjs';

// Both change modules while they load, so everything that loads the client or the app comes after them.
const sellerConnector = await installSellerConnectorHooks();
await import('./helpers/lift-purchase-hold.mjs');

const installedClient = await import('@kynesyslabs/dacs-client');
const { PURCHASE_SERVICE_ACTIVE, SESSION_BEGIN_ACTIONS } = await import('../src/sdk/activation-seams.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { admittedStartWorld, observationsOf } = await import('./helpers/live-start-world.mjs');

const SELLER_ORIGIN = 'https://seller.example';
const RESTARTED = 'The plugin restarted during this purchase, so it cannot be started again here. This request signed and sent nothing. Open the saved purchase to see where it stands.';
const UNKNOWN_TOKEN = 'x'.repeat(43);

const openWorld = (t, options) => admittedStartWorld(t, { ...options, sellerConnector });
const refusalOf = ({ status, body }) => [status, body.error];
const inUtcOffset = (time) => time.replace(/Z$/, '+00:00');

/** Asserts that nothing was sent to the node or a seller and that the app asked nothing this network does not answer. */
function assertNothingSent(h, label) {
  const { nodeWrites, sellerSends, unexpected } = observationsOf(h).calls;
  assert.deepEqual({ nodeWrites, sellerSends, unexpected }, { nodeWrites: 0, sellerSends: 0, unexpected: 0 }, label);
}
/** Every row of the app's database and every record and lock of its wallet journal. */
async function savedState(h) {
  const { clientJournal } = h.app.services;
  return { rows: databaseRows(h.app.db), entries: await clientJournal.entries(), locks: clientJournal.inspectLocks() };
}
/** How often the page action `intent/start` of the purchase `id` passed the purchase lookup. */
const startsReceived = (h, id) => h.logs.map((line) => JSON.parse(line)).filter(({ event, purchaseId, step, action }) => (
  event === 'purchase_step' && purchaseId === id && step === 'page-action-received' && action === 'intent/start')).length;

test('an admitted HTTP Start returns the begin step and no delegation', async (t) => {
  const w = await openWorld(t), { h, listing, buyer } = w, { switchOn } = h.app.services;
  const purchase = await w.prepare(buyer), { portal, evidence, selector } = observationsOf(h);
  assert.ok(portal.startIntents === switchOn.starts, "the portal's Start service is the descriptor's");
  const operation = evidence.readPurchase(purchase.id, purchase.token), { terms } = operation;
  assert.deepEqual([operation.status, terms.protocol.sellerAgent, terms.seller.claim, terms.buyer.wallet],
    ['agreement_pending', SELLER_ORIGIN, listing.seller.identity.presentedBy, buyer.wallet.address]);

  w.refuseNextSelector();
  const refused = await w.start(purchase);
  assert.deepEqual([...refusalOf(refused), Object.hasOwn(refused.body, 'start')], [503, 'not_configured', false], 'without an admitted session there is no Start');
  assert.deepEqual(selector.calls.map(({ operation: { id }, result }) => [id, result]), [[purchase.id, null]]);
  assert.deepEqual([w.protocol(purchase).sessionBegin, switchOn.starts.current(purchase.id)], [undefined, null]);
  assertNothingSent(h, 'the refused Start');

  const { status, body } = await w.start(purchase);
  assert.equal(status, 200, `${body.error}: ${body.message}`);
  const { start } = body, { buyerProofMessage: message, scope } = w.protocol(purchase).sessionBegin;
  assert.equal(start.delegation, null);
  assert.deepEqual(start.resume, { kind: 'begin', message, scope, needsProof: true });
  assert.match(message, /^dacs-session-begin:v1:/);
  assert.deepEqual([scope.buyer, scope.seller, scope.jobId, scope.listingPin.contentHash],
    [buyer.wallet.claim, terms.seller.claim, terms.protocol.jobId, terms.listing.contentHash], 'the scope names this purchase');
  assert.deepEqual(start.listing, listing);
  const current = switchOn.starts.current(purchase.id);
  assert.deepEqual([current.id, current.operationId, current.wallet, current.stage], [start.intent.id, purchase.id, buyer.wallet.address, 'begin']);

  // The route asked the app's selector once, with its own authenticated purchase: a copy of one selects nothing.
  assert.equal(selector.calls.length, 2);
  const { operation: asked, result: binding } = selector.calls[1];
  assert.deepEqual([asked.id, asked.accountId, asked.termsHash, asked.terms.buyer.wallet], [operation.id, operation.accountId, operation.termsHash, buyer.wallet.address]);
  const again = evidence.readPurchase(purchase.id, purchase.token);
  assert.ok(binding && binding === await switchOn.admittedBindingFor(again), "the binding of the buyer's own session");
  assert.equal(await switchOn.admittedBindingFor({ ...again }), null);
  assertNothingSent(h, 'the admitted Start');
});

test('Start before approval reads the node and sends no paid effect', async (t) => {
  const w = await openWorld(t), { h, buyer } = w, purchase = await w.prepare(buyer), { clientJournal, ops } = h.app.services;
  const accountId = h.app.services.accounts.walletOwner(buyer.wallet.address), read = () => ops.get(accountId, purchase.id);
  const before = observationsOf(h), saved = await savedState(h), row = read();
  assert.ok(clientJournal && before.evidence.journal === clientJournal);
  assert.equal(before.sources.length, 1, "one wallet source for the buyer's session");

  const { status, body } = await w.start(purchase);
  assert.equal(status, 200, `${body.error}: ${body.message}`);
  const after = observationsOf(h), now = await savedState(h), started = read();
  assert.ok(after.calls.nodeReads.nonce > before.calls.nodeReads.nonce, 'the nonce is read');
  assert.equal(body.start.wallet.plannedNonce, 1);
  assertNothingSent(h, 'before the approval');
  assert.deepEqual([now.entries, now.locks], [saved.entries, saved.locks], 'the wallet journal is unchanged');
  assert.equal(after.sources.length, 1, 'Start builds no other wallet source');
  assert.ok(after.sources[0].journal === clientJournal, "the session's source runs over the process journal");
  // The client counts its saves in the last two.
  const gained = Object.keys(started.state.protocol).filter((name) => !Object.hasOwn(row.state.protocol, name) && !['revision', 'progressGeneration'].includes(name));
  assert.deepEqual(gained.sort(), ['challengeScope', 'contextScopeHash', 'sessionBegin']);
  assert.deepEqual([started.status, started.accountId, started.termsHash, started.terms], [row.status, row.accountId, row.termsHash, row.terms]);

  // The control of the seller count: the approved begin step calls the seller through the same session, and that call is counted.
  const buyerProofSignature = buyer.wallet.signBytes(Buffer.from(body.start.resume.message, 'utf8')).toString('base64url');
  const begun = await w.post(purchase, 'intent/begin', { intent: body.start.intent.id, buyerProofSignature });
  assert.notEqual(begun.status, 200, 'no seller answers here');
  assert.ok(observationsOf(h).calls.sellerSends > 0, `the call to the seller is counted: ${begun.body.error}`);
});

test('a second HTTP Start replaces the first without replaying a payment', async (t) => {
  const w = await openWorld(t), { h } = w, purchase = await w.prepare(w.buyer), first = await w.start(purchase);
  assert.equal(first.status, 200, `${first.body.error}: ${first.body.message}`);
  const saved = await savedState(h), second = await w.start(purchase);
  assert.equal(second.status, 200, `${second.body.error}: ${second.body.message}`);
  assert.notEqual(second.body.start.intent.id, first.body.start.intent.id);
  assert.deepEqual([second.body.start.resume, second.body.start.delegation], [first.body.start.resume, null], 'the same saved begin message');
  assert.deepEqual(await savedState(h), saved, 'the second Start writes nothing');

  const replaced = await w.post(purchase, 'intent/begin', { intent: first.body.start.intent.id });
  assert.deepEqual(refusalOf(replaced), [409, 'intent_refused']);
  assert.match(replaced.body.message, /unknown or was replaced/);
  assert.deepEqual(await savedState(h), saved);
  assert.equal(h.app.services.switchOn.starts.current(purchase.id).id, second.body.start.intent.id, 'the second Start stays current');
  assertNothingSent(h, 'both Starts');
});

test('an invalid HTTP Start reaches no session key or wallet effect', async (t) => {
  const w = await openWorld(t), { h, buyer } = w, purchase = await w.prepare(buyer), other = await w.linkBuyer();
  const { address } = buyer.wallet, { accounts } = h.app.services, account = accounts.walletOwner(address), stranger = accounts.walletOwner(other.wallet.address);
  const { at: expiry } = h.app.db.prepare('SELECT handoff_expires_at AS at FROM operations WHERE id = ?').get(purchase.id);
  const setExpiry = (at) => h.app.db.prepare('UPDATE operations SET handoff_expires_at = ? WHERE id = ?').run(at, purchase.id);
  const setOwner = (owner) => h.app.db.prepare('UPDATE wallets SET account_id = ? WHERE address = ?').run(owner, address);
  const NOT_FOUND = [404, 'not_found'], restoreExpiry = () => setExpiry(expiry), nothing = () => {};
  // `received` and `selected` tell which check refused: the purchase lookup, the Start route or the session selector.
  const cases = [
    { name: 'an ended link', change: () => setExpiry(new Date(Date.now() - 1000).toISOString()), restore: restoreExpiry, expected: NOT_FOUND, received: 0, selected: 0 },
    { name: 'a link time that is not canonical', change: () => setExpiry(inUtcOffset(expiry)), restore: restoreExpiry, expected: NOT_FOUND, received: 0, selected: 0 },
    { name: 'a wallet of another account', change: () => setOwner(stranger), restore: () => setOwner(account), expected: NOT_FOUND, received: 0, selected: 0 },
    { name: 'a wrong link', change: nothing, restore: nothing, send: () => w.start({ ...purchase, token: UNKNOWN_TOKEN }), expected: NOT_FOUND, received: 0, selected: 0 },
    { name: 'another linked address', change: nothing, restore: nothing, send: () => w.start(purchase, other.wallet.address), expected: [409, 'wrong_wallet'], received: 1, selected: 0 },
    { name: 'no admitted session', change: w.refuseNextSelector, restore: nothing, expected: [503, 'not_configured'], received: 1, selected: 1 },
  ];
  assert.notEqual(inUtcOffset(expiry), expiry);
  for (const { name, change, restore, send = () => w.start(purchase), expected, received, selected } of cases) {
    change();
    try {
      const saved = await savedState(h), passed = startsReceived(h, purchase.id), asked = observationsOf(h).selector.calls.length;
      const answer = await send();
      assert.deepEqual([...refusalOf(answer), Object.hasOwn(answer.body, 'start')], [...expected, false], name);
      assert.deepEqual([startsReceived(h, purchase.id) - passed, observationsOf(h).selector.calls.length - asked], [received, selected], `${name}: the check that refused`);
      assert.deepEqual(await savedState(h), saved, `${name}: nothing is saved`);
      assert.equal(h.app.services.switchOn.starts.current(purchase.id), null, `${name}: no Start is current`);
      assertNothingSent(h, name);
    } finally { restore(); }
  }

  const { FIXTURE_CHAIN } = await import('./helpers/switch-on-world.mjs');
  w.setChainIdentity(FIXTURE_CHAIN);
  await h.restart();
  const { startupResult } = h.app.services.switchOn, rows = databaseRows(h.app.db);
  assert.equal(startupResult.ok, false);
  assert.match(startupResult.failureCode, /^tp1_/);
  assert.deepEqual(refusalOf(await w.start(purchase)), [409, startupResult.failureCode], 'a node of another chain');
  assert.deepEqual([observationsOf(h).selector.calls, w.protocol(purchase).sessionBegin], [[], undefined]);
  assert.equal(databaseRows(h.app.db), rows);
  assertNothingSent(h, 'a node of another chain');
});

test('restart retains the buyer journal and starts a fresh authenticated purchase', async (t) => {
  const w = await openWorld(t), { h } = w, purchase = await w.prepare(w.buyer), first = await w.start(purchase);
  assert.equal(first.status, 200, `${first.body.error}: ${first.body.message}`);
  // A record outside every wallet lane tells the reopened journal from a new, empty one.
  const key = 'test-record/start-restart', record = { purchase: purchase.id }, journal = h.app.services.clientJournal, { path } = journal;
  await journal.put(key, record);
  const entries = await journal.entries(), protocol = w.protocol(purchase);
  assert.ok(entries.some(([name]) => name === key));

  await h.restart();
  const reopened = observationsOf(h).evidence.journal;
  assert.ok(reopened !== journal && reopened === h.app.services.clientJournal);
  assert.equal(reopened.path, path);
  assert.deepEqual([await reopened.get(key), await reopened.entries()], [record, entries]);

  const saved = await savedState(h), { nonce } = observationsOf(h).calls.nodeReads;
  const again = await w.start(purchase), old = await w.post(purchase, 'intent/begin', { intent: first.body.start.intent.id });
  assert.deepEqual([...refusalOf(again), again.body.message], [409, 'intent_refused', RESTARTED]);
  assert.deepEqual(refusalOf(old), [409, 'intent_refused']);
  assert.deepEqual(w.protocol(purchase), protocol, 'the saved begin step is as it was before the restart');
  assert.deepEqual(await savedState(h), saved);
  assert.deepEqual([observationsOf(h).selector.calls, observationsOf(h).calls.nodeReads.nonce], [[], nonce], 'neither asks for a session or a nonce');

  // The first buyer's purchase still fills that account's one unpaid place, so another buyer prepares the new one.
  const fresh = await w.prepare(await w.linkBuyer()), { status, body } = await w.start(fresh), { selector } = observationsOf(h);
  assert.equal(status, 200, `${body.error}: ${body.message}`);
  const begin = w.protocol(fresh).sessionBegin;
  assert.deepEqual([body.start.delegation, body.start.resume], [null, { kind: 'begin', message: begin.buyerProofMessage, scope: begin.scope, needsProof: true }]);
  assert.notEqual(begin.scope.jobId, protocol.sessionBegin.scope.jobId);
  assert.equal(begin.scope.buyer, fresh.buyer.wallet.claim);
  assert.deepEqual(selector.calls.map(({ operation }) => operation.id), [fresh.id]);
  assert.ok(selector.calls[0].result, 'a binding of the new app');
  assertNothingSent(h, 'the restart and the fresh Start');
});

test('a held Start refusal sends nothing and changes no purchase or event row', async (t) => {
  // A held refusal is not proof of the admitted path.
  let held = false, h;
  const steps = [];
  const createPurchaseService = (options) => {
    const service = installedClient.createPurchaseService(options);
    if (options.passiveOnly === true) return service;
    const watched = [...PURCHASE_SERVICE_ACTIVE, ...SESSION_BEGIN_ACTIONS].filter((name) => typeof service[name] === 'function');
    return { ...service, ...Object.fromEntries(watched.map((name) => [name, async (...args) => {
      steps.push({ name, args, verified: h ? observationsOf(h).verifications.length : 0 });
      if (held) throw new installedClient.OperationError('profile_not_admitted', 'held fixture');
      return service[name](...args);
    }])) };
  };
  const w = await openWorld(t, { appOptions: { purchaseClientNamespace: { ...installedClient, createPurchaseService } } });
  ({ h } = w);
  // The purchase is the row the client itself saves, so its terms, deadlines and link are the real ones.
  const purchase = await w.prepare(w.buyer), { evidence } = observationsOf(h), { switchOn } = h.app.services;
  const operation = evidence.readPurchase(purchase.id, purchase.token), { listing, seller } = operation.terms;
  assert.deepEqual(steps.map(({ name }) => name), ['prepare'], 'the watched service is the one the app calls');
  assert.ok(await switchOn.admittedBindingFor(operation), 'the session is admitted');
  const { verifications } = observationsOf(h), saved = await savedState(h);
  steps.length = 0;
  held = true;

  assert.deepEqual(refusalOf(await w.start(purchase)), [409, 'profile_not_admitted']);
  assert.deepEqual(steps, [{ name: 'agreementBeginRequest', args: [{ operationId: purchase.id, token: purchase.token, address: w.buyer.wallet.address }],
    verified: verifications.length + 1 }], 'one client call, after one new check of the Listing');
  assert.deepEqual(observationsOf(h).verifications.slice(verifications.length), [{ listingId: listing.listingId, version: listing.version, seller: seller.claim, fresh: true }]);
  assert.equal(switchOn.starts.current(purchase.id), null, 'the refused Start is dropped');
  assert.equal(w.protocol(purchase).sessionBegin, undefined);
  assert.deepEqual(await savedState(h), saved, 'no purchase, event or journal record changes');
  assertNothingSent(h, 'the held refusal');
});

test('with purchases on, a canonical CREATE action for an unknown purchase answers not found and changes nothing', async (t) => {
  const w = await openWorld(t), { h } = w, saved = await savedState(h);
  const bodies = { challenge: { start: 'start' }, claim: { challengeId: 'challenge', signature: 'signature', feeCeilingOs: '1' },
    pass: { start: 'start', hash: 'ab'.repeat(32), history: [] }, resume: { start: 'start' } };
  for (const [action, fields] of Object.entries(bodies)) {
    assert.deepEqual(await w.post({ id: 'no-such-purchase', token: UNKNOWN_TOKEN }, `agreement-create/${action}`, fields),
      { status: 404, body: { error: 'not_found', message: 'not_found' } }, action);
    assert.deepEqual(await savedState(h), saved, `${action}: nothing is saved`);
  }
  assert.deepEqual([observationsOf(h).sources, observationsOf(h).selector.calls], [[], []], 'no buyer session is opened');
  assertNothingSent(h, 'the four actions');
});
