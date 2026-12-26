import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnchoredTemplate, openFromTemplate } from '../helpers/pay-world.mjs';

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
  world.on('service.prepare', () => ({ operation, created: true }));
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
  const saved = await world.saved(id);
  assert.deepEqual([saved.entry.payment, saved.slots['2:payment'].writeState, saved.held], ['issued', 'issued', ['anchor', 'payment']]);
  assert.deepEqual([world.effects().signatures, world.effects().broadcasts, world.count('guard.claimPreparedWrite')], [1, 0, 1]);
});
