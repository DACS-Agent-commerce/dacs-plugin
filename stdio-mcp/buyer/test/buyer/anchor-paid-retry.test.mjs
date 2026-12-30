// New block and network fee changes before the anchor CREATE is claimed: fresh preview, renewed page, and sending at most one CREATE.
import assert from 'node:assert/strict';
import test from 'node:test';
import { anchorPages, assertHeld, assertReleased, assertUnsent, coded, NOTHING, ONE_CREATE, runStart, sentOf } from '../helpers/start-checks.mjs';
import { CEILING_OS, DEM } from '../helpers/start-world.mjs';

const { CREATE_STORAGE_RESERVE_OS } = await import('@kynesyslabs/dacs-client'), { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
const os = text => BigInt(text);
/** The limit of a CREATE while the network fee is `fee` DEM and the RPC fee is 0: 18 DEM less the storage reserve and the fee of the payment. */
const limitAt = fee => String(os(CEILING_OS) - os(CREATE_STORAGE_RESERVE_OS) - (1n + BigInt(fee)) * DEM);
const rowOf = (card, label) => card.rows.find(([name]) => name === label)?.[1];
const PERMIT = 'bridgeWallet.authorizePaidWrite', CLAIM = 'guard.claimPreparedWrite', RECORD = 'guard.recordPreparedWrite', REFRESH = 'guard.refreshPreparedWrite', CHARGE = 'savedPurchases.saveCharge';
/** How often each step of the paid write ran. */
const stepsOf = ({ count }) => ({ pages: count('page.prepare') - 1, charges: count(CHARGE), records: count(RECORD), refreshes: count(REFRESH), permits: count(PERMIT), claims: count(CLAIM), requests: count('bridgeWallet.request') });
const NO_STEP = { pages: 0, charges: 0, records: 0, refreshes: 0, permits: 0, claims: 0, requests: 0 }, ONCE = { ...NO_STEP, pages: 1, charges: 1, records: 1, permits: 1, claims: 1, requests: 1 };
/** Each arm of a table as a test of its own, in a world of its own. */
const each = async (t, arms) => { for (const [name, arm] of Object.entries(arms)) await t.test(name, arm); };
const raiseFee = by => world => { world.node.networkFee += by; };
const onFirst = change => (world, { number }) => { if (number === 1) change(world); return 'approve'; };

test('the anchor page keeps its approval across blocks and asks again for a changed fee', async t => {
  const newBlock = world => { world.node.height++; };
  const changedAtPermit = world => {
    world.on(PERMIT, run => { newBlock(world); world.node.nonce++; return run(); });
  };
  await each(t, {
    async 'two blocks in a row'(t) {
      const run = await runStart(t, { onAnchor: onFirst(world => { newBlock(world); newBlock(world); }) });
      const { world, saved } = run, [[, first]] = world.argsOf(RECORD), [[, approved]] = world.argsOf(PERMIT);
      assert.deepEqual([run.view?.status, sentOf(run.effects), world.node.included.map(({ signed }) => signed.content.reference_block)], ['awaiting_approval', ONE_CREATE, [3]]);
      assert.deepEqual(stepsOf(world), ONCE);
      assert.deepEqual(world.pages.map(({ kind }) => kind), ['start', 'anchor']);
      assert.deepEqual(approved, first.content);
      assert.equal(Object.hasOwn(approved.content, 'referenceBlock'), false);
      assert.equal(saved.chargedOs, approved.content.debit.totalOs);
      for (const label of ['Approved at block height', 'Why this page opened again']) assert.equal(rowOf(anchorPages(world)[0].card, label), undefined);
    },
    async 'two fee changes over two blocks'(t) {
      const { world, view, effects, saved } = await runStart(t, { onAnchor(world, { number }) { if (number < 3) { newBlock(world); raiseFee(1)(world); } return 'approve'; } }), pages = anchorPages(world);
      assert.deepEqual([view?.status, sentOf(effects), world.node.included.length], ['awaiting_approval', ONE_CREATE, 1]);
      assert.deepEqual(stepsOf(world), { ...ONCE, pages: 3, charges: 3, refreshes: 2 });
      assert.deepEqual(world.pages.map(({ kind }) => kind), ['start', 'anchor', 'anchor', 'anchor']);
      assert.deepEqual(pages.map(({ card }) => rowOf(card, 'Approved at block height')), [undefined, undefined, undefined]);
      assert.deepEqual(pages.map(({ card }) => rowOf(card, 'Why this page opened again') !== undefined), [false, true, true]);
      assert.equal(new Set(pages.map(({ card }) => card.digest)).size, 3);
      // Every record keeps the client's one request, and the permit uses the last approval.
      const [[, first]] = world.argsOf(RECORD), again = world.argsOf(REFRESH).map(([, input]) => input);
      for (const input of again) assert.equal(canonicalize(input.originalRequest), canonicalize(first.originalRequest));
      assert.deepEqual([first, ...again].map(input => input.content.content.debit.networkFeeDem), ['1', '2', '3']);
      assert.deepEqual(world.argsOf(PERMIT).map(([, content]) => content), [again.at(-1).content]);
      // The charge is the one of the last approval.
      assert.deepEqual([world.argsOf(CHARGE).length, saved.chargedOs], [3, again.at(-1).content.content.debit.totalOs]);
    },
    async 'the second page is declined'(t) {
      const run = await runStart(t, { onAnchor(world, { number }) { if (number > 1) return 'deny'; newBlock(world); raiseFee(1)(world); return 'approve'; } });
      assertUnsent(run, 'approval_declined');
      assert.deepEqual(stepsOf(run.world), { ...ONCE, pages: 2, permits: 0, claims: 0, requests: 0 });
    },
    async 'the fresh preview has another nonce, receiver or storage content'(t) {
      for (const field of ['nonce', 'storageAddress', 'exactStorageBytes']) await t.test(field, async t => {
        let another;
        if (field === 'storageAddress') {
          const declined = await runStart(t, { onAnchor: () => 'deny' });
          assertUnsent(declined, 'approval_declined');
          [[another]] = declined.world.argsOf('bridgeWallet.preparePaidWrite');
        }
        const run = await runStart(t, { onAnchor: onFirst(world => { newBlock(world); raiseFee(1)(world); }), before(world) {
          world.on('bridgeWallet.preparePaidWrite', async (prepare, request, options) => {
            if (world.count('bridgeWallet.preparePaidWrite') === 1) return prepare();
            // Give the wallet a different CREATE and use its complete preview.
            const other = structuredClone(another ?? request), [order] = other.params, tx = order.transaction.content, op = tx.data[1];
            if (field === 'nonce') {
              world.node.nonce++;
              tx.nonce = world.node.nonce + 1;
              tx.to = op.storageAddress = 'stor-' + sha256Hex(tx.from + ':' + op.programName + ':' + tx.nonce + ':').slice(0, 40);
            }
            if (field === 'exactStorageBytes') {
              op.data.signatures.reverse();
              order.envelopeHash = op.metadata.envelopeHash = sha256Hex(canonicalize(op.data));
            }
            const made = await prepare(other, options);
            assert.notEqual(made.content.content[field], world.argsOf(RECORD)[0][1].content.content[field]);
            return made;
          });
        } });
        assert.equal(run.world.count('bridgeWallet.preparePaidWrite'), 2);
        assertUnsent(run, 'approval_card_invalid');
        assert.deepEqual(stepsOf(run.world), { ...ONCE, permits: 0, claims: 0, requests: 0 });
      });
    },
    async 'the approval reads as issued'(t) {
      // From the first refused permit on, the journal says that this CREATE was given out.
      const run = await runStart(t, { onAnchor: onFirst(changedAtPermit), before(world) {
        world.on('journal.approvalView', run => {
          const view = structuredClone(run()), slot = view.useIntents[world.newest().id]?.['1:anchor-create'];
          if (slot && world.count(PERMIT)) slot.writeState = 'issued';
          return view;
        });
      } });
      assertHeld(run, { code: 'paid_approval_stale', writeState: 'approved' });
      assert.deepEqual([stepsOf(run.world), run.world.count('bridgeWallet.preparePaidWrite'), sentOf(run.effects)], [{ ...ONCE, claims: 0, requests: 0 }, 1, NOTHING]);
    },
    async 'the saved request cannot be read back'(t) {
      const run = await runStart(t, { onAnchor: onFirst(changedAtPermit), before(world) { world.on('guard.retained', () => { throw coded('approval_write_unknown'); }); } });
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
      // Retirement needs the wallet's record of taking this request before it refused the new fee.
      const run = await runStart(t, { realHistoryPort: true, before(world) {
        world.on(CLAIM, async run => { const claimed = await run(); raiseFee(1)(world); return claimed; });
      } });
      assertReleased(run, { status: 'agreement_rejected' });
      assert.deepEqual(stepsOf(run.world), ONCE);
    },
  });
});
