// What a person sees of outside text: the App views, the purchase page, the sign-in pages, a log line and the operator commands.
// Each kind of text goes into every outside input once, and each case below reads the final text and attributes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import defaults from '../node_modules/oidc-provider/lib/helpers/defaults.js';
import { sellerIdentityPanel } from '../public/portal/seller-identity.mjs';
import { sellerNamePanel } from '../public/portal/seller-name.mjs';
import { sellerTextLine } from '../public/portal/seller-text.mjs';
import { runStart } from '../public/portal-intent/start-flow.mjs';
import { formatOpsHealth } from '../src/ops/health.mjs';
import { formatTimeline } from '../src/ops/purchase-timeline.mjs';
import { DISPLAY_TEXT_MAX, displayText } from '../src/util/display-text.mjs';
import { createLogger } from '../src/util/log.mjs';
import { parse, showInApp } from './helpers/app-output-dom.mjs';
import { canary, HOSTILE, RAW, freshFetch } from './helpers/hostile-text.mjs';
import { fakeDocument } from './helpers/portal-auto-dom.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';

// The compositions answer behind the purchase hold. This fixture lifts it for the tests, so every module that reads it comes after.
const { refusal, stagedWorld } = await import('./helpers/staged-start-world.mjs');
const { worlds } = await import('./helpers/output-surfaces.mjs');
const { startHarness, CALLBACK_URL } = await import('./helpers/harness.mjs');
const { CookieJar, beginAuthorizationInBrowser } = await import('./helpers/oauth.mjs');
const { portalHarness } = await import('./helpers/portal-auto-harness.mjs');

const KINDS = ['instruction', 'markup', 'control', 'long', 'link', 'lookalike'];
/** Rows that do not meet the rule for a kind yet. An entry must go as soon as its row meets the rule. */
const FOLLOW_UP_ROWS = [
  { row: 'page:identity', kind: 'control', reason: 'The panel shows the characters of an identity as they are.' },
  { row: 'app:search#identity', kind: 'control', reason: 'The view shows the characters of an identity as they are.' },
  { row: 'app:search#identity', kind: 'long', reason: 'The view has no limit of its own. The identity read refuses longer names before they get here.' },
  { row: 'app:search', kind: 'control', reason: 'The view decodes the labelled text, so its escaped characters are raw again.' },
  { row: 'app:search', kind: 'long', reason: 'The text is cut at 4,096 characters, and the view does not show the mark.' },
  { row: 'app:ledger', kind: 'control', reason: 'The view decodes the labelled text, so its escaped characters are raw again.' },
  { row: 'app:listing', kind: 'control', reason: 'The view decodes the labelled text, so its escaped characters are raw again.' },
  { row: 'app:listing', kind: 'long', reason: 'The text is cut at 4,096 characters, and the view does not show the mark.' },
  { row: 'app:listing', kind: 'lookalike', reason: 'The card does not say that the title and the description are the seller\'s.' },
];
/** The page and the App show these exact bytes on purpose, so a person can compute the hash again. They say so beside it. */
const EXACT_BYTES = ['app:report#bytes', 'page:report#bytes'];
/** The words beside each row that say whose text it is. */
const LABELS = {
  'app:search': 'Not yet verified', 'app:search#identity': 'Identities of the directory-asserted seller claim', 'app:listing': 'seller', 'app:ledger': 'Untrusted seller text:', 'app:report': 'untrusted seller-supplied content',
  'page:identity': 'Seller’s Demos-linked identities', 'page:seller-name': 'Seller-provided name (not verified)', 'page:report': 'untrusted seller-supplied content', 'page:report-error': 'Fresh purchase status read failed',
  'page:delivery-evidence': 'Did not verify against the delivered report', 'page:start-refusal': 'The server refused this step',
  'consent:page': 'Requesting app', 'consent:signed-out': 'The app you signed out of calls itself',
};

const collected = [];
/** Records every text node and attribute of `document` that holds the canary. `name` maps a node's ancestors to its row. */
function collect(kind, document, name, into = collected) {
  const content = document.text;
  const walk = (node, trail) => {
    if (node.tag === '#text') {
      if (node.value.includes(canary)) into.push({ row: name(trail.map(item => item.mark).join('>')), kind, text: node.value, trail, document, content });
      return;
    }
    const mark = node.tag + (node.attributes.id ? '#' + node.attributes.id : '') + '.' + (node.attributes.class ?? node.className ?? '');
    for (const [key, value] of Object.entries(node.attributes)) if (String(value).includes(canary)) into.push({ row: name(mark), kind, attribute: key, text: value });
    for (const child of node.children) walk(child, [...trail, { mark, node }]);
  };
  walk(document, []);
}
const line = (row, kind, text) => collected.push({ row, kind, text });
const inApp = tool => trail => trail.includes('textarea') ? 'app:report#bytes' : trail.includes('purchased-report') ? 'app:report' : trail.includes('#dacs-showcase-ledger') ? 'app:ledger' : tool === 'get_listing' ? 'app:listing' : /div\.muted>div\./.test(trail) ? 'app:search#identity' : 'app:search';
const inPage = trail => trail.includes('textarea') ? 'page:report#bytes' : trail.includes('seller-identity') ? 'page:identity' : trail.includes('seller-provided-name') ? 'page:seller-name'
  : trail.includes('seller-content') ? 'page:report' : trail.includes('purchased-report') ? 'page:report-error' : trail.includes('#log') ? 'page:error'
    : trail.includes('#dacs-showcase-ledger') ? 'page:ledger' : trail.includes('#dacs-layers') ? 'page:delivery-evidence' : trail.endsWith('p.muted') ? 'page:last-step' : 'page:other';

async function showApps(world, kind) {
  for (const [name, tool] of Object.entries(world.tools)) {
    const uri = tool._meta?.ui?.resourceUri;
    if (!uri) continue;
    const { contents } = await world.resources[uri].readCallback(new URL(uri), {});
    collect(kind, showInApp(contents[0].text, await world.call(name)), inApp(name));
  }
}
async function showPage(world, kind) {
  const answers = [[200, await world.post('view')], [409, await world.refusal(HOSTILE[kind])]], { id } = answers[0][1];
  let answer = 0;
  const page = portalHarness({}, null, { page: 'plain', auto: false, reportView: Boolean(world.config.showcaseReportView),
    transport: async () => ({ ok: answers[answer][0] === 200, status: answers[answer][0], json: async () => structuredClone(answers[answer][1]) }) });
  Object.assign(page.context, { sellerIdentityPanel, sellerNamePanel });
  await page.start(id);
  const last = page.document.querySelectorAll('p').find(node => node.text.startsWith('Last DACS step:'));
  assert.ok(last, 'page:last-step ' + kind);
  assert.match(last.text, /Its saved reason is not shown/);
  assert.ok(!last.text.includes(canary), 'page:last-step ' + kind);
  collect(kind, page.document, inPage);
  // The server refuses the next request, and the page shows why.
  answer = 1;
  page.document.getElementById('flow').replaceChildren();
  const button = page.context.action('TEST', () => page.context.api('/portal/api/purchase/' + id + '/view', {}));
  await button.fire('click');
  collect(kind, page.document, inPage);
  // The server refuses the page's first read, so the page shows only why.
  const unread = portalHarness({}, null, { page: 'plain', auto: false, transport: async () => ({ ok: false, status: 409, json: async () => structuredClone(answers[1][1]) }) });
  await unread.start(id).then(() => assert.fail('expected a refusal'), unread.context.showLoadError);
  collect(kind, unread.document, () => 'page:load-error');
  // The server refuses a start before the wallet signed anything, and after it did.
  collect(kind, await startOnPage([answers[1]]), () => 'page:error');
  collect(kind, await startOnPage([STARTED, answers[1]]), () => 'page:start-refusal');
}
const STARTED = [200, { id: 'TEST', status: 'agreement_pending', terms: {}, termsHash: 'TEST', delivery: null, expiresAt: 'TEST', paidWriteFeeCeilingOs: '1',
  start: { intent: { id: 'TEST', expiresAt: new Date(0).toISOString() }, listing: {}, delegation: null, wallet: { plannedNonce: 1 }, resume: { kind: 'begin', message: 'TEST', scope: {}, needsProof: true } } }];
/** Runs the page's start against `answers`, each `[status, body]`, with a wallet that signs what it is asked. Returns the page. */
async function startOnPage(answers) {
  const page = portalHarness({}, null, { page: 'plain', auto: false }), left = [...answers];
  const boundedJson = async (_url, { accept }) => { const [status, json] = left.shift(); assert.ok(accept(json, { status })); return { status, json }; };
  const gate = { beginStart: () => ({}), beginProof: (_view, { submit }) => submit('TEST-signature'), finish() {} };
  page.context.startPurchase = () => runStart({ id: 'TEST', token: 'TEST', address: 'TEST', gate, boundedJson, sellerTextLine });
  await page.context.action('TEST', page.context.startPurchase).fire('click');
  assert.deepEqual(left, []);
  return page.document;
}

const S256 = createHash('sha256').update('a'.repeat(43)).digest('base64url');
const issued = new Map();
/** A real client whose name is outside text: its registration, sign-in, sign-in page and sign-out. */
async function showConsent(h, kind) {
  const metadata = await (await freshFetch(h.origin + '/oauth/.well-known/openid-configuration')).json();
  // Longer registrations than this are refused before they are read.
  const name = HOSTILE[kind].slice(0, 40_000), scope = 'openid dacs.account.read';
  const registration = await freshFetch(metadata.registration_endpoint, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: name, redirect_uris: [CALLBACK_URL], token_endpoint_auth_method: 'none' }) });
  const client = await registration.json();
  assert.equal(registration.status, 201, client.error);
  assert.equal(client.client_name, name);
  const ask = scopes => {
    const authorizationUrl = new URL(metadata.authorization_endpoint);
    authorizationUrl.search = new URLSearchParams({ client_id: client.client_id, redirect_uri: CALLBACK_URL, response_type: 'code', scope: scopes, resource: h.mcpUrl, code_challenge: S256, code_challenge_method: 'S256' });
    return beginAuthorizationInBrowser({ authorizationUrl, wallet: createEphemeralWallet(), origin: h.origin });
  };
  // The library refuses a permission name with other characters than these, and passes on one that it does not know.
  const extra = HOSTILE[kind].slice(0, 5000), passed = /^[\x21\x23-\x5b\x5d-\x7e]+$/.test(extra);
  if (kind === 'control') assert.equal((await ask(scope + ' ' + extra.trim())).callback.searchParams.get('error'), 'invalid_scope');
  const { view, challenge, redirectTo } = await ask(passed ? scope + ' ' + extra : scope);
  assert.ok(redirectTo);
  assert.deepEqual(view.scopes.slice(2), passed ? [{ scope: displayText(extra), description: displayText(extra) }] : []);
  issued.set(kind, { view, challenge, name, id: client.client_id });
  line('consent:view', kind, view.clientName);
  const page = portalHarness({}, null, { page: 'plain', auto: false, transport: async () => ({ ok: true, status: 200, json: async () => view }) });
  await page.context.authorizeFlow('TEST');
  collect(kind, page.document, () => 'consent:page');

  // The page names the app when the person signs out of it alone, and no app when the whole session ends.
  const whole = await signOut(metadata, client.client_id, { logout: 'yes' });
  assert.ok(whole.includes('Your sign-out was successful.') && !whole.includes('The app you signed out of'));
  issued.get(kind).signedOut = await signOut(metadata, client.client_id, {});
  collect(kind, signedOut(issued.get(kind).signedOut), () => 'consent:signed-out');
}
async function signOut(metadata, clientId, answer) {
  const jar = new CookieJar(), form = await freshFetch(metadata.end_session_endpoint + '?' + new URLSearchParams({ client_id: clientId }), { redirect: 'manual' });
  jar.store(form);
  const html = await form.text(), action = /action="([^"]+)"/.exec(html)[1], xsrf = /name="xsrf" value="([^"]+)"/.exec(html)[1];
  const done = await freshFetch(action, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: jar.header(action) }, body: new URLSearchParams({ xsrf, ...answer }) });
  await done.body?.cancel();
  const last = await freshFetch(new URL(done.headers.get('location'), action));
  assert.equal(last.status, 200);
  assert.match(last.headers.get('content-type'), /^text\/html/);
  return last.text();
}
/** The page after a sign-out of an app that registered no name, and the id it got. */
async function signOutUnnamed(h) {
  const metadata = await (await freshFetch(h.origin + '/oauth/.well-known/openid-configuration')).json();
  const registration = await freshFetch(metadata.registration_endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [CALLBACK_URL], token_endpoint_auth_method: 'none' }) });
  const { client_id: id, client_name: name } = await registration.json();
  assert.deepEqual([registration.status, name], [201, undefined]);
  return { id, html: await signOut(metadata, id, {}) };
}
function signedOut(html) {
  const document = fakeDocument();
  document.append(...parse(document, html));
  return document;
}
function writeLines(kind) {
  const text = HOSTILE[kind];
  createLogger({ sink: item => line('log:portal_error', kind, item) }).error('portal_error', { path: '/portal', message: text });
  const seller = { journals: [text], unconfirmed: [] };
  line('ops:health', kind, formatOpsHealth({ healthy: false, at: 'now', purchases: [], stuck: [], legacyPublications: [], seller, signatureAuthorityUnavailable: [], signatureFormMismatch: [] }));
  line('ops:timeline', kind, formatTimeline(JSON.stringify({ event: 'purchase_step', purchaseId: 'TEST', timestampMs: 1, step: text, phase: 'complete' })));
}

let unnamed;
const h = await startHarness();
try {
  unnamed = await signOutUnnamed(h);
  for (const kind of KINDS) {
    await worlds(async world => { await showApps(world, kind); await showPage(world, kind); }, ['ledger', 'report'], kind);
    await showConsent(h, kind);
    writeLines(kind);
  }
} finally { await h.close(); }

// Elements that only this plugin may word: headings, buttons, and a verdict of the App or the page.
const own = ({ node }) => /^(?:h\d|button|title|summary|dt|label)$/.test(node.tag) || /(?:^| )ok(?: |$)/.test(node.attributes.class ?? node.className ?? '');
/** What is wrong with one collected text, or null. */
function problem({ row, kind, text, attribute, trail, content }) {
  if (attribute) return 'in the attribute ' + attribute;
  if (trail?.some(own)) return 'in a heading, a button or a verdict';
  if (kind === 'markup' && !text.includes(HOSTILE.markup)) return 'changed or read as markup';
  if (kind === 'control' && !EXACT_BYTES.includes(row)) {
    // A log line and operator output are lines; the report text keeps its own line feeds on purpose.
    const lines = row.startsWith('ops:') || trail?.at(-1).node.tag === 'pre' ? text.replaceAll('\n', '') : text;
    if (RAW.test(lines)) return 'a raw character';
  }
  if (kind === 'long') {
    const limit = row.endsWith('report') ? 131_100 : row.startsWith('page:') || row.startsWith('app:') ? 8300 : row === 'consent:page' ? 2 * DISPLAY_TEXT_MAX + 5 : row.startsWith('consent:') ? DISPLAY_TEXT_MAX + 1 : 1000;
    if (text.replace(LABELS[row] + ': ', '').length > limit) return 'longer than ' + limit;
    if (!/…|truncated/i.test(text + (row.endsWith('report') ? content : ''))) return 'cut without a mark';
  }
  if (kind === 'lookalike' && LABELS[row] && !content.toLowerCase().includes(LABELS[row].toLowerCase())) return 'without the words that say whose text it is';
  return null;
}
const found = (kind, prefix = '') => collected.filter(item => item.kind === kind && item.row.startsWith(prefix));
const followUp = ({ row, kind }) => FOLLOW_UP_ROWS.some(entry => entry.row === row && entry.kind === kind);
function clean(kind, prefixes) {
  for (const prefix of prefixes) {
    const items = found(kind, prefix);
    assert.ok(items.length, 'nothing shown: ' + prefix + ' ' + kind);
    for (const item of items) if (!followUp(item)) assert.equal(problem(item), null, item.row + ' ' + kind + ': ' + item.text.slice(0, 200));
  }
}
const people = ['app:', 'page:', 'consent:'], everywhere = [...people, 'log:', 'ops:'];

test('every row of the App, the page, the sign-in pages, the log and operator output was shown each kind of text', () => {
  const rows = new Set(collected.map(item => item.row));
  assert.deepEqual([...rows].sort(), [...Object.keys(LABELS), ...EXACT_BYTES, 'consent:view', 'log:portal_error', 'ops:health', 'ops:timeline', 'page:error', 'page:ledger', 'page:load-error'].sort());
  for (const row of rows) for (const kind of KINDS) {
    // A report that is too long is shown as a preview or not at all, so its exact bytes are not shown either.
    if (kind === 'long' && ['app:report#bytes', 'page:report#bytes', 'page:report'].includes(row)) continue;
    assert.ok(collected.some(item => item.row === row && item.kind === kind), row + ' ' + kind);
  }
});

test('seller instructions appear only as labelled data on the App, page, consent, log and operator surfaces', () => clean('instruction', everywhere));

test('markup in seller text creates no element or attribute on the App, page and consent surfaces', () => clean('markup', people));

test('control, bidi and format characters are escaped or refused on every surface except the rows recorded as a follow-up', () => clean('control', everywhere));

test('oversized seller text is cut and marked on the App, page, consent, log and operator surfaces', () => clean('long', everywhere));

test('seller URLs are shown as text and never as links on the App and page surfaces', () => {
  clean('link', everywhere);
  for (const { document, row } of collected.filter(item => item.document && item.row !== 'consent:signed-out')) {
    assert.deepEqual(document.querySelectorAll('a'), [], row);
    for (const button of document.querySelectorAll('button[data-link]')) assert.ok(!button.attributes['data-link'].includes(canary));
  }
});

test('seller names and labels that imitate a verdict stay attributed to the seller', () => clean('lookalike', everywhere));

test('each follow-up entry fails when its row stops showing the problem', () => {
  for (const entry of FOLLOW_UP_ROWS) {
    assert.ok(entry.reason);
    const items = collected.filter(item => item.row === entry.row && item.kind === entry.kind);
    assert.ok(items.some(item => problem(item)), 'stale: ' + entry.row + ' ' + entry.kind);
  }
});

test('consent and post-logout pages show hostile client names as bounded inert text', () => {
  for (const [kind, { view, challenge, name, id, signedOut: html }] of issued) {
    assert.equal(view.clientName, displayText(name));
    assert.doesNotMatch(view.clientName, RAW);
    assert.ok(view.clientName.length <= DISPLAY_TEXT_MAX + 1);
    assert.deepEqual(view.scopes.slice(0, 2).map(item => item.scope), ['openid', 'dacs.account.read']);
    // The text to sign names the client by its issued id only.
    assert.ok(!challenge.message.includes(canary));
    assert.deepEqual(challenge.message.split('\n').filter(item => /^(client|scopes):/.test(item)), ['client: ' + id, 'scopes: dacs.account.read']);
    // The page has no style, script or link, so it loads nothing.
    assert.deepEqual([...html.matchAll(/<([a-z]\w*)/g)].map(([, tag]) => tag), ['meta', 'title', 'h1', 'p', 'p'], kind);
    assert.equal(collected.filter(item => item.kind === kind && item.row === 'consent:signed-out').length, 1);
  }
});

test('the page after a sign-out names an app without a name by the id it was given', () => {
  assert.match(unnamed.id, /^[\w-]+$/);
  assert.equal(unnamed.html, '<!doctype html><meta charset="utf-8"><title>Signed out</title><h1>Signed out</h1><p>Your sign-out was successful.</p><p>The app you signed out of has the id ' + unnamed.id + '</p>');
});

test("a seller's refusal of a start step and the end of a start reach the page as a plain code with this plugin's words", async t => {
  const own = (cause, status) => [409, { error: 'seller_refused', message: 'the seller did not accept this request', ...(cause ? { cause } : {}), details: { status } }];
  for (const kind of KINDS) {
    const text = HOSTILE[kind], world = await stagedWorld(t), answered = [];
    const see = ({ status, body }) => { answered.push([status, body]); return [status, body]; };
    await world.openStage('begin');
    for (const [code, shown] of [[text, null], ['context_refused', 'context_refused']]) {
      world.points['agreementBeginAccept:entry'] = () => { throw refusal(code, text, { status: 403 }); };
      assert.deepEqual(see(await world.stage('begin', world.signed.begin())), own(shown, 403), kind);
      const { sessionBegin } = world.protocol();
      world.write({ protocol: { sessionBegin: { ...sessionBegin, refusal: { status: 503, error: code, message: text } } } });
      assert.deepEqual(see(await world.start()), [409, { error: 'seller_refused', message: 'the seller refused this request', ...(shown ? { cause: shown } : {}) }], kind);
      world.write({ protocol: { sessionBegin } });
      assert.equal((await world.start()).status, 200);
    }
    world.write({ protocol: { bootstrapEnd: { kind: 'failed-bootstrap', code: text } }, status: 'agreement_rejected' });
    const ended = see(await world.start());
    assert.deepEqual([ended[0], ended[1].start.resume], [200, { kind: 'failed', code: 'seller_refused', freshPurchase: true }], kind);
    for (const [status, body] of answered) {
      assert.ok(!JSON.stringify(body).includes(canary), kind);
      const page = await startOnPage(status === 200 ? [[status, { ...body, id: 'TEST' }]] : [STARTED, [status, body]]);
      assert.ok(!page.text.includes(canary) && page.text.includes(status === 200 ? 'Bootstrap code: seller_refused' : `The server refused this step (${body.cause ?? body.error}): ${body.message}.`), page.text);
    }
  }
});

test('a surface that shows outside text unsafely is found by its case', async () => {
  const caught = (kind, document, name) => { const items = []; collect(kind, document, name, items); return items.map(problem).filter(Boolean); };
  const change = (html, find, replace) => { assert.equal(html.split(find).length, 2, find); return html.replace(find, () => replace); };
  await worlds(async world => {
    const tool = world.tools.search_agents, uri = tool._meta.ui.resourceUri, { contents: [{ text: html }] } = await world.resources[uri].readCallback(new URL(uri), {});
    const result = await world.call('search_agents');
    const show = replacement => showInApp(html, result, text => text.replace(/<td><b>.*?<\/b>/, '<td>' + replacement));
    assert.ok(caught('markup', show(HOSTILE.markup), inApp('search_agents')).some(text => text.includes('markup')));
    assert.ok(caught('link', show('<a href="' + HOSTILE.link + '">URL</a>'), inApp('search_agents')).includes('in the attribute href'));
    assert.ok(caught('instruction', show('<button>' + HOSTILE.instruction + '</button>'), inApp('search_agents')).includes('in a heading, a button or a verdict'));
  }, ['ledger']);
  // The library's own signed-out page shows the client's name with raw characters and without a limit.
  for (const [kind, expected] of [['control', 'a raw character'], ['long', 'longer than 201']]) {
    const ctx = { oidc: { client: { clientName: issued.get(kind).name } } };
    await defaults().features.rpInitiatedLogout.postLogoutSuccessSource(ctx);
    const body = change(ctx.body.replace(/<style>[\s\S]*<\/style>/, ''), '<meta http-equiv="X-UA-Compatible" content="IE=edge">', '');
    assert.deepEqual(caught(kind, signedOut(body), () => 'consent:signed-out'), [expected]);
  }
  const page = portalHarness({}, null, { page: 'plain', auto: false, transport: async () => ({ ok: true, status: 200, json: async () => ({ ...issued.get('control').view, clientName: HOSTILE.control }) }) });
  await page.context.authorizeFlow('TEST');
  assert.deepEqual(caught('control', page.document, () => 'consent:page'), ['a raw character']);
});
