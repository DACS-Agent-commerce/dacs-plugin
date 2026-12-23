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

test('an unavailable controlling terminal refuses before approval registration and wallet access', async t => {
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
  const server = createBuyerServer({ buyer, terminal });
  const buy = register.mock.calls.find(call => call.arguments[0] === 'dacs_buy').arguments[2];
  const result = await buy({ listingId: 'report', version: 1, seller: 'fixture-seller' });
  assert.deepEqual([opens, registrations, walletCalls], [2, 0, 0]);
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent, { error: unavailable });
  assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify({ error: unavailable }) }]);
  await server.close();
});

test('a failed or short terminal write makes no live bearer registration and zero wallet calls', async () => {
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

test('approval terminal leases close after a decision or refusal', async () => {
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
