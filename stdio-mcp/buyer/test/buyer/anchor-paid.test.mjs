// The one paid write of a purchase start, the CREATE of its Agreement record: preview, page, saved charge, permit, claim, signature and send.
// The runs use the installed client, wallet and bridge over a scripted node, and count every signature and send. The last tests drive the
// permit port alone, where a single call can be placed exactly.
import assert from 'node:assert/strict';
import test from 'node:test';
import { anchorPages, assertHeld, assertUnsent, atDispatch, beforePhase, BOTH, coded, NOTHING, ONE_CREATE, runStart, sentOf } from '../helpers/start-checks.mjs';
import { CEILING_OS, DEM, HOUR, settle } from '../helpers/start-world.mjs';

const { CREATE_STORAGE_RESERVE_OS } = await import('@kynesyslabs/dacs-client'), { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
const { createAnchorPermitPort } = await import('../../src/buyer-adapter.mjs');
const os = text => BigInt(text), hashOf = value => sha256Hex(canonicalize(value)), isDeepFrozen = value => value === null || typeof value !== 'object' || (Object.isFrozen(value) && Object.values(value).every(isDeepFrozen));
/** The limit of a CREATE while the network fee is `fee` DEM and the RPC fee is 0: 18 DEM less the storage reserve and the fee of the payment. */
const limitAt = fee => String(os(CEILING_OS) - os(CREATE_STORAGE_RESERVE_OS) - (1n + BigInt(fee)) * DEM);
const rowOf = (card, label) => card.rows.find(([name]) => name === label)?.[1];
const PERMIT = 'bridgeWallet.authorizePaidWrite', CLAIM = 'guard.claimPreparedWrite', RECORD = 'guard.recordPreparedWrite', REFRESH = 'guard.refreshPreparedWrite', CHARGE = 'savedPurchases.saveCharge';
/** How often each step of the paid write ran. */
const stepsOf = ({ count }) => ({ pages: count('page.prepare') - 1, charges: count(CHARGE), records: count(RECORD), refreshes: count(REFRESH), permits: count(PERMIT), claims: count(CLAIM), requests: count('bridgeWallet.request') });
const NO_STEP = { pages: 0, charges: 0, records: 0, refreshes: 0, permits: 0, claims: 0, requests: 0 }, ONCE = { ...NO_STEP, pages: 1, charges: 1, records: 1, permits: 1, claims: 1, requests: 1 };
/** What a call answered that may also throw at once. */
const tried = call => settle((async () => call())());
/** Each arm of a table as a test of its own, in a world of its own. */
const each = async (t, arms) => { for (const [name, arm] of Object.entries(arms)) await t.test(name, arm); };
const raiseFee = by => world => { world.node.networkFee += by; };
const onFirst = change => (world, { number }) => { if (number === 1) change(world); return 'approve'; };

test('the anchor CREATE preview runs outside the effect pass and no permit exists until the page approves that exact content', async t => {
  await t.test('approved', async t => {
    const seen = { active: 0, previews: [], permits: [] };
    const run = await runStart(t, { before(world) {
      world.on('wallet.runStep', async run => { seen.active++; try { return await run(); } finally { seen.active--; } });
      world.on('bridgeWallet.preparePaidWrite', async run => { const active = seen.active, made = await run(); seen.previews.push({ active, ...made }); return made; });
      world.on(PERMIT, async run => { const permit = await run(); seen.permits.push(permit); return permit; });
    } }), { world, view, operation, saved } = run, [page] = anchorPages(world), [{ active, content }] = seen.previews;
    assert.deepEqual([view?.status, view?.outcome.class, seen.previews.length, active], ['awaiting_approval', 'progress', 1, 0], run.answer.message);
    assert.deepEqual(world.names('page.prepare', 'savedPurchases.saveCharge', 'guard.recordPreparedWrite', 'savedPurchases.getCharge', PERMIT, CLAIM, 'bridgeWallet.request'),
      ['page.prepare', 'page.prepare', CHARGE, RECORD, 'savedPurchases.getCharge', PERMIT, CLAIM, 'bridgeWallet.request']);
    // The page showed the whole frozen preview, its block height included, and names the limit of this write.
    assert.ok(isDeepFrozen(content));
    assert.deepEqual([page.card.digest, rowOf(page.card, 'Approved at block height'), rowOf(page.card, 'Exact create')], [hashOf(content), String(content.content.referenceBlock), content.content.exactCreate]);
    assert.ok(page.html.includes(page.card.digest.slice(0, 16)));
    // One limit everywhere: the client's number, the page, the record and the wallet pass. Never the whole ceiling.
    const [[, record]] = world.argsOf(RECORD);
    assert.deepEqual([content.content.feeCeilingOs, record.material.feeCeilingOs, world.rig.passes, rowOf(page.card, 'Fee limit for this write')], [limitAt(1), limitAt(1), [CEILING_OS, limitAt(1)], '13 DEM']);
    assert.deepEqual([saved.chargedOs, content.content.debit.totalOs], ['3000000000', '3000000000']);
    // Three bridges, one wallet view behind them, and the one permit goes with the one request.
    const requested = world.argsOf('anchorPermit.requestWallet').map(([{ anchorJournal }]) => anchorJournal);
    assert.deepEqual([world.bridges.length, new Set(requested).size, world.bridgeWallets.length, world.count('anchorPermit.obtainPaidWritePermit')], [3, 3, 1, 2]);
    assert.deepEqual([seen.permits.length, world.argsOf('bridgeWallet.request')[0][1].paidApproval === seen.permits[0]], [1, true]);
    // The node took one CREATE, and what the purchase and the wallet's journal hold is that very transaction.
    const [{ signed }, ...more] = world.node.included, { anchorReceipt, hash } = operation.state.protocol.agreement, kept = (await world.durableJournal.entries()).map(([, row]) => row).filter(row => row.stage === 'verified' && row.writer);
    assert.deepEqual([sentOf(run.effects), more], [ONE_CREATE, []]);
    assert.deepEqual([anchorReceipt.transactionRef.value, kept.map(row => row.transactionHash), signed.content.data[1].metadata.contentHash], [signed.hash, [signed.hash], hash]);
    assert.deepEqual([canonicalize(kept[0].authorizedTransaction.content), signed.content.nonce, saved.writeState], [canonicalize(signed.content), 8, 'issued']);
  });
  const refused = steps => (run, code, more) => { assertUnsent(run, code, more); assert.deepEqual(stepsOf(run.world), { ...NO_STEP, pages: 1, ...steps }); };
  await each(t, {
    async declined(t) { refused()(await runStart(t, { onAnchor: () => 'deny' }), 'approval_declined'); },
    // The preview changes while its page is open, so the person read another text than the one that would be recorded.
    async 'another text than the shown one'(t) {
      let given = null;
      refused()(await runStart(t, { onAnchor() { given.purpose = given.purpose.replace('.', ','); return 'approve'; }, before(world) {
        world.on('bridgeWallet.preparePaidWrite', async run => { const made = await run(); given = structuredClone(made.content); return { ...made, content: given }; });
      } }), 'approval_prompt_mismatch');
      assert.notEqual(given, null);
    },
  });
});

test('a new block while the anchor page is open asks the buyer again with a fresh preview and sends once', async t => {
  const newBlock = world => { world.node.height++; };
  await each(t, {
    async 'two blocks in a row'(t) {
      const { world, view, effects, saved } = await runStart(t, { onAnchor(world, { number }) { if (number < 3) newBlock(world); return 'approve'; } }), pages = anchorPages(world);
      assert.deepEqual([view?.status, sentOf(effects), world.node.included.length], ['awaiting_approval', ONE_CREATE, 1]);
      assert.deepEqual(stepsOf(world), { ...ONCE, pages: 3, charges: 3, refreshes: 2, permits: 3 });
      assert.deepEqual(world.pages.map(({ kind }) => kind), ['start', 'anchor', 'anchor', 'anchor']);
      assert.deepEqual(pages.map(({ card }) => rowOf(card, 'Approved at block height')), ['1', '2', '3']);
      assert.deepEqual(pages.map(({ card }) => rowOf(card, 'Why this page opened again') !== undefined), [false, true, true]);
      assert.equal(new Set(pages.map(({ card }) => card.digest)).size, 3);
      // Every record keeps the client's one request, and each permit asks for its own fresh content.
      const [[, first]] = world.argsOf(RECORD), again = world.argsOf(REFRESH).map(([, input]) => input);
      for (const input of again) assert.equal(canonicalize(input.originalRequest), canonicalize(first.originalRequest));
      assert.deepEqual(world.argsOf(PERMIT).map(([, content]) => content.content.referenceBlock), [1, 2, 3]);
      // The charge is the one of the last approval.
      assert.deepEqual([world.argsOf(CHARGE).length, saved.chargedOs], [3, again.at(-1).content.content.debit.totalOs]);
    },
    async 'the second page is declined'(t) {
      const run = await runStart(t, { onAnchor(world, { number }) { if (number > 1) return 'deny'; newBlock(world); return 'approve'; } });
      assertUnsent(run, 'approval_declined');
      assert.deepEqual(stepsOf(run.world), { ...ONCE, pages: 2, claims: 0, requests: 0 });
    },
    async 'the fresh preview has another nonce'(t) {
      const run = await runStart(t, { onAnchor: onFirst(newBlock), before(world) {
        let previews = 0;
        world.on('bridgeWallet.preparePaidWrite', async run => {
          const made = await run();
          if (previews++ === 0) return made;
          const content = structuredClone(made.content);
          content.content.nonce = content.content.observedNonce = 9;
          return { ...made, content };
        });
      } });
      assert.equal(sentOf(run.effects).signatures, 0);
      assertUnsent(run, 'approval_card_invalid');
      assert.deepEqual(stepsOf(run.world), { ...ONCE, claims: 0, requests: 0 });
    },
    async 'the saved request cannot be read back'(t) {
      const run = await runStart(t, { onAnchor: onFirst(newBlock), before(world) { world.on('guard.retained', () => { throw coded('approval_write_unknown'); }); } });
      assertHeld(run, { code: 'paid_approval_stale', writeState: 'approved' });
      assert.deepEqual([stepsOf(run.world), sentOf(run.effects)], [{ ...ONCE, claims: 0, requests: 0 }, NOTHING]);
    },
  });
});

test('a network fee that changes before the second submission opens a new page with the new number and sends exactly one CREATE', async t => {
  const TEXT = 'The network fee changed. Nothing was sent. Please check the new amount.';
  const sentOnce = ({ world, view, effects, saved }, fee) => {
    const [first, second, ...more] = anchorPages(world);
    assert.deepEqual([view?.status, sentOf(effects), world.node.included.length, more], ['awaiting_approval', ONE_CREATE, 1, []]);
    // Only the second answer gives a permit. The first one is used up without one.
    assert.deepEqual(stepsOf(world), { ...ONCE, pages: 2, charges: 2, refreshes: 1 });
    const [[, record]] = world.argsOf(RECORD), [[, renewed]] = world.argsOf(REFRESH), { feeCeilingOs, debit } = renewed.content.content;
    assert.ok(rowOf(second.card, 'Why this page opened again').startsWith(TEXT) && second.html.includes(TEXT) && rowOf(first.card, 'Why this page opened again') === undefined);
    const limit = limitAt(fee), total = String((2n + BigInt(fee)) * DEM);
    assert.deepEqual([debit.networkFeeDem, feeCeilingOs, renewed.material.feeCeilingOs, world.rig.passes, debit.totalOs, saved.chargedOs], [String(fee), limit, limit, [CEILING_OS, limitAt(1), limit], total, total]);
    assert.equal(rowOf(second.card, 'Fee limit for this write'), `${os(limit) / DEM} DEM`);
    assert.equal(canonicalize(renewed.originalRequest), canonicalize(record.originalRequest));
  };
  await each(t, {
    async 'it rises by 1 DEM'(t) { sentOnce(await runStart(t, { onAnchor: onFirst(raiseFee(1)) }), 2); },
    async 'it falls by 1 DEM while a block arrives'(t) { sentOnce(await runStart(t, { onAnchor: onFirst(world => { raiseFee(-1)(world); world.node.height++; }) }), 0); },
    async 'it rises and the buyer declines the new number'(t) {
      const run = await runStart(t, { onAnchor(world, { number }) { if (number > 1) return 'deny'; raiseFee(1)(world); return 'approve'; } });
      assertUnsent(run, 'approval_declined');
      assert.deepEqual(stepsOf(run.world), { ...ONCE, pages: 2, permits: 0, claims: 0, requests: 0 });
    },
    async 'it rises to 8 DEM, which leaves no room for both writes'(t) {
      const run = await runStart(t, { onAnchor: onFirst(raiseFee(7)) });
      assertUnsent(run, 'write-fee-cap');
      assert.deepEqual(stepsOf(run.world), { ...ONCE, permits: 0, claims: 0, requests: 0 });
    },
    async 'only the RPC fee rises'(t) {
      const run = await runStart(t, { onAnchor: onFirst(world => { world.node.rpcFee++; }) });
      assertUnsent(run, 'approval_card_invalid');
      assert.deepEqual(stepsOf(run.world), { ...ONCE, permits: 0, claims: 0, requests: 0 });
    },
    async 'it rises after the claim'(t) {
      const run = await runStart(t, { before(world) { world.on(CLAIM, async run => { const claimed = await run(); raiseFee(1)(world); return claimed; }); } });
      assertHeld(run, { isRejected: true });
      assert.deepEqual([stepsOf(run.world), sentOf(run.effects)], [ONCE, NOTHING]);
    },
  });
});

test('the anchor write is claimed after the permit and before the wallet request, and is only read back from then on', async t => {
  const held = (run, steps = {}, sent = NOTHING, more) => { assertHeld(run, more); assert.deepEqual([stepsOf(run.world), sentOf(run.effects)], [{ ...ONCE, ...steps }, sent]); };
  /** The node takes the CREATE and its answer is lost. `isListed` says whether the node shows it when it is asked. */
  const lost = isListed => world => {
    world.node.mode = 'lost';
    if (!isListed) world.node.changeRead = (name, answer) => ({ program: { success: false }, getTransactionStatus: { state: 'unknown' }, getTxByHash: null, searchStoragePrograms: [] })[name] ?? (name === 'getTxByHash' ? null : answer);
  };
  /** The node took one CREATE. The client was asked for it twice, to capture it and to send it, and its one preview was not repeated. */
  const isAskedOnce = world => assert.deepEqual([world.node.included.length, world.count('service.agreementSubmit'), world.count('bridgeWallet.preparePaidWrite')], [1, 2, 1]);
  await each(t, {
    async 'the slot reads issued when the wallet is asked'(t) {
      const order = [], run = await runStart(t, { before(world) {
        const slot = async () => (await world.guard.retained({ purchaseId: world.newest().id, approval: 1, kind: 'anchor-create' })).writeState;
        world.on(PERMIT, async run => { order.push(['permit', await slot()]); return run(); });
        world.on(CLAIM, async run => { order.push(['claim', await slot()]); return run(); });
        atDispatch(world, async () => { order.push(['request', await slot()]); });
      } });
      assert.deepEqual([run.view?.status, order, sentOf(run.effects)], ['awaiting_approval', [['permit', 'approved'], ['claim', 'approved'], ['request', 'issued']], ONE_CREATE]);
    },
    async 'the claim is saved and its answer is lost'(t) {
      held(await runStart(t, { before(world) { world.on(CLAIM, async run => { await run(); throw coded('purchase_journal_commit_uncertain'); }); } }), { requests: 0 });
    },
    async 'a failure between the claim and the request'(t) {
      held(await runStart(t, { before(world) { atDispatch(world, () => { throw coded('wallet_gone'); }); } }), { requests: 0 });
    },
    async 'a block arrives after the claim'(t) { held(await runStart(t, { before(world) { atDispatch(world, () => { world.node.height++; }); } }), {}, NOTHING, { isRejected: true }); },
    async 'the answer of the send is lost and the node does not show it'(t) {
      const run = await runStart(t, { before: lost(false) });
      held(run, {}, ONE_CREATE);
      isAskedOnce(run.world);
    },
    // The same Start asks nothing again, also when the node would show the CREATE. The readback is a later step of its own.
    async 'the answer of the send is lost although the node shows it'(t) {
      const run = await runStart(t, { before: lost(true) });
      held(run, {}, ONE_CREATE);
      isAskedOnce(run.world);
    },
    async 'the claim is refused while nothing is claimed'(t) {
      const run = await runStart(t, { before(world) { world.on(CLAIM, () => { throw coded('approval_write_conflict'); }); } });
      assertUnsent(run, 'approval_write_conflict');
      assert.deepEqual([stepsOf(run.world), run.saved.writeState], [{ ...ONCE, requests: 0 }, 'approved']);
    },
  });
});

test('a stop, an expiry, a closed approval or a lost reservation at sign, confirm or broadcast sends no byte of that step or a later one', async t => {
  const ZERO = { priceOs: 0n, networkFeeOs: 0n, storageFeeOs: 0n }, ownerOf = world => world.argsOf('guard.beginStep').at(-1)[0];
  const CAUSES = {
    'a stop': world => { world.stop('kill'); },
    'an expiry': world => { world.advance(24 * HOUR); },
    'a closed approval': world => world.options.guard.closeBinding(ownerOf(world), { purchaseId: world.newest().id, approval: 1 }),
    'a lost reservation': world => { world.ledger.settle(world.ledger.keyedAll().find(({ stage }) => stage === 'anchor').key, 'TEST-lost', ZERO, { release: true }); },
  };
  const PHASES = { sign: NOTHING, confirmTx: { ...NOTHING, signatures: 1 }, broadcastTx: { ...NOTHING, signatures: 1, confirms: 1 } }, EARLIER = { confirmTx: 'sign', broadcastTx: 'confirmTx' };
  for (const [name, cause] of Object.entries(CAUSES)) for (const [phase, sent] of Object.entries(PHASES)) await t.test(`${name} at ${phase}`, async t => {
    let closing = null, isClosed = false;
    const isClose = name === 'a closed approval', run = await runStart(t, { before(world) {
      if (phase === 'sign') return atDispatch(world, () => cause(world));
      if (!isClose) return beforePhase(world, phase, () => cause(world));
      // Closing takes a save, so it begins in the check of the earlier phase and must be over when this phase is checked.
      let signs = 0;
      return world.on('guard.finalCheck', (run, { phase: now }) => {
        run();
        if (now === EARLIER[phase] && (now !== 'sign' || ++signs === 2)) closing = cause(world).then(() => { isClosed = true; });
        if (now === phase) assert.ok(isClosed, 'the approval was closed before this check');
        return now === phase ? run() : undefined;
      });
    } });
    await closing;
    assert.deepEqual([sentOf(run.effects), run.world.node.included], [sent, []]);
    assert.deepEqual(stepsOf(run.world), { ...ONCE, requests: phase === 'sign' ? 0 : 1 });
    // A refusal before the confirm request comes back as the wallet's own answer, and the client ends the purchase if its time is not over.
    assertHeld(run, { held: name === 'a lost reservation' ? ['payment'] : BOTH, isClosed: isClose, isRejected: phase === 'confirmTx' && name !== 'an expiry' });
  });
});

test('a failed prepared-write record or changed CREATE preview prevents the first anchor signature', async t => {
  await each(t, {
    async 'the record fails'(t) {
      const run = await runStart(t, { before(world) { world.on(RECORD, () => { throw coded('approval_material_invalid'); }); } });
      assertUnsent(run, 'approval_material_invalid');
      assert.deepEqual([stepsOf(run.world), run.saved.writeState], [{ ...NO_STEP, pages: 1, charges: 1, records: 1 }, null]);
    },
    async 'the wallet gives no permit, and the same record is refused a second time'(t) {
      let repeated = null;
      const run = await runStart(t, { before(world) {
        world.on(RECORD, async run => { const saved = await run(); repeated = await settle(run()); return saved; });
        world.on(PERMIT, () => { throw coded('paid_approval_mismatch'); });
      } });
      assertUnsent(run, 'paid_approval_mismatch');
      assert.deepEqual([stepsOf(run.world), repeated.code], [{ ...ONCE, claims: 0, requests: 0 }, 'approval_write_spent']);
    },
  });
});

test("the anchor's approved charge is saved before its permit, and a missing or changed charge stops the signature", async t => {
  const isUnpermitted = (run, code, steps) => { assertUnsent(run, code); assert.deepEqual(stepsOf(run.world), { ...NO_STEP, pages: 1, charges: 1, ...steps }); };
  /** Change the saved charge between the record and the send pass. */
  const afterRecord = change => world => { world.on(RECORD, async (run, owner) => { const saved = await run(); await change(world, owner, world.newest().id); return saved; }); };
  await each(t, {
    async 'the save fails'(t) { isUnpermitted(await runStart(t, { before(world) { world.on(CHARGE, () => { throw coded('purchase_record_refused'); }); } }), 'purchase_record_refused'); },
    async 'the row is gone'(t) {
      isUnpermitted(await runStart(t, { before: afterRecord((world, owner, id) => { world.db.prepare('DELETE FROM stdio_purchase_charges WHERE purchase_id = ?').run(id); }) }), 'anchor_request_changed', { records: 1 });
    },
    async 'the row differs by 1 OS'(t) {
      isUnpermitted(await runStart(t, { before: afterRecord((world, owner, id) => world.savedPurchases.saveCharge(id, '3000000001', { owner })) }), 'anchor_request_changed', { charges: 2, records: 1 });
    },
    async 'the CREATE and the payment after it would cost more than 18 DEM'(t) {
      const run = await runStart(t, { before(world) { world.on('bridgeWallet.preparePaidWrite', run => { world.node.networkFee = 8; return run(); }); } });
      assertUnsent(run, 'purchase_charge_cap');
      assert.deepEqual(stepsOf(run.world), NO_STEP);
    },
  });
});

/** The permit port over recording functions, up to an approved page. `send(change)` runs one send pass, with `change` between permit and request. */
async function openPort(use, { limit = '13000000000', claims = async () => {}, saved = '3000000000' } = {}) {
  const calls = [], request = Object.freeze({ method: 'sendTransaction', params: Object.freeze([Object.freeze({ jobId: 'job', transaction: { content: { data: ['storageProgram', { operation: 'CREATE' }] } } })]) }), permit = Object.freeze({}), content = { content: { debit: { totalOs: '3000000000' } } };
  const made = { status: 'agreement_pending', id: 'one', updatedAt: 'then', terms: { protocol: { jobId: 'job' } }, state: { protocol: { walletAnchor: { jobId: 'job' }, revision: 4, progressGeneration: 7 } } };
  const f = { calls, request, permit, content, operation: made, account: { address: '0xa' }, finalCheck: () => undefined, inner: null, journals: [], charged: saved };
  const view = { preparePaidWrite() {}, async authorizePaidWrite() { calls.push('permit'); return permit; }, async request() { calls.push('request'); return 'sent'; } };
  f.port = createAnchorPermitPort({ feeCeilingOs: CEILING_OS, getPublicAccount: () => f.account, getWriteProfile: () => 'profile', bridgeWalletFactory(input) { calls.push('factory'); f.inner = input.anchorJournal; return f.view ?? view; } });
  const guard = { finalCheck: input => f.finalCheck(input), async claimPreparedWrite() { calls.push('claim'); return claims(); } }, wallet = { runStep: (work, ...rest) => { calls.push(['pass', ...rest]); return work(); } };
  const journal = name => ({ async get(key) { f.journals.push([name, 'get', key]); return name; }, async put(...args) { f.journals.push([name, 'put', ...args]); }, async withWalletLock(key, work) { f.journals.push([name, 'lock', key]); return work(); } });
  f.connect = name => f.port.requestWallet({ anchorJournal: journal(name) });
  f.members = (more = {}) => Object.freeze({ preparePaidWrite: view.preparePaidWrite, authorizePaidWrite: view.authorizePaidWrite, feeCeilingOs: limit, ...more });
  f.capture = (given = request, members = f.members()) => f.step.runPass(1, () => { f.connect('capture'); return f.port.obtainPaidWritePermit(given, members); });
  f.scope = { owner: {}, purchaseId: 'one', operationId: 'one', approval: 1, stage: 'anchor', wallet, guard, readOperation: () => typeof f.operation === 'function' ? f.operation() : structuredClone(f.operation), readCharge: async () => f.charged };
  /** What the client saves by itself between the permit and the request. */
  f.ownClaim = () => { const { protocol } = f.operation.state; f.operation = { ...f.operation, updatedAt: 'now', state: { protocol: { ...protocol, walletAnchorClaimed: true, revision: protocol.revision + 1, progressGeneration: protocol.progressGeneration + 1 } } }; };
  f.arm = () => f.step.arm({ prepared: {}, content });
  f.send = (change = () => {}, { given = request, members = f.members(), number = 2, options } = {}) => f.step.runPass(number, async () => {
    const facade = f.connect('send'), granted = await f.port.obtainPaidWritePermit(given, members);
    f.ownClaim();
    const changed = await change(facade) ?? {};
    return facade.request(changed.request ?? given, changed.options ?? options ?? { paidApproval: granted });
  });
  return f.port.withStep(f.scope, async step => { f.step = step; return use(f); });
}
/** The port with one captured CREATE and one armed preview. */
const armed = (use, options) => openPort(async f => { assert.equal((await settle(f.capture())).code, 'anchor_content_approval_required'); f.arm(); f.calls.length = 0; return use(f); }, options);
const REFUSED = 'purchase_composition_invalid', CHANGED = 'anchor_request_changed', NO_PERMIT = 'anchor_permit_unavailable';

test('a changed operation, ended pass, closed step or refused final check stops the first anchor signature and send', async t => {
  await t.test('a clean send asks the wallet once', () => armed(async f => {
    const checks = [];
    f.finalCheck = input => { checks.push(input); };
    assert.deepEqual([await f.send(), f.calls, checks, f.step.sendResult()], ['sent', [['pass', { feeCeilingOs: '13000000000' }], 'permit', 'claim', 'request'], [{ phase: 'sign' }], { claim: 'issued', refusal: null }]);
  }));
  const revise = change => f => { f.operation = { ...f.operation, state: { protocol: { ...f.operation.state.protocol, ...change(f.operation.state.protocol) } } }; };
  const GONE = coded('writes_stopped');
  const ARMS = {
    'another writer saved the purchase': [revise(({ revision }) => ({ revision: revision + 1 })), CHANGED],
    'the client did not save its own claim': [revise(({ revision, progressGeneration }) => ({ revision: revision - 1, progressGeneration: progressGeneration - 1, walletAnchorClaimed: undefined })), CHANGED],
    'the purchase is gone': [f => { f.operation = () => null; }, CHANGED],
    'the purchase cannot be read': [f => { f.operation = () => { throw new Error('unreadable'); }; }, CHANGED],
    'the purchase was cancelled': [f => { f.operation = { ...f.operation, status: 'cancelled' }; }, CHANGED],
    'the final check refuses': [f => { f.finalCheck = () => { throw GONE; }; }, 'writes_stopped'],
    'the final check answers a promise': [f => { f.finalCheck = async () => {}; }, REFUSED],
    'the final check answers yes': [f => { f.finalCheck = () => true; }, REFUSED],
    'the wallet has no account': [f => { f.account = null; }, REFUSED],
    'another permit': [() => ({ options: { paidApproval: {} } }), NO_PERMIT],
    'no permit': [() => ({ options: {} }), NO_PERMIT],
    'an equal request that is another object': [f => ({ request: structuredClone(f.request) }), CHANGED],
  };
  for (const [name, [change, code]] of Object.entries(ARMS)) await t.test(name, () => armed(async f => {
    const answer = await settle(f.send(() => change(f)));
    assert.deepEqual([answer.code, f.calls.includes('request'), f.step.sendResult().claim, f.step.sendResult().refusal?.code], [code, false, 'issued', code]);
  }));
  await t.test('a second request with the same permit', () => armed(async f => {
    const answer = await settle(f.send(async facade => { await facade.request(f.request, { paidApproval: f.permit }); }));
    assert.deepEqual([answer.code, f.calls.filter(name => name === 'request').length], [NO_PERMIT, 1]);
  }));
  await t.test('work left over from an ended pass or step', async () => {
    const late = { pass: Promise.withResolvers(), step: Promise.withResolvers() }, answers = {};
    let calls;
    const leave = name => async f => { ({ calls } = f); await f.send(facade => {
      answers[name] = settle(late[name].promise.then(() => facade.request(f.request, { paidApproval: f.permit })));
      return Promise.reject(coded('gone'));
    }).catch(() => {}); };
    await armed(async f => { await leave('pass')(f); late.pass.resolve(); assert.deepEqual([(await answers.pass).code, calls.includes('request')], [REFUSED, false]); });
    await armed(leave('step'));
    late.step.resolve();
    assert.deepEqual([(await answers.step).code, calls.includes('request')], [REFUSED, false]);
  });
});

test('the permit port captures one exact CREATE, gives one permit for it and keeps one wallet view for each step', async t => {
  await t.test('capture', async () => {
    const bare = { method: 'sendTransaction', params: [{ jobId: 'job', transaction: { content: { data: ['storageProgram'] } } }] };
    for (const [given, more] of [[bare], [undefined, { feeCeilingOs: '18000000001' }], [undefined, { feeCeilingOs: '0' }], [undefined, { feeCeilingOs: 13n }], [undefined, { feeCeilingOs: undefined }], [undefined, { authorizePaidWrite: null }]]) await openPort(async f => {
      assert.deepEqual([(await settle(f.capture(given, f.members(more)))).code, f.step.captured(), f.step.sendResult().refusal.code], [REFUSED, null, REFUSED]);
    });
    await armed(f => { assert.deepEqual([f.step.captured() === f.request, f.step.feeCeilingOs(), f.step.paidMembers().authorizePaidWrite === f.members().authorizePaidWrite], [true, '13000000000', true]); });
  });
  await t.test('only the approved request, functions, limit and charge get a permit', async () => {
    const other = Object.freeze({ method: 'sendTransaction', params: [{ jobId: 'job', transaction: { content: { data: ['storageProgram', { operation: 'OTHER' }] } } }] });
    for (const [options, code, change = () => {}] of [[{ given: other }, CHANGED], [{ more: { preparePaidWrite() {} } }, CHANGED], [{ more: { authorizePaidWrite() {} } }, CHANGED], [{ more: { feeCeilingOs: '12000000000' } }, 'anchor_fee_changed'],
      [{}, CHANGED, f => { f.charged = null; }], [{}, CHANGED, f => { f.charged = '3000000001'; }], [{}, CHANGED, f => { f.operation = { ...f.operation, status: 'cancelled' }; }], [{}, CHANGED, f => { f.operation = { ...f.operation, state: { protocol: { walletAnchor: null } } }; }]]) await armed(async f => {
      change(f);
      const answer = await settle(f.send(undefined, { ...options, members: f.members(options.more) }));
      assert.deepEqual([answer.code, f.calls.slice(1), f.step.sendResult().claim, f.step.sendResult().refusal?.code], [code, [], 'none', code]);
      // The armed preview is used up whatever the answer was.
      assert.equal((await settle(f.step.runPass(3, () => {}))).code, NO_PERMIT);
      if (code === 'anchor_fee_changed') { f.arm(); assert.equal(await f.send(undefined, { number: 3, members: f.members(options.more) }), 'sent'); assert.deepEqual(f.calls.filter(Array.isArray).at(-1), ['pass', { feeCeilingOs: '12000000000' }]); }
    });
  });
  await t.test('a claim that never settles stays unknown', () => armed(async f => {
    f.send();
    await new Promise(setImmediate);
    assert.equal(f.step.sendResult().claim, 'unknown');
  }, { claims: () => new Promise(() => {}) }));
  await t.test('passes run one after the other and in order', () => openPort(async f => {
    assert.equal((await settle(f.step.runPass(2, () => {}))).code, REFUSED);
    await f.step.runPass(1, async () => { for (const call of [() => f.step.runPass(2, () => {}), () => f.step.paidMembers(), () => f.arm()]) assert.equal((await tried(call)).code, REFUSED); });
    assert.equal((await settle(f.step.runPass(1, () => {}))).code, REFUSED);
  }));
  await t.test('one view for every bridge, over the journal of the newest one', async () => {
    let inner, port;
    await openPort(async f => {
      ({ port } = f);
      const first = f.connect('plan'), second = f.connect('capture');
      ({ inner } = f);
      assert.deepEqual([first === second, f.calls], [true, ['factory']]);
      assert.equal(await inner.get('a'), 'capture');
      f.connect('send');
      await inner.put('b', 'value');
      assert.equal(await inner.withWalletLock('c', () => 'held'), 'held');
      assert.deepEqual(f.journals, [['capture', 'get', 'a'], ['send', 'put', 'b', 'value'], ['send', 'lock', 'c']]);
      for (const input of [undefined, {}, { anchorJournal: { get() {}, put() {} } }]) assert.equal((await tried(() => f.port.requestWallet(input))).code, REFUSED);
      assert.equal(f.calls.length, 1);
    });
    for (const call of [() => inner.get('a'), () => port.requestWallet({ anchorJournal: { get() {}, put() {}, withWalletLock() {} } }), () => port.obtainPaidWritePermit({}, {})]) assert.equal((await tried(call)).code, REFUSED);
    await openPort(async f => { f.view = { request() {} }; for (let i = 0; i < 2; i++) assert.equal((await tried(() => f.connect('plan'))).code, REFUSED); assert.equal(f.calls.length, 1); });
  });
  await t.test('an incomplete port or step is refused before any use', async () => {
    const whole = { feeCeilingOs: CEILING_OS, bridgeWalletFactory() {}, getPublicAccount() {}, getWriteProfile() {} };
    for (const more of [{ feeCeilingOs: '17000000000' }, { bridgeWalletFactory: null }, { getPublicAccount: null }, { getWriteProfile: null }]) assert.throws(() => createAnchorPermitPort({ ...whole, ...more }), { code: REFUSED });
    await openPort(async f => {
      for (const more of [{ owner: null }, { purchaseId: '' }, { operationId: undefined }, { approval: 'R' }, { approval: 2 }, { stage: 'payment' }, { readOperation: null }, { readCharge: null }, { wallet: {} }, { guard: { finalCheck() {} } }, { guard: { claimPreparedWrite() {} } }])
        assert.equal((await settle(f.port.withStep({ ...f.scope, ...more }, assert.fail))).code, REFUSED, Object.keys(more)[0]);
    });
  });
});
