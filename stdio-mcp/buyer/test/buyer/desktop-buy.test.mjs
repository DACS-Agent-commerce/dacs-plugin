// What a buyer meets with buying switched on, over the real server, factory, keystore, signer and local pages. The node, the Directory and the
// seller are scripted. In each case money leaves at most once and only after both approvals, and the answer says what to do next.
import assert from 'node:assert/strict';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createFactoryWorld, forget } from '../helpers/factory-world.mjs';
import { createPageDouble } from '../helpers/page-double.mjs';
import { movableClock } from '../helpers/purchase-rows.mjs';
import { expectResult } from '../helpers/tool-client.mjs';

const { DACS_SELLER_HTTP_PATHS } = await import('@kynesyslabs/dacs/wire');
const { OUTWARD_REFUSALS } = await import('../../src/seller-output.mjs');
const { STDIO_PURCHASE_ACTIVATION } = await import('../../src/activation.mjs');
const { SpendLedger } = await import('../../dist/spend.js');
const DEM = 1_000_000_000n, AN_HOUR = 3_600_000, NOTHING_SENT = { messages: 0, transactions: 0, confirms: 0, broadcasts: 0, requests: 0 };
test.beforeEach(forget);

/** The view or refusal of a tool call. */
const read = async reply => { const { isError = false, structuredContent } = await reply; return { isError, ...structuredContent }; };
/** Signed transactions and sent ones. The first of both is the order record, the second is the payment. */
const money = ({ sigs, node }) => [sigs.transactions, node.broadcasts];
const helpOf = view => [view.message, view.labels?.status].filter(Boolean).join(' ');
/** The limit file in the form that the buyer guide shows. */
const limitFile = dem => JSON.stringify({ version: 1, dailyCapOs: String(BigInt(dem) * DEM), setAt: '2026-01-01T00:00:00.000Z' });
const saveLimit = (world, dem) => writeFileSync(join(world.stateDir, 'limits.json'), limitFile(dem) + '\n', { mode: 0o600 });

test('page unavailable with elicitation-capable client', async t => {
  const asked = [], w = await createFactoryWorld(t, { settings: { DEMOS_DAILY_CAP_DEM: '100' } });
  saveLimit(w, 100);
  const call = await w.serverTools({}, undefined, { terminal: createPageDouble({ unavailableAt: 1 }).terminal, onElicit: request => { asked.push(request); return { action: 'accept', content: {} }; } });
  const code = 'approval_terminal_unavailable';
  expectResult(await call('dacs_buy', w.request), { code, message: OUTWARD_REFUSALS[code] }, true);
  assert.match(OUTWARD_REFUSALS[code], /Start the app that runs it from a terminal window and try again\./);
  assert.deepEqual([w.links, w.effects(), asked], [[], NOTHING_SENT, []]);
});

test('keystore local-page Approval 1 and 2 success', async t => {
  assert.equal(STDIO_PURCHASE_ACTIVATION, 'testnet-tp1');
  assert.ok(readFileSync(new URL('../../../BUYER.md', import.meta.url), 'utf8').includes(`\n${limitFile(100)}\n`), 'the guide shows this limit file');
  const asked = [], left = [], w = await createFactoryWorld(t, { openInitial: false, settings: { DEMOS_DAILY_CAP_DEM: '100' }, answer: ({ world }) => { left.push(money(world)); return 'approve'; } });
  saveLimit(w, 100);
  // The server gets each setting as a started one does, from the environment alone.
  const call = await w.serverTools({}, undefined, { isAsStarted: true, onElicit: request => { asked.push(request); return { action: 'accept', content: {} }; } });
  const bought = await read(call('dacs_buy', w.request));
  assert.deepEqual([bought.isError, bought.status, bought.approvals], [false, 'settled_verified', { 1: 'approved', 2: 'approved' }]);
  // Start and its order record have a page each, and so have Pay and its payment. The order leaves after the second, the payment after the fourth.
  assert.deepEqual([left, money(w), asked], [[[0, 0], [0, 0], [1, 1], [1, 1]], [2, 2], []]);
  // A repeat reads the same purchase back. It asks and sends nothing.
  const again = await read(call('dacs_buy', w.request));
  assert.deepEqual([again.purchaseId, again.status, money(w), left.length], [bought.purchaseId, 'settled_verified', [2, 2], 4]);
});

test('without a usable daily limit nobody is asked, nothing is sent and the answer says what to set', async t => {
  const rows = [
    ['no setting', { DEMOS_DAILY_CAP_DEM: undefined }, () => {}, 'purchase_limit_invalid', /Set DEMOS_DAILY_CAP_DEM .* and restart the server\./],
    ['no saved limit', {}, w => rmSync(join(w.stateDir, 'limits.json')), 'purchase_limit_missing', /demos_onboard_set_limit opens a page where you set it\. .* save your daily amount in the file limits\.json/],
    ['the amount the plugin sets by itself', { DEMOS_DAILY_CAP_DEM: '10' }, () => {}, 'purchase_budget_cap_exceeded', /raise the limit that is too low: DEMOS_DAILY_CAP_DEM, which needs a restart, or the saved amount\./],
    ['a saved limit below one purchase', {}, w => saveLimit(w, 38), 'purchase_budget_cap_exceeded', /holds its price and up to about 39 DEM more\. .* demos_onboard_set_limit opens a page for the saved amount\./],
    ['a damaged limit file', {}, w => writeFileSync(join(w.stateDir, 'limits.json'), '{'), 'purchase_limit_damaged', /Move the file limits\.json out of the state folder .* page that demos_onboard_set_limit opens/],
  ];
  for (const [name, settings, change, code, next] of rows) await t.test(name, async t => {
    const w = await createFactoryWorld(t, { settings });
    change(w);
    const call = await w.serverTools();
    expectResult(await call('dacs_buy', w.request), { code, message: OUTWARD_REFUSALS[code] }, true);
    assert.match(OUTWARD_REFUSALS[code], next);
    assert.deepEqual([w.links, w.effects()], [[], NOTHING_SENT]);
  });
});

test('raising the limit approves nothing: the purchase it lets start still asks, and a no sends nothing', async t => {
  const w = await createFactoryWorld(t, { answer: () => 'deny' });
  saveLimit(w, 38);
  const call = await w.serverTools(), refused = await read(call('dacs_buy', w.request));
  assert.deepEqual([refused.code, w.links.length], ['purchase_budget_cap_exceeded', 0]);
  // What the page of demos_onboard_set_limit does after the person's yes.
  new SpendLedger(w.stateDir, 1_000n * DEM, () => new Date(w.clock.now())).setUserLimit(100n * DEM);
  assert.deepEqual([w.links, w.effects()], [[], NOTHING_SENT]);
  const denied = await read(call('dacs_buy', w.request));
  assert.match(denied.message, /^You declined\. Nothing was signed or paid\./);
  assert.deepEqual([w.links.length, money(w)], [1, [0, 0]]);
});

test('without the key of the node, or with writes off, nobody is asked, nothing is sent and the answer names both settings', async t => {
  const code = 'purchase_settings_missing';
  for (const settings of [{ DACS_TRUSTED_NODE_PUBLIC_KEY: undefined }, { DACS_TRUSTED_NODE_PUBLIC_KEY: 'a'.repeat(64) }, { DEMOS_MCP_ENABLE_WRITES: undefined }]) await t.test(JSON.stringify(settings), async t => {
    const w = await createFactoryWorld(t, { openInitial: false, settings }), call = await w.serverTools({}, undefined, { isAsStarted: true });
    expectResult(await call('dacs_buy', w.request), { code, message: OUTWARD_REFUSALS[code] }, true);
    assert.deepEqual([w.links, w.effects()], [[], NOTHING_SENT]);
  });
  assert.match(OUTWARD_REFUSALS[code], /Set DACS_TRUSTED_NODE_PUBLIC_KEY .* and DEMOS_MCP_ENABLE_WRITES to 1 .* Then restart the server\./);
});

test('a used-up daily limit refuses the next purchase before any page, and the first stays paid once', async t => {
  const w = await createFactoryWorld(t, { settings: { DEMOS_DAILY_CAP_DEM: '45' } }), call = await w.serverTools();
  const first = await read(call('dacs_buy', w.request)), sent = w.effects(), code = 'purchase_budget_cap_exceeded';
  assert.deepEqual([first.status, money(w)], ['settled_verified', [2, 2]]);
  // The text names what a purchase holds on top of its price.
  const held = w.reserved().map(({ parts }) => BigInt(parts.networkFeeOs) + BigInt(parts.storageFeeOs)).reduce((sum, part) => sum + part);
  assert.ok(held > 36n * DEM && held <= 39n * DEM, String(held));
  const next = await read(call('dacs_buy', { ...w.request, new_purchase: true }));
  assert.deepEqual([next.code, next.message], [code, OUTWARD_REFUSALS[code]]);
  assert.match(next.message, /Try again on the next UTC day/);
  assert.deepEqual([w.effects(), w.links.length], [sent, 4]);
});

test('a no at each question pays nothing, is final for that purchase and says so', async t => {
  for (const [at, sent, text] of [[1, 0, /^You declined\. Nothing was signed or paid\./], [2, 0, /^You declined the order record\. .*Nothing was paid\./],
    [3, 1, /not paid|never paid|Nothing was paid|paid nothing/], [4, 1, /not paid|never paid|Nothing was paid|paid nothing/]]) await t.test(`question ${at}`, async t => {
    const w = await createFactoryWorld(t, { answer: ({ number }) => number === at ? 'deny' : 'approve' }), call = await w.serverTools();
    const denied = await read(call('dacs_buy', w.request));
    t.diagnostic(JSON.stringify([denied.status, denied.outcome, helpOf(denied)]));
    assert.match(denied.message ?? '', text);
    assert.deepEqual([w.node.broadcasts, w.links.length], [sent, at]);
    const again = await read(call('dacs_buy', w.request));
    t.diagnostic(JSON.stringify([again.status, helpOf(again)]));
    assert.deepEqual([again.purchaseId, w.node.broadcasts, w.links.length], [denied.purchaseId, sent, at]);
  });
});

test('controlled shutdown and restart at each step pays at most once, and the person is told how to go on', async t => {
  const at = {
    'the first page': { answer: ({ number }) => number === 1 },
    'the order record page': { answer: ({ number }) => number === 2 },
    'the signed order record': { onSigned: (kind, count) => kind === 'transaction' && count === 1 },
    'the sent order record': { onNode: (event, w) => event === 'broadcastTx' && w.node.broadcasts === 1 },
    'the payment page': { answer: ({ number }) => number === 3 },
    'the page of the exact payment': { answer: ({ number }) => number === 4 },
    'the signed payment': { onSigned: (kind, count) => kind === 'transaction' && count === 2 },
    'the sent payment': { onNode: (event, w) => event === 'broadcastTx' && w.node.broadcasts === 2 },
  };
  const paid = { 'the sent payment': 2 }, none = ['the first page', 'the order record page', 'the signed order record'];
  for (const [name, hook] of Object.entries(at)) await t.test(name, async t => {
    let ended = null;
    const clock = movableClock(t);
    const [[key, isNow]] = Object.entries(hook), end = w => { ended ??= w.closeServer().catch(error => error); };
    // A close in the middle of a send reports that it is not complete and sets the exit code. The files and the money are checked below.
    const { exitCode } = process;
    const kept = { mock: t.mock, after: fn => t.after(async () => { try { await fn(); } catch (error) { if (error?.code !== 'purchase_close_incomplete') throw error; } finally { process.exitCode = exitCode; } }) };
    const w = await createFactoryWorld(kept, { [key]: key === 'answer'
      ? shown => { if (!ended && isNow(shown)) { end(shown.world); return 'leave'; } return 'approve'; }
      : (...args) => { if (!ended && isNow(...args)) end(args.at(-1)); } });
    const call = await w.serverTools();
    await call('dacs_buy', w.request).catch(() => null);
    await Promise.allSettled(w.visits);
    const incomplete = await ended;
    assert.deepEqual([incomplete?.code, process.exitCode], incomplete ? ['purchase_close_incomplete', 1] : [undefined, exitCode]);
    const broadcasts = paid[name] ?? (none.includes(name) ? 0 : 1), links = w.links.length;
    assert.ok(w.node.broadcasts <= broadcasts, name);
    const next = await w.serverTools(), found = await read(next('dacs_buy', w.request)), shown = await read(next('dacs_purchase_status', { purchaseId: found.purchaseId }));
    t.diagnostic(JSON.stringify([found.status, found.outcome?.code, helpOf(found)]));
    assert.equal(shown.purchaseId, found.purchaseId);
    assert.match(helpOf(found), /call dacs_buy with this purchase ID/);
    // An hour later the call with its ID ends what can still be ended. It never sends the payment, or the order record, a second time.
    clock.move(AN_HOUR);
    const later = await read(next('dacs_buy', { purchaseId: found.purchaseId }));
    t.diagnostic(JSON.stringify([later.status, later.outcome?.code, helpOf(later)]));
    assert.deepEqual([later.purchaseId, w.node.broadcasts, w.links.length], [found.purchaseId, broadcasts, links]);
  });
});

test('without the wallet file nothing is asked or sent, and both tools say which setting to check', async t => {
  const w = await createFactoryWorld(t), call = await w.serverTools(), code = 'keystore_address_unavailable', away = w.keystorePath + '.away';
  renameSync(w.keystorePath, away);
  for (const [tool, args] of [['dacs_buy', w.request], ['dacs_purchase_status', { purchaseId: 'pur_' + 'a'.repeat(16) }]]) expectResult(await call(tool, args), { code, message: OUTWARD_REFUSALS[code] }, true);
  assert.match(OUTWARD_REFUSALS[code], /DEMOS_KEYSTORE/);
  assert.deepEqual([w.links, w.effects()], [[], NOTHING_SENT]);
  renameSync(away, w.keystorePath);
});

test('a seller that stops answering at any request is never paid twice, and the answer says how to go on', async t => {
  const { proposals, commitments, payments } = DACS_SELLER_HTTP_PATHS;
  for (const [name, route] of Object.entries({ begin: 'begin', identity: 'identity', proposals, commitments, payments })) await t.test(name, async t => {
    assert.equal(typeof route, 'string');
    let silent = 0;
    const w = await createFactoryWorld(t, { answer({ number, world }) {
      if (number === 1) world.sellers.at(-1).before(route, () => { silent++; throw Object.assign(Error('no answer'), { code: 'ECONNRESET' }); });
      return 'approve';
    } }), call = await w.serverTools();
    const view = await read(call('dacs_buy', w.request));
    t.diagnostic(JSON.stringify([silent, money(w), view.status, view.outcome, helpOf(view)]));
    assert.ok(silent > 0, 'the seller was asked');
    // Only a payment that has left reaches the payment request.
    assert.equal(w.node.broadcasts, { proposals: 0, begin: 0, identity: 0, commitments: 1, payments: 2 }[name]);
    const sent = w.node.broadcasts, links = w.links.length, again = await read(call('dacs_buy', w.request));
    assert.deepEqual([again.purchaseId, w.node.broadcasts, w.links.length], [view.purchaseId, sent, links]);
    assert.match(helpOf(again), /call dacs_buy with this purchase ID/);
  });
});

test('a paid purchase without a delivery says that it is paid, not to pay again and whom to ask', async t => {
  const w = await createFactoryWorld(t), call = await w.serverTools(), bought = await read(call('dacs_buy', w.request));
  assert.deepEqual([bought.status, bought.delivery], ['settled_verified', undefined]);
  for (const reply of [bought, await read(call('dacs_purchase_status', { purchaseId: bought.purchaseId })), await read(call('dacs_buy', { purchaseId: bought.purchaseId }))])
    assert.equal(reply.labels.status, 'One node reports that your payment is on the network. That is not finality and no proof of delivery. Do not pay again. '
      + 'If nothing was delivered yet, call dacs_buy with this purchase ID to check again. If it stays that way, ask the seller and give them this purchase ID.');
  assert.deepEqual(money(w), [2, 2]);
});
