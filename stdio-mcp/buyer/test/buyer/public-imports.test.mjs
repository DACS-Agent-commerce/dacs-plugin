import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {basename} from 'node:path';
import ts from 'typescript';

const source = name => new URL('../../src/' + name, import.meta.url);
const read = url => readFileSync(url, 'utf8');

function checkImports() {
  const seen = new Set();
  function visit(url) {
    if (seen.has(url.href)) return;
    seen.add(url.href);
    const tree = ts.createSourceFile(url.pathname, read(url), ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
    function walk(node) {
      const specifier = node.moduleSpecifier ?? (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword ? node.arguments[0] : null);
      if (specifier && ts.isStringLiteralLike(specifier) && specifier.text.startsWith('.')) {
        const dependency = new URL(specifier.text, url);
        assert.doesNotMatch(basename(dependency.pathname), /^(listing|protocol)\.mjs$/, url.pathname);
        visit(dependency);
      }
      ts.forEachChild(node, walk);
    }
    walk(tree);
  }
  for (const root of ['wallet.mjs', 'engine.mjs']) visit(source(root));
  return seen;
}

test('public wallet and engine load without the excluded protocol module', async () => {
  const wallet = await import('../../src/wallet.mjs');
  const seam = await import('../../src/wallet-seam.mjs');
  const engine = await import('../../src/engine.mjs');
  for (const name of ['createKeystoreWalletActions', 'requirePurchaseRuntime', 'FUNDED_HOLD']) {
    assert.equal(wallet[name], seam[name]);
  }
  for (const refuse of [wallet.requireFundedPurchase, seam.requireFundedPurchase, seam.requireFundedPurchaseGate])
    assert.throws(refuse, {code: wallet.FUNDED_HOLD, message: 'funded_purchase_unavailable'});
  assert.deepEqual(Object.keys(wallet), ['FUNDED_HOLD', 'captureIntent', 'createKeystoreWalletActions', 'requireFundedPurchase', 'requirePurchaseRuntime', 'transportFor']);
  assert.deepEqual(Object.keys(engine), ['KEYSTORE_MODE', 'SIMULATED_BUYER_CLAIM', 'TERMINAL', 'captureOffer', 'createBuyer', 'createMemoryStore', 'createVerifiedReader', 'fixtureVerifiedListing']);
  const buyer = engine.createBuyer();
  assert.deepEqual(Object.keys(buyer).sort(), ['buy', 'diagnostics', 'list', 'quote', 'resume', 'search', 'status']);
  for (const member of Object.values(buyer)) assert.equal(typeof member, 'function');
  for (const fn of [wallet.captureIntent, wallet.transportFor, engine.createBuyer, engine.fixtureVerifiedListing]) assert.equal(typeof fn, 'function');
  checkImports();
});

test('a restored excluded protocol import fails the public import gate', () => {
  const closure = checkImports();
  for (const name of ['engine', 'wallet', 'directory', 'page', 'adapters', 'wallet-seam', 'payee', 'journal', 'protocol-contract', 'write-fee', 'listing-terms', 'offline-start', 'purchase-record']) {
    assert.ok(closure.has(source(name + '.mjs').href), name);
  }
});

test('the buyer keeps the approved offline fee and converts it to OS for the budget check', async () => {
  const manifest = JSON.parse(read(source('../package.json')));
  const lock = JSON.parse(read(source('../package-lock.json')));
  const core = lock.packages['node_modules/@kynesyslabs/dacs'];
  assert.equal(manifest.dependencies['@kynesyslabs/dacs'], core.version);
  assert.equal(core.resolved, 'https://registry.npmjs.org/@kynesyslabs/dacs/-/dacs-' + core.version + '.tgz');
  assert.doesNotMatch(read(source('write-fee.mjs')), /dacs-client/);
  const {FEE_CEILING_DEM, FEE_CEILING_OS} = await import('../../src/write-fee.mjs');
  assert.equal(FEE_CEILING_DEM, '0.3');
  assert.equal(FEE_CEILING_OS, '300000000');
});

test('the copied job ID pattern accepts exactly what the SDK accepts', async () => {
  const {JOB_ID} = await import('../../src/purchase-record.mjs');
  const {generateCanonicalJobId, isCanonicalJobId} = await import('@kynesyslabs/dacs/negotiate');
  const id = generateCanonicalJobId({timestamp: 1_750_000_000_000});
  const at = (index, char) => id.slice(0, index) + char + id.slice(index + 1);
  const values = [id, '', id.slice(1), id + '0', id + '\n', '\n' + id, id.toLowerCase(), id + id];
  for (let code = 0; code < 0x250; code++) for (let index = 0; index < id.length; index++) values.push(at(index, String.fromCharCode(code)));
  for (const value of values) assert.equal(JOB_ID.test(value), isCanonicalJobId(value), JSON.stringify(value));
  const accepted = index => new Set(values.filter(value => value.length === id.length && JOB_ID.test(value)).map(value => value[index])).size;
  assert.deepEqual([accepted(0), accepted(25)], [8, 32]);
});

test('the buyer failure list names only current test files', () => {
  const files = readdirSync(new URL('.', import.meta.url)).filter(name => !name.startsWith('.') && name.endsWith('.test.mjs'));
  const manifest = name => JSON.parse(read(new URL('../../' + name + '-failures.json', import.meta.url)));
  assert.deepEqual(manifest('known'), []);
  const expected = manifest('expected');
  assert.ok(Array.isArray(expected));
  for (const {file} of expected) assert.ok(files.some(name => file === 'buyer/test/buyer/' + name), file);
});
