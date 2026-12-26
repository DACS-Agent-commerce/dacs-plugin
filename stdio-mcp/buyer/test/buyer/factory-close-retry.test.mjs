import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { createFactoryWorld, forget, observed } from '../helpers/factory-world.mjs';
import { stopWithClient } from '../../src/server.mjs';

function retryFactory(t, world, closeFirst, seams) {
  t.after(forget);
  const opening = new Error('opening refused');
  observed.change.createApprovalGuard = (real, options) => {
    delete observed.change.createApprovalGuard;
    const guard = real(options);
    return { ...guard, async close() { await guard.close(); return closeFirst(); } };
  };
  let first = true;
  const { factory } = world.openFactory({ seams, stopWithClient(page, signal) {
    if (first) { first = false; throw opening; }
    return stopWithClient(page, signal);
  } });
  return { factory, opening };
}

for (const pending of [false, true]) test(`a refused close reports once across a retry with the page ${pending ? 'still closing' : 'closed'}`, async t => {
  const seams = pending ? { partDelay: () => turn() } : undefined;
  const { factory, opening } = retryFactory(t, await createFactoryWorld(t), () => { throw new Error('close refused'); }, seams);
  const pageClosed = Promise.withResolvers();
  if (pending) observed.change.createPageApproval = (real, options) => {
    delete observed.change.createPageApproval;
    const page = real(options);
    return { ...page, async close() { await page.close(); await pageClosed.promise; } };
  };
  const previous = process.exitCode, lines = [];
  t.after(() => { process.exitCode = previous; });
  process.exitCode = 0;
  t.mock.method(process.stderr, 'write', line => { lines.push(line); return true; });
  await assert.rejects(factory.get(), error => error === opening);
  pageClosed.resolve();
  await factory.get();
  await factory.close();
  assert.deepEqual(lines, ['dacs-buyer close: purchase_close_incomplete\n']);
  assert.equal(process.exitCode, 1);
});

test('the factory reports a guard still closing from the first opening after a successful retry', async t => {
  let reported;
  const world = await createFactoryWorld({
    mock: t.mock,
    after: cleanup => t.after(async () => {
      try { await cleanup(); } catch (error) { assert.equal(error, reported); }
    }),
  });
  const guard = Promise.withResolvers(), exits = [];
  const { factory, opening } = retryFactory(t, world, () => guard.promise, {
    partDelay: () => turn(), exit: code => exits.push(code),
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await assert.rejects(factory.get(), error => error === opening);
  t.after(() => guard.resolve());
  await factory.get();
  assert.equal(factory.built(), true);
  t.mock.timers.tick(1_000);
  assert.deepEqual(exits, []);
  await assert.rejects(factory.close(), error => {
    reported = error;
    assert.equal(error.code, 'purchase_close_incomplete');
    assert.deepEqual(error.details, { failed: ['guard'] });
    assert.equal(error.cause.code, 'purchase_close_timeout');
    return true;
  });
  t.mock.timers.tick(999);
  assert.deepEqual(exits, []);
  t.mock.timers.tick(1);
  assert.deepEqual(exits, [1]);
});
