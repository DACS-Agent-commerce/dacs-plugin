import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { readFileSync, unlinkSync } from 'node:fs';
import test from 'node:test';
import { hold } from '../helpers/wallet-end.mjs';

async function participant(t, world, id) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const child = fork(new URL('../helpers/wallet-end-child.mjs', import.meta.url), [world.home, id, String(world.clock.now())],
    { env, timeout: 240_000, signal: t.signal });
  const exit = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  t.after(async () => { child.kill(); await exit; });
  function ask(action) {
    return new Promise((resolve, reject) => {
      const stopped = () => finish(new Error('participant stopped'));
      const receive = message => { if (message.kind !== 'dacs-test-activation') finish(null, message); };
      function finish(error, message) {
        child.off('message', receive).off('error', finish).off('exit', stopped).off('disconnect', stopped);
        t.signal.removeEventListener('abort', stopped);
        if (error) reject(error);
        else resolve(message);
      }
      child.on('message', receive).once('error', finish).once('exit', stopped).once('disconnect', stopped);
      t.signal.addEventListener('abort', stopped, { once: true });
      if (!child.connected || t.signal.aborted) stopped();
      else if (action) child.send(action);
    });
  }
  assert.equal(await ask(), 'ready');
  return { ask, exit, pid: child.pid, crash: step => child.send('exit at ' + step) };
}

test('Pay and two closing processes share the wallet lock through the client commit', async t => {
  const { world, id, check, restart, repeat } = await hold(t);
  const peer = await participant(t, world, id);
  const silent = { signatures: 0, confirms: 0, broadcasts: 0, calls: 0 };
  assert.equal(await peer.ask('hold pay'), 'pay locked');
  await assert.rejects(repeat(world), { code: 'journal_locked' });
  const { code, ...effects } = await peer.ask('release');
  assert.deepEqual(effects, silent, code);
  await check(world);
  const during = [];
  world.on('service.cancel', async () => {
    during.push(await peer.ask('pay'), await peer.ask('repeat'));
    throw new Error('interrupted');
  });
  await repeat(world);
  assert.deepEqual(during, Array(2).fill({ ...silent, code: 'journal_locked' }));
  await check(world, { calls: 1 });
  assert.deepEqual(await peer.ask('commit'), { ...silent, calls: 1, code: 'committed' });
  assert.deepEqual(await peer.exit, { code: null, signal: 'SIGKILL' });
  await assert.rejects(repeat(world), { code: 'journal_locked' });
  const lock = world.keystorePath + '.purchase-lock';
  assert.equal(JSON.parse(readFileSync(lock, 'utf8')).pid, peer.pid);
  unlinkSync(lock);
  const committed = { entries: 1, checked: 1, cancelled: 1 };
  await check(world, { ...committed, calls: 1 });
  const next = await restart();
  await repeat(next);
  await check(next, { ...committed, released: true });
});

test('process exit at each synchronous answer retains the block through a fresh closing proof', async t => {
  const { world, id, check, restart, repeat } = await hold(t);
  const lock = world.keystorePath + '.purchase-lock', marker = world.keystorePath + '.test-step';
  for (const [step, value] of [['read', 'signed'], ['locked read', 'signed'], ['close', 'closed'], ['finish', 'checked']]) {
    const peer = await participant(t, world, id);
    peer.crash(step);
    assert.deepEqual(await peer.exit, { code: null, signal: 'SIGKILL' });
    assert.deepEqual(JSON.parse(readFileSync(marker, 'utf8')), { code: step, value, calls: 1, signatures: 0, confirms: 0, broadcasts: 0 });
    unlinkSync(marker);
    await assert.rejects(repeat(world), { code: 'journal_locked' });
    assert.equal(JSON.parse(readFileSync(lock, 'utf8')).pid, peer.pid);
    unlinkSync(lock);
    await check(world, { entries: Number(step === 'finish') });
    const saved = await world.saved(id);
    assert.deepEqual([saved.approval2.closed, saved.slots['2:payment'].closed, saved.entry.payment], [true, true, 'approved']);
  }
  const next = await restart();
  await check(next, { entries: 1 });
  await repeat(next);
  await check(next, { entries: 1, calls: 1, checked: 1, cancelled: 1, released: true });
});
