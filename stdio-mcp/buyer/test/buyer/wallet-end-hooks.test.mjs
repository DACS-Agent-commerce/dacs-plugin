import assert from 'node:assert/strict';
import test from 'node:test';
import { hold } from '../helpers/wallet-end.mjs';
import { doubles } from '../helpers/purchase-doubles.mjs';

const { createWalletEnding } = await import('../../src/wallet-ending.mjs');
const { createProtocolPurchases, createPurchaseService } = await import('@kynesyslabs/dacs-client');

// Use the same keyless source, database and client. Vary just the synchronous answers at the two host boundaries.
test('a fresh client cancellation checks both relay reads and both steps under the same owner', async t => {
  const { world, id, restart, repeat, check } = await hold(t);
  const { options } = doubles.factories.createProtocolPurchases;
  const service = doubles.factories.createPurchaseService.options, source = options.dacsProtocol.nativeAgreementPayment;
  assert.equal(source.rpc, undefined);
  assert.equal(options.dacsProtocol.signedLane, undefined);
  assert.equal(options.dacsProtocol.closePayment, undefined);
  let target, respond, late, calls = 0, entries = 0;
  const steps = [], errors = [];
  const ending = createWalletEnding({
    db: world.db, coordinates: options.coordinates, ops: world.ops, accountId: world.accountId, wallet: world.address, source,
    stopped: world.guards.effectsStopped,
    async cancel(hooks, request) {
      calls++;
      late = hooks;
      const ask = (name, query) => {
        steps.push(name);
        const fn = name.startsWith('read') ? hooks.signedLane : hooks.closePayment;
        try {
          if (name === target) return respond(query, fn);
          const answer = fn(query);
          assert.equal(answer, name === 'finish' ? 'checked' : name === 'close' ? 'closed' : 'signed');
          return answer;
        } catch (error) { if (name !== target) errors.push(error); throw error; }
      };
      const dacsProtocol = { ...options.dacsProtocol,
        signedLane: query => ask(steps.length ? 'read again' : 'read', query), closePayment: query => ask(query.step, query) };
      const protocol = createProtocolPurchases({ ...options, dacsProtocol });
      return createPurchaseService({ ...service, protocol }).cancel(request);
    },
  });
  const sequence = ['read', 'read again', 'close', 'finish'];
  for (target of sequence) for (respond of [
    () => { throw new Error('interrupted'); },
    () => 'unknown',
    query => Promise.resolve(query.step === 'finish' ? 'checked' : query.step === 'close' ? 'closed' : 'signed'),
    (query, fn) => fn({ ...query, operationId: id + 'x' }),
    (query, fn) => { world.stop('kill'); return fn(query); },
  ]) {
    steps.length = 0;
    await assert.rejects(world.journal.withLock(owner => ending.end({ owner, journal: world.journal, ledger: world.ledger, id }, world.guard)));
    world.stop(null);
    if (errors.length) throw errors[0];
    assert.deepEqual(steps, sequence.slice(0, sequence.indexOf(target) + 1));
    if (target === 'finish') entries = 1;
    assert.throws(() => late.signedLane({ operationId: id, kind: 'native' }));
    assert.throws(() => late.closePayment({ operationId: id, step: 'finish' }));
    await check(world, { entries });
  }
  assert.equal(calls, 20);
  const next = await restart();
  await check(next, { entries: 1 });
  await repeat(next);
  await check(next, { calls: 1, entries: 1, checked: 1, cancelled: 1, released: true });
});
