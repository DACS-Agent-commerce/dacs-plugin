import assert from 'node:assert/strict';
import test from 'node:test';
import { connectOutputClient } from '../helpers/output-client.mjs';
import { createAnchoredTemplate, createPayWorld, openFromTemplate } from '../helpers/pay-world.mjs';

const { createBuyerServer } = await import('../../src/server.mjs');

test('a late first decision waits for the wallet and the client keeps the signed payment', async t => {
  const { world, anchored } = await openFromTemplate(t, await createAnchoredTemplate(t), {
    answer: page => page.kind === 'start' ? 'deny' : 'approve',
  });
  const { id, operation } = anchored, events = [];
  let entered, requested;
  const inWallet = new Promise(resolve => { entered = resolve; });
  const atCancel = new Promise(resolve => { requested = resolve; });
  world.on('wallet.request', async (run, request) => {
    if (request.method !== 'sendTransaction') return run();
    events.push('wallet');
    entered(true);
    await atCancel;
    try { return await run(); } finally { events.push('returned'); }
  });
  world.node.onCall = call => { if (call.extra === 'confirmTx') throw new TypeError('unavailable'); };
  for (const name of ['service.reportWalletResult', 'service.protocolRecheck']) world.on(name, () => { throw new Error('unavailable'); });

  // The first caller has its preparation. Its prompt arrives while the wallet is busy.
  let prepared;
  const atPrompt = new Promise(resolve => { prepared = resolve; });
  world.on('service.prepare', () => ({ operation, created: true, openPaidOrders: [] }));
  world.on('service.agreementBeginRequest', async () => {
    prepared(true);
    await inWallet;
    return { message: operation.state.protocol.sessionBegin.buyerProofMessage };
  });
  const decision = world.buy().finally(requested);
  assert.equal(await Promise.race([atPrompt, decision]), true);
  const payment = world.pay(anchored);
  assert.equal(await Promise.race([inWallet, payment]), true);
  let signed, cancelled, locked = false;
  world.on('journal.withLock', (run, work) => {
    events.push('waiting');
    requested();
    return run(async owner => {
      locked = world.journal.isLive(owner);
      try { return await work(owner); } finally { locked = false; }
    });
  });
  world.on('service.cancel', async (run, { operationId }) => {
    events.push(['cancel', operationId, locked]);
    requested();
    signed = (await world.durableJournal.entries()).filter(([, row]) => row?.kind === 'native' && row.state === 'signed' && row.artifactHash);
    const result = await run();
    cancelled = result.cancelled;
    return result;
  });
  const [paid, ended] = await Promise.all([payment, decision]);
  assert.deepEqual([paid.code, ended.code], [null, null], ended.message);
  assert.deepEqual(events, ['wallet', 'waiting', 'returned', ['cancel', id, true]]);
  assert.deepEqual([signed.length, cancelled, world.readers.operation(id).status], [1, false, 'payment_uncertain']);
  assert.deepEqual([ended.value.outcome.class, ended.value.outcome.code], ['unknown', 'payment_uncertain']);
  const saved = await world.saved(id);
  assert.deepEqual([saved.entry.payment, saved.slots['2:payment'].writeState, saved.held], ['issued', 'issued', ['anchor', 'payment']]);
  assert.deepEqual([world.effects().signatures, world.effects().broadcasts, world.count('guard.claimPreparedWrite')], [1, 0, 1]);
});

for (const code of ['journal_locked', 'writes_stopped']) {
  test('a declined first page names the open purchase and its saved end on ' + code, async t => {
    let waited = false;
    const world = await createPayWorld(t, {
      answer(page, w) {
        assert.equal(page.kind, 'start');
        w.on('journal.withLock', (run, work) => {
          waited = true;
          if (code === 'journal_locked') throw Object.assign(new Error(code), { code });
          return run(owner => {
            w.stop('kill');
            return work(owner);
          });
        });
        return 'deny';
      },
    });
    const server = createBuyerServer({ buyer: world.buyer, directoryClient: {}, getListing: assert.fail, projectListing: assert.fail });
    const call = await connectOutputClient(t, server);
    const first = await call('dacs_buy', world.requestOf());
    const { id, expiresAt, status } = world.newest(), answer = first.structuredContent;
    assert.equal(waited, true);
    assert.equal(world.count('service.cancel'), 0);
    assert.equal(status, 'agreement_pending');
    assert.equal(answer.purchaseId, id);
    assert.equal(answer.outcome.code, code);
    assert.equal(answer.message, `You declined purchase ${id}. It stays open until ${expiresAt} (UTC). You will not be asked again for this purchase.`);
    world.on('journal.withLock');
    world.stop(null);
    for (const args of [world.requestOf(), { purchaseId: id }]) {
      const repeated = await call('dacs_buy', args);
      assert.equal(repeated.structuredContent.purchaseId, id);
    }
    assert.deepEqual([world.pages.length, world.count('service.cancel'), world.effects().signatures, world.effects().broadcasts], [1, 0, 0, 0]);
    assert.deepEqual((await world.saved(id)).debits, []);
  });
}
