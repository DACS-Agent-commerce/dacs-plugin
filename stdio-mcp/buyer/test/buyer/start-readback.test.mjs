// Readback verification of the anchored Agreement and post-send failure states that must stay held across restarts.
import assert from 'node:assert/strict';
import test from 'node:test';
import { assertHeld, BOTH, coded, NOTHING, ONE_CREATE, runStart, sentOf } from '../helpers/start-checks.mjs';
import { createStartWorld } from '../helpers/start-world.mjs';

/** Nothing of a wallet or a seller was touched. */
const assertUntouched = ({ world, effects }) => assert.deepEqual([effects.keystoreEntries, effects.messages, effects.sellerRequests, sentOf(effects), world.count('adapter.walletFor')], [0, 0, 0, NOTHING, 0]);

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
