import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { transaction } from '../src/store/database.mjs';
import { contentHash } from '@kynesyslabs/dacs';
import * as seller from '../src/mcp/seller-content.mjs';
import * as saved from '../src/portal/saved-state-view.mjs';
import { PURCHASED_REPORT_SCRIPT } from '../public/portal/purchased-report.mjs';
import { fakeDocument } from './helpers/portal-auto-dom.mjs';
import { modelReport, UNSAFE } from './helpers/model-report.mjs';

// The inventory lists what every route can answer, so it looks behind the purchase hold, which this fixture lifts first; purchase-hold.test.mjs covers the hold itself.
await import('./helpers/staged-start-world.mjs');
const { SURFACES, HOSTILE, PENDING_P46B, classify, discoverSurfaces, mirrorSource, worlds, purchaseTools, purchasePath } = await import('./helpers/output-surfaces.mjs');

const inventory = 'the inventory lists every retained surface that can carry outside text and fails when a surface is added without a row';
const server = 'src/mcp/server.mjs', routes = 'src/portal/routes.mjs';

async function checkMirror(edits, diagnostic) {
  const mirror = await mirrorSource({ edits });
  try {
    const { code, output } = await mirror.runInventory();
    if (!diagnostic) {
      assert.equal(code, 0, output);
      assert.ok(output.includes('ok 1 - ' + inventory), output);
      return;
    }
    assert.equal(code, 1, output);
    assert.ok(output.split('\n').some(line => line.includes('error:') && line.includes(diagnostic)), output);
  } finally { await mirror.dispose(); }
}

test('the inventory lists every retained surface that can carry outside text and fails when a surface is added without a row', async () => {
  const pending = new Set(PENDING_P46B);
  const observed = new Set(), reached = new Set();
  await worlds(async world => {
    const found = discoverSurfaces(world);
    await world.drive();
    if (!process.env.OUTPUT_INVENTORY_CHILD && world.name === 'default') await world.shapes();
    for (const shape of world.reached) reached.add(shape);
    for (const { id, field } of found) {
      const entry = PENDING_P46B.find(row => row.id === id && row.field === field);
      if (entry) pending.delete(entry);
      else assert.ok(SURFACES.some(row => row.id === id && (!field || row.fields.includes(field) || row.fixed.includes(field))), id + (field ? '#' + field : ''));
      observed.add(id);
    }
  });
  for (const entry of pending) assert.equal(entry.composition, 'switch-on', 'stale: ' + entry.id);
  for (const row of SURFACES) if (row.status === 'live') assert.ok(observed.has(row.id), row.id);
  if (process.env.OUTPUT_INVENTORY_CHILD) return;
  for (const { id, branches, unreachable } of SURFACES) if (branches) assert.deepEqual(branches.filter(label => !reached.has(id + '#' + label)), unreachable, 'fixtures: ' + id);
  for (const find of ['missing literal', 'const ']) {
    await assert.rejects(mirrorSource({ edits: [{ file: server, find, replace: '' }] }), { message: 'mirror_edit_not_unique' });
  }
  await checkMirror([]);
  for (const [file, find, replace, diagnostic] of [
    [server, 'error: code, message: rendered', 'error: code, message: rendered, hint: message', 'mcp:failure#hint'],
    [server, '...(cause ? { cause } : {}),', '', 'mcp:failure#cause'],
    [routes, 'delivery: deliveryView(operation.id)', "sellerNote: 'outside', delivery: deliveryView(operation.id)", 'portal:POST ' + purchasePath + '/view#answer.sellerNote'],
    [routes, '{poll:{pending:polled.pending,afterMs:1000},', '{echo:req.body.echo,poll:{pending:polled.pending,afterMs:1000},', 'portal:POST ' + purchasePath + '/protocol/recheck#answer.echo'],
    [routes, '...body, ...(error.details', '...body, echo: error.message, ...(error.details', 'portal:error-body#error.echo'],
    [routes, 'return purchaseView(current, { ...ended, ...unsent }, identity, read.operation.status);', 'if (req.body.echo) return res.status(202).json({ echo: req.body.echo }); return purchaseView(current, { ...ended, ...unsent }, identity, read.operation.status);', 'branch:POST ' + purchasePath + '/view#202-echo'],
    ['src/portal/start-intent.mjs', '{ delegation: draftOf(p) });', '{ echo: p, delegation: draftOf(p) });', 'portal:POST ' + purchasePath + '/intent/begin#answer.echo'],
    ['src/portal/stop-state.mjs', 'return router;', "router.route('/portal/api/extra').get((_req, res) => res.json({})).post((_req, res) => res.json({})); return router;", 'route:GET /portal/api/extra'],
    ['src/ops/purchase-timeline.mjs', 'export const MAX_TIMELINE_LOG_BYTES', 'export function extraOpsExport() { return ""; }\nexport const MAX_TIMELINE_LOG_BYTES', 'ops-export:src/ops/purchase-timeline.mjs#extraOpsExport'],
    ['src/ops/purchase-timeline.mjs', 'export const MAX_TIMELINE_LOG_BYTES', "export * from './health.mjs';\nexport const MAX_TIMELINE_LOG_BYTES", 'ops-export:src/ops/purchase-timeline.mjs#*'],
    ['src/ops/purchase-timeline.mjs', 'export const MAX_TIMELINE_LOG_BYTES', "export * as nsExport from './health.mjs';\nexport const MAX_TIMELINE_LOG_BYTES", 'ops-export:src/ops/purchase-timeline.mjs#nsExport'],
    ['src/ops/purchase-timeline.mjs', 'export const MAX_TIMELINE_LOG_BYTES', 'export const { a: destructuredExport } = { a: 1 };\nexport const MAX_TIMELINE_LOG_BYTES', 'ops-export:src/ops/purchase-timeline.mjs#destructuredExport'],
    ['src/ops/purchase-timeline.mjs', 'export const MAX_TIMELINE_LOG_BYTES', 'export default function () { return ""; }\nexport const MAX_TIMELINE_LOG_BYTES', 'ops-export:src/ops/purchase-timeline.mjs#default'],
    ['src/ops/purchase-timeline.mjs', "import { closeSync, fstatSync, openSync, readSync } from 'node:fs';", "import { stderr } from 'node:process';\nimport { closeSync, fstatSync, openSync, readSync } from 'node:fs';", 'output-sink:src/ops/purchase-timeline.mjs#stderr'],
    ['src/ops/purchase-timeline.mjs', "import { closeSync, fstatSync, openSync, readSync } from 'node:fs';", "import { closeSync, fstatSync, openSync, readSync, writeSync } from 'node:fs';", 'output-sink:src/ops/purchase-timeline.mjs#writeSync'],
    ['src/portal/stop-state.mjs', "res.set('cache-control', 'no-store').json({ stopped: blocked });", "res.set('cache-control', 'no-store').set('x-extra', '1').json({ stopped: blocked });", 'header:src/portal/stop-state.mjs#set:x-extra'],
    ['src/portal/stop-state.mjs', "res.set('cache-control', 'no-store').json({ stopped: blocked });", "res.cookie('x-extra', '1').set('cache-control', 'no-store').json({ stopped: blocked });", 'header:src/portal/stop-state.mjs#cookie:x-extra'],
    ['src/portal/stop-state.mjs', "res.set('cache-control', 'no-store').json({ stopped: blocked });", "res.type('text/plain').set('cache-control', 'no-store').json({ stopped: blocked });", 'header:src/portal/stop-state.mjs#type:content-type'],
    ['src/app.mjs', "app.use((_req, res) => res.status(404).json({ error: 'not_found' }));", "app.use((req, res) => { res.setHeader(req.headers['x-name'], '1'); res.status(404).json({ error: 'not_found' }); });", 'header:src/app.mjs#setHeader:<dynamic>'],
  ]) await checkMirror([{ file, find, replace }], diagnostic);
  await checkMirror([
    { file: 'src/portal/start-intent.mjs', find: "router.post('/portal/api/purchase/:id/intent/begin',", replace: "router.route('/portal/api/purchase/:id/intent/begin').post(" },
    { file: 'src/portal/start-intent.mjs', find: '{ delegation: draftOf(p) });', replace: '{ echo: p, delegation: draftOf(p) });' },
  ], 'portal:POST ' + purchasePath + '/intent/begin#answer.echo');
});

const marker = '…[truncated]';
const cap = 4096;
function checkEnvelope(value, preview = false) {
  const { text, label, truncated } = value;
  assert.equal(truncated, true);
  assert.deepEqual(Object.keys(value).sort(), ['label', 'text', 'truncated']);
  assert.equal(label, seller.SELLER_DATA_LABEL + (preview ? ' Seller report preview (hash verified; text truncated).' : ''));
  const [begin, line, end, extra] = text.split('\n');
  assert.equal(begin, seller.SELLER_DATA_BEGIN);
  assert.equal(end, seller.SELLER_DATA_END);
  assert.equal(extra, undefined);
  assert.ok(line.length <= (preview ? seller.SELLER_REPORT_MAX : seller.SELLER_DATA_TEXT_MAX));
  assert.doesNotMatch(line, UNSAFE);
  const decoded = JSON.parse(line);
  assert.equal(typeof decoded, 'string');
  assert.ok(decoded.isWellFormed());
  return decoded;
}

async function reports(world, expanding = false) {
  const { delivery } = world.protocol;
  const report = delivery.report;
  const fit = seller.SELLER_REPORT_MAX - seller.escapeJson(report).length;
  for (const size of [fit, fit + 1]) {
    const fill = expanding ? '\u{E0049}'.repeat(Math.floor(size / 12)) + 'x'.repeat(size % 12) : 'x'.repeat(size);
    report.body = [HOSTILE.instruction + fill];
    const line = seller.escapeJson(report);
    assert.equal(line.length, size === fit ? 131072 : 131073);
    delivery.deliverableRef.contentHash = contentHash(report);
    for (const tool of purchaseTools) {
      const { structuredContent, content, isError } = await world.call(tool);
      const wrapper = structuredContent.protocol.delivery.report;
      assert.ok(content[0].text.includes(wrapper.text));
      if (size === fit) {
        assert.deepEqual(modelReport(wrapper), report);
        assert.equal(wrapper.text.split('\n')[1], line);
      } else {
        assert.equal(isError, false);
        const preview = checkEnvelope(wrapper, true);
        assert.ok(line.startsWith(preview) && preview.length > (expanding ? 110000 : 130000));
        assert.doesNotMatch(preview, /\\u[0-9a-f]{0,3}$|\\ud[89ab][0-9a-f]{2}$/);
        assert.ok(content[0].text.endsWith(wrapper.label + '\n' + wrapper.text));
        assert.doesNotMatch(content[0].text, /contentHash:|coordinates:|full seller|DACS_SELLER_REPORT_JSON/);
        if (world.config.showcaseReportView) assert.match(content[0].text, /hash verified.*text truncated/i);
        const document = fakeDocument();
        vm.runInNewContext(PURCHASED_REPORT_SCRIPT + '\nrenderPurchasedReport(document.body, ...reportFromResult(result))', { document, result: structuredContent, TextEncoder });
        assert.ok(document.body.text.includes(preview));
        assert.match(document.body.text, /untrusted seller.*truncated/is);
        assert.equal(document.body.querySelector('textarea'), null);
        assert.doesNotMatch(document.body.text, /SHA-256|Canonical report artifact/);
      }
      // Older links have no expiry. For dated links the same report must be
      // followed by exactly one reminder, outside the seller data.
      if (tool !== 'prepare_purchase') {
        const { operation } = world;
        const expiry = world.ops.get(operation.accountId, operation.id).handoffExpiresAt;
        assert.ok(expiry);
        operation.handoffExpiresAt = expiry;
        try {
          const dated = await world.call(tool);
          assert.equal(dated.structuredContent.linkExpiresAt, expiry);
          assert.deepEqual(dated.structuredContent.protocol.delivery.report, wrapper);
          assert.equal(dated.content[0].text, content[0].text + ` The purchase link works until ${expiry}. Save your report before then.`);
        } finally { delete operation.handoffExpiresAt; }
      }
    }
    const view = await world.post('view');
    // The page gets the report whole or not at all while it shows reports; otherwise the report is cut like any saved string.
    const page = view.evidence.protocol.delivery;
    if (!world.config.showcaseReportView) assert.ok(page.report.body[0].endsWith(marker));
    else assert.deepEqual(page.report, size === fit ? report : undefined);
    assert.equal(seller.escapeJson(report), line);
    delivery.deliverableRef.contentHash = '0'.repeat(64);
    assert.equal(seller.sellerContentForModel({ protocol: world.protocol }).protocol.delivery.report, null);
  }
  if (world.config.showcaseReportView) {
    report.kind = 'other';
    delivery.deliverableRef.contentHash = contentHash(report);
    for (const tool of purchaseTools) {
      const result = await world.call(tool);
      assert.equal(result.structuredContent.protocol.delivery.report, null);
      assert.doesNotMatch(result.content[0].text, /preview|DACS_SELLER_DATA_JSON/i);
    }
  }
}

async function projections(world) {
  const { operation, protocol, identity } = world;
  assert.equal(world.config.showcaseLedger, true);
  const view = await world.post('view');
  assert.equal(JSON.stringify(view.sellerIdentity), JSON.stringify(identity));
  assert.equal(view.sellerIdentity.identities.github[0].signals.stars.top.length, 3);
  const large = HOSTILE.oversized;
  const cut = large.slice(0, saved.SAVED_STRING_LIMIT) + marker;
  operation.state.sellerDisplayName = large;
  assert.equal((await world.post('view')).sellerName, cut);
  identity.identities.github[0].value = large;
  assert.equal((await world.post('view')).sellerIdentity.identities.github[0].value, cut);
  protocol.profile = large;
  assert.equal((await world.post('view')).showcaseProgress.profile, cut);
  const error = await world.refusal(large);
  assert.equal(error.message, cut);
  assert.deepEqual(error.details, { reason: cut });
  assert.deepEqual(error.buyerFunding, { message: cut });
}

test("oversized seller text is truncated with a marker inside the envelope on every surface", async () => {
  for (const char of ['x', '<', '\u0001', '\u{E0049}']) {
    const input = char.repeat(5_000_000);
    assert.equal(checkEnvelope(seller.sellerData(input)), char.repeat(cap));
  }
  assert.equal(seller.SELLER_DATA_TEXT_MAX, 12 * cap + 2);
  await worlds(async world => {
    if (world.config.showcaseLedger) return projections(world);
    const input = HOSTILE.oversized;
    const { summary, verification } = world;
    Object.assign(summary, { title: input, category: input, description: input, tags: [input], pricingHint: { priceHint: input, currency: input } });
    summary.seller.displayName = input;
    verification.validity = input;
    verification.listing = { offering: { title: input, description: input }, seller: { publicEndpoint: input } };
    const [listing] = (await world.call('search_agents')).structuredContent.results;
    const detail = (await world.call('get_listing')).structuredContent;
    for (const key of ['sellerName', 'title', 'category', 'description', 'tags', 'priceHint', 'currency']) checkEnvelope(listing[key]);
    for (const key of ['title', 'description', 'publicEndpoint', 'validity']) checkEnvelope(detail[key]);
    await reports(world, true);
  }, ['default', 'ledger', 'report']);
});

function counted(target, limit = cap) {
  const reads = { lists: 0, descriptors: 0, values: 0 };
  const proxy = new Proxy(target, {
    ownKeys(value) { reads.lists++; return Reflect.ownKeys(value); },
    getOwnPropertyDescriptor(value, key) {
      assert.ok(++reads.descriptors <= limit && key !== String(limit), 'descriptor beyond budget');
      return Reflect.getOwnPropertyDescriptor(value, key);
    },
    get(value, key) {
      if (Object.hasOwn(value, key) && key !== 'length') assert.ok(++reads.values <= limit && key !== String(limit), 'value beyond budget');
      return value[key];
    },
  });
  return { proxy, reads };
}

async function history(world) {
  const { ops } = world, { id } = world.operation;
  const record = () => ops.appendEvent(id, 'verify_deal', { outcome: 'held', reason: HOSTILE.instruction });
  transaction(world.db, () => {
    for (let i = ops.history(id).length; i < cap; i++) record();
  });
  for (const cut of [false, true]) {
    if (cut) record();
    const events = ops.history(id);
    world.result.history = events;
    const { structuredContent: out } = await world.call('get_purchase_status');
    assert.equal(Object.hasOwn(out, 'historyTruncated'), cut);
    assert.equal(out.historyTruncated, cut || undefined);
    assert.equal(out.history.length, cap);
    assert.equal(out.history[0].seq, events[cut ? 1 : 0].seq);
    const expected = events.slice(-cap);
    assert.deepEqual(out.history, seller.sellerContentForModel({ history: expected }, { purchase: true }).history);
    assert.equal(out.history.at(-1).data.reason.text, seller.sellerData(HOSTILE.instruction).text);
  }
  for (const result of [(await world.call('prepare_purchase')).structuredContent, (await world.call('verify_deal')).structuredContent, await world.post('view')]) {
    assert.ok(!('history' in result || 'historyTruncated' in result));
  }
  const events = world.result.history;
  Object.defineProperty(events, 0, { get() { throw new Error('visited discarded history'); } });
  assert.equal((await world.call('get_purchase_status')).structuredContent.history.length, cap);
}

test("seller JSON data holding an array of 200,000 elements, an object of 200,000 properties and a 5,000,000-character string is capped at each surface's output limit with a truncation marker, and the traversal reads no more than the cap's worth of elements, properties and code points, counted through a counting proxy", async () => {
  const { boundedJsonText } = await import('../src/mcp/bounded-json.mjs');
  assert.equal(seller.MODEL_COPY_ENTRIES_MAX, cap);
  assert.equal(saved.SAVED_ENTRIES_LIMIT, cap);
  for (const value of [{ a: '😀', b: [null, undefined, Symbol(), () => 1], c: undefined }, JSON.parse('{"__proto__":1}'), { x: { toJSON: key => key } }]) {
    assert.deepEqual(boundedJsonText(value, 100), { text: JSON.stringify(value), truncated: false });
    assert.equal(seller.sellerData(value).text.split('\n')[1], seller.escapeJson(value));
  }
  assert.deepEqual(boundedJsonText({ hidden: undefined, x: 'v' }, 100, { readLimit: 1 }), { text: '{', truncated: true });
  assert.deepEqual(boundedJsonText('😀', 2), { text: '"', truncated: true });
  assert.equal(boundedJsonText({ x: 1 }, 20, { member: (_, key) => key }).text, '{"x":"x"}');
  const many = Array(200_000).fill(0);
  const object = Object.fromEntries(many.map((_, i) => [i, null]));
  const omitted = Object.fromEntries(many.map((_, i) => [i, undefined]));
  for (const input of [object, omitted, many]) {
    assert.equal(boundedJsonText(input, cap).truncated, true);
    for (const walk of [value => boundedJsonText(value, cap), seller.sellerData,
      value => seller.sellerContentForModel({ value }).value,
      value => seller.sellerContentForModel({ protocol: { lastAttempt: value } }).protocol.lastAttempt]) {
      const { proxy, reads } = counted(input);
      assert.equal(walk(proxy).truncated, true);
      assert.ok(reads.values > 0 && reads.values <= cap);
      if (input === omitted) assert.equal(reads.values, cap);
      if (input !== many) {
        assert.equal(reads.descriptors, reads.values);
        assert.equal(reads.lists, 1);
      }
    }
    const { proxy, reads } = counted(input);
    const projected = saved.savedStateView({ proxy }, ['proxy']).proxy;
    assert.equal(Array.isArray(input) ? projected[cap] : projected[marker], Array.isArray(input) ? marker : true);
    assert.equal(reads.values, cap);
  }
  const points = '😀'.repeat(5_000_000);
  const original = String.prototype.codePointAt, iterator = String.prototype[Symbol.iterator];
  let reads = 0;
  try {
    String.prototype.codePointAt = function (i) {
      if (this === points) assert.ok(++reads <= cap);
      return original.call(this, i);
    };
    String.prototype[Symbol.iterator] = function () {
      if (this === points) assert.fail('whole input iterator');
      return iterator.call(this);
    };
    assert.equal(seller.sellerData(points).truncated, true);
    assert.equal(reads, cap);
    reads = 0;
    assert.equal(boundedJsonText([{ nested: points }], cap).truncated, true);
    assert.ok(reads > 0 && reads <= cap - 2);
  } finally { String.prototype.codePointAt = original; String.prototype[Symbol.iterator] = iterator; }
  const large = { report: 'hidden', note: HOSTILE.instruction };
  for (let i = 0; i < cap; i++) large['field' + i] = i;
  const text = checkEnvelope(seller.sellerContentForModel({ protocol: { commitment: large } }).protocol.commitment);
  assert.match(text, /"report":null/);
  assert.ok(text.includes(seller.SELLER_DATA_LABEL));
  assert.doesNotMatch(text, /hidden/);
  const ordinary = Object.fromEntries(many.slice(0, cap).map((_, i) => [i, i]));
  const copy = seller.sellerContentForModel({ protocol: { lastAttempt: ordinary } }).protocol.lastAttempt;
  assert.equal(Object.keys(copy).length, cap);
  assert.deepEqual(copy[cap - 1], seller.sellerData(cap - 1));
  await worlds(async world => {
    if (world.config.showcaseReportView) return reports(world);
    if (world.config.showcaseLedger) return projections(world);
    const listing = world.operation.terms.listing;
    for (const cut of [false, true]) {
      for (const viaRoute of [false, true]) {
        const { proxy, reads } = counted(cut ? { ...ordinary, [cap]: 0 } : ordinary);
        world.operation.terms.listing = proxy;
        const terms = viaRoute ? (await world.post('view')).terms : saved.savedStateView(world.operation.terms, ['listing']);
        assert.deepEqual(terms.listing, cut ? { ...ordinary, [marker]: true } : ordinary);
        assert.deepEqual(reads, { lists: 1, descriptors: cap, values: cap });
      }
    }
    world.operation.terms.listing = listing;
    await history(world);
  }, ['default', 'report', 'ledger']);
  const source = readFileSync(new URL('../src/mcp/seller-content.mjs', import.meta.url), 'utf8');
  assert.ok(source.includes('contentHash(delivery.report)'));
  assert.ok(source.indexOf('contentHash(delivery.report)') < source.indexOf('escapeJson(delivery.report)'));
});

test('the fee limit of a saved delivery is listed as the server\'s own number, and nothing else passes in its place', () => {
  const id = 'portal:POST ' + purchasePath + '/view', view = feeCeilingOs => classify([], id, { delivery: { id: 'delivery', state: 'issued', feeCeilingOs } }, 'answer');
  for (const value of ['1', '4200000001', '9'.repeat(19)]) view(value);
  for (const value of ['Seller note', '1 DEM', '0', '-1', '1.5', '', '9'.repeat(20), 4200000001, null, { note: '1' }]) {
    assert.throws(() => view(value), { message: new RegExp('^(not a checked number|unclassified): ' + id.replace(/[/:]/g, '.') + '#answer.delivery.feeCeilingOs') }, String(value));
  }
});
