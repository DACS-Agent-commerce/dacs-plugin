// Packs the buyer as a release does and drives it from a folder outside the checkout. Runs after installation and build, through
// `npm run test:buyer:installed`. The packages come from the finished installation of the same lock file.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const buyer = fileURLToPath(new URL('../..', import.meta.url)), stdio = join(buyer, '..');
const manifest = JSON.parse(readFileSync(join(buyer, 'package.json'), 'utf8'));
// The links stay unresolved, so no file is found through the folders of the checkout.
const FLAGS = ['--preserve-symlinks', '--preserve-symlinks-main', '--no-warnings'], NOTHING = { messages: 0, transactions: 0, confirms: 0, broadcasts: 0, requests: 0 };
/** A module that loads each built file of the package, directly or through another one. */
const CALLERS = { 'dist/amount.js': 'src/page.mjs', 'dist/approval.js': 'src/page.mjs', 'dist/config.js': 'src/runtime.mjs', 'dist/confirm-text.js': 'src/page.mjs',
  'dist/spend.js': 'src/wallet-seam.mjs', 'dist/storage_tx.js': 'src/wallet.mjs' };

/** The full amounts of the two charges of one purchase in OS, the price, the fee and the storage reserve, and the transaction that each one paid for. */
const CHARGES = { anchor: [['0', '18000000000', '3000000000'], { type: 'storageProgram', amount: '0' }], payment: [['2500000000', '18000000000', '0'], { type: 'native', amount: '2500000000' }] };

/** The ledger has exactly the order's charge and the payment's. Each is settled once as sent, all of it still counts, and its write names its own transaction. */
function assertBothCharged(charges, id) {
  assert.deepEqual(charges.map(({ sent, ...charge }) => ({ ...charge, sent: sent.map(({ type, amount }) => ({ type, amount })) })), Object.entries(CHARGES).map(([stage, [[priceOs, networkFeeOs, storageFeeOs], sent]]) => {
    const full = { priceOs, networkFeeOs, storageFeeOs };
    return { stage, purchaseId: id, released: true, parts: full, remaining: full, settlements: [{ how: 'executed', retained: full }], sent: [sent] };
  }));
  assert.equal(new Set(charges.map(({ sent: [{ hash }] }) => hash)).size, 2, 'two transactions');
}

/** Pack a copy of the buyer's sources beside the built files of the stdio package, and unpack the archive in a folder of its own. */
function installBuyer(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'clean-buyer-'))), source = join(dir, 'source'), root = join(dir, 'node_modules', manifest.name);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(join(stdio, 'dist'), join(source, 'dist'), { recursive: true });
  for (const name of ['package.json', 'src', 'scripts']) cpSync(join(buyer, name), join(source, 'buyer', name), { recursive: true });
  execFileSync('npm', ['pack', '--offline', '--pack-destination', dir], { cwd: join(source, 'buyer'), stdio: 'pipe', timeout: 60_000 });
  const [archive, ...others] = readdirSync(dir).filter(name => name.endsWith('.tgz'));
  assert.deepEqual(others, []);
  rmSync(source, { recursive: true });
  mkdirSync(root, { recursive: true });
  execFileSync('tar', ['-xzf', join(dir, archive), '--strip-components=1', '-C', root], { timeout: 30_000 });
  const packed = readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name).slice(root.length + 1)).sort();
  symlinkSync(join(buyer, 'node_modules'), join(root, 'node_modules'), 'dir');
  cpSync(join(buyer, 'test'), join(root, 'test'), { recursive: true });
  const env = { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, NODE_ENV: 'test' };
  async function run(...step) {
    const { stdout } = await promisify(execFile)(process.execPath, [...FLAGS, join(root, 'test/helpers/installed-child.mjs'), ...step], { cwd: dir, env, signal: t.signal, timeout: 120_000 });
    return JSON.parse(stdout);
  }
  return { dir, root, packed, env, run };
}

test('a clean buyer install loads and drives its own page and wallet, uses the default state directory for an approved Start, and refuses a purchase when no daily limit is set', async t => {
  const { dir, root, packed, env, run } = installBuyer(t), isBuilt = path => path.startsWith('dist/');
  /** The packed files that are not, byte for byte, the source or the built file they come from. */
  const changed = () => packed.filter(path => !readFileSync(join(root, path)).equals(readFileSync(join(isBuilt(path) ? stdio : buyer, path))));
  const loads = path => run('load', path).then(answer => answer, error => /ERR_MODULE_NOT_FOUND/.test(error.stderr) ? /Cannot find module '([^']+)'/.exec(error.stderr)[1] : Promise.reject(error));

  await t.test('the archive holds the built files as they were built', () => {
    assert.deepEqual(packed, [...manifest.files, 'package.json'].sort());
    assert.deepEqual(packed.filter(isBuilt), Object.keys(CALLERS));
    assert.deepEqual(changed(), []);
    const path = join(root, 'dist/amount.js'), bytes = readFileSync(path);
    writeFileSync(path, Buffer.concat([bytes, Buffer.from(' ')]));
    assert.deepEqual(changed(), ['dist/amount.js']);
    writeFileSync(path, bytes);
    assert.deepEqual(changed(), []);
  });

  await t.test('a module does not load without a built file of the package, and none is taken from a parent folder', async () => {
    for (const [built, caller] of Object.entries(CALLERS)) {
      const path = join(root, built);
      renameSync(path, path + '.away');
      assert.equal(await loads(caller), path, `${caller} without ${built}`);
      renameSync(path + '.away', path);
    }
    for (const [caller, built] of [['src/page.mjs', 'dist/approval.js'], ['src/runtime.mjs', 'dist/config.js'], ['src/wallet-seam.mjs', 'dist/spend.js']]) {
      const path = join(root, caller), text = readFileSync(path, 'utf8'), outside = text.replace(`'../${built}'`, `'../../${built}'`);
      assert.notEqual(outside, text);
      writeFileSync(path, outside);
      assert.equal(await loads(caller), join(dir, 'node_modules', built));
      writeFileSync(path, text);
    }
    assert.deepEqual(changed(), []);
    const callers = [...new Set(Object.values(CALLERS))];
    assert.deepEqual(await Promise.all(callers.map(loads)), callers.map(() => 'loaded'));
  });

  await t.test('the installed entry starts, serves its four tools and buys nothing without a wallet mode', async t => {
    const client = new Client({ name: 'install-test', version: '1' });
    t.after(() => client.close());
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [...FLAGS, join(root, 'src/server.mjs')], cwd: dir, stderr: 'pipe',
env: { ...env, DACS_DIRECTORY_ORIGIN: 'https://directory.example.invalid' } }));
    assert.deepEqual((await client.listTools()).tools.map(({ name }) => name).sort(), ['dacs_buy', 'dacs_get_listing', 'dacs_purchase_status', 'dacs_search']);
    const { isError, content } = await client.callTool({ name: 'dacs_buy', arguments: { listingId: 'report', version: 1, seller: `did:demos:agent:${'a'.repeat(64)}` } });
    assert.deepEqual([isError, JSON.parse(content[0].text).code], [true, 'wallet_mode_required']);
    assert.equal(existsSync(join(dir, '.demos-mcp')), false, 'a refused purchase makes no state folder');
  });

  await t.test('the installed page shows the approval and takes a no', async () => {
    const { html, ...answer } = await run('page');
    assert.deepEqual(answer, { isOneWallet: true, isWritten: true, status: [200, 200], answer: 'declined' });
    for (const text of ['&lt;', '&amp;', `<code>${'a'.repeat(16)}</code>`, `${'b'.repeat(64)} max fee 0.5 DEM`]) assert.ok(html.includes(text), text);
    assert.ok(!html.includes("<'&"));
  });

  // Only the test's own keystore writer comes from the checkout. The package has no such file.
  mkdirSync(join(dir, 'node_modules/dist'));
  writeFileSync(join(dir, 'node_modules/dist/keystore.js'), `export * from '${pathToFileURL(join(stdio, 'dist/keystore.js')).href}';\n`);
  const stateDir = '<home>/.demos-mcp';
  await t.test('an approved purchase records its order and payment with the default state folder', async () => {
    const { parts, added, reads, purchaseId, charges, ...answer } = await run('buy', '1000');
    assert.deepEqual(answer, { isError: false, status: 'settled_verified', isNamed: true, stateDir, links: 4, effects: { messages: 13, transactions: 2, confirms: 2, broadcasts: 2, requests: 13 },
      reserved: [] });
    assertBothCharged(charges, purchaseId);
    assert.ok(parts.includes('createStepSessionOpener') && reads > 0 && added.some(name => name.startsWith('keys/')));
    // The check refuses a ledger without one of the charges, with a smaller one, or with one that stands on the other row.
    const [order, payment] = charges, less = { ...payment.parts, networkFeeOs: '17999999999' };
    for (const [name, wrong] of Object.entries({ 'no order': [payment], 'no payment': [order], 'a third charge': [order, payment, payment],
      'a smaller charge': [order, { ...payment, remaining: less, settlements: [{ how: 'executed', retained: less }] }], 'a smaller reservation': [order, { ...payment, parts: less, remaining: less, settlements: [{ how: 'executed', retained: less }] }],
      'amounts on the other row': [{ ...payment, stage: 'anchor', sent: order.sent }, { ...order, stage: 'payment', sent: payment.sent }],
      'transactions on the other row': [{ ...order, sent: payment.sent }, { ...payment, sent: order.sent }], 'no transaction': [order, { ...payment, sent: [] }] })) {
      assert.throws(() => assertBothCharged(wrong, purchaseId), { code: 'ERR_ASSERTION' }, name);
    }
  });
  for (const limit of ['unset', 'empty']) await t.test(`a purchase is refused when the daily limit is ${limit}`, async () => {
    assert.deepEqual(await run('buy', limit), { isError: true, code: 'purchase_limit_invalid', isNamed: false, stateDir, links: 0, effects: NOTHING, reads: 0, parts: [], added: [], reserved: [], charges: [] });
  });
});
