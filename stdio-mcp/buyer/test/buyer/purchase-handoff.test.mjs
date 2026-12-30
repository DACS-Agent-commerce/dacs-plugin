// How long a handoff value opens a purchase, on the real store and the installed client. The seller, the chain and the Listing are
// scripted (purchase-world.mjs). "Setup" marks a saved state that no client call reaches in this test.
import assert from 'node:assert/strict';
import {readdirSync, readFileSync} from 'node:fs';
import {test} from 'node:test';
import {doubles} from '../helpers/purchase-doubles.mjs';
import {answerSessions, approve, awaitingApproval, call, commitAgreement, createWorld, DAY, heldService, HOUR, openSession, party, pay, prepare,
  READ_BACK, releaseGuard, report, setStage, transfer, wallClock} from './purchase-world.mjs';

const {paymentIssued, PURCHASE_FINISHED_STATUSES, PURCHASE_HANDOFF_TTL_MS, PURCHASE_ROW_TTL_MS, PURCHASE_SERVICE_MEMBERS} = await import('../../src/purchase-store.mjs');
const {walletLaneKey} = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
const purchases = new URL('./purchases.mjs', import.meta.resolve('@kynesyslabs/dacs-client')), {PURCHASE_TERMINAL_STATUSES} = await import(purchases);
const source = readFileSync(purchases, 'utf8');
/** The quoted names of one constant in the client's source. The package does not export it. */
const namesIn = (constant, text = source) => [...new RegExp(`const ${constant} = [^;]*;`).exec(text)[0].matchAll(/'([^']+)'/g)].map(([, name]) => name);

const LINK_REFUSED = {name: 'OperationError', message: 'unknown or invalid approval link'};
const SIGNATURE = `0x${'1'.repeat(128)}`, HASH = '2'.repeat(64), MINUTE = 60_000;
/** Every call of the service that checks the handoff value, each with a request of the right form. */
const TOKEN_REQUESTS = ({wallet: {address}, lane}) => ({acknowledgePaidOrders: {operationIds: []}, issueApprovalChallenge: {address}, approve: {challengeId: 'challenge', signature: SIGNATURE}, prepareHandoff: {},
  nativePaymentLane: {key: lane}, reportWalletResult: {txHash: HASH}, agreementBeginRequest: {address}, agreementBeginAccept: {buyerProofSignature: SIGNATURE},
  agreementIdentity: {address}, agreementDelegation: {delegationSignature: SIGNATURE}, agreementIdentityAccept: {presentationSignature: SIGNATURE},
  agreementContextAccept: {}, agreementPlan: {signature: SIGNATURE, intentGeneratedAt: new Date().toISOString()},
  agreementSubmit: {agreementSignature: SIGNATURE, anchorSignature: SIGNATURE}, completionRequest: {},
  completionCountersign: {bundleSignature: SIGNATURE, anchorSignature: SIGNATURE}, protocolRecheck: {}});
/** What each entry that takes the value answers, except `left`: `open`, or the code of its refusal. The held service has only the readers. */
async function answers(world, id, left) {
  const {service, accountId} = world, token = world.readers.token(id), held = heldService(world), result = {};
  const ask = async (name, run) => {
    try { await run(); result[name] = 'open'; } catch (error) {
      result[name] = error.code ?? error.message;
      if (error.code === 'not_found') assert.deepEqual([error.name, error.message], [LINK_REFUSED.name, LINK_REFUSED.message], name);
    }
  };
  for (const [name, request] of Object.entries(TOKEN_REQUESTS(world))) if (name !== left) await ask(name, () => service[name]({operationId: id, token, ...request}));
  await ask('nativePaymentLaneRead', () => service.nativePaymentLaneRead({operationId: id, token, key: world.lane}));
  for (const [kind, from] of Object.entries({admitted: service, held})) for (const name of ['portalOperation', 'portalEvidence']) await ask(`${kind} ${name}`, () => from[name](id, token));
  await ask('held status', () => held.status(accountId, id, token));
  await ask('held verifyDeal', () => held.verifyDeal({accountId, operationId: id, token}));
  return result;
}
const effects = world => structuredClone([world.counts, world.seller.calls, world.native.calls]);
const factoryOps = world => world.factories.createPurchaseService.options.ops;
/** The value is still the right one, and every entry that takes it refuses. Nothing was signed, sent or read for it. */
async function assertClosed(world, id, message) {
  const token = world.readers.token(id), before = effects(world), events = world.readers.history(id).length;
  assert.equal(world.ops().getByHandoff(id, token).id, id, message);
  assert.equal(factoryOps(world).getByHandoff(id, token), null, message);
  const refused = await answers(world, id);
  assert.deepEqual(refused, Object.fromEntries(Object.keys(refused).map(name => [name, 'not_found'])), message);
  assert.equal(world.readers.operation(id).id, id, message);
  assert.deepEqual([effects(world), world.readers.history(id).length], [before, events], message);
}
/** Reads the purchase with its value, which saves nothing. */
const opens = (world, id) => assert.ok(world.service.portalEvidence(id, world.readers.token(id)));
async function restart(world) { world.close(); await world.open(); }
const setupStatus = (world, id, status) => world.ops().transition(id, world.readers.operation(id).status, status, {event: 'setup'});
const refuses = code => error => error.code === code;

// How a prepared purchase reaches each terminal status of the client.
const FINISH = {
  async settled_verified(world, operation) {
    await pay(world, (await commitAgreement(world, operation)).id);
    // Setup: no client call writes this stage yet.
    setStage(world, operation.id, 'completed', READ_BACK);
  },
  async cancelled(world, operation) {
    await commitAgreement(world, operation);
    await world.service.cancel({accountId: world.accountId, operationId: operation.id});
  },
  async expired(world, operation) {
    world.clock.offset += Date.parse(operation.expiresAt) - world.clock.now() + MINUTE;
    world.service.portalOperation(operation.id, world.readers.token(operation.id));
  },
  async terms_changed(world, operation) {
    await commitAgreement(world, operation);
    world.listings.get(operation.terms.listing.listingId).offering.title = 'Changed';
    await assert.rejects(call(world, operation.id, 'issueApprovalChallenge', {address: world.wallet.address}), refuses('terms_changed'));
  },
  async agreement_rejected(world, operation) {
    answerSessions(world);
    const signed = await openSession(world, operation.id);
    world.clock.offset += 11 * MINUTE;
    await assert.rejects(call(world, operation.id, 'agreementIdentityAccept', signed), refuses('context_challenge_expired'));
  },
  async payment_mismatch(world, operation) {
    await commitAgreement(world, operation);
    await approve(world, operation.id);
    await releaseGuard(world, operation.id);
    const mismatch = await report(world, operation.id, transfer(world, operation.id, {observation: {payee: `0x${'c'.repeat(64)}`}}));
    // A competing transfer alone cannot end the payment. Also check a stored terminal record below.
    assert.equal(mismatch.operation.status, 'payment_uncertain');
    opens(world, operation.id);
    setupStatus(world, operation.id, 'payment_mismatch');
  },
  async superseded(world, operation) {
    const first = await awaitingApproval(world, 'first');
    await approve(world, first.id);
    await releaseGuard(world, first.id);
    // Another key of the wallet signed, so the nonce of the wallet's address stays free for the second payment.
    const hash = transfer(world, first.id, {content: {from: `0x${'d'.repeat(64)}`}});
    assert.equal((await report(world, first.id, hash)).operation.status, 'settled_verified');
    await commitAgreement(world, operation);
    await approve(world, operation.id);
    // The first guard already holds this payment key. The second order cannot take it.
    await assert.rejects(releaseGuard(world, operation.id), refuses('paid_approval_used'));
    assert.equal(world.readers.operation(operation.id).state.protocol.nativePaymentLaneIssued, undefined);
    assert.equal((await report(world, operation.id, hash)).operation.status, 'payment_uncertain');
    opens(world, operation.id);
    // Setup: a stored terminal purchase from a wallet which did prove its own payment ended.
    setupStatus(world, operation.id, 'superseded');
  },
  async payment_failed(world, operation) {
    await commitAgreement(world, operation);
    // The node shows the content of the payment that the client handed out.
    const {payload: {content}} = await approve(world, operation.id);
    await releaseGuard(world, operation.id);
    assert.equal((await report(world, operation.id, transfer(world, operation.id, {content, body: {status: 'failed'}}))).operation.status, 'payment_uncertain');
    // Setup: no client call writes this status yet.
    setupStatus(world, operation.id, 'payment_failed');
  },
};

// How an unpaid purchase reaches each state that 24 hours must close. All but the first start from the setup of awaitingApproval.
const handedOut = async (world, operation) => { await commitAgreement(world, operation); await approve(world, operation.id); };
const guarded = async (world, operation) => { await handedOut(world, operation); await releaseGuard(world, operation.id); };
const UNPAID = {
  prepared: () => {},
  async 'approved, the handoff refused'(world, operation) {
    const {saved} = await commitAgreement(world, operation), challenge = await call(world, operation.id, 'issueApprovalChallenge', {address: world.wallet.address});
    saved.unread = true;
    const {payload, operation: {status}} = await call(world, operation.id, 'approve', {challengeId: challenge.challengeId,
      signature: `0x${world.wallet.sign(Buffer.from(challenge.message, 'utf8')).toString('hex')}`});
    assert.deepEqual([payload, status], [null, 'approved']);
  },
  'handed out without a released guard': handedOut,
  async 'an unreadable hash without a released guard'(world, operation) {
    await handedOut(world, operation);
    await assert.rejects(call(world, operation.id, 'reportWalletResult', {txHash: 'not a hash'}), refuses('invalid_tx_hash'));
  },
  async 'nothing left the wallet'(world, operation) {
    await guarded(world, operation);
    await call(world, operation.id, 'reportWalletResult', {walletError: 'declined'});
    assert.equal(world.readers.history(operation.id).at(-1).type, 'handoff_not_issued');
  },
  async 'refused after the released guard'(world, operation) {
    await guarded(world, operation);
    // Setup: this event needs a second purchase whose cancelled payment had the same terms.
    world.ops().record(operation.id, 'handoff_refused', {reason: 'payment_terms_cancelled'});
  },
  async 'a history that cannot be read'(world, operation) {
    await guarded(world, operation);
    world.store.db.prepare("UPDATE operation_events SET data = '{' WHERE operation_id = ? AND type = 'payment_handoff'").run(operation.id);
  },
};

test('a finished purchase opens nothing with its handoff value, and every other purchase stays open', async t => {
  assert.deepEqual(Object.keys(FINISH).sort(), [...PURCHASE_TERMINAL_STATUSES].sort());
  assert.deepEqual(namesIn('TOKEN_ACTIONS').sort(), Object.keys(TOKEN_REQUESTS({wallet: {}})).sort());
  for (const [status, finish] of Object.entries(FINISH)) await t.test(status, async t => {
    // The client ends these two for another key's transaction only on a network that counts one nonce per account.
    const world = await createWorld(t, ['payment_mismatch', 'superseded'].includes(status) ? {config: {nonceSlotProof: 'account'}} : {});
    await world.open();
    const other = await prepare(world, 'other'), operation = await prepare(world, 'finished'), {id} = operation;
    const identity = () => world.store.db.prepare('SELECT * FROM stdio_store_identity').all(), secret = identity();
    assert.equal(heldService(world).status(world.accountId, id, world.readers.token(id)).operation.id, id);
    await finish(world, operation);
    assert.equal(world.readers.operation(id).status, status);
    for (const again of [false, true]) {
      if (again) await restart(world);
      await assertClosed(world, id, status);
      opens(world, other.id);
      assert.deepEqual(identity(), secret);
    }
  });
  await t.test('an unpaid purchase after exactly 24 hours', async t => {
    const world = await createWorld(t);
    await world.open();
    const operation = await prepare(world, 'unpaid'), end = Date.parse(operation.createdAt) + 86_400_000;
    await UNPAID['approved, the handoff refused'](world, operation);
    world.clock.offset += HOUR;
    const later = await prepare(world, 'later');
    world.clock.now = () => end - 1;
    opens(world, operation.id);
    world.clock.now = () => end;
    await assertClosed(world, operation.id);
    opens(world, later.id);
  });
  await t.test('settled_verified without a protocol', async t => {
    const world = await createWorld(t);
    await world.open();
    // Setup: the client prepares no purchase without a protocol.
    const {operation: {id}} = world.ops().createIdempotent({accountId: world.accountId, kind: 'purchase', idempotencyKey: 'plain', request: {}, status: 'awaiting_approval',
      terms: {buyer: {wallet: world.wallet.address}}, termsHash: 'a'.repeat(64), expiresAt: new Date(world.clock.now() + HOUR).toISOString()});
    assert.equal(factoryOps(world).getByHandoff(id, world.readers.token(id)).id, id);
    setupStatus(world, id, 'settled_verified');
    await assertClosed(world, id);
  });
});

test('a paid purchase stays open until its delivery is complete and read back, or rejected', async t => {
  const world = await createWorld(t);
  await world.open();
  const {id} = await awaitingApproval(world, 'paid');
  assert.equal((await pay(world, id)).operation.state.protocol.stage, 'payment-observed');
  const {calls} = world.seller;
  // Setup: no client call reaches these stages without a seller that delivers.
  for (const [stage, more] of [['payment-evidenced'], ['delivered'], ['awaiting-countersignature'], ['completed', {bundle: {buyerCopyReadBack: false}}]]) {
    setStage(world, id, stage, more);
    for (const again of [false, true]) {
      if (again) await restart(world);
      assert.equal(factoryOps(world).getByHandoff(id, world.readers.token(id)).state.protocol.stage, stage);
      await call(world, id, 'protocolRecheck').catch(error => assert.notEqual(error.code, 'not_found', stage));
      assert.deepEqual(calls, {});
    }
  }
  for (const stage of ['agreement-rejected', 'claim-rejected', 'evidence-rejected', 'delivery-rejected', 'bundle-rejected']) {
    setStage(world, id, stage);
    await assertClosed(world, id, stage);
  }
  assert.ok(world.readers.history(id).length > 0);
});

test('the store has one finish rule, and the client gets one narrowed adapter on one clock', async t => {
  assert.deepEqual([...PURCHASE_FINISHED_STATUSES].sort(), [...PURCHASE_TERMINAL_STATUSES].sort());
  assert.deepEqual(namesIn('ACTIONABLE').filter(status => PURCHASE_FINISHED_STATUSES.includes(status)), []);
  const text = readFileSync(new URL('../../src/purchase-store.mjs', import.meta.url), 'utf8');
  assert.match(text, /^import \{operationIsOver\} from '\.\/approval-records\.mjs';$/m);
  assert.equal(text.split('PURCHASE_FINISHED_STATUSES').length, 2);
  // The recorded-order proof checks the event hash and the matching final event separately.
  const hashCheck = "!(['payment_failed', 'cancelled'].includes(type) && data?.txHash)";
  const endCheck = "['cancelled', 'expired'].includes(operation.status) && history.at(-1)?.type === operation.status";
  // Reconciliation and withdrawal helpers also inspect saved proof events; narrowHandoff still uses operationIsOver alone.
  const guardCheck = "'payment_uncertain', 'payment_failed', 'wallet_error'].includes(type) || data?.hashNamed || (type === 'cancelled' && data?.txHash)";
  const termsCheck = "return operation.status === 'terms_changed' && history.at(-1)?.type === 'terms_changed'";
  const withdrawalCheck = "if (operation.status !== 'cancelled' || !recordedGuard(operation, history)) return false;";
  const withdrawalLastCheck = "return last?.type === 'cancelled' && /^[a-f0-9]{64}$/.test(handoff.data.payloadHash)";
  for (const snippet of [hashCheck, endCheck, guardCheck, termsCheck, withdrawalCheck, withdrawalLastCheck]) {
    assert.equal(text.split(snippet).length, 2, snippet);
  }
  const rest = [hashCheck, endCheck, guardCheck, termsCheck, withdrawalCheck, withdrawalLastCheck]
    .reduce((acc, snippet) => acc.replace(snippet, ''), text.replace(/PURCHASE_FINISHED_STATUSES = [^;]*;/, ''));
  assert.deepEqual([...PURCHASE_TERMINAL_STATUSES].filter(status => rest.includes(`'${status}'`)), ['settled_verified']);

  const world = await createWorld(t);
  await world.open();
  const {createPurchaseOperations: {made: adapter}, createProtocolPurchases, createPurchaseService} = world.factories, {ops} = createPurchaseService.options;
  assert.equal(createProtocolPurchases.options.ops, ops);
  for (const [name, member] of Object.entries(adapter)) assert.equal(ops[name] === member, name !== 'getByHandoff', name);
  assert.deepEqual([Object.keys(ops), Object.isFrozen(ops)], [Object.keys(adapter), true]);
  for (const offset of [0, 5 * DAY]) {
    world.clock.offset = offset;
    for (const [name, {options}] of Object.entries(world.factories)) assert.ok(Math.abs(options.now() - world.clock.now()) < 5_000, name);
  }
});

test('a payment counts as issued only once the wallet may have signed it', async () => {
  const event = type => ({type}), handed = event('payment_handoff'), guard = event('protocol_native_wallet_guard_issued');
  const inProtocol = (status, nativePaymentLaneIssued = true) => ({status, state: {protocol: {nativePaymentLaneIssued}}});
  for (const [name, expected, operation, events] of [
    ['a reported payment', true, inProtocol('broadcast_reported'), [handed]],
    ['an uncertain payment', true, inProtocol('payment_uncertain'), [handed]],
    ['a verified payment', true, inProtocol('settled_verified'), [handed]],
    ['a released wallet guard', true, inProtocol('payment_handoff'), [handed, guard]],
    ['a handed out payload without a protocol', true, {status: 'payment_handoff', state: {}}, [handed]],
    ['a payload without a released guard', false, inProtocol('payment_handoff', false), [handed]],
    ['an unreadable hash without a released guard', false, inProtocol('payment_handoff', false), [handed, event('wallet_hash_unreadable')]],
    ['a guard event the saved purchase does not confirm', false, inProtocol('payment_handoff', null), [handed, guard]],
    ['bytes that never left the wallet', false, inProtocol('payment_handoff'), [handed, guard, event('handoff_not_issued')]],
    ['a refusal after the released guard', false, inProtocol('payment_handoff'), [handed, guard, event('handoff_refused')]],
    ['no handoff event', false, inProtocol('settled_verified'), [guard]],
    ['an unknown status', false, inProtocol('later_status'), [handed, guard]],
    ['an approved purchase', false, inProtocol('approved'), [handed, guard]],
  ]) assert.equal(paymentIssued(operation, events), expected, name);
  assert.deepEqual([PURCHASE_HANDOFF_TTL_MS, PURCHASE_ROW_TTL_MS], [DAY, 30 * DAY]);
});

/** Setup: the two rows the wallet's transport leaves in its own journal when it sends the payment of this purchase. */
async function walletSent(world, id, payload) {
  const {pins} = world.input.dacsProtocol.nativeAgreementPayment, {content} = payload, hash = transfer(world, id);
  const row = {stage: 'broadcast-accepted', hash, nonce: content.nonce, signedTransaction: {hash, content}, networkBinding: {...pins}}, key = walletLaneKey(world.lane);
  await world.walletJournal.withWalletLock(key, async () => {
    await world.walletJournal.put(`devnet/native-transfer/${hash}`, row);
    await world.walletJournal.put(key, row);
  });
  const sent = world.native.state.transfers.get(hash);
  world.native.state.transfers.delete(hash);
  return () => { world.native.state.transfers.set(hash, sent); };
}

test('a paid purchase keeps its handoff value past 24 hours and a restart, and nothing is paid twice', async t => {
  const worlds = {};
  for (const name of ['reported', 'silent', 'finished']) {
    const world = worlds[name] = await createWorld(t);
    await world.open();
    const {id} = await awaitingApproval(world, name), {payload} = await approve(world, id);
    Object.assign(world, {id});
    await releaseGuard(world, id);
    await assert.rejects(releaseGuard(world, id), refuses('native_payment_already_issued'));
    if (name === 'silent') world.land = await walletSent(world, id, payload);
    else assert.equal((await report(world, id, transfer(world, id))).operation.status, 'settled_verified');
    if (name === 'finished') setStage(world, id, 'completed', READ_BACK);
    world.clock.offset += 25 * HOUR;
    await restart(world);
  }
  const {reported, silent, finished} = worlds;
  const issued = world => world.readers.history(world.id).filter(({type}) => /^(approved|payment_handoff|protocol_native_wallet_guard_issued)$/.test(type)).length;
  const before = Object.values(worlds).map(world => [structuredClone([world.counts, world.seller.calls]), issued(world)]);
  await assertClosed(finished, finished.id);
  const invalid = 'invalid_state', starts = Object.keys(TOKEN_REQUESTS(reported)).filter(name => name.startsWith('agreement'));
  const readers = ['admitted portalOperation', 'admitted portalEvidence', 'held portalOperation', 'held portalEvidence', 'held status'];
  for (const [world, own] of [[reported, {prepareHandoff: invalid, nativePaymentLane: 'native_payment_lane_held'}],
    // The approval has ended by now, and the client checks that before it looks at the issued guard.
    [silent, {prepareHandoff: 'open', nativePaymentLane: 'session_key_expired'}]]) {
    assert.equal((await call(world, world.id, 'prepareHandoff').catch(() => ({payload: null}))).payload, null);
    // A wrong hash reported for the silent payment would be saved, so that call is left out there.
    const found = await answers(world, world.id, world === silent ? 'reportWalletResult' : undefined);
    const expected = {acknowledgePaidOrders: invalid, issueApprovalChallenge: invalid, approve: invalid, ...own, ...Object.fromEntries(starts.map(name => [name, invalid])),
      ...Object.fromEntries(readers.map(name => [name, 'open']))};
    assert.deepEqual(Object.fromEntries(Object.keys(expected).map(name => [name, found[name]])), expected);
    assert.ok(!Object.values(found).includes('not_found'));
    assert.equal(world.readers.operation(world.id).state.protocol.nativePaymentLaneIssued, true);
    assert.equal(issued(world), 3);
  }
  // The wallet never answered. Its own journal names the payment, and the chain settles it.
  silent.land();
  assert.equal((await call(silent, silent.id, 'protocolRecheck')).operation.status, 'settled_verified');
  for (const world of [reported, silent]) {
    world.clock.offset += 29 * DAY;
    const refused = await answers(world, world.id);
    const readOnly = [...readers, 'held verifyDeal', 'protocolRecheck'];
    assert.deepEqual(refused, Object.fromEntries(Object.keys(refused).map(name => [name, readOnly.includes(name) ? 'open' : 'not_found'])));
    assert.equal(world.service.portalEvidence(world.id, world.readers.token(world.id)).actionable, false);
    const {verification} = await world.service.verifyDeal({accountId: world.accountId, operationId: world.id});
    assert.equal(verification.outcome, 'verified');
  }
  assert.deepEqual(Object.values(worlds).map(world => [structuredClone([world.counts, world.seller.calls]), issued(world)]), before);
});

test('an unpaid purchase is closed at 24 hours on either clock, also after the clock is set back', async t => {
  for (const [state, reach] of Object.entries(UNPAID)) for (const moved of ['business', 'wall']) await t.test(`${state}, ${moved} clock`, async t => {
    const world = await createWorld(t), unread = state === 'a history that cannot be read';
    await world.open();
    const other = await prepare(world, 'other'), operation = await prepare(world, 'unpaid'), {id} = operation;
    await reach(world, operation);
    let wall = 0;
    t.mock.method(Date, 'now', () => wallClock() + wall);
    /** Moves one of the two clocks to this time after the purchase was prepared. */
    const at = time => { const offset = Date.parse(operation.createdAt) + time - wallClock(); if (moved === 'wall') wall = offset; else world.clock.offset = offset; };
    const closed = async purchase => {
      const token = world.readers.token(purchase);
      assert.equal(factoryOps(world).getByHandoff(purchase, token), null);
      if (!unread) await assertClosed(world, purchase, state);
      assert.equal(world.readers.operation(purchase).id, purchase);
    };
    at(24 * HOUR - MINUTE);
    if (unread) assert.equal(factoryOps(world).getByHandoff(id, world.readers.token(id)).id, id); else opens(world, id);
    at(25 * HOUR);
    await closed(id);
    at(HOUR);
    await closed(id);
    await restart(world);
    await closed(id);
    // Nobody asked about this one while the day was over.
    if (state === 'prepared') await closed(other.id);
  });
  await t.test('the mark cannot be saved', async t => {
    const world = await createWorld(t);
    await world.open();
    const {id, createdAt} = await prepare(world, 'unmarked');
    world.store.db.exec("CREATE TRIGGER no_mark BEFORE INSERT ON stdio_handoff_ended BEGIN SELECT RAISE(ABORT, 'no mark'); END");
    for (const time of [25 * HOUR, HOUR]) {
      world.clock.offset = Date.parse(createdAt) + time - wallClock();
      await assertClosed(world, id);
    }
    assert.equal(world.store.db.prepare('SELECT COUNT(*) AS n FROM stdio_handoff_ended').get().n, 0);
  });
});

const passive = namesIn('PASSIVE_PROTOCOL_METHODS', readFileSync(new URL(import.meta.resolve('@kynesyslabs/dacs-client')), 'utf8'));
const PROTOCOL_MEMBERS = ['holdChainReadback', 'chainReadback', 'readIssuedPayment', 'readIssuedPaymentForHandoff', 'observeReportedPayment',
  'assertSellerReceiptReservation', 'readIssued', 'assertBuyerAccess', 'supportsMode', 'prepareTerms', 'sessionBeginRequest', 'sessionBeginAccept', 'identityRequest',
  'agreementDelegation', 'sessionIdentityAccept', 'sessionContextAccept', 'planRequest', 'runningPlan', 'planRunning', 'planFlightsRunning', 'signRequest', 'submitAgreement',
  'retireUnsentAgreementPlan', 'retryRejectedAgreement', 'recheckCommitment', 'nativePaymentClaimed', 'nativePaymentTermsCancelled', 'nativePaymentRefused', 'cancelNativePayment', 'nativePaymentFailed',
  'nativePaymentSuperseded', 'nativeIntentsSupersededBy', 'withNativePaymentLane', 'readNativePaymentLane', 'readRetainedNativePaymentLane', 'checkDelivery', 'recheck',
  'countersignRequest', 'countersign', 'readClaimedCreate'];

test('the list of what a handoff value opens names every member of the service', async t => {
  const world = await createWorld(t);
  await world.open();
  assert.deepEqual(passive.filter(name => !PROTOCOL_MEMBERS.includes(name)), []);
  assert.equal(PURCHASE_SERVICE_MEMBERS.length, 29);
  assert.equal(namesIn('TOKEN_ACTIONS').includes('settleRetainedPayment'), false);
  const reviewed = [...PURCHASE_SERVICE_MEMBERS, 'acknowledgePaidOrders'];
  assert.deepEqual(Object.keys(world.service).sort(), reviewed.sort());
  assert.deepEqual(namesIn('TOKEN_ACTIONS').filter(name => !reviewed.includes(name)), []);
  // No member of the protocol factory takes the value, and only the two passive readers are called outside the client.
  // `chainReadback` is an object of readers and no function.
  assert.equal(typeof world.protocol.chainReadback, 'object');
  assert.deepEqual(Object.keys(world.protocol).filter(name => typeof world.protocol[name] === 'function').sort(), PROTOCOL_MEMBERS.filter(name => name !== 'chainReadback').sort());
  const src = new URL('../../src/', import.meta.url), called = readdirSync(src).filter(name => name.endsWith('.mjs'))
    .flatMap(name => [...readFileSync(new URL(name, src), 'utf8').matchAll(/\bprotocol\??\.(\w+)\s*\(/g)].map(([, member]) => member));
  assert.deepEqual(called.filter(name => PROTOCOL_MEMBERS.includes(name) && !['supportsMode', 'readIssued', 'assertSellerReceiptReservation'].includes(name)), []);

  // A client with one more member: nobody has read what the value would open there, so no purchase stays open after its day.
  t.after(() => { doubles.change = (name, made) => made; });
  const {id} = await awaitingApproval(world, 'paid'), other = await prepare(world, 'other');
  await pay(world, id);
  world.clock.offset += 25 * HOUR;
  opens(world, id);
  world.close();
  doubles.change = (name, made) => name === 'createPurchaseService' ? {...made, sessionRenewal: async () => {}} : made;
  await world.open();
  for (const purchase of [id, other.id]) await assertClosed(world, purchase);
});

test('a document or an answer signed by another key is refused, and nothing of it is kept', async t => {
  for (const [options, code, kept] of [[{discoverySigner: party('stranger')}, 'discovery_signature_invalid', 'sessionDelegation'],
    [{answerSigner: party('stranger')}, 'seller_session_answer_invalid', 'claim']]) {
    const world = await createWorld(t);
    await world.open();
    answerSessions(world, options);
    const {id} = await prepare(world, 'foreign');
    await assert.rejects(openSession(world, id), refuses(code));
    const {protocol} = world.readers.operation(id).state;
    assert.equal(kept === 'claim' ? protocol.sessionBegin.claim : protocol[kept], undefined);
  }
});
