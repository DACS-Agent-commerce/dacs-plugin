// The start of a purchase after its first approval: the approval and both reservations, the signed exchange with the seller, stops, early
// refusals, and rail authority checks. The runs use the installed client over a seller that signs its own answers.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { begun } from '../helpers/start-repeat.mjs';
import { OUTWARD_REFUSALS } from '../../src/seller-output.mjs';
import { assertHeld, atDispatch, BOTH, coded, finished, KEPT, NOTHING, REFUSAL, runStart, sentOf } from '../helpers/start-checks.mjs';
import { CEILING_OS, createStartWorld, DEM, PRICE_OS, SELLER, settle } from '../helpers/start-world.mjs';
import { unclaimedText } from '../helpers/start-answers.mjs';
import { startChild } from '../helpers/start-child.mjs';

const { CREATE_STORAGE_RESERVE_OS, readAnchorReservedWriteId } = await import('@kynesyslabs/dacs-client');
const { createBuyerAdapter } = await import('../../src/buyer-adapter.mjs');
const RESERVE_OS = BigInt(CREATE_STORAGE_RESERVE_OS), WHOLE_OS = PRICE_OS + 2n * BigInt(CEILING_OS) + RESERVE_OS, OTHER_ID = 'pur_' + 'b'.repeat(16);
const ORDER = ['guard.recordApproval1', 'lane.reserveForPurchase', 'client.readAnchorReservedWriteId', 'lane.bindReservedWrite', 'lane.registerStep', 'guard.beginStep', 'adapter.walletFor'];
/** The seller does not take up the first request, so the start ends right after its reservation. */
const refuseBegin = world => { world.seller.refuse('begin', REFUSAL); };
/** How often each step ran, coverage included. */
const ran = ({ count }) => Object.fromEntries([...ORDER, 'lane.coverage'].map(name => [name, count(name)]).filter(([, n]) => n));
/** Nothing of a wallet or a seller was touched. */
const assertUntouched = ({ world, effects }) => assert.deepEqual([effects.keystoreEntries, effects.messages, effects.sellerRequests, sentOf(effects), world.count('adapter.walletFor')], [0, 0, 0, NOTHING, 0]);

test('Start records Approval 1, then reserves both stages and binds the saved anchor ID before any wallet effect', async t => {
  const before = {}, run = await runStart(t, { before(world) {
    refuseBegin(world);
    // Hold each save after it is durable, and look at what ran meanwhile.
    for (const name of ['guard.recordApproval1', 'lane.reserveForPurchase']) world.on(name, async run => {
      const saved = await run();
      for (let i = 0; i < 20; i++) await new Promise(setImmediate);
      before[name] = ran(world);
      return saved;
    });
  } }), { world, id, saved } = run;
  assert.deepEqual(before, { 'guard.recordApproval1': { [ORDER[0]]: 1 }, 'lane.reserveForPurchase': { [ORDER[0]]: 1, [ORDER[1]]: 1 } });
  assert.deepEqual(world.names(...ORDER), ORDER);
  assert.ok(world.names().indexOf('lane.bindReservedWrite') < world.names().indexOf('lane.coverage'));
  const [[owner, approval]] = world.argsOf(ORDER[0]), { terms, expiresAt, state: { protocol } } = run.operation, buyer = 'did:demos:agent:' + world.address.slice(2);
  assert.deepEqual(approval, { purchaseId: id, operationId: id, buyer, seller: SELLER.claim, listingPin: { listingId: 'fixture-report', version: 1, contentHash: terms.listing.contentHash }, jobId: terms.protocol.jobId, address: world.address,
    agreement: { priceOs: '2500000000', payee: SELLER.address, rail: 'demos-native:DEM', deadlineAt: protocol.challengeScope.generatedAt + 3_600_000, parties: [{ role: 'buyer', primaryClaim: buyer }, { role: 'seller', primaryClaim: SELLER.claim }] }, expiresAt: Date.parse(expiresAt) });
  assert.deepEqual(world.argsOf(ORDER[1]), [[owner, { purchaseId: id, priceOs: PRICE_OS, storageReserveOs: RESERVE_OS }]]);
  assert.deepEqual(world.argsOf(ORDER[3]), [[owner, { purchaseId: id, operationId: id, stage: 'anchor', reservedWriteId: readAnchorReservedWriteId(run.operation) }]]);
  // The guard and the wallet hold the same function over the registered stages.
  const [[, guarded]] = world.argsOf('guard.beginStep'), [[, opened]] = world.argsOf('adapter.walletFor');
  assert.deepEqual([typeof guarded.stillCovers, guarded.stillCovers === opened.stillCovers], ['function', true]);
  assert.deepEqual(saved.reservations.map(({ stage, binding }) => [stage, binding?.operationId ?? null]), [['anchor', id], ['payment', null]]);

  await t.test('a record that fails', async t => {
    const refused = await runStart(t, { before(world) { world.on(ORDER[0], () => { throw coded('approval_record_invalid'); }); } });
    assert.deepEqual([refused.answer.code, ran(refused.world), refused.saved.approval1, refused.saved.reservations], ['approval_record_invalid', { [ORDER[0]]: 1 }, null, []]);
    assertUntouched(refused);
  });
});

test('a missing or invalid saved anchor ID refuses with purchase_reservation_unbound and sends no byte', async t => {
  for (const [name, anchorWrite, cause] of [['missing', undefined, 'anchor_write_unsaved'], ['malformed', { kind: 'agreement-create', reservedWriteId: 'short' }, 'anchor_write_invalid']]) await t.test(name, async t => {
    let isChanged = false, refused = null;
    const run = await runStart(t, { ports: ({ readers }) => ({ readers: { ...readers, operation(id) {
      const operation = readers.operation(id);
      if (isChanged) operation.state.protocol.anchorWrite = anchorWrite;
      return operation;
    } } }), before(world) { world.on(ORDER[1], async run => { const saved = await run(); isChanged = true; return saved; });
      world.on('journal.withLock', run => run().catch(error => { refused ??= error; throw error; })); } });
    assert.deepEqual([refused?.code, refused?.cause?.code, run.answer.code, run.view?.outcome.code, run.view?.next, run.view?.message], ['purchase_reservation_unbound', cause, null, 'purchase_reservation_unbound', 'none', unclaimedText(run.operation.expiresAt)]);
    assert.deepEqual([ran(run.world), run.saved.held, run.operation.status], [{ [ORDER[0]]: 1, [ORDER[1]]: 1, [ORDER[2]]: 1 }, BOTH, 'agreement_pending']);
    assertUntouched(run);
  });
});

test('the same saved anchor ID binds once and a different ID refuses without release', async t => {
  const seen = {}, run = await runStart(t, { before(world) {
    refuseBegin(world);
    const journal = () => readFileSync(world.journalFile, 'utf8');
    world.on(ORDER[3], async (run, owner, input) => {
      await run();
      const bytes = journal();
      await run();
      seen.isUnchanged = journal() === bytes;
      seen.other = (await settle(run(owner, { ...input, reservedWriteId: 'f'.repeat(64) }))).code;
      seen.isStillUnchanged = journal() === bytes;
      seen.stages = world.ledger.keyedAll().filter(({ released }) => !released).map(({ stage }) => stage).sort();
      seen.releases = world.count('lane.releaseUnsentStart');
    });
  } });
  assert.deepEqual(seen, { isUnchanged: true, other: 'purchase_reservation_invalid', isStillUnchanged: true, stages: BOTH, releases: 0 });
  assert.equal(run.saved.reservations[0].binding.reservedWriteId, readAnchorReservedWriteId(run.operation));
});

test('Start derives the anchor and payment reservations from the installed storage reserve and network fee ceiling', async t => {
  const parts = ({ reservations }) => Object.fromEntries(reservations.map(({ stage, parts: { priceOs, networkFeeOs, storageFeeOs } }) => [stage, [priceOs, networkFeeOs, storageFeeOs].map(String)]));
  const { ended } = startChild(t, { reserveOs: '4000000000', refuseBegin: true }), { result, log } = await ended;
  assert.ok(result, log);
  assert.deepEqual([result.reserved.map(({ priceOs, storageReserveOs }) => [priceOs, storageReserveOs]), parts(result.saved)], [[[PRICE_OS, 4n * DEM]], { anchor: ['0', CEILING_OS, '4000000000'], payment: ['2500000000', CEILING_OS, '0'] }]);
});

/** Reserve another purchase of 1 OS on the same ledger, as a second purchase of this wallet does. */
const reserveOther = world => world.journal.withLock(owner => world.lane.reserveForPurchase(owner, { purchaseId: OTHER_ID, priceOs: 1n, storageReserveOs: RESERVE_OS }));
test('a refused whole-purchase reservation stops Start before the wallet', async t => {
  await t.test('another purchase took the room meanwhile', async t => {
    const run = await runStart(t, { limitOs: WHOLE_OS, async answer(page, world) { await reserveOther(world); return 'approve'; } });
    assert.equal(run.answer.code, 'purchase_budget_cap_exceeded');
    assert.deepEqual([ran(run.world), run.saved.held, run.operation.status], [{ [ORDER[0]]: 1, [ORDER[1]]: 2 }, [], 'agreement_pending']);
    assertUntouched(run);
  });
  await t.test('with the same limit and no other purchase both stages are reserved', async t => {
    const { world, saved } = await runStart(t, { limitOs: WHOLE_OS, before: refuseBegin });
    assert.deepEqual([world.count('adapter.walletFor'), saved.debits.map(({ stage }) => stage).sort()], [1, BOTH]);
  });
});

test('an unanswered reservation holds Start before the wallet', async t => {
  const asked = Promise.withResolvers(), reserved = Promise.withResolvers(), world = await createStartWorld(t);
  refuseBegin(world);
  world.on(ORDER[1], async run => { const saved = await run(); asked.resolve('asked'); await reserved.promise; return saved; });
  const bought = world.buy();
  assert.equal(await Promise.race([asked.promise, bought.then(({ code }) => code)]), 'asked');
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.deepEqual(ran(world), { [ORDER[0]]: 1, [ORDER[1]]: 1 });
  assertUntouched({ world, effects: world.effects() });
  reserved.resolve();
  assert.equal((await finished(world, await bought)).effects.keystoreEntries, 1);
});

const KINDS = { 'session-begin': ['proofPayload'], delegation: ['bindingDigests', 'payload'], 'identity-presentation': ['bundleSession', 'challenge'], 'agreement-signature': ['plan'] };
/** One whole start, run once for all tests that only read what it did. */
let whole = null;
const wholeStart = t => whole ??= runStart(t, { ports: ({ readers }) => ({ readers: new Proxy({ operation: readers.operation, operationByKey: readers.operationByKey, history: readers.history, token: readers.token }, { get(target, name) {
  assert.ok(Object.hasOwn(target, name) || typeof name === 'symbol', `the adapter asked its readers for ${String(name)}`);
  return target[name];
} }) }) });
test('Start signs the saved begin proof, delegation, identity presentation and Agreement in order after one Approval 1 with four readers', async t => {
  const { world, view, operation: { state: { protocol } }, effects } = await wholeStart(t), asked = world.argsOf('guard.expect').map(([, input]) => input);
  assert.deepEqual([view?.status, effects.messages, world.count('guard.recordApproval1'), world.pages.map(({ kind }) => kind)], ['awaiting_approval', 4, 1, ['start', 'anchor']]);
  assert.deepEqual(asked.map(({ kind, material }) => [kind, Object.keys(material).sort()]), Object.entries(KINDS));
  assert.deepEqual(asked.map(({ walletRequest }) => walletRequest), [protocol.sessionBegin.buyerProofMessage, protocol.delegationMessage, protocol.identity.message, protocol.planned.agreementMessage].map(message => ({ method: 'sign', address: world.address, message })));
  assert.ok(world.names().indexOf('guard.recordApproval1') < world.names().indexOf('guard.expect'));
  assert.deepEqual(world.names('service').filter(name => name.startsWith('service.agreement')).map(name => name.slice(17)), ['BeginRequest', 'BeginRequest', 'BeginAccept', 'Identity', 'Delegation', 'IdentityAccept', 'ContextAccept', 'Plan', 'Submit', 'Submit']);

  await t.test('another begin text than the approved one', async t => {
    let asks = 0;
    const run = await runStart(t, { before(world) { world.on('service.agreementBeginRequest', async run => { const answer = await run(); return ++asks === 1 ? answer : { ...answer, message: answer.message + ' ' }; }); } });
    assert.deepEqual([run.view?.outcome.code, run.effects.messages, run.effects.sellerRequests, sentOf(run.effects)], ['approval_prompt_mismatch', 0, 0, NOTHING]);
  });
  await t.test('without a recorded Approval 1', async t => {
    const run = await runStart(t, { before(world) { world.on('guard.recordApproval1', async () => ({ revision: 1 })); } });
    assert.deepEqual([run.answer.code, run.view?.outcome.class, run.view?.outcome.code, run.view?.next, run.view?.message, run.saved.held], [null, 'unknown', 'approval_binding_missing', 'none', unclaimedText(run.operation.expiresAt), BOTH]);
    assert.deepEqual([run.effects.messages, run.effects.sellerRequests, sentOf(run.effects)], [0, 0, NOTHING]);
  });
});

test('Start uses seller-held begin and context calls with exactly four readers and no buyer key registry', async t => {
  // The readers of this run fail on every other name, a key registry included.
  const { world, operation: { state: { protocol } } } = await wholeStart(t);
  assert.deepEqual(world.seller.requests.slice(0, 3), ['begin', 'bootstrap', 'identity']);
  assert.ok(protocol.sessionBegin.claim !== world.address && !JSON.stringify(protocol).includes('privateKey'));
  await t.test('a buyer without one of its ports', async t => {
    const world = await createStartWorld(t);
    for (const name of ['getListing', 'anchorPermit', 'savedPurchases', 'binding']) assert.throws(() => createBuyerAdapter({ ...world.options, [name]: undefined }), { code: 'buyer_operation_refused' }, name);
    const answer = await settle(createBuyerAdapter({ ...world.options, terminal: undefined }).buy(world.requestOf()));
    assert.equal(answer.code, 'approval_terminal_unavailable');
    assertUntouched({ world, effects: world.effects() });
    assert.equal(world.count('guard.recordApproval1'), 0);
  });
  for (const [name, approvalReader, code] of [['no reader of the approval', () => undefined, 'seller_agent_unavailable'], ['a reader that answers later', real => ({ ...real, readBeginState: async () => ({ current: true }) }), 'approval_unreadable']]) await t.test(name, async t => {
    const run = await runStart(t, { approvalReader });
    assert.deepEqual([run.view?.outcome.code ?? run.answer.code, run.effects.sellerRequests, sentOf(run.effects)], [code, 0, NOTHING]);
  });
});

test('a whole Start reads the history directly before each of its calls to the client', async t => {
  const { world, view } = await wholeStart(t), names = world.names(), since = names.indexOf('guard.beginStep');
  assert.equal(view?.status, 'awaiting_approval');
  const calls = names.map((name, i) => [name, names[i - 1]]).slice(since).filter(([name]) => name.startsWith('service.agreement'));
  // The seven calls of the exchange, then the request for the order record before its page and after the yes.
  assert.deepEqual(calls, ['BeginRequest', 'BeginAccept', 'Identity', 'Delegation', 'IdentityAccept', 'ContextAccept', 'Plan', 'Submit', 'Submit'].map(name => ['service.agreement' + name, 'readers.history']));
});

test('a stop before Start or during the Agreement exchange leaves no new wallet effect', async t => {
  const touched = ({ keystoreEntries, messages, sellerRequests, signatures, confirms, broadcasts }) => ({ keystoreEntries, messages, sellerRequests, signatures, confirms, broadcasts });
  /** Stop at the named point and compare what was touched then with what was touched in the end. */
  const stopped = async (t, arrange, options = {}) => {
    let then = null;
    const run = await runStart(t, { before(world) { arrange(world, () => { world.stop('kill'); then = touched(world.effects()); }); }, ...options });
    assert.deepEqual(touched(run.effects), then);
    return run;
  };
  await t.test('before Approval 1', async t => {
    const world = await createStartWorld(t);
    world.stop('kill');
    assert.equal((await world.buy()).code, 'writes_stopped');
    assert.deepEqual([world.count('page.prepare'), world.newest()], [0, null]);
    assertUntouched({ world, effects: world.effects() });
  });
  await t.test('after Approval 1 is recorded', async t => {
    const run = await stopped(t, (world, stop) => world.on('guard.recordApproval1', async run => { const saved = await run(); stop(); return saved; }));
    assert.deepEqual([run.answer.code, run.view?.outcome.code, run.view?.next, run.view?.message, run.saved.held], [null, 'writes_stopped', 'none', KEPT, BOTH]);
    assertUntouched(run);
  });
  for (const [at, kind] of Object.keys(KINDS).slice(1).entries()) await t.test(`before the ${kind} is signed`, async t => {
    const run = await stopped(t, (world, stop) => world.on('guard.expect', (run, owner, input) => { if (input.kind === kind) stop(); return run(); }));
    assert.deepEqual([run.effects.messages, sentOf(run.effects), run.saved.held, run.operation.status], [at + 1, NOTHING, BOTH, 'agreement_pending']);
    assert.deepEqual([run.view?.outcome.class, run.view?.outcome.code, run.world.count('lane.releaseUnsentStart')], ['held', 'writes_stopped', 0]);
    assert.equal(run.view.message, KEPT);
  });
});

test('a first authenticated Start refusal is refused but one after an earlier request is unknown', async t => {
  await t.test('the first request', async t => {
    const run = await runStart(t, { before: refuseBegin });
    assert.deepEqual([run.view?.outcome.class, run.view?.outcome.code], ['refused', 'buyer_operation_refused']);
  });
  await t.test('the second request', async t => {
    const run = await runStart(t, { before(world) { world.seller.refuse('bootstrap', REFUSAL); } });
    assertHeld(run, { code: 'buyer_operation_refused', writeState: null });
    assert.equal(sentOf(run.effects).signatures, 0);
    // Every call of the client has a history mark of its own, taken directly before it.
    const names = run.world.names(), since = names.indexOf('guard.beginStep'), calls = names.map((name, i) => [name, names[i - 1]]).slice(since).filter(([name]) => name.startsWith('service.agreement'));
    assert.deepEqual(calls, ['BeginRequest', 'BeginAccept', 'Identity', 'Delegation'].map(name => ['service.agreement' + name, 'readers.history']));
  });
});

test('rail authority drift during approval refuses before any simulated Start', async t => {
  // Start uses only the terms that were saved and shown, so another rail authority in the Listing changes nothing for it.
  const { world, view, effects } = await runStart(t, { before: refuseBegin, answer(page, given) { given.rail.authorityBasis = 'pa2'; return 'approve'; } });
  assert.deepEqual([world.count('host.getListing'), view?.outcome.code, effects.sellerRequests, world.count('lane.reserveForPurchase')], [1, 'buyer_operation_refused', 1, 1]);
  await t.test('another saved text than the shown one', async t => {
    const run = await runStart(t, { answer(page, given) { given.changeSaved(protocol => { protocol.sessionBegin.buyerProofMessage += ' '; }); return 'approve'; } });
    assert.deepEqual([run.answer.code, ran(run.world), run.saved.reservations], ['approval_prompt_mismatch', {}, []]);
    assertUntouched(run);
  });
});

test('an unmatched reservation takes precedence over recorded order guidance', async t => {
  const run = await runStart(t, { before(world) {
    world.on('reconciliation.heldStep', () => world.newest()?.state.protocol.agreement?.anchorReceipt ? 'unmatched-reservation' : null);
  } });
  assert.deepEqual([run.view?.outcome.code, run.saved.held], ['purchase_held_unmatched', BOTH]);
  assert.equal(run.view.message, OUTWARD_REFUSALS.purchase_held_unmatched);
});

test('expiry while saving the first approval identifies the purchase before any debit', async t => {
  const run = await runStart(t, { before(world) {
    world.on('guard.recordApproval1', save => {
      world.advance(Date.parse(world.newest().expiresAt) - world.clock.now() + 1);
      return save();
    });
  } });
  assert.deepEqual([run.saved.held, run.world.count('guard.recordApproval1'), run.world.count('lane.reserveForPurchase')], [[], 1, 0]);
  assert.deepEqual([run.view?.outcome.code, run.view?.purchaseId, run.view?.outcome.transportInvoked], ['approval_expired', run.id, false]);
  assert.deepEqual(sentOf(run.effects), NOTHING);
});

test('a stop during the Listing lookup ends the overdue check before the next read', async t => {
  const { world, id } = await begun(t);
  world.advance(Date.parse(world.newest().expiresAt) - world.clock.now() + 1);
  let looks = 0;
  world.on('reconciliation.heldStep', (read, pid) => { if (pid === id) looks++; return read(); });
  const buyer = createBuyerAdapter({ ...world.options, purchasesOf(request) {
    const rows = world.options.purchasesOf(request);
    world.stop('kill');
    return rows;
  } });
  const before = world.count('journal.withLock');
  const answer = await settle(buyer.buy(world.requestOf(undefined, { newPurchase: true })));
  assert.deepEqual([looks, world.count('journal.withLock'), answer.code], [0, before, 'writes_stopped']);
});

test('a closed unsent order keeps both amounts without another cleanup lock', async t => {
  const { world, id, saved } = await runStart(t, { before(w) { atDispatch(w, () => { throw coded('approval_declined'); }); } });
  assert.deepEqual([saved.writeState, saved.slots['1:anchor-create'].closed, saved.approval1.closed, saved.held], ['unsent', true, true, BOTH]);
  world.advance(Date.parse(world.newest().expiresAt) - world.clock.now() + 1);
  world.on('host.getListing', () => { throw coded('directory_unavailable'); });
  const before = world.count('journal.withLock');
  await world.buy(undefined, { newPurchase: true });
  assert.deepEqual((await world.saved(id)).held, BOTH);
  // A new purchase still checks the wallet and journal capacity under their lock.
  assert.equal(world.count('journal.withLock'), before + 1);
  // A repeat checks the closed order slot under one lock, without running cleanup.
  const cleanups = () => world.names('reconciliation.run', 'lane.releaseUnsentStart');
  const prior = cleanups();
  await world.buy();
  assert.equal(world.count('journal.withLock'), before + 2);
  assert.deepEqual(cleanups(), prior);
  assert.deepEqual((await world.saved(id)).held, BOTH);

  for (const missing of ['approval', 'order', 'state']) {
    world.on('journal.read', async read => {
      const snapshot = structuredClone(await read());
      if (missing === 'approval') delete snapshot.approvals[id][1];
      if (missing === 'order') delete snapshot.useIntents[id]['1:anchor-create'];
      if (missing === 'state') delete snapshot.useIntents[id]['1:anchor-create'].writeState;
      return snapshot;
    });
    const locks = world.count('journal.withLock');
    await world.buy(undefined, { newPurchase: true });
    assert.ok(world.count('journal.withLock') > locks + 1, missing);
    assert.deepEqual((await world.saved(id)).held, BOTH);
  }
});

test('expiry after reservation keeps both amounts and the outcome uncertain', async t => {
  const run = await runStart(t, { before(world) {
    world.on('guard.beginStep', () => { throw coded('approval_expired'); });
  } });
  assert.deepEqual([run.view?.purchaseId, run.saved.held, run.world.count('service.cancel')], [run.id, BOTH, 0]);
  assert.deepEqual([run.view.outcome.class, run.view.outcome.transportInvoked], ['unknown', null]);
  assert.deepEqual(sentOf(run.effects), NOTHING);
});
