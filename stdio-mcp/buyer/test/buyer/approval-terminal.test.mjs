import { answer, cli, directory, keyless, session } from './pty-child.test.mjs';
import { linkFromWrite } from '../helpers/approval-link.mjs';
import { PAGE, refusal, runRole, SEAM, sharedRole } from '../helpers/server-runs.mjs';
import { plainRefusal } from '../../src/outcomes.mjs';
import { PAID_WRITE_FEE_CEILING_OS } from '@kynesyslabs/dacs-client';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

const unavailable = 'approval_terminal_unavailable';
const moduleUrl = new URL('../../src/approval-terminal.mjs', import.meta.url);
const text = 'http://localhost/approval/é', seller = 'did:demos:agent:' + 'a'.repeat(64);
// The first approval of dacs_buy in every way in which it can end, and with a stop at each moment. Both run once for this file.
const unanswered = sharedRole('unanswered'), stops = sharedRole('stops');
const CLOSED = refusal('buyer_operation_refused'), dead = ({ links, effects }) => assert.ok(effects === 0 && links.every(link => link !== 200));

function refused(cause) {
  return error => {
    assert.equal(error.code, unavailable);
    assert.equal(error.message, unavailable);
    if (cause) assert.equal(error.cause, cause);
    assert.ok(!JSON.stringify(error).includes(text));
    return true;
  };
}

test("an unavailable controlling terminal refuses before saving a purchase, approval registration and wallet access", async t => {
  const h = await cli({ detached: true });
  assert.deepEqual(h.buy.structuredContent, { code: unavailable, message: plainRefusal(unavailable) });
  assert.deepEqual(h.events, ['eof', '{"operations":0,"effects":0}']);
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
  const buyer = { buy() { terminal.acquire(); registrations++; walletCalls++; }, resume: assert.fail, status: assert.fail };
  const register = t.mock.method(McpServer.prototype, 'registerTool');
  const server = createBuyerServer({ buyer, terminal, projectListing: assert.fail });
  const buy = register.mock.calls.find(call => call.arguments[0] === 'dacs_buy').arguments[2];
  const result = await buy({ listingId: 'report', version: 1, seller });
  assert.deepEqual([opens, registrations, walletCalls], [2, 0, 0]);
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent, { code: unavailable, message: plainRefusal(unavailable) });
  assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify({ code: unavailable, message: plainRefusal(unavailable) }) }]);
  await server.close();
});

test("a failed or short terminal write makes no live bearer registration and zero wallet calls", async () => {
  const rows = await unanswered();
  for (const fault of ['short', 'throw']) {
    assert.deepEqual([rows[fault].answer, rows[fault].events], [refusal(unavailable, { message: plainRefusal(unavailable) }), PAGE.filter(event => event !== 'activate')]);
    dead(rows[fault]);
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

test("approval terminal leases close after a decision or refusal", async () => {
  const { declined, 'no activation': unactivated } = await unanswered();
  assert.deepEqual([declined.answer.outcome.code, declined.events], ['approval_declined', PAGE]);
  assert.deepEqual([unactivated.answer, unactivated.events], [CLOSED, PAGE.filter(event => event !== 'activate')]);
  for (const row of [declined, unactivated]) dead(row);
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

test('approval links are written only to the controlling terminal', async () => {
  const h = await cli();
  assert.equal(h.pages, 1);
  assert.doesNotMatch(JSON.stringify(h), /\/a\/|https?:|bearer/i);
});

test('withApprovalTerminal writes one complete link on its own line before activation and accepts one answer', async t => {
  const { createApprovalTerminal, withApprovalTerminal } = await import(moduleUrl);
  const { createPageApproval } = await import('../../src/page.mjs');
  const page = createPageApproval(), writes = [];
  t.after(() => page.close());
  const terminal = createApprovalTerminal({
    openSync: () => 7,
    writeSync(_fd, text) { writes.push(text); return Buffer.byteLength(text); },
    closeSync() {},
  });
  let link, reply;
  const request = async () => {
    const hold = await page.prepare({ card: { headline: 'A page', digest: 'd'.repeat(64), rows: [] }, expiresAt: Date.now() + 10_000 });
    return { ...hold, activate() {
      assert.equal(writes.length, 1);
      link = linkFromWrite(writes[0]);
      assert.ok(link === hold.url);
      hold.activate();
      reply = answer(link);
    } };
  };
  assert.equal(await withApprovalTerminal(terminal, Object.assign(request, { signal: new AbortController().signal })), true);
  assert.equal(writes.length, 1);
  assert.equal(await reply, 200);
  assert.notEqual(await answer(link), 200);
});

test('no approval link is kept in a file, which every program of the same user could read and approve with', async t => {
  const { createApprovalTerminal } = await import(moduleUrl), dir = directory(t), calls = [];
  const lease = createApprovalTerminal({ openSync: path => { calls.push(path); return 9; }, writeSync: (_fd, value) => Buffer.byteLength(value), closeSync() {}, linkDir: dir }).acquire();
  lease.write(text);
  assert.deepEqual([calls, readdirSync(dir)], [['/dev/tty'], []]);
  lease.close();
  assert.doesNotMatch(readFileSync(moduleUrl, 'utf8'), /writeFile|rename|mkdir|unlink/);
});
test('a rejected or aborted page preparation closes the lease without writing', async t => {
  const { 'no page': rejected } = await unanswered();
  assert.deepEqual([rejected.answer, rejected.events, rejected.links], [CLOSED, ['acquire', 'prepare', 'close'], []]);
  // A client that ends its pipe while the page is being prepared.
  assert.deepEqual((await cli({ delay: true })).events, ['acquire', 'prepare', 'waiting', 'eof', 'close', '{"operations":1,"effects":0}']);

  // The same two endings with the terminal lease that the package also offers alone, over the real page.
  const { createApprovalTerminal, withApprovalTerminal } = await import(moduleUrl), { createPageApproval } = await import('../../src/page.mjs');
  for (const isAborted of [false, true]) {
    const calls = [], controller = new AbortController(), page = createPageApproval();
    t.after(() => page.close());
    const terminal = createApprovalTerminal({ openSync: () => 7, writeSync: assert.fail, closeSync: fd => calls.push(fd) });
    let link;
    const request = async () => {
      if (!isAborted) throw Error('private bind error');
      const hold = await page.prepare({ card: { headline: 'A page', digest: 'd'.repeat(64), rows: [] }, expiresAt: Date.now() + 60_000, stopped: () => false });
      link = hold.url;
      hold.decision.catch(() => {});
      controller.abort(Error('the client left'));
      return hold;
    };
    request.signal = controller.signal;
    await assert.rejects(withApprovalTerminal(terminal, request), { message: isAborted ? 'the client left' : 'private bind error' });
    assert.deepEqual(calls, [7]);
    if (isAborted) assert.notEqual(await fetch(link).then(({ status }) => status, () => 0), 200);
  }
});
test('each approval needs a finished terminal write and a local decision before its wallet call', async () => {
  const rows = await stops(), { expired, approved } = await unanswered();
  for (const fault of ['STOP', 'KILL', 'throw', 'undefined']) {
    // A stop before the call, while the page is open and right after the yes. Afterwards every new buy is refused before the Listing is read.
    assert.deepEqual(rows[fault + ' before'], { code: 'writes_stopped', isError: true, cards: 0, replies: [], ended: 0, next: 'writes_stopped', effects: 0 });
    assert.deepEqual(rows[fault + ' open'], { code: 'buyer_operation_refused', isError: true, cards: 1, replies: [null], ended: 0, next: 'writes_stopped', effects: 0 });
    assert.deepEqual(rows[fault + ' approved'], { code: SEAM.code, isError: true, cards: 1, replies: [200], ended: 0, next: 'writes_stopped', effects: 0 });
  }
  for (const moment of ['before', 'open', 'approved']) assert.deepEqual(rows['none ' + moment], { code: SEAM.code, isError: true, cards: 1, replies: [200], ended: 0, next: SEAM.code, effects: 0 });
  assert.deepEqual([expired.answer.outcome.code, expired.events, approved.answer, approved.events], ['approval_expired', PAGE, SEAM, PAGE]);
  for (const row of [expired, approved]) dead(row);
});
test('a purchase through the server calls the page approval before each wallet call', async () => {
  const { approved, open } = await unanswered();
  assert.deepEqual([approved.answer, approved.events, approved.links.length], [SEAM, PAGE, 1]);
  assert.deepEqual([open.answer, open.events, open.links], [refusal(unavailable, { message: plainRefusal(unavailable) }), ['acquire'], []]);
  for (const row of [approved, open]) dead(row);
});
test('declined/cancelled Approval 1 [false] cannot call wallet', async () => {
  const { declined } = await unanswered();
  assert.deepEqual([declined.answer.outcome, declined.status], [{ class: 'refused', code: 'approval_declined', retry: 'explicit-new', transportInvoked: false }, 'cancelled']);
  dead(declined);
});
/** What is left of an approval whose client is gone: the page is over, the lease closed once, and the purchase is still open and readable. */
const LEFT = { code: 'buyer_operation_refused', events: PAGE, links: [404], status: 'agreement_pending', isReadable: true, ended: 0, effects: 0 };
test('declined/cancelled Approval 1 ["cancel"] cannot call wallet', async t => {
  assert.deepEqual(await runRole(t, 'leaves', { when: 'link' }), { ...LEFT, seen: [404, 404] });
});
test('disconnect after activation revokes the page and prevents the wallet call', async t => {
  assert.deepEqual(await runRole(t, 'leaves', { when: 'post' }), { ...LEFT, seen: [200, 404] });
});
test('a client that disconnects ends its open approval and nothing is approved', async t => {
  // While the page is prepared. The two tests above are the other moments: right after the link was written, and right before the yes.
  assert.deepEqual(await runRole(t, 'leaves', { when: 'preparation' }), { ...LEFT, events: ['acquire', 'prepare', 'close'], links: [], seen: [] });
  // The page has taken the yes, and the client is gone before the buyer has it.
  assert.deepEqual(await runRole(t, 'leaves', { when: 'answered' }), { ...LEFT, seen: [200, 200] });
  // A stop alone ends it too, and with neither the yes counts.
  assert.deepEqual(await runRole(t, 'leaves', { when: 'stop' }), { ...LEFT, seen: [200, 404] });
  assert.deepEqual(await runRole(t, 'leaves'), { ...LEFT, code: 'start_reached', seen: [200, 200] });

  const { stopWithClient, watchClientClose } = await import('../../src/server.mjs');
  for (const members of [['prepare'], ['prepare', 'prepareReapproval']]) {
    const controller = new AbortController(), asked = [], page = { closes: 0, close() { this.closes++; } };
    for (const name of members) page[name] = function (request) { assert.equal(this, page); asked.push([name, request]); return { url: name, decision: Promise.resolve('yes') }; };
    const wrapped = stopWithClient(page, controller.signal);
    assert.deepEqual(Object.keys(wrapped).sort(), ['close', ...members]);
    let isStopped = false;
    const ask = name => wrapped[name]({ card: 'card', expiresAt: 7, stopped: () => isStopped }), early = await Promise.all(members.map(ask));
    assert.deepEqual(await Promise.all(early.map(async ({ url, decision }) => [url, await decision])), members.map(name => [name, 'yes']));
    const states = () => asked.map(([, { stopped }]) => stopped());
    assert.deepEqual(asked.map(([name, { card, expiresAt }]) => [name, card, expiresAt]), members.map(name => [name, 'card', 7]));
    assert.deepEqual(states(), members.map(() => false));
    isStopped = true;
    assert.deepEqual(states(), members.map(() => true));
    isStopped = false;
    const protocol = { onclose() { assert.equal(this, protocol); assert.equal(controller.signal.aborted, true); protocol.told = true; } };
    watchClientClose({ server: protocol }, controller);
    protocol.onclose();
    assert.deepEqual([protocol.told, states()], [true, members.map(() => true)]);
    for (const { decision } of await Promise.all(members.map(ask))) await assert.rejects(decision, { message: 'approval_cancelled' });
    wrapped.close();
    assert.equal(page.closes, 1);
  }
});
test('keystore budget checks use the paid write ceiling and preserve the wallet decision', async t => {
  const terms = { price: { amount: '1' } };
  // The wallet that the shipped start opens, asked for the most that one paid write may cost.
  async function composed(cap) {
    const { env, clock, runtimeDeps } = keyless(directory(t));
    const { runtime } = await session(t, { env: { ...env, DEMOS_DAILY_CAP_DEM: cap }, deps: { clock, runtimeDeps } });
    assert.equal(runtime.actions, undefined);
    const { createKeystoreWalletActions } = await import('../../src/wallet-seam.mjs');
    const actions = await createKeystoreWalletActions({ stateDir: runtime.config.stateDir, config: runtime.config,
      admitTestnet: () => runtime.admission.admit(), bindTestnet: () => runtime.admission.bind(), fences: runtime.admission.fences });
    assert.equal(actions.mode, 'keystore-purchase-only');
    return (anchor, id) => actions.checkBudget(terms, PAID_WRITE_FEE_CEILING_OS, anchor, id);
  }
  const over = (total, cap) => ({ code: 'purchase_budget_cap_exceeded', message: `This purchase plus fees (${total} DEM) exceeds today's remaining limit (${cap} DEM)` });
  await assert.rejects((await composed('19'))(1n), over('19.000000001', '19'));
  const check = await composed('19.000000001');
  await check(1n);
  await assert.rejects(check(2n), over('19.000000002', '19.000000001'));
  await assert.rejects(check(1n, randomUUID()), { message: 'purchase_reservation_invalid' });
  await assert.rejects(check(0n), { code: 'purchase_storage_reserve_required' });

  // Through dacs_buy a spent limit refuses before the page, gives no amount and never reads as an approval.
  const { spent, enough } = await runRole(t, 'limits');
  const spentCode = 'purchase_budget_cap_exceeded', usedUp = refusal(spentCode, { message: plainRefusal(spentCode) });
  const line = code => [`dacs-buyer dacs_buy: ${code} at call\n`];
  assert.deepEqual([spent, enough], [{ answer: usedUp, cards: 0, terminals: 1, effects: 0, log: line(spentCode) }, { answer: SEAM, cards: 1, terminals: 1, effects: 0, log: line('start_reached') }]);
});
