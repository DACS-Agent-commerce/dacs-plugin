import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, globSync, mkdtempSync, readdirSync, readFileSync, rmSync} from 'node:fs';
import {registerHooks} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {gunzipSync} from 'node:zlib';
import manifest from '../../../package.json' with {type: 'json'};

const stdio = fileURLToPath(new URL('../../../', import.meta.url));

// Each case runs a Listing through the real server, its tools or its engine.
const serverTitles = [
  'registerDiscoveryTools registers two read-only tools whose arguments never name an origin, URL or wallet',
  'valid outer Listing rejects wrong inner key at identity step, with zero Start/Pay',
  'valid outer Listing rejects wrong bundle hash at identity step, with zero Start/Pay',
  'valid outer Listing rejects swapped presentation signature at identity step, with zero Start/Pay',
  'discovery and planning share price, pipeline and deadline support limits',
  'dot-only SDK Listing IDs are refused before reads and by the discovery tool schema',
  'a Directory simulation header cannot make a Listing purchasable; the local wallet mode decides',
  'composed Directory and chain server with an explicit simulated wallet makes the Listing purchasable and dacs_buy reaches Approval 1',
  'publisher-endorsed secondary signer with both per-claim proofs is verified through MCP without effects',
  'carried secondary signer with missing control proof is rejected at step 9',
  'carried secondary signer with wrong-key control proof is rejected at step 9',
  'secondary signer added without publisher endorsement is rejected at the identity step',
  'connected reader holds a binding with wrong publisher',
  'connected reader holds a binding with wrong Listing ID',
  'connected reader holds a binding with wrong Listing version',
  'connected reader holds a binding with wrong Listing hash',
  'connected reader holds a binding with wrong logical address',
  'connected reader holds a binding with wrong marker hash',
  'connected reader holds a marker with wrong Listing ID',
  'connected reader holds a marker with wrong Listing version',
  'connected reader holds a marker with wrong Listing hash',
  'connected reader holds a marker with wrong signer',
  'connected reader holds a marker with wrong signature',
  'connected reader rejects empty claims',
  'connected reader rejects presenter not carried',
  'pay-phase contradicting the DEM rail handler is rejected at step 8',
  'signed canonical Listing boundary 16385 bytes',
  'unsupported protocol major terminates at step 2 independently of listingVersion coordinates',
  'Standard connected vector: pay-phase-without-accepted-rails-rejected',
  'Standard connected vector: pay-phase-rail-not-in-accepted-set-rejected',
  'Standard connected vector: duplicate-canonical-accepted-ref-rejected',
  'Standard connected vector: pinned-version-not-indexed-rejected',
  'Standard connected vector: unused-accepted-rail-must-also-resolve',
  'Standard connected vector: mutated-unknown-field-breaks-signature',
  'Standard connected vector: removed-unknown-field-breaks-signature',
  'dacs_get_listing refuses a call without listingId, version or seller, or without both version and seller, with one closed code',
  'complete rail references are canonical duplicates even when object key order differs',
  'dacs_get_listing rejects qualified sellers and accepts safe integer versions',
  'rejects noncanonical Listing signatures: padding',
  'rejects noncanonical Listing signatures: leading whitespace',
  'rejects noncanonical Listing signatures: embedded whitespace',
  'rejects noncanonical Listing signatures: standard Base64 alphabet',
  'rejects noncanonical Listing signatures: residual bits',
  'Listing validity rejects notBefore in the future through both tools',
  'changing an unknown member name breaks the signature even when its value is normalized',
  'MCP buy rejects qualified sellers and accepts large safe Listing versions before declining Approval 1',
  'connected catalog observation boundary at 86400001 ms',
];
const supportTitle = 'the Listing support check names every failed requirement in a fixed order';
// Identity, revocation, rails and price come first.
const readerTitles = [
  'signature invalid: same signed scope, wrong signature or wrong signer',
  'revoked: catalog binding plus a seller-signed marker read from chain refuses the listing',
  'the revocation fixture names the version of its Listing, so a later version is refused as revoked too',
  'complete rail references with different parameters are distinct, including unused advertised rails',
  'fixed-DEM pricing gate: verified but not purchasable listings carry a reason code',
  'verified listing: chain bytes hash to the Directory contentHash, signature and coordinates check, fixed DEM is purchasable',
  'hash mismatch: Directory contentHash differs from the chain copy, or the chain copy was tampered',
  'stale or missing catalog observation cannot establish absence of revocation: directory_unavailable for purchase',
  'directory or chain failures fail closed with distinct codes and never guess',
  'coordinates: match signed publisher independently of storage deployer',
  'unsupported delivery (attested payload without a local verifier) is refused by the ordered reader',
  'projection caps seller text and drops unknown members',
  'public-directory verified profile shows in-code rail authority and explicitly holds funded purchase',
  'an active row carrying revocation evidence is refused before chain reads',
  'old informational presentedAt does not gate otherwise valid Listing acceptance',
  'packed SDK retains rail indeterminacy but gives step-9 seller-control rejection precedence',
  'signed canonical Listing boundary 16384 bytes',
  'Standard connected vector: unknown-inert-top-level-field-verifies',
  'DID scheme read matching preserves signed artifacts and method/key case',
  'Standard disclosed in-code vector resolves the supported DEM profile through the packed reader',
  'ambiguous active/revoked seller history holds dacs_get_listing before any chain read',
  'logical address has independent literal delimiter encoding',
  'numeric magnitude boundaries are enforced on anchored Listing extensions',
  'qualified presenter is refused without rewriting either signed reference',
  'orders supplementary object keys by UTF-16 units independently of code-point order',
  'connected catalog observation boundary at 86399999 ms',
  'connected catalog observation boundary at 86400000 ms',
  'Directory reputation, reachability and display hints cannot change Listing admission or signed terms',
  'a storage-program row from the Directory indexer verifies against the signed Listing',
  'a demos-storage-program Listing anchor is refused before reading',
  'a unknown Listing anchor is refused before reading',
  "a revoked row bound to another Listing's content hash, and a correctly bound one, both block with the marker verified",
  'a row carrying a contractProblem is refused with that code before any chain read',
  'duplicate Directory rows that include a contract-invalid row are refused with its code before any chain read, in both row orders',
  'duplicates: a fresh row with a matching future row (T0 + 1) is blocked in both orders with the refusal that row alone gets, and is never purchasable',
  'duplicates with a missing, malformed or stale (T0 − 86,400,001) observation beside a fresh row are blocked in both orders; at exactly T0 − 86,400,000, and with equivalent fresh duplicates, the Listing verifies (positive controls)',
  'duplicates with a negative catalog observation beside a fresh row stay indeterminate in both orders',
  "an active fresh row verifies with a supported purchase profile at 86,400,000 ms of age and is blocked at 86,400,001 ms (display only; transactable is the client eligibility reader's answer)",
  'invalid observation collections cannot borrow the selected observation',
  'the Directory client reports bounded causes for header and body timeouts, connection failures, HTTP errors, malformed and oversized replies without purchase effects',
  'a Directory error whose message is not a known code, or that carries upstream text, reaches the result only as directoryCause directory_cause_unknown',
  'a Listing shown while purchases are held is never purchasable and builds no purchase resources',
];

/** Imports a test file with a recorder in place of node:test and returns the titles it registers. */
async function registeredTitles(name) {
  const file = new URL(`./${name}?titles`, import.meta.url).href;
  const recorder = 'data:text/javascript,' + encodeURIComponent(
    `export const calls = [];\nexport function test(...args) { calls.push(args); }\nexport default test;\n// ${name}`);
  const hook = registerHooks({
    resolve: (specifier, context, nextResolve) => context.parentURL === file && specifier === 'node:test'
      ? {url: recorder, shortCircuit: true} : nextResolve(specifier, context),
  });
  try {
    await import(file);
  } finally {
    hook.deregister();
  }
  const {calls} = await import(recorder);
  for (const [title, run, ...rest] of calls) {
    // A case takes a title and a function: no options object that could skip it.
    assert.equal(typeof run, 'function', title);
    assert.equal(rest.length, 0, title);
  }
  return calls.map(([title]) => title);
}

// The cases about showing a Listing. They stand beside the 88 above and replace none.
const displayTitles = [
  'a held installed verifier gives false availability and purchasability, an admitted result with the activation substituted gives both true in keystore mode, and a Directory field turns neither on',
  'a missing or failed coordinate check, or a changed listing id, version, seller or content in the verified listing, refuses listing_mismatch before preparation or approval',
  'a second check that got no answer from the chain shows the Listing as not for sale with its own reason, and hides no other fault',
  'a second check that passes the Listing without an answer from the chain never shows it for sale',
  'a supported Listing is a raw purchase candidate with the simulated or the keystore wallet mode and with no other',
  'a purchase check that is not admitted keeps the Listing visible and not for sale',
];

test('every Listing case runs in the buyer test glob', async () => {
  const included = globSync(manifest.scripts['test:buyer'].split(' ').at(-1), {cwd: stdio});
  const listings = globSync('buyer/test/**/listing*.test.mjs', {cwd: stdio});
  // The test on the oldest Node has a run of its own.
  assert.deepEqual(listings.filter(path => !included.includes(path)), ['buyer/test/floor/listing-reader-floor.test.mjs']);
  for (const name of ['listing.test.mjs', 'listing-reader.test.mjs']) assert.ok(included.includes(join('buyer/test/buyer', name)), name);

  assert.deepEqual([serverTitles.length, readerTitles.length], [47, 42]);
  assert.equal(new Set([...serverTitles, ...readerTitles]).size, 89);
  assert.deepEqual(await registeredTitles('listing.test.mjs'), [...serverTitles, supportTitle, ...displayTitles]);
  assert.deepEqual(await registeredTitles('listing-reader.test.mjs'), readerTitles);
});

test('the fixture command names a file that holds the fixture builder', () => {
  const folder = new URL('./', import.meta.url);
  const notes = readFileSync(new URL('fixtures/indexed-row.md', folder), 'utf8');
  const [, name] = /^ *sed (?:.*\\\n)*.*"\$BUYER_TEST\/([^"]+)"$/m.exec(notes);
  const builder = readFileSync(new URL(name, folder), 'utf8');
  for (const line of [/^const SEED = /m, /^function row\(/m]) assert.match(builder, line, name);
});

const testModules = ['protocol-stand-in', 'listing-reader-hook'];
function checkIsolation(path, bytes) {
  for (const name of testModules) {
    assert.ok(!path.includes(name) && !bytes.includes(name), `${path} names ${name}`);
  }
}

test('buyer and stdio sources and build output never reference the Listing test modules', () => {
  for (const dir of ['buyer/src', 'src', 'dist']) {
    const root = join(stdio, dir);
    if (dir === 'dist' && !existsSync(root)) continue;
    for (const path of readdirSync(root, {recursive: true, withFileTypes: true})) {
      if (!path.isFile()) continue;
      const file = join(path.parentPath, path.name);
      checkIsolation(file, readFileSync(file));
    }
  }
});

test('the packed stdio archive never names the Listing test modules', t => {
  const dest = mkdtempSync(join(tmpdir(), 'listing-pack-'));
  t.after(() => rmSync(dest, {recursive: true, force: true}));
  const archive = execFileSync('npm', ['pack', '--silent', '--ignore-scripts', '--pack-destination', dest],
    {cwd: stdio, encoding: 'utf8'}).trim();
  // Tar headers contain the packed names, followed by the actual file bytes.
  checkIsolation(archive, gunzipSync(readFileSync(join(dest, archive))));
});
