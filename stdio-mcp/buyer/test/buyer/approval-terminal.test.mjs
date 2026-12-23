import { answer, cli, directory, keyless, session } from './pty-child.test.mjs';
import { FEE_CEILING_OS } from '../../src/write-fee.mjs';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

const unavailable = 'approval_terminal_unavailable';
const moduleUrl = new URL('../../src/approval-terminal.mjs', import.meta.url);
const text = 'http://localhost/approval/é';

function refused(cause) {
  return error => {
    assert.equal(error.code, unavailable);
    assert.equal(error.message, unavailable);
    if (cause) assert.equal(error.cause, cause);
    assert.ok(!JSON.stringify(error).includes(text));
    return true;
  };
}

test("an unavailable controlling terminal refuses before approval registration and wallet access", async t => {
  const h = await cli({ detached: true });
  assert.deepEqual(h.buy.structuredContent, { error: unavailable });
  assert.deepEqual(h.events.filter(e => ['prepare', 'activate', 'start', 'purchase'].includes(e)), []);
  const { createApprovalTerminal } = await import(moduleUrl);
  const { createBuyerServer } = await import('../../src/server.mjs');
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { createApprovalTerminal } from '${moduleUrl}';
    try { createApprovalTerminal().acquire(); process.exitCode = 1; }
    catch (error) { if (error.code !== '${unavailable}' || error.cause?.path !== '/dev/tty') throw error; }
  `], { detached: true, encoding: 'utf8', timeout: 10000 });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, '');
  const cause = Error(text);
  let opens = 0, registrations = 0, walletCalls = 0;
  const terminal = createApprovalTerminal({ openSync() { opens++; throw cause; }, closeSync: assert.fail });
  assert.throws(() => terminal.acquire(), refused(cause));
  const buyer = { buy() { terminal.acquire(); registrations++; walletCalls++; } };
  const register = t.mock.method(McpServer.prototype, 'registerTool');
  const server = createBuyerServer({ buyer, terminal, projectListing: assert.fail });
  const buy = register.mock.calls.find(call => call.arguments[0] === 'dacs_buy').arguments[2];
  const result = await buy({ listingId: 'report', version: 1, seller: 'fixture-seller' });
  assert.deepEqual([opens, registrations, walletCalls], [2, 0, 0]);
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent, { error: unavailable });
  assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify({ error: unavailable }) }]);
  await server.close();
});

test("a failed or short terminal write makes no live bearer registration and zero wallet calls", async t => {
  for (const step of [1, 2]) for (const fault of ['short', 'throw']) {
    const s = await session(t, { write(index) {
      if (index !== step) return;
      s.events.push('attempt');
      if (fault === 'throw') throw Error('private write error');
      return 1;
    } });
    await begin(s, step);
    assert.deepEqual((await Promise.race([s.result, s.active[step]?.promise ?? s.result])).structuredContent, { error: unavailable });
    assert.deepEqual(s.events, [...before(step), 'open', 'prepare', 'ready', 'attempt', 'cancel', 'closed']);
  }
  const { createApprovalTerminal } = await import(moduleUrl);
  const cause = Error(text);
  for (const failure of [cause, undefined]) {
    const closed = [];
    let registrations = 0, walletCalls = 0;
    const lease = createApprovalTerminal({
      openSync: () => 7,
      writeSync() { if (failure) throw failure; return text.length; },
      closeSync: fd => closed.push(fd),
    }).acquire();
    assert.throws(() => {
      try { lease.write(text); registrations++; walletCalls++; }
      finally { lease.close(); }
    }, refused(failure));
    lease.close();
    assert.deepEqual(closed, [7]);
    assert.deepEqual([registrations, walletCalls], [0, 0]);
  }
});

test("approval terminal leases close after a decision or refusal", async t => {
  for (const failActivation of [false, true]) {
    const s = await session(t, { failActivation });
    await begin(s, 1);
    if (!failActivation) await answer(await s.link(0), false);
    assert.ok((await s.result).isError);
    assert.deepEqual(s.events, [...before(1), ...opening, failActivation ? 'cancel' : 'no', 'closed']);
  }
  const { createApprovalTerminal } = await import(moduleUrl);
  const calls = [];
  const terminal = createApprovalTerminal({
    openSync(...args) { calls.push(args); return 8; },
    writeSync(...args) { calls.push(args); return Buffer.byteLength(text); },
    closeSync(fd) { calls.push([fd]); },
  });
  const lease = terminal.acquire();
  lease.write(text);
  lease.close();
  lease.close();
  assert.throws(() => lease.write(text), refused());
  assert.deepEqual(calls, [['/dev/tty', 'w'], [8, text], [8]]);
  const cause = Error(text);
  let closes = 0;
  const failed = createApprovalTerminal({ openSync: () => 9, closeSync() { closes++; throw cause; } }).acquire();
  assert.throws(() => failed.close(), refused(cause));
  failed.close();
  assert.equal(closes, 1);
});

const opening = ['open', 'prepare', 'ready', 'written', 'activate'];
const before = step => ['keystore', 'reader', 'reserved', ...step === 2 ? [...opening, 'yes', 'closed', 'start'] : []];
async function begin(s, step) {
  s.result = s.buy();
  if (step === 2) assert.equal(await answer(await s.link(0)), 200);
}
test('approval links are written only to the controlling terminal', async () => {
  const h = await cli();
  assert.equal(h.pages, 2);
  assert.doesNotMatch(JSON.stringify(h), /\/a\/|https?:|bearer/i);
});
test('a rejected or aborted page preparation closes the lease without writing', async t => {
  for (const step of [1, 2]) {
    const barrier = Promise.withResolvers(), waiting = Promise.withResolvers();
    const s = await session(t, { barrier, waiting, rejectAt: step - 1 });
    await begin(s, step);
    await Promise.race([waiting.promise, s.result.then(() => assert.fail('missing preparation'))]);
    const paused = [...before(step), 'open', 'prepare', 'waiting'];
    assert.deepEqual(s.events, paused);
    barrier.reject(Error('private bind error'));
    assert.deepEqual((await s.result).structuredContent, { error: 'buyer_operation_refused' });
    assert.deepEqual(s.events, [...paused, 'closed']);
    const h = await cli({ delay: step });
    assert.deepEqual(h.events, [...paused, 'eof', 'abort', 'prior', 'ready', 'cancel', 'closed']);
  }
});
test('each approval needs a finished terminal write and a local decision before its wallet call', async t => {
  for (const step of [1, 2]) for (const fault of ['STOP', 'KILL', 'throw', 'invalid', 'expired', 'late stop', 'yes']) {
    const s = await session(t);
    await begin(s, step);
    const url = await s.link(step - 1);
    assert.deepEqual(s.events, [...before(step), ...opening]);
    if (['STOP', 'KILL'].includes(fault)) writeFileSync(join(s.dir, fault), '');
    if (fault === 'expired') s.clock += 300_000;
    if (fault === 'late stop') s.afterDecision = () => { s.probe = 'throw'; };
    else s.probe = fault;
    const yes = ['yes', 'late stop'].includes(fault);
    assert.equal((await answer(url)) === 200, yes);
    if (fault === 'yes' && step === 1) await answer(await s.link(1));
    const reply = await s.result;
    if (fault === 'yes') assert.deepEqual(s.events, [...before(2), ...opening, 'yes', 'closed', 'purchase']);
    else {
      assert.ok(reply.isError);
      assert.deepEqual(s.events, [...before(step), ...opening, ...yes ? ['yes'] : [], 'closed']);
      assert.notEqual(await answer(url), 200);
    }
  }
});
test('a purchase through the server calls the page approval before each wallet call', async t => {
  const s = await session(t);
  await begin(s, 2);
  await answer(await s.link(1));
  assert.equal((await s.result).structuredContent.status, 'simulated_complete');
  assert.notEqual(s.links[0], s.links[1]);
  assert.deepEqual(s.events, [...before(2), ...opening, 'yes', 'closed', 'purchase']);
  const { createApprovalTerminal } = await import(moduleUrl);
  const failed = await session(t, { deps: { terminal: createApprovalTerminal({ openSync() { throw Error(); } }) } });
  assert.equal((await failed.buy()).structuredContent.error, unavailable);
  assert.deepEqual(failed.events, before(1));
});
async function decline(t, answers) {
  const s = await session(t);
  await begin(s, answers.length);
  const url = await s.link(answers.length - 1);
  if (answers.at(-1) === 'cancel') {
    s.result.catch(() => {});
    await s.client.close();
    await s.finished.promise;
    assert.notEqual(await answer(url), 200);
  } else {
    await answer(url, false);
    assert.ok((await Promise.race([s.result, s.active[answers.length]?.promise ?? s.result])).isError);
  }
  assert.equal(s.runtime.actions.calls.length, answers.length - 1);
}
for (const answers of [[false], ['cancel']]) test(`declined/cancelled Approval 1 ${JSON.stringify(answers)} cannot call wallet`, t => decline(t, answers));
for (const answers of [[true, false], [true, 'cancel']]) test(`declined/cancelled Approval 2 ${JSON.stringify(answers)} cannot call Pay`, t => decline(t, answers));
test('disconnect after activation revokes the page and prevents the wallet call', async t => {
  const s = await session(t);
  await begin(s, 2);
  const url = await s.link(1);
  s.result.catch(() => {});
  await s.client.close();
  assert.notEqual(await answer(url), 200);
  await s.finished.promise;
  assert.deepEqual(s.events.slice(-2), ['cancel', 'closed']);
  assert.equal(s.runtime.actions.calls.length, 1);
});
test('keystore budget checks use the paid write ceiling and preserve the wallet decision', async t => {
  const terms = { price: { amount: '1' } };
  // The wallet the factory gives the engine, with the engine's own smaller write fee.
  async function composed(cap) {
    const { env, clock, runtimeDeps } = keyless(directory(t));
    const { wallet } = await session(t, { held: true, env: { ...env, DEMOS_DAILY_CAP_DEM: cap }, deps: { clock, runtimeDeps } });
    assert.equal(wallet.mode, 'keystore-purchase-only');
    return (anchor, id) => wallet.checkBudget(terms, FEE_CEILING_OS, anchor, id);
  }
  const over = (total, cap) => ({ code: 'purchase_budget_cap_exceeded', message: `This purchase plus fees (${total} DEM) exceeds today's remaining limit (${cap} DEM)` });
  await assert.rejects((await composed('19'))(1n), over('19.000000001', '19'));
  const check = await composed('19.000000001');
  await check(1n);
  await assert.rejects(check(2n), over('19.000000002', '19.000000001'));
  await assert.rejects(check(1n, randomUUID()), { message: 'purchase_reservation_invalid' });
  await assert.rejects(check(0n), { code: 'purchase_storage_reserve_required' });

  // The same wallet refusal through dacs_buy names the limit and gives no amount.
  const { createBuyerServer } = await import('../../src/server.mjs');
  const register = t.mock.method(McpServer.prototype, 'registerTool');
  const server = createBuyerServer({ buyer: { buy: () => check(2n) }, projectListing: assert.fail });
  const { arguments: [, , buy] } = register.mock.calls.find(call => call.arguments[0] === 'dacs_buy');
  const reply = await buy({ listingId: 'report', version: 1, seller: 'fixture-seller' }), limit = { error: 'purchase_budget_cap_exceeded' };
  assert.deepEqual(reply, { content: [{ type: 'text', text: JSON.stringify(limit) }], structuredContent: limit, isError: true });
  await server.close();
});
