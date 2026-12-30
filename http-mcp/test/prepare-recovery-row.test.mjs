// `prepare` saves a purchase and its recovery row in one transaction, or neither. A purchase without a row, which only an earlier
// version can have saved, is refused for every later action and is told so in plain words in the chat and on its page. Over the
// enabled app and the installed client; the purchase hold is lifted, because it would answer the later actions first.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import './helpers/lift-purchase-hold.mjs';

const installedClient = await import('@kynesyslabs/dacs-client');
const { PURCHASE_SERVICE_ACTIVE } = await import('../src/sdk/activation-seams.mjs');
const { deliveryOpenText, earlierVersionText, outcomeUnknownText } = await import('../src/sdk/purchase-refusals.mjs');
const { LISTING, SELLER, admittedSessionWorld } = await import('./helpers/admitted-session.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { tool, toolRaw } = await import('./helpers/flows.mjs');
const { portalHarness } = await import('./helpers/portal-auto-harness.mjs');
const { postJson, recoveryRow, recoveryWorld } = await import('./helpers/switch-on-world.mjs');

const EARLIER_VERSION_TEXT = earlierVersionText();
const READ_ONLY = earlierVersionText({ canDecline: false });
const WORKER = fileURLToPath(new URL('./fixtures/prepare-row-worker.mjs', import.meta.url));
const LATER_ACTIONS = PURCHASE_SERVICE_ACTIVE.filter((name) => name !== 'prepare');
const MISSING = { code: 'recovery_held', message: READ_ONLY, details: { cause: 'recovery_row_missing' } };
// What no answer about such a purchase may claim.
const CLAIMS = /nothing (was |is )?(signed|paid|sent|claimed|issued)|not (yet )?(signed|paid)|no payment/i;

const TABLES = ['operations', 'operation_events', 'purchase_session_recovery'];
const saved = ({ h }) => TABLES.map((table) => h.app.db.prepare(`SELECT * FROM ${table}`).all().map((row) => ({ ...row })));
const NOTHING_SAVED = [[], [], []];
const prepare = (world, buyer, key) => world.h.app.services.purchases.prepare(world.prepareArgs(buyer, key));
const dropRow = ({ h }, id) => h.app.db.prepare('DELETE FROM purchase_session_recovery WHERE operation_id = ?').run(id);

/** Checks that `prepare` saved one purchase with its event and its recovery row. */
function savedTogether(world, buyer, operation) {
  const { accounts, switchOn } = world.h.app.services, [purchases, events, rows] = saved(world);
  assert.deepEqual([purchases.map(({ id, status }) => [id, status]), events.map(({ operation_id: id, type }) => [id, type])], [[[operation.id, 'agreement_pending']], [[operation.id, 'created']]]);
  const [{ start_id: startId, delivery_id: deliveryId, created_at: at, ...row }] = rows;
  assert.equal(rows.length, 1);
  assert.deepEqual(row, { operation_id: operation.id, account_id: buyer.accountId, wallet: buyer.wallet, binding_generation: accounts.walletLinkGeneration(buyer.wallet),
    startup_binding_digest: switchOn.currentBindingDigest(), state: 'active', revision: 1, updated_at: at });
  for (const id of [startId, deliveryId]) assert.match(id, /^[\w-]{22}$/);
  assert.notEqual(startId, deliveryId);
  return { startId, deliveryId };
}

test('prepare saves the purchase with its recovery row, and every later action gets the ids of that row', async (t) => {
  const world = await admittedSessionWorld(t), buyer = await world.linkBuyer(), { switchOn } = world.h.app.services;
  assert.deepEqual(saved(world), NOTHING_SAVED);
  const { created, operation } = await prepare(world, buyer);
  assert.equal(created, true);
  const ids = savedTogether(world, buyer, operation), before = databaseRows(world.h.app.db);
  for (const effect of LATER_ACTIONS) assert.deepEqual(switchOn.reserveEffectIds({ operationId: operation.id, accountId: buyer.accountId, wallet: buyer.wallet, effect }), ids, effect);
  assert.equal(databaseRows(world.h.app.db), before);
});

test('a repeated prepare answers the saved purchase and writes no row, also when that purchase has none', async (t) => {
  const world = await admittedSessionWorld(t), buyer = await world.linkBuyer();
  // Two at the same moment: both find no saved purchase, and the later one meets it at the insert.
  const [first, second] = (await Promise.all([prepare(world, buyer), prepare(world, buyer)])).sort((a, b) => b.created - a.created);
  assert.deepEqual([first.created, second.created, second.operation.id], [true, false, first.operation.id]);
  savedTogether(world, buyer, first.operation);
  for (const withRow of [true, false]) {
    if (!withRow) dropRow(world, first.operation.id);
    const before = databaseRows(world.h.app.db), again = await prepare(world, buyer);
    assert.deepEqual([again.created, again.operation.id, again.approvalUrl], [false, first.operation.id, first.approvalUrl]);
    assert.equal(databaseRows(world.h.app.db), before, `with its row: ${withRow}`);
  }
  assert.equal(recoveryRow(world.h, first.operation.id), undefined);
});

test('a wallet link that ends just before the purchase is written refuses not_found and saves nothing', async (t) => {
  let beforeInsert = null;
  const purchaseClientNamespace = { ...installedClient, createPurchaseService(options) {
    if (options.passiveOnly === true) return installedClient.createPurchaseService(options);
    // The client's own service over an operation store that lets the link end first.
    const createIdempotent = (input) => { beforeInsert?.(); return options.ops.createIdempotent(input); };
    return installedClient.createPurchaseService({ ...options, ops: Object.create(options.ops, { createIdempotent: { enumerable: true, value: createIdempotent } }) });
  } };
  const world = await admittedSessionWorld(t, { appOptions: { purchaseClientNamespace } }), buyer = await world.linkBuyer(), { db } = world.h.app;
  let ended = 0;
  beforeInsert = () => { ended += 1; db.prepare("UPDATE wallets SET link_challenge_id = 'TEST-another-link' WHERE address = ?").run(buyer.wallet); };
  await assert.rejects(prepare(world, buyer), { code: 'not_found' });
  assert.equal(ended, 1, 'the link ended at the insert and not earlier');
  assert.deepEqual(saved(world), NOTHING_SAVED);

  beforeInsert = null;
  const { operation } = await prepare(world, buyer);
  savedTogether(world, buyer, operation);
});

test('an error between the insert of the purchase and the insert of its row leaves neither, also after a restart', async (t) => {
  let store;
  const purchaseClientNamespace = { ...installedClient, createPurchaseService(options) {
    if (options.passiveOnly !== true) store = options.ops;
    return installedClient.createPurchaseService(options);
  } };
  const world = await admittedSessionWorld(t, { appOptions: { purchaseClientNamespace } }), buyer = await world.linkBuyer();
  // It stops only when the purchase is already there, so the error is between the two inserts. It ends with this connection.
  world.h.app.db.exec(`CREATE TEMP TRIGGER test_between_inserts BEFORE INSERT ON main.purchase_session_recovery WHEN EXISTS (SELECT 1 FROM operations WHERE id = NEW.operation_id)
    BEGIN SELECT RAISE(ABORT, 'TEST stopped between the inserts'); END`);
  await assert.rejects(prepare(world, buyer), /TEST stopped between the inserts/);
  assert.deepEqual(saved(world), NOTHING_SAVED);
  // The client has a transaction of its own around this insert. The session's store holds without one, too.
  assert.throws(() => store.createIdempotent({ accountId: buyer.accountId, kind: 'purchase', idempotencyKey: 'TEST-direct', request: {}, status: 'agreement_pending',
    terms: { buyer: { accountId: buyer.accountId, wallet: buyer.wallet } }, termsHash: 'TEST', state: {}, expiresAt: new Date(Date.now() + 60_000).toISOString() }), /TEST stopped between the inserts/);
  assert.deepEqual(saved(world), NOTHING_SAVED);
  await world.restart();
  assert.deepEqual(saved(world), NOTHING_SAVED);
  const { created, operation } = await prepare(world, buyer);
  assert.equal(created, true);
  savedTogether(world, buyer, operation);
});

/** Answers the worker's node requests from this process's scripted node; returns the address. */
async function nodeBridge(t, node) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const asked = JSON.parse(Buffer.concat(chunks).toString()), reply = await node.fetch(asked.url, { method: asked.method, body: asked.body });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: reply.status, headers: Object.fromEntries(reply.headers.entries()), body: await reply.text() }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  return `http://127.0.0.1:${server.address().port}/`;
}

test('a process killed between the insert of the purchase and the insert of its row leaves neither after the restart', { timeout: 90_000 }, async (t) => {
  const world = await admittedSessionWorld(t), buyer = await world.linkBuyer(), { h } = world;
  const bridgeUrl = await nodeBridge(t, world.node), { config } = h;
  // The child has the database and the journal for itself.
  await h.app.close();
  h.app.close = async () => {};
  const child = spawn(process.execPath, [WORKER, JSON.stringify({ config, bridgeUrl, args: world.prepareArgs(buyer) })], { stdio: ['ignore', 'pipe', 'pipe'], signal: t.signal, killSignal: 'SIGKILL' });
  child.on('error', () => {});
  t.after(() => { child.kill('SIGKILL'); });
  let stderr = '', stdout = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exited = once(child, 'exit');
  const said = new Promise((resolve) => {
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (stdout.includes('\n')) resolve(JSON.parse(stdout.split('\n')[0]));
    });
  });
  const outcome = await Promise.race([said, exited.then(([code, signal]) => ({ code, signal }))]);
  assert.deepEqual(outcome, { purchases: 1, rows: 0 },`the worker did not stop between the two inserts: ${stderr}`);
  child.kill('SIGKILL');
  assert.deepEqual(await exited, [null, 'SIGKILL']);

  await world.restart();
  assert.deepEqual(saved(world), NOTHING_SAVED);
  const { created, operation } = await prepare(world, buyer);
  assert.equal(created, true);
  savedTogether(world, buyer, operation);
});

test('a purchase without a recovery row is refused for every gated action one by one, before and after a restart, and nothing is written or asked of the client', async (t) => {
  const world = await recoveryWorld(t, LATER_ACTIONS), { h, entries, effects, accountId, wallet } = world, args = world.seed(), input = { ...args, accountId };
  assert.equal(recoveryRow(h, args.operationId), undefined);
  for (const restarted of [false, true]) {
    if (restarted) await h.restart();
    const { purchases, switchOn } = h.app.services, rows = databaseRows(h.app.db), before = effects(), journal = await h.app.services.clientJournal.entries();
    for (const effect of LATER_ACTIONS) {
      await assert.rejects(purchases[effect](input), MISSING, `${effect}, restarted: ${restarted}`);
      assert.throws(() => switchOn.reserveEffectIds({ operationId: args.operationId, accountId, wallet, effect }), MISSING, effect);
      assert.equal(databaseRows(h.app.db), rows, `${effect}, restarted: ${restarted}: nothing written`);
    }
    // `reserve` keeps refusing the name of the one action that writes a row.
    assert.throws(() => switchOn.reserveEffectIds({ operationId: args.operationId, accountId, wallet, effect: 'prepare' }), { code: 'invalid_request' });
    assert.deepEqual([entries, effects(), await h.app.services.clientJournal.entries()], [[], before, journal]);
  }
});

test('the chat and the page tell the buyer of a purchase from an earlier version that it is held, and never that nothing was signed or paid', async (t) => {
  assert.doesNotMatch(EARLIER_VERSION_TEXT, CLAIMS);
  for (const said of [/started with an earlier version/, /It is held\./, /It cannot go on, and it cannot be cancelled from the chat\. While no wallet has fetched its request, you can end it with No on its page\./]) {
    assert.match(EARLIER_VERSION_TEXT, said);
  }
  const world = await admittedSessionWorld(t, { settings: { intentApproval: 'on', portalAutoAdvance: 'off' } }), buyer = await world.linkBuyer(), { h } = world;
  const { operation: { id: operationId }, approvalUrl } = await prepare(world, buyer, 'earlier-purchase');
  const token = new URLSearchParams(new URL(approvalUrl).hash.slice(1)).get('t');
  dropRow(world, operationId);
  await world.restart();
  const rows = TABLES.map((table) => h.app.db.prepare(`SELECT * FROM ${table}`).all());
  const textOf = ({ content, isError }) => { assert.ok(!isError, JSON.stringify(content)); return content.map(({ text }) => text).join('\n'); };

  const status = await toolRaw(h, buyer.user, 'get_purchase_status', { operationId });
  assert.deepEqual([status.structuredContent.next, status.structuredContent.protocol.next, status.structuredContent.recoveryHeld],
    [`${EARLIER_VERSION_TEXT} This purchase is on hold after a restart. A payment may still be open. Do not pay again.`, EARLIER_VERSION_TEXT, true]);
  const again = await toolRaw(h, buyer.user, 'prepare_purchase', { listingId: LISTING.listingId, version: LISTING.listingVersion, seller: SELLER.claim, idempotencyKey: 'earlier-purchase', protocol: 'dacs-sr2-wallet-agreement' });
  assert.ok(textOf(again));
  assert.deepEqual([again.structuredContent.operationId, again.structuredContent.created], [operationId, false]);
  const checked = await toolRaw(h, buyer.user, 'verify_deal', { operationId });
  for (const text of [status, again, checked].map(textOf)) {
    assert.ok(text.includes(EARLIER_VERSION_TEXT), text);
    assert.doesNotMatch(text, CLAIMS);
  }
  const cancel = await tool(h, buyer.user, 'cancel_wallet_handoff', { operationId });
  // The chat's fixed frame around every tool error stays; the text is whole inside it.
  assert.deepEqual([cancel.error, cancel.message.split('\n').at(-2), cancel.cancelled], ['recovery_held', JSON.stringify(READ_ONLY), undefined]);

  const post = (step) => postJson(h, `/portal/api/purchase/${operationId}/${step}`, { token, address: buyer.wallet, signature: 'TEST', challengeId: 'TEST' }, { origin: h.origin });
  for (const step of ['agreement/identity', 'agreement/plan', 'agreement/sign', 'challenge', 'approve', 'handoff', 'completion/request', 'completion/countersign']) {
    const { status: http, body } = await post(step);
    assert.deepEqual([http, body.error, body.message], [409, 'recovery_held', READ_ONLY], step);
  }
  const { body: view } = await post('view');
  assert.equal(view.evidence.protocol.next, EARLIER_VERSION_TEXT);
  const page = portalHarness(view, async () => ({ ok: false }));
  await page.start();
  const flow = page.document.getElementById('flow'), shown = flow.text, buttons = flow.querySelectorAll('button').map(({ text }) => text);
  page.destroy();
  assert.ok(shown.includes(EARLIER_VERSION_TEXT), shown);
  assert.ok(buttons.includes('No, end this purchase'), 'the button that the text names is on the page');
  assert.deepEqual(TABLES.map((table) => h.app.db.prepare(`SELECT * FROM ${table}`).all()), rows);
  const { status: http, body: ended } = await postJson(h, `/portal/api/purchase/${operationId}/decline`, { token, page: 'start' });
  assert.deepEqual([http, ended.status], [200, 'cancelled'], 'and it ends the purchase');
});

test('an earlier purchase past its deadline has read-only guidance on the page and in chat', async t => {
  const world = await admittedSessionWorld(t, { settings: { intentApproval: 'on', portalAutoAdvance: 'off' } }), { h } = world;
  const buyer = await world.linkBuyer(), { operation: { id }, approvalUrl } = await prepare(world, buyer, 'earlier-expired');
  const token = new URLSearchParams(new URL(approvalUrl).hash.slice(1)).get('t');
  dropRow(world, id);
  h.app.db.prepare('UPDATE operations SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), id);
  await world.restart();
  h.app.services.stopGuard.commitObservation({ operationId: id, route: 'intent/sign', cause: 'stopped' });
  const { status, body } = await postJson(h, `/portal/api/purchase/${id}/view`, { token });
  assert.deepEqual([status, body.status, body.writesSuspended, body.canDecline], [200, 'expired', true, undefined]);
  assert.doesNotMatch(body.evidence.next, /with No/);
  assert.equal(body.evidence.next, READ_ONLY);
  assert.equal(body.evidence.protocol.next, READ_ONLY);
  const chat = await toolRaw(h, buyer.user, 'get_purchase_status', { operationId: id });
  assert.equal(chat.structuredContent.status, 'expired');
  assert.ok(chat.structuredContent.next.startsWith(READ_ONLY), chat.structuredContent.next);
  assert.doesNotMatch(JSON.stringify(chat), /with No/);
  const cancel = await tool(h, buyer.user, 'cancel_wallet_handoff', { operationId: id });
  assert.equal(cancel.error, 'recovery_held');
  assert.equal(cancel.message.split('\n').at(-2), JSON.stringify(READ_ONLY));
});

test('the text of an earlier version hides neither that a wallet may have the request nor a payment that is known', async (t) => {
  const world = await admittedSessionWorld(t, { settings: { intentApproval: 'on', portalAutoAdvance: 'off' } }), { h } = world, purchases = [];
  // Its time is over and the client's mark says that a wallet may have the request; one whose payment is verified and whose delivery is not;
  // and two whose payment is verified and whose delivery is over.
  for (const change of [{ expires_at: new Date(Date.now() - 1000).toISOString(), protocol: { walletAnchorClaimed: true } }, { status: 'settled_verified', protocol: { stage: 'payment-evidenced' } },
    ...['delivered', 'awaiting-countersignature'].map((stage) => ({ status: 'settled_verified', protocol: { stage } }))]) {
    const buyer = await world.linkBuyer(), { operation, approvalUrl } = await prepare(world, buyer, 'earlier-purchase'), { protocol, ...columns } = change;
    dropRow(world, operation.id);
    const values = { ...columns, state: JSON.stringify({ ...operation.state, protocol: { ...operation.state.protocol, ...protocol } }) };
    h.app.db.prepare(`UPDATE operations SET ${Object.keys(values).map((name) => `${name} = ?`).join(', ')} WHERE id = ?`).run(...Object.values(values), operation.id);
    purchases.push({ buyer, id: operation.id, token: new URLSearchParams(new URL(approvalUrl).hash.slice(1)).get('t') });
  }
  await world.restart();
  const [unknown, paid, ...delivered] = purchases;
  async function read({ buyer, id, token }) {
    const { structuredContent: { next } } = await toolRaw(h, buyer.user, 'get_purchase_status', { operationId: id });
    const { body: { evidence } } = await postJson(h, `/portal/api/purchase/${id}/view`, { token }), page = portalHarness(null, null, { auto: false, token, transport: (path, options) => fetch(h.origin + path, options) });
    await page.start(id);
    const shown = page.document.getElementById('flow').text;
    page.destroy();
    return { next, evidence, shown };
  }
  const first = await read(unknown), both = `${READ_ONLY} ${outcomeUnknownText(unknown.id)}`;
  assert.doesNotMatch(first.next + first.shown, /with No/);
  assert.ok(first.next.startsWith(`${READ_ONLY} ${outcomeUnknownText(unknown.id, true, { request: 'unreadable', chat: true })}`), first.next);
  assert.equal(first.evidence.next, both);
  assert.ok(first.shown.includes(both), first.shown);
  const second = await read(paid);
  assert.ok(second.next.startsWith(deliveryOpenText(paid.id, { place: 'on the purchase page' })), second.next);
  assert.equal(second.evidence.protocol.next, deliveryOpenText(paid.id));
  // Without its saved link the server cannot report this payment again.
  assert.doesNotMatch(second.shown, /We are still telling the seller/);
  for (const told of [second.next, second.shown]) assert.ok(!told.includes('does not know whether something was signed or paid'), told);
  for (const purchase of delivered) {
    const { next, evidence, shown } = await read(purchase);
    for (const told of [next, shown, JSON.stringify(evidence)]) assert.doesNotMatch(told, /earlier version|does not know whether/);
  }
});
