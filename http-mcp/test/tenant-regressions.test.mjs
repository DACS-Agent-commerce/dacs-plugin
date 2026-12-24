// Two things that hold for every buyer whatever is mounted: each address is limited on the four public prefixes, and no private
// key of a seller leaves the app or is made by it. Purchases are prepared here and taken no further.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, exposesKeyOf, twoTenants } from './helpers/two-tenants.mjs';
import { startHarness } from './helpers/harness.mjs';
import { LISTING, SELLER, admittedSessionWorld } from './helpers/admitted-session.mjs';
import { loadedOn, routedFetch, tp1Node } from './helpers/switch-on-world.mjs';

const LIMIT = 10, MINUTE = 60_000;
const LIMITED = { '/mcp': ['POST', '/mcp'], '/portal/api': ['POST', '/portal/api/stop-state'], '/portal/authorize': ['GET', '/portal/authorize/unknown'], '/oauth': ['GET', '/oauth/jwks'] };

test('each client address is limited on the four public prefixes, with purchases off and on', async (t) => {
  for (const [state, options] of [['off', {}], ['on', { fetchImpl: routedFetch(tp1Node()), on: true }]]) {
    await t.test(state, async (t) => {
      const clock = { at: Date.now() }, { on, ...rest } = options;
      const h = await startHarness({ ...rest, configure: (config) => ({ ...(on ? loadedOn()(config) : config), rateLimitPerMinute: LIMIT, trustProxy: true }), appOptions: { now: () => clock.at } });
      t.after(() => h.close());
      const ask = async (path, address = '198.51.100.1') => {
        const [method, target] = LIMITED[path] ?? ['GET', path];
        const answer = await fetch(h.origin + target, { method, headers: { 'content-type': 'application/json', 'x-forwarded-for': address, connection: 'close' }, ...(method === 'POST' ? { body: '{}' } : {}) });
        const body = await answer.text();
        return { status: answer.status, body, retry: answer.headers.get('retry-after') };
      };
      for (const path of Object.keys(LIMITED)) {
        for (let sent = 0; sent < LIMIT; sent += 1) assert.notEqual((await ask(path)).status, 429, `${path} ${sent + 1}`);
        const refused = await ask(path);
        assert.deepEqual([refused.status, JSON.parse(refused.body).error, refused.retry], [429, 'rate_limited', '60'], path);
        // One budget for all four, and one for each address.
        for (const other of Object.keys(LIMITED)) assert.equal((await ask(other)).status, 429, `${other} after ${path}`);
        assert.notEqual((await ask(path, '198.51.100.2')).status, 429, `${path} from another address`);
        assert.equal((await ask('/health')).status, 200, 'health is not limited');
        clock.at += MINUTE;
        assert.notEqual((await ask(path)).status, 429, `${path} a minute later`);
        clock.at += MINUTE;
      }
    });
  }
});

/** Every value of every row as text; a byte column also decoded as UTF-8, where saved requests are kept. */
function savedTexts(db) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(({ name }) => name);
  return tables.flatMap((name) => db.prepare(`SELECT * FROM "${name}"`).all()).flatMap((row) => Object.values(row))
    .flatMap((value) => (value instanceof Uint8Array ? [Buffer.from(value).toString('utf8'), Buffer.from(value).toString('hex')] : typeof value === 'string' ? [value] : []));
}
const PORTAL = fileURLToPath(new URL('../public/portal/', import.meta.url));
/** The bytes of every portal file as the app serves it, by path. */
async function servedAssets(h) {
  const files = readdirSync(PORTAL, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name).slice(PORTAL.length));
  const served = {};
  for (const file of files) {
    const answer = await fetch(`${h.origin}/portal/assets/${file}`);
    served[file] = [answer.status, createHash('sha256').update(Buffer.from(await answer.arrayBuffer())).digest('hex')];
  }
  return served;
}
const keyOf = (claim) => claim.replace(/^did:demos:agent:/, '').replace(/^0x/, '');

test('no private key of a known public key is in an answer, a log line, a saved row or a served file', async (t) => {
  await t.test('the search finds a key in each form a text can carry it', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519'), seed = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32), known = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
    const wrapped = Buffer.concat([Buffer.from('30'.repeat(5), 'hex'), seed, Buffer.from('ff'.repeat(9), 'hex')]);
    for (const [form, text] of [...['hex', 'base64', 'base64url'].map((encoding) => [encoding, seed.toString(encoding)]), ...['hex', 'base64', 'base64url'].map((encoding) => [`${encoding} inside other bytes`, wrapped.toString(encoding)])]) {
      assert.equal(exposesKeyOf([`{"event":"started","value":"${text}"}`], [known]), known, form);
      assert.equal(exposesKeyOf([`key=${text}.`, 'other'], [keyOf(SELLER.claim), known]), known, `${form} beside another key`);
    }
    assert.equal(exposesKeyOf([known, publicKey.export({ format: 'pem', type: 'spki' })], [known]), null, 'the public key itself is no finding');
  });

  await t.test('a purchase of each buyer up to its preparation', async (t) => {
    const world = await admittedSessionWorld(t, { settings: { intentApproval: 'on', rateLimitPerMinute: 100_000 } }), { h } = world, { a, b } = await twoTenants(h);
    const before = await servedAssets(h), texts = [];
    assert.ok(Object.values(before).filter(([status]) => status === 200).length > 10, 'the portal files are served');
    for (const buyer of [a, b]) {
      const made = await buyer.call('prepare_purchase', { listingId: LISTING.listingId, version: LISTING.listingVersion, seller: SELLER.claim, protocol: 'dacs-sr2-wallet-agreement', idempotencyKey: 'key-search' });
      assert.ok(made.ok, JSON.stringify(made.value));
      const id = made.value.operationId, token = new URLSearchParams(new URL(made.value.approvalUrl).hash.slice(1)).get('t');
      for (const tool of ['get_purchase_status', 'verify_deal']) texts.push(JSON.stringify(await buyer.call(tool, { operationId: id })));
      for (const tool of ['get_account_status', 'get_profile', 'start_wallet_link']) texts.push(JSON.stringify(await buyer.call(tool)));
      for (const action of ['view', 'challenge', 'protocol/recheck', 'withdraw-approval']) texts.push(JSON.stringify((await act(h, id, action, { token, address: buyer.address })).body));
      texts.push(JSON.stringify(made.value), await (await fetch(`${h.origin}/portal/purchase/${id}`)).text());
    }
    const rows = savedTexts(h.app.db);
    assert.ok(rows.some((text) => text.includes(keyOf(SELLER.claim))), 'the saved rows name the seller');
    assert.equal(exposesKeyOf([...texts, ...h.logs, ...rows], [keyOf(SELLER.claim)]), null);
    assert.deepEqual(await servedAssets(h), before, 'the served files are the same after the purchases');
  });

  await t.test('only the sign-in server makes or loads a private key', () => {
    const src = fileURLToPath(new URL('../src/', import.meta.url)), makers = /\b(?:generateKeyPairSync|generateKeyPair|generateKey|createPrivateKey|importPKCS8|importJWK|connectWallet)\b/;
    const files = readdirSync(src, { recursive: true }).filter((file) => /\.[cm]?js$/.test(file));
    assert.ok(files.length > 50);
    assert.deepEqual(files.filter((file) => makers.test(readFileSync(join(src, file), 'utf8'))).map((file) => file.replaceAll('\\', '/')), ['auth/authorization-server.mjs']);
  });
});
