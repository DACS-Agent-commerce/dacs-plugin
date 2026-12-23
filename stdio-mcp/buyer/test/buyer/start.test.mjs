// The start of a purchase after its first approval: the approval and both reservations, the signed exchange with the seller, the readback of the
// Agreement record, the record that a payment is compared with, and every way a start can end. The runs use the installed client over a
// seller that signs its own answers. They have a file of their own because the doubles must be in place before the client is loaded.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { anchorPages, assertHeld, assertUnsent, atDispatch, BOTH, coded, finished, NOTHING, ONE_CREATE, REFUSAL, runStart, sentOf } from '../helpers/start-checks.mjs';
import { CEILING_OS, createStartWorld, DEM, PRICE_OS, SELLER, settle } from '../helpers/start-world.mjs';
import { startChild } from '../helpers/start-child.mjs';

const { CREATE_STORAGE_RESERVE_OS, readAnchorReservedWriteId } = await import('@kynesyslabs/dacs-client');
const { createBuyerAdapter } = await import('../../src/buyer-adapter.mjs');
const RESERVE_OS = BigInt(CREATE_STORAGE_RESERVE_OS), WHOLE_OS = PRICE_OS + 2n * BigInt(CEILING_OS) + RESERVE_OS, OTHER_ID = 'pur_' + 'b'.repeat(16);
const ORDER = ['guard.recordApproval1', 'lane.reserveForPurchase', 'client.readAnchorReservedWriteId', 'lane.bindReservedWrite', 'lane.registerStep', 'guard.beginStep', 'adapter.walletFor'];
const each = async (t, arms) => { for (const [name, arm] of Object.entries(arms)) await t.test(name, arm); };
/** The seller does not take up the first request, so the start ends right after its reservation. */
const refuseBegin = world => { world.seller.refuse('begin', REFUSAL); };
/** How often each step ran, coverage included. */
const ran = ({ count }) => Object.fromEntries([...ORDER, 'lane.coverage'].map(name => [name, count(name)]).filter(([, n]) => n));
/** Nothing of a wallet or a seller was touched. */
const assertUntouched = ({ world, effects }) => assert.deepEqual([effects.keystoreEntries, effects.messages, effects.sellerRequests, sentOf(effects), world.count('adapter.walletFor')], [0, 0, 0, NOTHING, 0]);
const PAID = world => world.names('guard.recordPreparedWrite', 'guard.claimPreparedWrite', 'bridgeWallet');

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
    let isChanged = false;
    const run = await runStart(t, { ports: ({ readers }) => ({ readers: { ...readers, operation(id) {
      const operation = readers.operation(id);
      if (isChanged) operation.state.protocol.anchorWrite = anchorWrite;
      return operation;
    } } }), before(world) { world.on(ORDER[1], async run => { const saved = await run(); isChanged = true; return saved; }); } });
    assert.deepEqual([run.answer.code, run.answer.cause], ['purchase_reservation_unbound', cause]);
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
    assert.equal(typeof run.answer.code, 'string');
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
    assert.equal(run.answer.code, 'writes_stopped');
    assertUntouched(run);
  });
  for (const [at, kind] of Object.keys(KINDS).slice(1).entries()) await t.test(`before the ${kind} is signed`, async t => {
    const run = await stopped(t, (world, stop) => world.on('guard.expect', (run, owner, input) => { if (input.kind === kind) stop(); return run(); }));
    assert.deepEqual([run.effects.messages, sentOf(run.effects), run.saved.held, run.operation.status], [at + 1, NOTHING, BOTH, 'agreement_pending']);
    assert.deepEqual([run.view?.outcome.class, run.view?.outcome.code, run.world.count('lane.releaseUnsentStart')], ['held', 'writes_stopped', 0]);
  });
});

test('a first authenticated Start refusal is refused but one after an earlier request is unknown', async t => {
  await t.test('the first request', async t => {
    const run = await runStart(t, { before: refuseBegin });
    assert.deepEqual([run.view?.outcome.class, run.view?.outcome.code], ['refused', 'context_generated_at']);
  });
  await t.test('the second request', async t => {
    const run = await runStart(t, { before(world) { world.seller.refuse('bootstrap', REFUSAL); } });
    assertHeld(run, { code: 'context_generated_at', writeState: null });
    assert.equal(sentOf(run.effects).signatures, 0);
    // Every call of the client has a history mark of its own, taken directly before it.
    const names = run.world.names(), since = names.indexOf('guard.beginStep'), calls = names.map((name, i) => [name, names[i - 1]]).slice(since).filter(([name]) => name.startsWith('service.agreement'));
    assert.deepEqual(calls, ['BeginRequest', 'BeginAccept', 'Identity', 'Delegation'].map(name => ['service.agreement' + name, 'readers.history']));
  });
});

test('a seller refusal at begin accept or a declined anchor page ends Start with nothing sent and closes Approval 1, and frees both reserved stages when no CREATE was asked for', async t => {
  const ENDS = ['service.cancel', 'service.retireUnsentAgreementPlan', 'guard.closeBinding', 'lane.releaseUnsentStart'], endsOf = world => world.names(...ENDS);
  await each(t, {
    async 'a seller refusal'(t) {
      const run = await runStart(t, { before: refuseBegin });
      assertUnsent(run, 'context_generated_at', { attempted: false });
      assert.deepEqual([endsOf(run.world), Object.hasOwn(run.operation.state.protocol, 'walletAnchor')], [['service.cancel', 'guard.closeBinding', 'lane.releaseUnsentStart'], false]);
      const [[, closed]] = run.world.argsOf('guard.closeBinding'), [[, freed]] = run.world.argsOf('lane.releaseUnsentStart');
      assert.deepEqual([closed, freed], [{ purchaseId: run.id, approval: 1 }, { purchaseId: run.id, operationId: run.id, bindingClosedRevision: run.saved.approval1.closedRevision }]);
    },
    async 'a seller refusal of a purchase whose anchor intent is saved as null'(t) {
      const run = await runStart(t, { before(world) { refuseBegin(world); world.on('service.cancel', run => { world.changeSaved(protocol => { protocol.walletAnchor = null; }); return run(); }); } });
      assertUnsent(run, 'context_generated_at', { attempted: false });
      assert.equal(run.operation.state.protocol.walletAnchor, null);
    },
    async 'a declined page'(t) {
      const run = await runStart(t, { onAnchor: () => 'deny' });
      assertUnsent(run, 'approval_declined');
      assert.deepEqual(endsOf(run.world), ENDS);
      assert.match(run.view.message, /declined.*not sent.*Nothing was paid/s);
      // The wallet's plan is gone, so another purchase of this wallet reaches its own page.
      const next = await finished(run.world, await run.world.buy('another-report'));
      assert.deepEqual([next.view?.outcome.code, anchorPages(run.world).length], ['approval_declined', 2]);
    },
    async 'a declined page, and the plan cannot be retired'(t) {
      const run = await runStart(t, { onAnchor: () => 'deny', before(world) { world.on('service.retireUnsentAgreementPlan', () => { throw coded('agreement_plan_busy'); }); } });
      assert.deepEqual([run.view?.outcome.code, run.view?.diagnostics.plan, endsOf(run.world), run.saved.approval1.closed], ['approval_declined', 'agreement_plan_busy', ENDS, true]);
    },
    async 'another caller cancels the purchase before its page opens'(t) {
      const run = await runStart(t, { before(world) {
        let asks = 0;
        world.on('anchorPermit.obtainPaidWritePermit', async run => { if (++asks === 1) await world.service.cancel({ accountId: world.accountId, operationId: world.newest().id }); return run(); });
      } });
      assert.deepEqual([run.operation.status, anchorPages(run.world).length, sentOf(run.effects), run.saved.approval1.closed], ['cancelled', 0, NOTHING, true]);
      assert.deepEqual(endsOf(run.world), ENDS);
      assert.equal(run.world.history(run.id).filter(type => type === 'protocol_wallet_anchor_not_issued').length, 1);
    },
  });
});

test('an anchor page that ends because the client left or the page closed changes nothing', async t => {
  for (const [name, end] of [['the client left', (world, page) => page.handle.cancel()], ['the page closed', world => { world.closePages(); }]]) await t.test(name, async t => {
    const run = await runStart(t, { onAnchor(world, page) { end(world, page); return 'leave'; } });
    assertHeld(run, { code: 'buyer_operation_refused', writeState: null });
    assert.deepEqual([run.view.outcome.class, run.operation.status, PAID(run.world), sentOf(run.effects)], ['unknown', 'agreement_pending', ['bridgeWallet.preparePaidWrite'], NOTHING]);
    assert.match(run.view.message, /not sent/);
  });
});

test('an anchor page that times out exactly at the purchase deadline ends the Start as expired and closes Approval 1 in the same call', async t => {
  /** Open the page one minute before the purchase ends, and let time pass until `early` ms before that end. */
  const timeOut = (t, early, before = () => {}) => runStart(t, { before(world) {
    before(world);
    const left = () => Date.parse(world.newest().expiresAt) - world.clock.now();
    world.on('bridgeWallet.preparePaidWrite', run => { world.advance(left() - 60_000); return run(); });
    world.passUntil = ms => world.advance(left() - ms);
  }, onAnchor(world) { world.passUntil(early); return 'leave'; } });
  await each(t, {
    async 'at the deadline'(t) {
      const run = await timeOut(t, 0), { world, id } = run;
      assertUnsent(run, 'approval_expired', { status: 'expired' });
      assert.deepEqual([world.pages.at(-1).expiresAt, world.history(id).includes('expired')], [Date.parse(run.operation.expiresAt), true]);
    },
    async 'the cancel fails for another reason'(t) {
      const run = await timeOut(t, 0, world => world.on('service.cancel', async () => { throw coded('store_busy'); }));
      assert.deepEqual([run.world.count('guard.closeBinding'), run.world.count('lane.releaseUnsentStart'), run.saved.held, run.saved.approval1.closed === true], [0, 0, BOTH, false]);
    },
    async 'the cancel is refused over a purchase that goes on'(t) {
      const run = await runStart(t, { onAnchor: () => 'deny', before(world) { world.on('service.cancel', async () => { throw coded('invalid_state'); }); } });
      assert.deepEqual([run.operation.status, run.world.count('guard.closeBinding'), run.world.count('lane.releaseUnsentStart'), run.saved.held], ['agreement_pending', 0, 0, BOTH]);
      assert.equal(run.view.outcome.class, 'unknown');
    },
  });
  await t.test('a page that ends before the purchase does', async t => {
    // A page lives five minutes at most, and the purchase longer.
    const run = await runStart(t, { onAnchor(world) { world.advance(300_001); return 'leave'; } });
    assertUnsent(run, 'approval_expired');
  });
});

test('a Start whose anchor CREATE was issued or may have been keeps both reserved stages held', async t => {
  await each(t, {
    async 'issued, and the wallet never asked'(t) {
      const run = await runStart(t, { before(world) { atDispatch(world, () => { throw coded('approval_declined'); }); } });
      assertHeld(run);
      assert.equal(run.operation.state.protocol.walletAnchor.jobId, run.operation.terms.protocol.jobId);
    },
    async 'not known, because the slot cannot be read'(t) {
      const run = await runStart(t, { onAnchor: () => 'deny', before(world) { world.on('journal.approvalView', () => { throw coded('purchase_journal_commit_uncertain'); }); } });
      assertHeld(run, { writeState: null });
    },
  });
});

test('rail authority drift during approval refuses before any simulated Start', async t => {
  // Start uses only the terms that were saved and shown, so another rail authority in the Listing changes nothing for it.
  const { world, view, effects } = await runStart(t, { before: refuseBegin, answer(page, given) { given.rail.authorityBasis = 'pa2'; return 'approve'; } });
  assert.deepEqual([world.count('host.getListing'), view?.outcome.code, effects.sellerRequests, world.count('lane.reserveForPurchase')], [1, 'context_generated_at', 1, 1]);
  await t.test('another saved text than the shown one', async t => {
    const run = await runStart(t, { answer(page, given) { given.changeSaved(protocol => { protocol.sessionBegin.buyerProofMessage += ' '; }); return 'approve'; } });
    assert.deepEqual([run.answer.code, ran(run.world), run.saved.reservations], ['approval_prompt_mismatch', {}, []]);
    assertUntouched(run);
  });
});

/** What the node shows for the CREATE that it took, with one thing changed. */
const showing = (name, change) => world => { world.node.changeRead = (asked, answer) => asked === name && answer ? change(structuredClone(answer)) : undefined; };
test('an anchor reported included whose readback is absent or differs in any one bound field stays unknown and offers no Pay', async t => {
  const other = '0x' + 'e'.repeat(64);
  for (const [name, before] of Object.entries({
    absent: showing('program', () => ({ success: false })),
    'another payload': showing('program', program => ({ ...program, data: { ...program.data, generatedAt: 1 } })),
    'another writer': showing('getTxByHash', tx => ({ ...tx, content: { ...tx.content, from: other } })),
    'another nonce': showing('getTxByHash', tx => ({ ...tx, content: { ...tx.content, nonce: 9 } })),
    'another address': showing('program', program => ({ ...program, storageAddress: 'stor-' + 'e'.repeat(40) })),
  })) await t.test(name, async t => {
    const run = await runStart(t, { before });
    assertHeld(run);
    assert.deepEqual([sentOf(run.effects), run.world.node.included.length, run.view.approvals[2]], [ONE_CREATE, 1, 'none']);
  });
});

const recordOf = ({ id, operation: { termsHash } }) => ({ state: 'started', agreementAnchor: 'done', payment: 'approved', termsHash, amountOs: '2500000000', feeCeilingOs: CEILING_OS, payee: SELLER.address, reservation: id });
test('Start saves the full Pay record only after the authenticated anchor readback, from the saved purchase and its own reservation', async t => {
  await t.test('both are saved once, the entry first, and Approval 1 is closed', async t => {
    const run = await runStart(t), { world, saved, view } = run, record = recordOf(run), again = await createStartWorld(t, { home: (await world.close(), world.home), startAt: world.clock.now() });
    assert.deepEqual([saved.entry, saved.record, (await again.journal.read()).active], [record, record, null]);
    // The same from a new process over the same files.
    const reread = await again.saved(run.id);
    assert.deepEqual([reread.entry, reread.record, reread.approval1.closed, reread.held], [record, record, true, BOTH]);
    const names = world.names('journal.updateUnderOwner', 'savedPurchases.savePurchase', 'guard.closeBinding', 'bridgeWallet.request');
    assert.deepEqual(names, ['bridgeWallet.request', 'journal.updateUnderOwner', 'savedPurchases.savePurchase', 'guard.closeBinding']);
    assert.deepEqual([view.outcome.class, view.outcome.code, view.next, world.count('lane.releaseUnsentStart')], ['progress', 'awaiting_approval', 'resume', 0]);
    // Closing Approval 1 drops the large bodies of the CREATE.
    assert.ok(!JSON.stringify(saved.slots).includes('exactCreate'));
  });
  /** A start that recorded its Agreement and could not save its Pay record. It offers no Pay and leaves Approval 1 open. */
  const unsaved = (run, code, left) => {
    assert.deepEqual([run.view?.outcome.class, run.view?.outcome.code, sentOf(run.effects), run.saved.approval1.closed === true, run.world.count('guard.closeBinding')], ['unknown', code, ONE_CREATE, false, 0], run.answer.message);
    assert.deepEqual([run.saved.entry, run.saved.record], left(run));
  };
  /** Change something right before Start builds its record. */
  const beforeRecord = change => world => { let isDone = false; world.on('bridgeWallet.request', async run => { const sent = await run(); if (!isDone) { isDone = true; await change(world); } return sent; }); };
  const ownerOf = world => world.argsOf('guard.beginStep').at(-1)[0];
  await each(t, {
    async 'the saved record fails'(t) { unsaved(await runStart(t, { before(world) { world.on('savedPurchases.savePurchase', () => { throw coded('purchase_store_full'); }); } }), 'purchase_store_full', run => [recordOf(run), null]); },
    async 'an equal entry is there already'(t) {
      const run = await runStart(t, { before: beforeRecord(world => world.journal.updateUnderOwner(ownerOf(world), document => { document.entries[world.newest().id] = recordOf({ id: world.newest().id, operation: world.newest() }); })) });
      assert.deepEqual([run.view?.outcome.class, run.saved.entry, run.saved.record, run.world.count('journal.updateUnderOwner')], ['progress', recordOf(run), recordOf(run), 0]);
    },
    async 'another record is there already'(t) {
      const other = run => ({ ...recordOf(run), payee: '0x' + 'd'.repeat(64) });
      const run = await runStart(t, { before: beforeRecord(world => world.savedPurchases.savePurchase(world.newest().id, other({ id: world.newest().id, operation: world.newest() }), { owner: ownerOf(world) })) });
      unsaved(run, 'purchase_reservation_invalid', given => [null, other(given)]);
    },
    async 'the price differs from the reservation'(t) {
      const run = await runStart(t, { before(world) { world.on('journal.liveView', run => { const view = structuredClone(run()); for (const row of view.reservations ?? []) if (row.stage === 'payment') row.parts.priceOs = '2500000001'; return view; }); } });
      unsaved(run, 'purchase_reservation_invalid', () => [null, null]);
    },
    async 'the payment is not reserved'(t) {
      const run = await runStart(t, { before(world) { world.on('journal.liveView', run => { const view = structuredClone(run()); view.reservations = (view.reservations ?? []).filter(({ stage }) => stage !== 'payment'); return view; }); } });
      unsaved(run, 'purchase_reservation_invalid', () => [null, null]);
    },
    async 'the seller has not answered with its receipt'(t) {
      const run = await runStart(t, { before(world) { world.seller.refuse('/dacs/v1/commitments', REFUSAL); } });
      assert.deepEqual([run.saved.entry, run.saved.record, run.saved.approval1.closed === true, run.operation.state.protocol.sellerReceipt], [recordOf(run), recordOf(run), false, undefined]);
      assert.deepEqual(sentOf(run.effects), ONE_CREATE);
    },
  });
});

test('a Start that only looks failed after its CREATE was sent stays held, also after a restart, and nothing new starts', async t => {
  /** The node says the CREATE failed, says its nonce was used, or the wallet sent it and then names a refusal of this computer. */
  const FAILURES = {
    'the CREATE is listed as FAILED': world => { world.node.changeRead = name => ({ getTransactionStatus: { state: 'failed' }, program: { success: false }, searchStoragePrograms: [] })[name] ?? undefined; },
    'the nonce was used': world => {
      world.node.changeRead = name => ({ getTransactionStatus: { state: 'unknown' }, program: { success: false }, searchStoragePrograms: [] })[name] ?? undefined;
      world.node.onCall = ({ extra }) => extra === 'broadcastTx' && world.node.broadcasts ? { result: 400, response: 'nonce already used', require_reply: false, extra: '' } : undefined;
      world.node.mode = 'lost';
    },
    'the wallet sends it and then names a local refusal': world => {
      world.node.changeRead = name => ({ getTransactionStatus: { state: 'unknown' }, program: { success: false }, searchStoragePrograms: [] })[name] ?? undefined;
      world.on('bridgeWallet.request', async run => { await run(); throw coded('approval_declined', 'You declined. Nothing was signed or paid.'); });
    },
  };
  for (const [name, before] of Object.entries(FAILURES)) await t.test(name, async t => {
    const run = await runStart(t, { before }), { world, id } = run;
    assertHeld(run);
    assert.deepEqual([sentOf(run.effects), world.node.included.length, run.view.approvals[2]], [ONE_CREATE, 1, 'none']);
    await world.close();
    const again = await createStartWorld(t, { home: world.home, startAt: world.clock.now() }), answer = await again.buy(undefined, { newPurchase: true });
    assert.deepEqual([answer.code, answer.error.details.blockingPurchaseId], ['purchase_wallet_blocked', id]);
    const saved = await again.saved(id);
    assert.deepEqual([saved.writeState, saved.held, saved.entry, saved.record, again.newest().id, again.pages.length], ['issued', BOTH, null, null, id, 0]);
    assertUntouched({ world: again, effects: again.effects() });
  });
});
