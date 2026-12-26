import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sellerComposition } from './helpers/seller-composition-world.mjs';
const { linkedUser, tool } = await import('./helpers/flows.mjs');
const { purchasePathHeld } = await import('../src/sdk/purchase-hold.mjs');
const { createLogger } = await import('../src/util/log.mjs');

test('the logger drops every field whose name marks a secret', () => {
  const keys = ['token', 'accessToken', 'clientSecret', 'password', 'authorization', 'cookie',
    'signature', 'code_verifier', 'code', 'privateKey', 'seed', 'mnemonic'];
  const secrets = Object.fromEntries(keys.map(key => [key, `TEST-hidden-${key}!`]));
  const lines = [], message = 'x'.repeat(300), operationId = 'TEST-public-id';
  const logger = createLogger({ sink: line => lines.push(line) });
  for (const event of ['tool_error', 'purchase_recovery_close_failed', 'example']) logger.info(event, { ...secrets, operationId, message });
  logger.info('native_wallet_rpc_held', { ...secrets, operationId, message, code: 'rpc_held' });
  assert.equal(lines.length, 4);
  const entries = lines.map(line => JSON.parse(line)), [failed, held, unlisted, refused] = entries;
  for (const [key, marker] of Object.entries(secrets)) for (const [i, entry] of entries.entries()) {
    assert.equal(lines[i].includes(marker), false, key);
    assert.equal(Object.hasOwn(entry, key), false, key);
  }
  assert.equal(held.operationId, operationId);
  assert.equal(failed.message, message.slice(0, 200) + '…');
  assert.deepEqual(Object.keys(unlisted), ['at', 'level', 'event', 'fields']);
  assert.equal(unlisted.fields, '[not logged]');
  assert.deepEqual(Object.keys(refused), ['at', 'level', 'event', 'cause']);
  assert.equal(refused.cause, 'rpc_held');
});

test('declared refusal codes are bounded text under cause and the startup cause has its own field', () => {
  const entries = [], logger = createLogger({ sink: line => entries.push(JSON.parse(line)) });
  logger.warn('tp1_authority_refused', { code: 'x'.repeat(194) + '\nmore', cause: 'other' });
  logger.warn('tp1_startup_binding_refused', { code: 'binding', cause: 'read\nerror' });
  logger.warn('tp1_authority_refused', { get code() { return assert.fail('accessor called'); } });
  assert.deepEqual(entries.map(({ cause }) => cause), ['x'.repeat(194) + '\\u{A}m…', 'binding', '[not logged]']);
  assert.equal(entries[1].startupCause, 'read\\u{A}error');
  for (const entry of entries) assert.equal(Object.hasOwn(entry, 'code'), false);
});

test("a purchase through the portal and a tool call leave no token, signature or link in the server's log", async t => {
  assert.equal(purchasePathHeld(), true);
  const world = await sellerComposition(t);
  const { h } = world, buyer = await world.buyer(), order = await world.order(buyer);
  await world.committed(order);
  const post = async (route, input) => {
    const { status, body } = await world.post(order, route, input);
    assert.equal(status, 200, route);
    return body;
  };
  await post('view');
  const { challengeId, message } = await post('challenge', { address: buyer.wallet.address });
  const signature = buyer.wallet.signHex(message);
  const approved = await post('approve', { challengeId, signature });
  assert.ok(approved.payload);
  await post('handoff');
  await post('report', { walletError: 'TEST-wallet-closed' });

  const user = await linkedUser(h, 'dacs.account.read');
  assert.deepEqual((await tool(h, user, 'get_account_status')).purchases, []);
  const bearer = user.token(), broken = `TEST-invalid-${bearer}`;
  const response = await fetch(h.mcpUrl, {
    method: 'POST', headers: { authorization: `Bearer ${broken}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_account_status', arguments: {} } }),
  });
  await response.text();
  assert.equal(response.status, 401);

  const entries = h.logs.map(line => JSON.parse(line));
  assert.ok(entries.some(e => e.event === 'http' && e.path === `/portal/api/purchase/${order.id}/approve`));
  assert.ok(entries.some(e => e.event === 'mcp_tool' && e.tool === 'get_account_status'));
  const log = h.logs.join('\n');
  const secrets = { token: order.args.token, signature, bearer, broken };
  if (approved.relayAccess) secrets.capability = approved.relayAccess.capability;
  for (const [name, value] of Object.entries(secrets)) {
    assert.ok(typeof value === 'string' && value.length >= 16, name);
    assert.equal(log.includes(value), false, name);
  }
  assert.doesNotMatch(log, /#t=|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\./);
});
