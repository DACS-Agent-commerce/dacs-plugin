import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { wireEntryShutdown } from '../../src/entry-events.mjs';

const FAILED_LINE = 'Buyer shutdown failed\n', MARKER = 'PRIVATE-MARKER';
const turns = async () => { for (let left = 5; left; left--) await new Promise(resolve => setImmediate(resolve)); };
const marked = name => Object.assign(new Error(`${name} ${MARKER}`, { cause: Error(`cause ${MARKER}`) }), { code: `${name}_${MARKER}` });

/** One wiring over stand-ins. The test settles `close`; the connection closes at once unless `transportError` is set. */
function wiring({ transportError, isPending = true } = {}) {
  const log = [], writes = [], stdin = new EventEmitter(), gate = {};
  const pending = new Promise((resolve, reject) => Object.assign(gate, { resolve, reject }));
  const proc = Object.assign(new EventEmitter(), { exitCode: undefined, exit() { log.push('exit'); }, stdout: new EventEmitter(),
    stderr: Object.assign(new EventEmitter(), { write(text) { writes.push(text); return true; } }) });
  const transport = {
    onclose() { log.push('kept callback'); },
    async close() {
      log.push('transport close');
      this.onclose();
      if (transportError) throw transportError;
    },
  };
  const wired = wireEntryShutdown({ stdin, transport, proc, onDone() { log.push('done'); }, close() { log.push('close'); return pending; } });
  if (!isPending) gate.resolve();
  return { ...wired, log, writes, stdin, proc, transport, gate, count: name => log.filter(entry => entry === name).length };
}

const ways = {
  'the end of the input': w => w.stdin.emit('end'),
  'a closed connection': w => w.transport.onclose(),
  SIGINT: w => w.proc.emit('SIGINT'),
  SIGTERM: w => w.proc.emit('SIGTERM'),
  SIGHUP: w => w.proc.emit('SIGHUP'),
  'an output that nobody reads': w => w.proc.stdout.emit('error', marked('stdout')),
};

test('each way of stopping closes everything once', async () => {
  for (const [name, stop] of Object.entries(ways)) {
    const w = wiring(), isClosedFirst = name === 'a closed connection';
    stop(w);
    assert.equal(w.count('close'), 1, `${name}: the parts close at once`);
    const shared = w.shutdown('end');
    // The same event again and every other one, while the first close still runs.
    for (const again of [stop, ...Object.values(ways)]) {
      again(w);
      assert.equal(w.shutdown('SIGTERM'), shared, `${name}: one shared shutdown`);
    }
    await turns();
    assert.deepEqual([w.count('close'), w.count('transport close'), w.count('done')], [1, 0, 0], name);
    w.gate.resolve();
    await shared;
    // Each run sees the connection close by itself, so nothing is left to close there.
    assert.deepEqual([w.count('close'), w.count('transport close'), w.count('done'), w.count('exit')], [1, 0, 1, 0], name);
    assert.equal(w.count('kept callback'), 1, name);

    const alone = wiring();
    stop(alone);
    alone.gate.resolve();
    await alone.shutdown('end');
    assert.deepEqual([alone.count('close'), alone.count('transport close'), alone.count('done'), alone.count('exit')], [1, isClosedFirst ? 0 : 1, 1, 0], `${name}, alone`);
    assert.equal(alone.count('kept callback'), 1, `${name}, alone`);
    assert.deepEqual([w.proc.exitCode, w.writes, alone.proc.exitCode, alone.writes], [undefined, [], undefined, []], name);
  }
});

test('the connection closes only after the purchase parts', async () => {
  const w = wiring();
  w.stdin.emit('end');
  await turns();
  assert.deepEqual(w.log, ['close']);
  w.gate.resolve();
  await w.shutdown('end');
  assert.deepEqual(w.log, ['close', 'transport close', 'kept callback', 'done']);
});

test('a recursive close completes once', async () => {
  const w = wiring({ isPending: false });
  w.proc.emit('SIGTERM');
  await w.shutdown('SIGTERM');
  await turns();
  assert.deepEqual(w.log, ['close', 'transport close', 'kept callback', 'done']);
  assert.deepEqual([w.proc.exitCode, w.writes], [undefined, []]);

  // A `close` that asks for the shutdown again meets the one that runs.
  const log = [], proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: Object.assign(new EventEmitter(), { write() { log.push('write'); } }) });
  const wired = wireEntryShutdown({ stdin: new EventEmitter(), transport: { async close() { log.push('transport close'); } }, proc, onDone() { log.push('done'); },
    async close() { log.push('close'); wired.shutdown('end'); } });
  await wired.shutdown('SIGINT');
  assert.deepEqual(log, ['close', 'transport close', 'done']);
});

test('a stderr that nobody reads stops nothing and breaks no shutdown', async () => {
  const w = wiring();
  w.proc.stderr.emit('error', marked('stderr'));
  await turns();
  assert.deepEqual(w.log, []);
  w.stdin.emit('end');
  w.proc.stderr.emit('error', marked('stderr'));
  w.gate.resolve();
  await w.shutdown('end');
  assert.deepEqual([w.log, w.proc.exitCode, w.writes], [['close', 'transport close', 'kept callback', 'done'], undefined, []]);
});

test('a rejected close still finishes shutdown', async t => {
  const unhandled = [], note = error => { unhandled.push(error); };
  process.on('unhandledRejection', note);
  t.after(() => process.off('unhandledRejection', note));
  for (const [name, rejectsClose, rejectsTransport] of [['close', true, false], ['transport', false, true], ['both', true, true]]) {
    const closeError = marked('close'), transportError = rejectsTransport ? marked('transport') : undefined, w = wiring({ transportError });
    // The events have no one who waits for the result, so this part asks for no promise.
    w.stdin.emit('end');
    w.proc.emit('SIGINT');
    if (rejectsClose) w.gate.reject(closeError); else w.gate.resolve();
    await turns();
    assert.deepEqual(w.log, ['close', 'transport close', 'kept callback', 'done'], name);
    assert.equal(w.proc.exitCode, 1, name);
    assert.deepEqual(w.writes, [FAILED_LINE], name);
    assert.equal(w.writes.join('').includes(MARKER), false, name);
    await assert.rejects(w.shutdown('end'), error => error === (rejectsClose ? closeError : transportError), name);
    await turns();
    assert.deepEqual(w.writes, [FAILED_LINE], `${name}: one line also for a caller that asks`);
  }
  assert.deepEqual(unhandled, []);
});
