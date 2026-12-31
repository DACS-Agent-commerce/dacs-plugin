// What the two hand-run purchase scripts refuse before they start anything. They are imported here, not run.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseTrustedNodePin} from '@kynesyslabs/dacs-client/host/verified-enrollment-reader';
import {trustedNode} from '../helpers/enrollment-proof-fixture.mjs';
import {
  checkoutRefusals, childEnvironment, childRefusals, git, listingRefusals, readSettings, withChild,
} from '../live/testnet-purchase.mjs';
import {toToolResult} from '../../src/seller-output.mjs';
import {archiveProblems, copyNew, installProblems, lockedArchives, purchaseProblems} from '../live/scripted-node-purchase.mjs';

const PACKAGES = ['@kynesyslabs/dacs', '@kynesyslabs/dacs-client', '@kynesyslabs/dacs-node'];
const repo = fileURLToPath(new URL('../../../..', import.meta.url));

function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), 'live-run-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
}

function goodSettings(t) {
  const dir = folder(t), keystore = join(dir, 'buyer.keystore'), passphraseFile = join(dir, 'unlock.txt');
  for (const file of [keystore, passphraseFile]) writeFileSync(file, '', {mode: 0o600});
  return {rpcUrl: 'https://node.example.com/', directoryOrigin: 'https://directory.example.com', trustedNodePublicKey: trustedNode.publicKey, stateDir: dir,
    keystore, passphraseFile, payee: `0x${'b2'.repeat(32)}`, listingId: 'report', listingVersion: 1, seller: `did:demos:agent:${'b2'.repeat(32)}`};
}
const read = settings => readSettings(JSON.stringify(settings));

test('the live purchase script refuses an unknown, missing or wrongly typed setting and passes each known one as its one environment variable', t => {
  const good = goodSettings(t);
  assert.deepEqual(read(good), good);
  assert.throws(() => read({...good, payees: good.payee}), {message: 'unknown setting: payees'});
  for (const key of Object.keys(good)) {
    // JSON leaves an undefined value out.
    assert.throws(() => read({...good, [key]: undefined}), {message: `missing setting: ${key}`});
    for (const wrong of [null, true, '', [good[key]], typeof good[key] === 'number' ? String(good[key]) : 7]) {
      assert.throws(() => read({...good, [key]: wrong}), {message: `refused setting: ${key}`}, `${key}: ${JSON.stringify(wrong)}`);
    }
  }
  // The key has the one form that the client takes. In hex a run would pass here and then be refused by the client.
  const key = good.trustedNodePublicKey, hex = Buffer.from(key, 'base64url').toString('hex');
  // The last character carries two bits that belong to no byte. They have to be zero.
  const strayBits = key.slice(0, -1) + String.fromCharCode(key.charCodeAt(42) + 1), otherKeys = [hex, `0x${hex}`, key.slice(1), `${key}=`, `${key}A`, strayBits];
  assert.ok(parseTrustedNodePin(trustedNode));
  for (const publicKey of otherKeys) assert.throws(() => parseTrustedNodePin({...trustedNode, publicKey}), {code: 'enrollment_invalid'}, publicKey);
  const wrongValues = {trustedNodePublicKey: otherKeys, rpcUrl: ['http://node.example.com/', 'https://node.example.com', 'https://node.example.com/path'],
    directoryOrigin: ['https://directory.example.com/', 'http://directory.example.com'], stateDir: ['state'], keystore: ['buyer.keystore', join(good.stateDir, 'absent')],
    payee: [`${good.payee},${good.payee}`, 'b2'.repeat(32)], listingVersion: [0, 1.5], seller: [good.payee]};
  for (const [key, values] of Object.entries(wrongValues)) {
    for (const value of values) assert.throws(() => read({...good, [key]: value}), {message: `refused setting: ${key}`}, `${key}: ${value}`);
  }
  chmodSync(good.passphraseFile, 0o640);
  assert.throws(() => read(good), {message: 'refused setting: passphraseFile'});
  for (const text of ['null', '[]', '"text"']) assert.throws(() => readSettings(text), {message: 'the settings are not a JSON object'});

  const {NODE_OPTIONS: hook, ...environment} = childEnvironment(good);
  assert.match(hook, /^--import=file:\/\/\/\S+\/buyer\/test\/helpers\/activation-hook\.mjs$/);
  assert.deepEqual(environment, {DACS_CHAIN_RPC_URL: good.rpcUrl, DACS_DIRECTORY_ORIGIN: good.directoryOrigin,
    DACS_TRUSTED_NODE_PUBLIC_KEY: good.trustedNodePublicKey, DEMOS_STATE_DIR: good.stateDir, DEMOS_KEYSTORE: good.keystore,
    DEMOS_KEYSTORE_PASSPHRASE_FILE: good.passphraseFile, DEMOS_RECIPIENT_ALLOWLIST: good.payee, DEMOS_NETWORK: 'testnet', DEMOS_DAILY_CAP_DEM: '40',
    DEMOS_WALLET_MODE: 'purchase-only', DEMOS_MCP_ENABLE_WRITES: '1', DACS_BUYER_WALLET_MODE: 'keystore', NODE_ENV: 'test',
    DACS_TEST_ACTIVATION_FIXTURE: 'testnet-tp1'});
});

test('the live purchase script refuses a changed checkout, other archives, an activation that is not held, another network, node, cap, payee or chain, and a Listing that costs more', t => {
  const settings = goodSettings(t);
  assert.deepEqual(checkoutRefusals({changed: '', archives: []}), []);
  assert.deepEqual(checkoutRefusals({changed: ' M README.md', archives: []}), ['the checkout is not clean']);
  assert.deepEqual(checkoutRefusals({changed: '', archives: ['another archive']}), ['another archive']);
  assert.throws(() => git(join(settings.stateDir, 'absent'), 'status', '--porcelain'), /^Error: git status: /);

  const activation = {kind: 'dacs-test-activation', shippedValue: 'testnet-tp1', activationValue: 'testnet-tp1'};
  const info = {network: 'testnet', rpc_url: settings.rpcUrl, safety: {daily_cap_dem: '40', recipient_allowlist: '1 address(es)'}};
  const ready = {activation, info, identity: null}, {safety} = info;
  assert.deepEqual(childRefusals(ready, settings), []);
  const changes = [
    [{activation: {...activation, shippedValue: 'held'}}, 'the shipped activation is not testnet-tp1'],
    [{activation: undefined}, 'the shipped activation is not testnet-tp1'],
    [{info: {...info, network: 'mainnet'}}, 'the network is not testnet'],
    [{info: {...info, rpc_url: 'https://default.example.com/'}}, 'the plugin uses another node than rpcUrl'],
    [{info: {...info, safety: {...safety, daily_cap_dem: '10'}}}, 'the plugin uses another daily cap'],
    [{info: {...info, safety: {...safety, recipient_allowlist: 'off'}}}, 'the plugin does not hold exactly the one payee'],
    [{identity: 'identity_mismatch'}, 'the live chain is not the approved testnet: identity_mismatch'],
  ];
  for (const [change, refusal] of changes) assert.deepEqual(childRefusals({...ready, ...change}, settings), [refusal]);

  const listing = {verified: true, price: {currency: 'DEM', amountOs: '1000000000'}, payee: {address: settings.payee}};
  const answer = shown => JSON.parse(toToolResult('dacs_get_listing', shown).content[0].text);
  assert.deepEqual(listingRefusals(answer(listing), settings), []);
  const price = 'the price is not a DEM price of at most 1 DEM', whole = answer(listing);
  // A value that the plugin did not put into a block, one with the wrong label, one that it cut, or invalid JSON inside delimiters, is refused.
  const everything = ['the Listing is not verified', price, 'the payee is not the one in the settings'];
  assert.deepEqual(listingRefusals(listing, settings), everything);
  assert.deepEqual(listingRefusals({...whole, verified: {...whole.verified, truncated: true}}, settings), everything.slice(0, 1));
  assert.deepEqual(listingRefusals({...whole, verified: {...whole.verified, label: 'other'}}, settings), everything.slice(0, 1));
  const block = whole.payee.text;
  for (const text of [`${block}\n`, block.replace('<DACS_', '<OTHER_'), block.replace('</DACS_', '</OTHER_'), block.replace(/\{.*\}/, 'not-json')]) {
    assert.deepEqual(listingRefusals({...whole, payee: {...whole.payee, text}}, settings), everything.slice(2));
  }
  for (const [change, refusal] of [[{verified: false}, 'the Listing is not verified'], [{price: undefined}, price],
    [{price: {currency: 'DEM', amountOs: '1000000001'}}, price], [{price: {currency: 'USDC', amountOs: '1'}}, price],
    [{payee: {address: `0x${'c3'.repeat(32)}`}}, 'the payee is not the one in the settings']]) {
    assert.deepEqual(listingRefusals(answer({...listing, ...change}), settings), [refusal]);
  }
});

test('the live purchase script stops its child and waits for its end after a result, a refusal and an interrupt', async () => {
  const start = () => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio: 'ignore'});
  const works = [[async () => 'done', 'done'], [async () => { throw new Error('refused: a reason'); }, 'refused: a reason'],
    [() => { process.emit('SIGINT'); return new Promise(() => {}); }, 'interrupted']];
  for (const [work, expected] of works) {
    const child = start(), outcome = await withChild(child, work).catch(error => error.message);
    assert.equal(outcome, expected);
    assert.equal(child.signalCode, 'SIGTERM');
    assert.equal(process.listenerCount('SIGINT'), 0);
  }
  const ended = spawn(process.execPath, ['-e', 'process.exit(3)'], {stdio: 'ignore'});
  await assert.rejects(withChild(ended, () => new Promise(() => {})), {message: 'the plugin ended early: 3'});
});

test('the scripted node run refuses a consumer whose core, client or node archive is not the one in the lock, never overwrites an installed file, and passes only with one CREATE and one payment', t => {
  const locked = lockedArchives(repo), {packages} = JSON.parse(readFileSync(join(repo, 'stdio-mcp/buyer/package-lock.json'), 'utf8'));
  assert.deepEqual(Object.keys(locked), PACKAGES);
  assert.deepEqual(archiveProblems(locked, packages), []);
  for (const name of PACKAGES) {
    const key = `node_modules/${name}`, record = packages[key], other = [`${name}: the archive is not the one in the lock`];
    const digit = record.integrity.at(-4) === 'A' ? 'B' : 'A', integrity = `${record.integrity.slice(0, -4)}${digit}${record.integrity.slice(-3)}`;
    assert.deepEqual(archiveProblems(locked, {...packages, [key]: {...record, integrity}}), other);
    assert.deepEqual(archiveProblems(locked, {...packages, [key]: {...record, version: '0.0.1'}}), other);
    assert.deepEqual(archiveProblems(locked, {...packages, [key]: undefined}), [`${name}: no archive is recorded`]);
  }

  const dir = folder(t), at = (...path) => join(dir, ...path), tree = (root, files) => {
    for (const [file, text] of Object.entries(files)) { mkdirSync(join(at(root), file, '..'), {recursive: true}); writeFileSync(join(at(root), file), text); }
    return at(root);
  };
  const packed = tree('packed', {'package.json': '{}', 'src/index.mjs': 'one'});
  assert.deepEqual(installProblems(packed, tree('same', {'package.json': '{}', 'src/index.mjs': 'one'})), []);
  assert.deepEqual(installProblems(packed, tree('changed', {'package.json': '{}', 'src/index.mjs': 'two', 'src/more.mjs': ''})), ['src/index.mjs', 'src/more.mjs']);

  const tests = tree('tests', {'a.mjs': 'new', 'helpers/b.mjs': 'new'}), target = tree('target', {'helpers/b.mjs': 'installed'});
  assert.throws(() => copyNew(tests, target), {message: 'an installed file is there already: helpers/b.mjs'});
  assert.equal(readFileSync(join(target, 'helpers/b.mjs'), 'utf8'), 'installed');
  assert.throws(() => readFileSync(join(target, 'a.mjs')), {code: 'ENOENT'});
  copyNew(tests, at('empty'));
  assert.equal(readFileSync(at('empty', 'helpers/b.mjs'), 'utf8'), 'new');

  const write = (kind, hash, included = true) => ({kind, hash, included}), transcript = {agreementCreateTxHash: 'create', paymentTxHash: 'pay'};
  const agreement = write('Agreement', 'create'), payment = write('payment', 'pay'), others = [write('Deliverable', 'report')];
  const problems = (...writes) => purchaseProblems({writes: [...others, ...writes], transcript});
  assert.deepEqual(problems(agreement, payment), []);
  assert.deepEqual(problems(agreement, payment, write('payment', 'again')), ['2 payments, not one']);
  assert.deepEqual(problems(agreement, write('Agreement', 'again'), payment), ['2 Agreement CREATEs, not one']);
  assert.ok(problems(agreement).includes('0 payments, not one'));
  assert.ok(problems(payment).includes('0 Agreement CREATEs, not one'));
  assert.deepEqual(problems(agreement, write('payment', 'other')), ['the buyer names other transactions']);
  assert.deepEqual(problems(agreement, write('payment', 'pay', false)), ['a write does not read back as included']);
});
