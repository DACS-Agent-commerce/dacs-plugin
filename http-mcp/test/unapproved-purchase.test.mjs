// A purchase whose payment its buyer has not approved, beside another open purchase of the same buyer and wallet: the page's own
// checks, repeated requests and a session opened again. The purchases go through the installed client's own steps, with a scripted
// seller and node. start-to-delivery.test.mjs has the restart of the enabled app. And the settings the server refuses to start with.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sellerComposition } from './helpers/seller-composition-world.mjs';

const BIN = fileURLToPath(new URL('../bin/dacs-chatgpt-plugin.mjs', import.meta.url));

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}
/** Resolves the error code of a connection to `port`, or null when something accepts it. */
const connectionError = (port) => new Promise((resolve) => {
  const socket = connect(port, '127.0.0.1');
  socket.once('connect', () => { socket.destroy(); resolve(null); });
  socket.once('error', ({ code }) => resolve(code));
});

test('an unapproved purchase is never paid by an automatic check, a repeated request or a session opened again, and pays once after approval', async (t) => {
  const world = await sellerComposition(t, { automaticRecheck: true }), { facade } = world, buyer = await world.buyer(), { accountId, wallet } = buyer;
  const first = await world.order(buyer, { key: 'first' }), other = await world.order(buyer, { key: 'other' });
  for (const order of [first, other]) await world.committed(order);
  const rows = (table) => world.db.prepare(`SELECT * FROM ${table}`).all();
  /** What a payment of any purchase would leave: approvals, hand-outs, capabilities, transfers and payment commands to a seller. */
  const paid = () => ({ approvals: rows('approvals'), handouts: rows('write_coordinates').map(({ operation_id: id, payload_hash: hash, handoffs }) => [id, hash, handoffs]), relays: rows('relay_capabilities').length,
    transfers: [...world.transfers.keys()], commands: world.sends.filter(({ parsed }) => parsed?.body?.route === '/dacs/v1/payments').length, forbidden: [...world.forbidden] });
  const nothing = { approvals: [], handouts: [], relays: 0, transfers: [], commands: 0, forbidden: [] };
  const again = (order) => ({
    'the automatic check': () => facade.verifyDeal({ accountId, operationId: order.id, attachOnly: true }),
    'the page\'s automatic check': () => world.post(order, 'auto/recheck'),
    'a recheck': () => world.post(order, 'protocol/recheck'),
    'a hand-out': () => world.post(order, 'handoff'),
    'the same prepare': () => facade.prepare({ accountId, listingId: world.pin.listingId, version: world.pin.version, seller: world.seller.claim, idempotencyKey: order === first ? 'first' : 'other', walletAddress: wallet.address, protocol: 'dacs-sr2-wallet-agreement' }),
    'a status read': async () => facade.status(accountId, order.id),
  });
  /** Asks everything of `order` twice in a row and twice at once: each answer names its `status` and no payment, and `expected()` still holds. */
  async function repeat(order, status, expected) {
    for (const [name, ask] of Object.entries(again(order))) {
      for (const answers of [[await ask(), await ask()], await Promise.all([ask(), ask()])]) {
        for (const { body, operation, payload } of answers) assert.deepEqual([body ? body.error ?? body.status : operation.status, body?.payload ?? payload ?? null], [name === 'a hand-out' ? 'invalid_state' : status, null], name);
        expected(name);
      }
    }
  }
  assert.deepEqual([world.row(first).status, world.row(other).status, paid()], ['awaiting_approval', 'awaiting_approval', nothing]);
  for (const session of ['open', 'opened again']) {
    if (session === 'opened again') await world.reopen(buyer);
    await repeat(first, 'awaiting_approval', (name) => assert.deepEqual([world.row(first).status, world.row(other).status, paid()], ['awaiting_approval', 'awaiting_approval', nothing], `${name}, session ${session}`));
  }

  const { status: asked, body: { challengeId, message } } = await world.post(first, 'challenge', { address: wallet.address });
  assert.equal(asked, 200);
  const { status, body } = await world.post(first, 'approve', { challengeId, signature: wallet.signHex(message) });
  assert.deepEqual([status, body.status, body.payload.content.from], [200, 'payment_handoff', wallet.address]);
  const hash = await world.pay(first, 'included'), handedOut = paid();
  assert.deepEqual([handedOut.approvals.map(({ operation_id: id }) => id), handedOut.handouts.map(([id, , times]) => [id, times]), handedOut.transfers], [[first.id], [[first.id, 1]], [hash]]);
  assert.equal((await world.post(first, 'report', { txHash: hash })).body.status, 'settled_verified');
  // Without the payment commands: the client may ask the seller for its one answer again.
  const settled = () => { const { approvals, handouts, relays, transfers, forbidden } = paid(); return { approvals, handouts, relays, transfers, forbidden }; }, once = settled();
  assert.deepEqual([once.approvals, once.handouts, once.transfers], [handedOut.approvals, handedOut.handouts, [hash]]);
  await repeat(first, 'settled_verified', (name) => assert.deepEqual([world.row(first).status, settled()], ['settled_verified', once], name));
  await repeat(other, 'awaiting_approval', (name) => assert.deepEqual([world.row(other).status, settled()], ['awaiting_approval', once], name));
});

test('the server refuses to start with purchases on and approval off, or with approval and automatic advance both on', async (t) => {
  // Loaded here: the world above replaces modules, and each must be asked for after that.
  const recorderNamespace = await import('@kynesyslabs/dacs-client/purchase/evidence-recorder'), { ConfigError, loadConfig } = await import('../src/config.mjs');
  const { enabledBinEnv, spawnBin, startEnabledHttpsNode } = await import('./helpers/enabled-https-node.mjs');
  const directory = mkdtempSync(join(tmpdir(), 'refused-start-')), node = await startEnabledHttpsNode({ directory });
  t.after(async () => { await node.close(); rmSync(directory, { recursive: true, force: true }); });
  const needsApproval = 'DACS_SDK_PURCHASES=on requires DACS_INTENT_APPROVAL=on', notBoth = 'DACS_INTENT_APPROVAL=on and DACS_PORTAL_AUTO_ADVANCE=on cannot be enabled together; turn one of them off';
  const cases = [[undefined, undefined, needsApproval], ['off', 'off', needsApproval], ['off', 'on', needsApproval], ['on', 'on', notBoth], ['on', 'off', null]];
  for (const [index, [approval, advance, refusal]] of cases.entries()) {
    const name = `approval ${approval}, automatic advance ${advance}`, dataDir = join(directory, `data-${index}`), port = await freePort();
    mkdirSync(dataDir, { mode: 0o700 });
    const env = enabledBinEnv({ node, dataDir, port, settings: { DACS_INTENT_APPROVAL: approval, DACS_PORTAL_AUTO_ADVANCE: advance } });
    if (refusal) assert.throws(() => loadConfig(env, { recorderNamespace }), (error) => error instanceof ConfigError && error.message === refusal, name);
    const bin = spawnBin({ binPath: BIN, env });
    assert.equal(await bin.listening, refusal === null, `${name}: ${bin.lines.join('\n')}`);
    if (refusal === null) {
      assert.equal(await connectionError(port), null, 'the same settings with approval on and automatic advance off start');
      bin.child.kill('SIGTERM');
      await bin.closed;
      continue;
    }
    const [status] = await bin.closed;
    assert.deepEqual([status, bin.lines, readdirSync(dataDir), await connectionError(port)], [2, [`configuration error: ${refusal}`], [], 'ECONNREFUSED'], name);
  }
});
