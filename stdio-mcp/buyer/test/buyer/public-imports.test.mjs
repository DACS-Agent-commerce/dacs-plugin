import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {basename} from 'node:path';
import ts from 'typescript';
import {heldBuyer} from '../helpers/held-buyer.mjs';

const source = name => new URL('../../src/' + name, import.meta.url);
const read = url => readFileSync(url, 'utf8');

const shipped = readdirSync(source('')).filter(name => name.endsWith('.mjs'));
/** Every module that `root` loads, itself included. An import of a `forbidden` name fails. `planted` adds a line to one module. */
function closureOf(root, forbidden, planted = {}) {
  const seen = new Set();
  function visit(url) {
    if (seen.has(url.href)) return;
    seen.add(url.href);
    const tree = ts.createSourceFile(url.pathname, read(url) + (planted[basename(url.pathname)] ?? ''), ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
    function walk(node) {
      const specifier = node.moduleSpecifier ?? (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword ? node.arguments[0] : null);
      if (specifier && ts.isStringLiteralLike(specifier) && specifier.text.startsWith('.')) {
        const dependency = new URL(specifier.text, url);
        assert.ok(!forbidden.includes(basename(dependency.pathname)), `${url.pathname} loads ${specifier.text}`);
        visit(dependency);
      }
      ts.forEachChild(node, walk);
    }
    walk(tree);
  }
  visit(source(root));
  return seen;
}
/** The wallet never loads the Listing reader. The buyer does, for the check of a Listing before a purchase. Nothing loads the old protocol module. */
const PROTOCOL = 'protocol.mjs', walletClosure = planted => closureOf('wallet.mjs', ['listing.mjs', PROTOCOL], planted), buyerClosure = planted => closureOf('buyer-adapter.mjs', [PROTOCOL], planted);

test('public wallet and engine load without the excluded protocol module', async () => {
  const wallet = await import('../../src/wallet.mjs');
  const seam = await import('../../src/wallet-seam.mjs');
  const adapter = await import('../../src/buyer-adapter.mjs');
  for (const name of ['createKeystoreWalletActions', 'requirePurchaseRuntime', 'FUNDED_HOLD']) {
    assert.equal(wallet[name], seam[name]);
  }
  for (const refuse of [wallet.requireFundedPurchase, seam.requireFundedPurchase, seam.requireFundedPurchaseGate])
    assert.throws(refuse, {code: wallet.FUNDED_HOLD, message: 'funded_purchase_unavailable'});
  assert.deepEqual(Object.keys(wallet), ['FUNDED_HOLD', 'captureIntent', 'createKeystoreWalletActions', 'requireFundedPurchase', 'requirePurchaseRuntime', 'transportFor']);
  assert.deepEqual(Object.keys(adapter), ['createAnchorPermitPort', 'createBuyerAdapter', 'createPurchaseTools', 'createPurchaseViewMapper', 'createStepFrame', 'showDecisionPage', 'startOwnTexts', 'unboundPurchasePorts']);
  const {buyer} = heldBuyer();
  assert.deepEqual(Object.keys(buyer).sort(), ['buy', 'diagnostics', 'resume', 'status']);
  for (const fn of [...Object.values(buyer), ...Object.values(adapter), wallet.captureIntent, wallet.transportFor]) assert.equal(typeof fn, 'function');
  walletClosure();
  buyerClosure();
  for (const name of shipped) closureOf(name, [PROTOCOL]);
});

test('a restored excluded protocol import fails the public import gate', () => {
  const wallet = walletClosure(), buyer = buyerClosure();
  for (const name of ['wallet', 'directory', 'wallet-seam', 'payee', 'journal', 'protocol-contract', 'write-fee', 'purchase-record']) assert.ok(wallet.has(source(name + '.mjs').href), name);
  for (const name of ['buyer-adapter', 'directory', 'page', 'payee', 'journal', 'protocol-contract', 'listing', 'listing-terms', 'outcomes', 'purchase-gates', 'purchase-store', 'purchase-record']) assert.ok(buyer.has(source(name + '.mjs').href), name);
  // The same line in a module that both of them load.
  for (const added of ["\nimport './protocol.mjs';", "\nawait import('./protocol.mjs');"]) for (const closure of [walletClosure, buyerClosure]) assert.throws(() => closure({'journal.mjs': added}), /journal\.mjs loads \.\/protocol\.mjs/);
  assert.throws(() => walletClosure({'journal.mjs': "\nimport './listing.mjs';"}), /journal\.mjs loads \.\/listing\.mjs/);
});

test('The buyer never supplies a missing wallet or seller', async () => {
  const {createBuyerAdapter} = await import('../../src/buyer-adapter.mjs'), {inputs, calls} = heldBuyer(), refused = {code: 'buyer_operation_refused'};
  const required = {getListing: null, walletFor: null, assertPayeeAllowed: null, readers: ['operation', 'operationByKey', 'history', 'token'], ledger: ['checkPurchase'], service: ['prepare'], journal: ['withLock', 'read']};
  for (const [name, members] of Object.entries(required)) {
    for (const given of [undefined, null, {}, true]) assert.throws(() => createBuyerAdapter({...inputs, [name]: given}), refused, name);
    for (const member of members ?? []) assert.throws(() => createBuyerAdapter({...inputs, [name]: {...inputs[name], [member]: 'no'}}), refused, `${name}.${member}`);
  }
  assert.throws(() => createBuyerAdapter({}), refused);
  assert.equal(typeof createBuyerAdapter(inputs).buy, 'function');
  assert.deepEqual(calls, []);
});

test('the replaced purchase engine cannot be loaded or packed', async () => {
  for (const removed of ['../../src/engine.mjs', '../../src/adapters.mjs', '../../src/offline-start.mjs']) await assert.rejects(import(removed), {code: 'ERR_MODULE_NOT_FOUND'});
  const names = /\b(?:engine|adapters)\.mjs\b|\b(?:createBuyer|createMemoryStore|createVerifiedReader|fixtureVerifiedListing|captureOffer|SIMULATED_BUYER_CLAIM|KEYSTORE_MODE|sessionKeys|generateKeyPairSync)\b|\b(?:import|export)\s*(?:\{[^};]*\bTERMINAL\b|(?:const|let|var)\s+TERMINAL\b)|\{[^};]*\bTERMINAL\b[^};]*\}\s*=\s*await\s+import\b/;
  for (const sample of ['export const KEYSTORE_MODE = "x";', 'export const TERMINAL = [];', "import {TERMINAL} from './x.mjs';", "const {TERMINAL} = await import('./x.mjs');", "import './adapters.mjs';"]) assert.match(sample, names, sample);
  const other = new URL('../../../src/', import.meta.url), files = [...shipped.map(source), ...readdirSync(other, {recursive: true}).filter(name => /\.[mc]?[jt]s$/.test(name)).map(name => new URL(name, other))];
  assert.ok(files.length > shipped.length);
  for (const url of files) {
    assert.doesNotMatch(read(url), names, url.pathname);
    // The wallet's budget check has no caller here. Only engine-pay.mjs calls lane.checkBudget with the saved storage reserve.
    if (url.pathname.endsWith('/engine-pay.mjs')) assert.doesNotMatch(read(url), /\bwallet\.checkBudget\b\s*(?:\?\.)?\(/, url.pathname);
    else assert.doesNotMatch(read(url), /\.checkBudget\b\s*(?:\?\.)?\(/, url.pathname);
  }
  for (const manifest of ['../package.json', '../../package.json']) assert.doesNotMatch(JSON.stringify(JSON.parse(read(source(manifest))).files), /(?:engine|adapters)\.mjs/, manifest);
  const {files: packed} = JSON.parse(read(source('../package.json')));
  assert.deepEqual(packed.filter(name => name.startsWith('src/')).sort(), shipped.map(name => 'src/' + name).sort());
});

test('no module that the server loads has a fee limit of its own', () => {
  const own = /\bFEE_CEILING_DEM\b|'0\.3'|\b(?:18_?000|300)_?000_?000n?\b/;
  const check = planted => { for (const href of closureOf('server.mjs', ['write-fee.mjs', 'offline-start.mjs'], planted)) assert.doesNotMatch(read(new URL(href)), own, href); };
  check();
  assert.match(read(source('write-fee.mjs')), own);
  assert.throws(() => check({'page.mjs': "\nimport './write-fee.mjs';"}), /page\.mjs loads \.\/write-fee\.mjs/);
  // What the page shows, what is checked against the daily limit and what the wallet reserves come from the installed client.
  for (const name of ['buyer-adapter', 'page', 'purchase-gates', 'approval-paid-writes', 'wallet-seam']) assert.match(read(source(name + '.mjs')), /import ?\{[^}]*\bPAID_WRITE_FEE_CEILING_OS\b[^}]*\} from '@kynesyslabs\/dacs-client'/, name);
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

test('the buyer failure lists name only current test files, and the known list holds exactly these cases', () => {
  const files = readdirSync(new URL('.', import.meta.url)).filter(name => !name.startsWith('.') && name.endsWith('.test.mjs'));
  const manifest = name => JSON.parse(read(new URL('../../' + name + '-failures.json', import.meta.url)));
  const known = manifest('known');
  assert.deepEqual(known.map(({file, test}) => [file, test]), [
    ['anchor-unsent-release.test.mjs', 'an order record that was signed and never sent is never sent, and its wallet is free'],
    ['anchor-unsent-closed.test.mjs', 'a restart after the closing mark of a signed order record sends nothing and frees the wallet'],
    ['anchor-unsent-history.test.mjs', 'a closed order record that was never sent does not hold the claimed one of the next purchase at the same nonce'],
    ['anchor-unsent-history.test.mjs', 'a closed order record that was never sent holds its purchase again once the history shows an answer to its request'],
    ['claim-restart.test.mjs', 'a restart closes the withheld order and keeps both original debits'],
    ['unsent-kept.test.mjs', 'a purchase that stops after the signature of its order record is cancelled by the next start and counts for its day, and the next purchase works at once > a limit that just fits'],
    ['unsent-kept.test.mjs', 'a purchase that stops after the signature of its order record is cancelled by the next start and counts for its day, and the next purchase works at once > a limit that is one unit lower'],
    ['unsent-kept.test.mjs', 'a purchase that stops after the signature of its order record is cancelled by the next start and counts for its day, and the next purchase works at once'],
    ['midnight-order.test.mjs', 'the order record: a change of day after the signature sends nothing'],
    ['factory-start.test.mjs', 'a new block at both tries of an order record ends that purchase in the real factory, and the next one goes through'],
    ['signer.test.mjs', 'with the testnet-tp1 activation > a node login for another request, a closed pass, no pass or any text is refused with no signature, and none is ever saved'],
    ['signer.test.mjs', 'with the testnet-tp1 activation'],
  ].map(([file, name]) => ['buyer/test/buyer/' + file, name]));
  const expected = manifest('expected');
  assert.ok(Array.isArray(expected));
  for (const {file} of [...known, ...expected]) assert.ok(files.some(name => file === 'buyer/test/buyer/' + name), file);
});
