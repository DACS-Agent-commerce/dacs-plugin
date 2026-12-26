// Runs only after installation, through `npm run test:buyer:installed`. It needs the approved candidate
// archives in DACS_BUYER_CANDIDATE_DIR and the installed buyer root; a missing input fails the run.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, mkdtempSync, readFileSync, readdirSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, relative} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const candidates = [
  {name: '@kynesyslabs/dacs', version: '0.1.0-alpha.3',
    integrity: 'sha512-D690zk+jGlSg7yqQnRSznTfsV7Cq0PpBRghDlZowkr7bDFUh3RnE+X249ueL9WSHCBHCHaSg0T90vlcYDJ3K2Q==',
    archive: 'kynesyslabs-dacs-0.1.0-alpha.3.tgz'},
  {name: '@kynesyslabs/dacs-client', version: '0.1.0-alpha.3',
    integrity: 'sha512-8tc2Tc9C9/R8HQJV+QdZzNjEg1Ydw6/9a8QSmdlvt9Ebi+NZD48x+v9qg0S9N+PK7mEXTLr/2BEhpYEEIZPqRg==',
    archive: 'kynesyslabs-dacs-client-0.1.0-alpha.3.tgz'},
  {name: '@kynesyslabs/dacs-node', version: '0.1.0-alpha.3',
    integrity: 'sha512-bxcRgE1bP0OdrnI82GCtBcXdwpB8VUSS6S9eNhFmub/mp+lOkkF5pTjhXnvJ0qq2+ms0Es1OMPw4C2omcYNKWg==',
    archive: 'kynesyslabs-dacs-node-0.1.0-alpha.3.tgz'},
];
const [CORE] = candidates;
const previousCoreDigest = 'sha512-BIEtkAJkG53JcAlvPQMdBaYAt7KjXM3eIKdZmeo775Xe0h/uOYn3Jv7Ref56BuRONX3neanAgCeNYTgcPequQw==';
const buyer = fileURLToPath(new URL('../..', import.meta.url));
const TAR_TIMEOUT_MS = 60_000;
const installed = fileURLToPath(new URL(`../../node_modules/${CORE.name}`, import.meta.url));

/** Relative path → sha256 of every regular file under a directory. */
function fileDigests(root) {
  const entries = readdirSync(root, {recursive: true, withFileTypes: true}).filter(entry => entry.isFile());
  return new Map(entries.map(entry => {
    const file = join(entry.parentPath, entry.name);
    return [relative(root, file), createHash('sha256').update(readFileSync(file)).digest('hex')];
  }).sort(([a], [b]) => a.localeCompare(b)));
}

function candidateArchive(record) {
  const directory = process.env.DACS_BUYER_CANDIDATE_DIR;
  assert.ok(directory, 'DACS_BUYER_CANDIDATE_DIR must name the approved archive directory');
  const archive = join(directory, record.archive);
  assert.ok(existsSync(archive), record.archive);
  const digest = 'sha512-' + createHash('sha512').update(readFileSync(archive)).digest('base64');
  assert.equal(digest, record.integrity);
  return archive;
}

test('the installed client admits a paid write priced above 18 DEM when its full fee is within 18 DEM, passes exactly 18 DEM in total with the signed CREATE, and refuses one OS over with write-fee-cap before the listing is read', () => {
  const client = join(buyer, 'node_modules', candidates[1].name);
  assert.ok(existsSync(join(client, 'package.json')));
  for (const record of candidates) candidateArchive(record);
  const hook = fileURLToPath(new URL('../helpers/client-hold-hook.mjs', import.meta.url));
  for (const [fee, result, reads] of [['1000000000', 'listing', 1], ['12000000000', 'listing', 1],
    ['12000000001', 'write-fee-cap', 0], ['18000000000', 'write-fee-cap', 0], ['18000000001', 'write-fee-cap', 0]]) {
    const child = spawnSync(process.execPath, ['test/helpers/fee-only-child.mjs', fee], {
      cwd: buyer, timeout: 30_000, killSignal: 'SIGKILL', encoding: 'utf8',
      env: {...process.env, NODE_ENV: 'test', NODE_OPTIONS: `--import="${hook}"`,
        DACS_TEST_CLIENT_STATE_FILE: join(client, 'src/dacs/purchase-admission-state.mjs')},
    });
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), {reads, result}, fee);
  }
});

/** Runs one step of a purchase whose seller holds the session key, in its own process. */
function sellerHeld(input) {
  const child = spawnSync(process.execPath, ['--no-warnings', 'test/helpers/seller-held-entry.mjs', JSON.stringify(input)],
    {cwd: buyer, timeout: 30_000, killSignal: 'SIGKILL', encoding: 'utf8'});
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}

// Regression coverage: the client held these rules before this version too. Each control takes one rule out of the client's code.
test("a seller-held session without a buyer approval reader is refused seller_agent_unavailable, one with both methods goes on, the client's own reader answers a saved purchase and refuses another account's, and one whose revision is not the hash of the signed delegation is refused approval_unreadable before any request", async t => {
  const begin = [['POST', '/dacs/v1/sessions/begin']], identity = [['POST', '/dacs/v1/sessions/identity']];
  await t.test('a session needs both methods of the approval reader before the wallet signs', () => {
    for (const methods of [[], ['readBeginState'], ['read']]) {
      assert.deepEqual(sellerHeld({step: 'begin', methods}), {code: 'seller_agent_unavailable', requests: [], signatures: 0}, methods.join());
    }
    assert.deepEqual(sellerHeld({step: 'begin'}), {code: 'seller_https_failed', requests: begin, signatures: 1});
    // Without just the first check the later guard still stops the request, but the wallet has already signed.
    const late = {from: 'assertApprovalReader(checkedDelegatedEndpoint(operation));', to: ';'};
    assert.deepEqual(sellerHeld({step: 'begin', methods: [], cut: late}), {code: 'seller_agent_unavailable', requests: [], signatures: 1});
    const cut = {from: "if (typeof approval?.readBeginState !== 'function' || typeof approval.read !== 'function') {", to: 'if (false) {'};
    assert.deepEqual(sellerHeld({step: 'begin', methods: [], cut}), {code: 'seller_https_failed', requests: begin, signatures: 1});
  });
  await t.test('a later request needs the revision of the signed delegation', () => {
    assert.deepEqual(sellerHeld({step: 'identity'}), {code: 'seller_https_failed', requests: identity});
    assert.deepEqual(sellerHeld({step: 'identity', rev: 'changed'}), {code: 'approval_unreadable', requests: []});
    const cut = {from: 'if (returned !== rev) throw unreadable(answer);', to: ''};
    assert.notEqual(sellerHeld({step: 'identity', rev: 'changed', cut}).code, 'approval_unreadable');
  });
  await t.test("the client's own approval reader answers for one purchase of one account", () => {
    const missing = {current: false, code: 'approval_missing'}, {own, expected, ...answers} = sellerHeld({step: 'own-reader'});
    assert.deepEqual(own, expected);
    assert.deepEqual(answers, {sameBinding: true, otherAccount: missing, otherPurchase: missing});
  });
});

test('the installed client ships the testnet purchase admission, and its identity presentation signs the nonce of the seller challenge', async () => {
  const source = join(buyer, 'node_modules', candidates[1].name, 'src/dacs');
  const load = file => import(pathToFileURL(join(source, file)).href);
  assert.equal((await load('purchase-admission-state.mjs')).PURCHASE_ADMISSION, 'testnet-tp1');
  // The client before the delegation-first change took no nonce here and made its own.
  const {buildUnsignedIdentityBundle} = await load('listing.mjs');
  const address = '0x' + 'b'.repeat(64), presentedAt = '2026-01-01T00:00:00.000Z', sessionNonce = 'c'.repeat(64);
  assert.equal(buildUnsignedIdentityBundle({address, presentedAt, sessionNonce}).bundle.sessionNonce, sessionNonce);
  for (const refused of [undefined, 'c'.repeat(63), 'C'.repeat(64)]) {
    assert.throws(() => buildUnsignedIdentityBundle({address, presentedAt, sessionNonce: refused}), TypeError);
  }
});

test('the core archive matches its recorded digest and the installed copy, the candidate and installed archives carry the exports the buyer imports, and the installed history subpath loads', async t => {
  const archive = candidateArchive(CORE);
  assert.throws(() => candidateArchive({...CORE, integrity: previousCoreDigest}), assert.AssertionError);
  for (const record of candidates) {
    const packed = spawnSync('tar', ['-xOzf', candidateArchive(record), 'package/package.json'],
      {encoding: 'utf8', timeout: TAR_TIMEOUT_MS});
    assert.equal(packed.status, 0, packed.stderr);
    const copy = JSON.parse(readFileSync(join(buyer, 'node_modules', record.name, 'package.json'), 'utf8'));
    const original = JSON.parse(packed.stdout);
    assert.equal(original.name, record.name);
    assert.equal(original.version, record.version);
    assert.deepEqual(copy, original);
    if (record === CORE) assert.ok(copy.exports['./write-attempt-guard']);
    if (record === candidates[1]) assert.ok(copy.exports['./wallet/effect-history']);
  }
  const history = await import('@kynesyslabs/dacs-client/wallet/effect-history');
  for (const key of ['createEffectHistoryReader', 'classifyDispatchHistory', 'withCheckedOperationHistory', 'nativeWalletLaneKey']) {
    assert.equal(typeof history[key], 'function', key);
  }
  assert.equal('createEffectHistory' in history, false);
  assert.equal((await import('@kynesyslabs/dacs-client')).PAID_WRITE_FEE_CEILING_OS, '18000000000');

  const extracted = mkdtempSync(join(tmpdir(), 'buyer-core-')); t.after(() => rmSync(extracted, {recursive: true, force: true}));
  const tar = spawnSync('tar', ['-xzf', archive, '-C', extracted], {encoding: 'utf8', timeout: TAR_TIMEOUT_MS});
  assert.equal(tar.status, 0, tar.stderr);
  assert.deepEqual([...fileDigests(installed)], [...fileDigests(join(extracted, 'package'))]);

  const manifest = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'));
  const wire = manifest.exports?.['./wire']?.import;
  assert.equal(typeof wire, 'string');
  assert.ok(existsSync(join(installed, wire)), `${wire} is built`);
  const {TP1_APPROVED_IDENTITY_RECORD} = await import(pathToFileURL(join(installed, wire)).href);
  assert.ok(TP1_APPROVED_IDENTITY_RECORD && typeof TP1_APPROVED_IDENTITY_RECORD === 'object');
});
