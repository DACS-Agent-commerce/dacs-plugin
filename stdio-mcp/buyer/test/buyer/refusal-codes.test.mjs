import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { OperationError, SellerRefusedError, SellerUnavailableError } from '@kynesyslabs/dacs-client';
import { assertDailyLimit } from '../../src/daily-limit.mjs';
import { limitRefusal, outcomeOf, plainRefusal, toolRefusal } from '../../src/outcomes.mjs';
import { PAYMENT_FEES_ROSE_TEXT } from '../../src/page.mjs';
import { createPurchaseGates, walletBlockedText } from '../../src/purchase-gates.mjs';
import { assertPurchaseRuntime } from '../../src/purchase-store.mjs';
import { assertPurchaseRpcEndpoint } from '../../src/rpc-binding.mjs';
import { createPurchaseFactory } from '../../src/runtime.mjs';
import * as sellerOutput from '../../src/seller-output.mjs';
const { noteRefusal, OUTWARD_REFUSALS, toToolError, toToolResult } = sellerOutput;
import { createBuyerServer } from '../../src/server.mjs';
import { connectTools, expectResult } from '../helpers/tool-client.mjs';

const BUYER_SRC = fileURLToPath(new URL('../../src/', import.meta.url));
const STDIO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const STDIO_SRC = join(STDIO_ROOT, 'src');
const BUYER_DIST = fileURLToPath(new URL('../../dist/', import.meta.url));
const FIXTURE_PATH = fileURLToPath(new URL('./fixtures/refusal-codes.json', import.meta.url));
const DACS_CLIENT_ROOT = dirname(dirname(fileURLToPath(import.meta.resolve('@kynesyslabs/dacs-client'))));

const SELLER = 'did:demos:agent:' + 'a'.repeat(64);
const COORDS = { listingId: 'report', version: 1, seller: SELLER };
const PID = 'pur_' + 'a'.repeat(16);
const LINK = 'https://evil.invalid/approval/secret-token';
const ALL_TOOLS = [['dacs_buy', COORDS], ['dacs_purchase_status', { purchaseId: PID }], ['dacs_search', {}], ['dacs_get_listing', COORDS]];

function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function collectBuyerFiles() {
  const seen = new Set();
  const queue = readdirSync(BUYER_SRC).filter(f => f.endsWith('.mjs')).map(f => join(BUYER_SRC, f));
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file) || !existsSync(file)) continue;
    seen.add(file);
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/\b(?:from|import)\s*\(?\s*['"](\.\.?\/[^'"]+)['"]/g)) {
      const target = resolve(dirname(file), match[1]);
      if (target.startsWith(BUYER_DIST)) {
        const tsPath = join(STDIO_SRC, relative(BUYER_DIST, target).replace(/\.js$/, '.ts'));
        if (existsSync(tsPath)) queue.push(tsPath);
      } else if (target.startsWith(STDIO_SRC)) {
        const tsPath = target.replace(/\.js$/, '.ts');
        if (existsSync(tsPath)) queue.push(tsPath);
      } else if (target.startsWith(BUYER_SRC)) {
        queue.push(target);
      }
    }
  }
  return [...seen].sort();
}

function collectServerLoadedFiles() {
  const seen = new Set();
  const queue = [join(BUYER_SRC, 'server.mjs')];
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file) || !existsSync(file)) continue;
    seen.add(file);
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/\b(?:from|import)\s*\(?\s*['"](\.\.?\/[^'"]+)['"]/g)) {
      const target = resolve(dirname(file), match[1]);
      if (target.startsWith(BUYER_DIST)) {
        const tsPath = join(STDIO_SRC, relative(BUYER_DIST, target).replace(/\.js$/, '.ts'));
        if (existsSync(tsPath)) queue.push(tsPath);
      } else if (target.startsWith(STDIO_SRC)) {
        const tsPath = target.replace(/\.js$/, '.ts');
        if (existsSync(tsPath)) queue.push(tsPath);
      } else if (target.startsWith(BUYER_SRC)) {
        queue.push(target);
      }
    }
  }
  return [...seen].sort();
}

function collectSdkFiles(buyerFiles) {
  const pkg = JSON.parse(readFileSync(join(DACS_CLIENT_ROOT, 'package.json'), 'utf8'));
  const entries = new Set();
  for (const file of buyerFiles) {
    if (!file.startsWith(BUYER_SRC)) continue;
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/\b(?:from|import)\s*\(?\s*['"](@kynesyslabs\/dacs-client(?:\/[^'"]+)?)['"]/g)) {
      entries.add(match[1]);
    }
  }
  const seen = new Set();
  const queue = [...entries].map(spec => {
    const sub = spec === '@kynesyslabs/dacs-client' ? '.' : './' + spec.slice('@kynesyslabs/dacs-client/'.length);
    const exp = pkg.exports[sub];
    const rel = typeof exp === 'string' ? exp : (exp?.import ?? exp?.default);
    return resolve(DACS_CLIENT_ROOT, rel);
  });
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file) || !existsSync(file)) continue;
    seen.add(file);
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/\b(?:from|import)\s*\(?\s*['"](\.\.?\/[^'"]+)['"]/g)) {
      queue.push(resolve(dirname(file), match[1]));
    }
  }
  return [...seen].sort();
}

function scanBuyerLiterals(text) {
  const stripped = stripComments(text);
  const out = new Set();
  for (const m of stripped.matchAll(/['"`]([a-z][a-z0-9]*(?:_[a-z0-9]+)+)['"`]/g)) out.add(m[1]);
  for (const m of stripped.matchAll(/\bcode\s*[:=]\s*['"`]([a-z][a-z0-9_-]{1,63})['"`](?!\.repeat)/g)) out.add(m[1]);
  for (const m of stripped.matchAll(/\b(?:Error|OperationError|refuse|refusal|fail|demand|journalError|SellerRefusedError|NetworkBindingError)\s*\(\s*['"`]([a-z][a-z0-9_-]{1,63})['"`]/g)) out.add(m[1]);
  return out;
}

function scanSdkLiterals(text) {
  const stripped = stripComments(text);
  const out = new Set();
  for (const m of stripped.matchAll(/\bcode\s*[:=]\s*['"`]([a-z][a-z0-9_-]{1,63})['"`]/g)) out.add(m[1]);
  for (const m of stripped.matchAll(/\b(?:OperationError|SellerRefusedError|NetworkBindingError|Error|refuse|refusal|fail|notAdmittedError)\s*\(\s*['"`]([a-z][a-z0-9_-]{1,63})['"`]/g)) out.add(m[1]);
  return out;
}

function scanComputedSites(sources) {
  const found = [];
  for (const [rel, text] of sources) {
    if (rel === 'buyer/src/seller-output.mjs') continue;
    const stripped = stripComments(text);
    for (const m of stripped.matchAll(/(?:`([a-z][a-z0-9]*(?:_[a-z0-9]+)+[_:]\$\{[^`]+\})`|'([a-z][a-z0-9_]*_)'\s*\+\s*[a-zA-Z0-9_]+)/g)) {
      found.push({ file: rel, pattern: m[1] ?? m[0] });
    }
  }
  return found;
}

function scanMessageOnlyThrows(serverSources, outwardSet) {
  const found = [];
  for (const [rel, text] of serverSources) {
    if (rel === 'buyer/src/seller-output.mjs') continue;
    const stripped = stripComments(text);
    for (const line of stripped.split('\n')) {
      for (const m of line.matchAll(/\bthrow\s+(?:new\s+)?(?:Error|TypeError|fail)\s*\(\s*(['"`])([a-z][a-z0-9_]+)\1/g)) {
        if (outwardSet.has(m[2]) && !/Object\.assign|\.code\s*=/.test(line)) found.push({ file: rel, code: m[2] });
      }
      if (/\bthrow\s+(?:new\s+)?Error\s*\(\s*ADMISSION_REFUSED\b/.test(line) && !/Object\.assign|\.code\s*=/.test(line)) {
        found.push({ file: rel, code: 'testnet_admission_refused' });
      }
      if (/\bError\s*\(\s*ADMISSION_REFUSED\b/.test(line) && rel === 'buyer/src/admission.mjs') {
        found.push({ file: rel, code: 'testnet_admission_refused' });
      }
    }
  }
  return found;
}

function countEmittingSites(text, code) {
  const stripped = stripComments(text);
  let count = 0;
  for (const line of stripped.split('\n')) {
    if (!line.includes(`'${code}'`) && !line.includes(`"${code}"`)) continue;
    if (/\b(?:throw|refuse|refusal|demand|fail|OperationError|SpendCapError|journalError)\b/.test(line)) count++;
  }
  return count;
}

const sourceAnchors = [
  ['buyer/src/purchase-gates.mjs', 'purchase_wallet_blocked'],
  ['src/spend.ts', 'purchase_budget_cap_exceeded'],
  [relative(STDIO_ROOT, join(DACS_CLIENT_ROOT, 'src/dacs/protocol-purchases.mjs')), 'seller_delegation_invalid'],
  ['buyer/src/rpc-binding.mjs', 'purchase_https_required'],
  ['buyer/src/rpc-binding.mjs', 'rpc_endpoint_mismatch'],
  ['buyer/src/daily-limit.mjs', 'purchase_limit_invalid'],
  ['buyer/src/daily-limit.mjs', 'purchase_budget_cap_exceeded'],
  ['buyer/src/runtime.mjs', 'purchase_configuration_refused'],
  ['buyer/src/purchase-store.mjs', 'runtime_unsupported'],
];

function checkInventory({ buyerSources, sdkSources, serverSources, fixture, outward }) {
  const outwardSet = new Set(Object.keys(outward));
  const hiddenSet = new Set(fixture.hidden.flatMap(g => g.codes));
  const notCodesSet = new Set(fixture.notCodes);
  const resultsSet = new Set(fixture.results.flatMap(g => g.codes));
  const laterMap = new Map(fixture.later.map(e => [e.code, e]));

  // No code in two parts.
  const parts = [['OUTWARD_REFUSALS', outwardSet], ['hidden', hiddenSet], ['notCodes', notCodesSet], ['results', resultsSet]];
  for (let i = 0; i < parts.length; i++) {
    for (let j = i + 1; j < parts.length; j++) {
      for (const code of parts[i][1]) {
        if (parts[j][1].has(code)) throw new Error(`code ${code} is in both ${parts[i][0]} and ${parts[j][0]}`);
      }
    }
  }

  // Collect literals from buyer + SDK.
  const collected = new Set();
  const producerCodes = new Set(), bySource = new Map();
  for (const [rel, text] of buyerSources) {
    const lits = scanBuyerLiterals(text);
    bySource.set(rel, lits);
    for (const lit of lits) collected.add(lit);
    // Exclude outward table, formatter and comparison-only uses as producer evidence.
    if (rel !== 'buyer/src/seller-output.mjs' && rel !== 'buyer/src/seller-data.mjs' && rel !== 'buyer/src/outcomes.mjs') {
      for (const lit of lits) producerCodes.add(lit);
    }
  }
  for (const [rel, text] of sdkSources) {
    const lits = scanSdkLiterals(text);
    bySource.set(rel, lits);
    for (const lit of lits) {
      collected.add(lit);
      producerCodes.add(lit);
    }
  }

  for (const [file, code] of sourceAnchors) {
    if (!bySource.get(file)?.has(code)) throw new Error(`missing ${code} in ${file}`);
  }

  // Empty scan guard.
  for (const anchor of ['purchase_wallet_blocked', 'purchase_budget_cap_exceeded', 'seller_delegation_invalid']) {
    if (!collected.has(anchor)) throw new Error(`empty scan: missing anchor ${anchor}`);
  }

  // Every collected literal must be classified in exactly one part.
  const unclassified = [...collected].filter(lit => !parts.some(([, set]) => set.has(lit)));
  if (unclassified.length) throw new Error(`unclassified literals ${unclassified.sort().join(' ')}`);

  // Every hidden, notCodes and results entry must still appear in source.
  for (const [name, set] of [['hidden', hiddenSet], ['notCodes', notCodesSet], ['results', resultsSet]]) {
    const stale = [...set].filter(code => !collected.has(code));
    if (stale.length) throw new Error(`stale ${name} entries ${stale.join(' ')}`);
  }

  // A code that a module makes of another error's code: check the choice and its source together.
  for (const { code, file, from } of fixture.mapped) {
    if (!outwardSet.has(code)) throw new Error(`mapped entry not in OUTWARD_REFUSALS: ${code}`);
    const text = stripComments(new Map(buyerSources).get(file) ?? '');
    const choice = ['purchase_limit_missing', 'purchase_limit_damaged'].includes(code)
      ? text.includes(`if (code !== '${from}') return code;`) && text.includes("return limitCode === 'purchase_limit_missing' || limitCode === 'purchase_limit_damaged' ? limitCode : code;")
      : text.includes(`'${from}'`) && (text.includes(`? '${code}'`) || text.includes(`: '${code}'`));
    if (!choice) throw new Error(`stale mapped entry ${code}`);
    producerCodes.add(code);
  }

  // Every outward code has a producer occurrence or is in later; no later entry may have a producer.
  for (const code of outwardSet) {
    const hasProducer = producerCodes.has(code);
    if (hasProducer && laterMap.has(code)) throw new Error(`stale later entry ${code}`);
    if (!hasProducer && !laterMap.has(code)) throw new Error(`outward code without producer ${code}`);
  }
  for (const entry of fixture.later) {
    if (!outwardSet.has(entry.code)) throw new Error(`later entry not in OUTWARD_REFUSALS: ${entry.code}`);
    if (/\bP\d+[a-z0-9]*\b/i.test(JSON.stringify(entry))) throw new Error(`later entry contains card id: ${entry.code}`);
    if (!entry.file || !entry.test) throw new Error(`later entry missing file or test: ${entry.code}`);
  }

  for (const [file, code] of sourceAnchors) {
    const group = code === 'purchase_configuration_refused' ? hiddenSet : outwardSet;
    if (!group.has(code) || laterMap.has(code)) throw new Error(`unexpected classification of ${code} in ${file}`);
  }

  // Computed sites check.
  const computedFound = scanComputedSites(buyerSources);
  const declaredComputed = new Set(fixture.computed.map(e => `${e.file}::${e.pattern}`));
  for (const site of computedFound) {
    if (!declaredComputed.has(`${site.file}::${site.pattern}`)) {
      throw new Error(`unclassified computed code in ${site.file}: ${site.pattern}`);
    }
  }

  // Independent producer site counts.
  const byFile = new Map(buyerSources);
  const guardPayeeCount = countEmittingSites(byFile.get('buyer/src/approval-guard.mjs') ?? '', 'purchase_payee_not_allowed');
  if (guardPayeeCount !== 1) throw new Error(`expected 1 purchase_payee_not_allowed site in buyer/src/approval-guard.mjs, got ${guardPayeeCount}`);
  const gatesPayeeCount = countEmittingSites(byFile.get('buyer/src/purchase-gates.mjs') ?? '', 'purchase_payee_not_allowed');
  if (gatesPayeeCount !== 1) throw new Error(`expected 1 purchase_payee_not_allowed site in buyer/src/purchase-gates.mjs, got ${gatesPayeeCount}`);
  const runtimePayeeCount = countEmittingSites(byFile.get('buyer/src/runtime.mjs') ?? '', 'purchase_payee_not_allowed');
  if (runtimePayeeCount !== 1) throw new Error(`expected 1 purchase_payee_not_allowed site in buyer/src/runtime.mjs, got ${runtimePayeeCount}`);
  // The code of a held purchase leaves by its constant: once in an outcome and once in a refusal.
  const heldCount = stripComments(byFile.get('buyer/src/outcomes.mjs') ?? '').split('code: HELD_UNMATCHED').length - 1;
  if (heldCount !== 2) throw new Error(`expected 2 purchase_held_unmatched sites in buyer/src/outcomes.mjs, got ${heldCount}`);
  const keystoreAddrCount = countEmittingSites(byFile.get('buyer/src/keystore-address.mjs') ?? '', 'keystore_address_unavailable');
  if (keystoreAddrCount !== 1) throw new Error(`expected 1 keystore_address_unavailable site in buyer/src/keystore-address.mjs, got ${keystoreAddrCount}`);

  // Step 4: message-only throws of outward codes in modules loaded by server.mjs.
  const msgOnlyFound = scanMessageOnlyThrows(serverSources, outwardSet);
  const msgOnlyKey = ({ file, code }) => `${file}::${code}`;
  const declaredMsgOnly = new Set(fixture.messageOnly.map(msgOnlyKey));
  const seenMsgOnly = new Set(msgOnlyFound.map(msgOnlyKey));
  for (const site of msgOnlyFound) {
    if (!declaredMsgOnly.has(msgOnlyKey(site))) throw new Error(`message-only outward throw without .code in ${site.file}: ${site.code}`);
  }
  for (const entry of fixture.messageOnly) {
    if (!seenMsgOnly.has(msgOnlyKey(entry))) throw new Error(`stale messageOnly entry in ${entry.file}: ${entry.code}`);
  }
}

test('every refusal code the engine can return is shown to the buyer or hidden on purpose', () => {
  const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8'));
  const buyerFiles = collectBuyerFiles();
  const sdkFiles = collectSdkFiles(buyerFiles);
  const serverFiles = collectServerLoadedFiles();
  const readPairs = files => files.map(f => [relative(STDIO_ROOT, f), readFileSync(f, 'utf8')]);
  const buyerSources = readPairs(buyerFiles);
  const sdkSources = readPairs(sdkFiles);
  const serverSources = readPairs(serverFiles);

  // Real source passes.
  checkInventory({ buyerSources, sdkSources, serverSources, fixture, outward: OUTWARD_REFUSALS });

  // Check each source on its own even when the same literal also appears in another module.
  for (const [file, code] of sourceAnchors) {
    const remove = entries => entries.map(([path, text]) => [path, path === file ? text.replaceAll(code, '') : text]);
    assert.throws(() => checkInventory({ buyerSources: remove(buyerSources), sdkSources: remove(sdkSources), serverSources, fixture, outward: OUTWARD_REFUSALS }),
      error => error.message.includes(file) && error.message.includes(code), file);
  }

  // Control 1: planted new literal code fails and names the code.
  const withPlanted = buyerSources.map(([rel, text]) => rel === 'buyer/src/server.mjs' ? [rel, text + "\nconst planted = 'planted_new_refusal_code';\n"] : [rel, text]);
  assert.throws(() => checkInventory({ buyerSources: withPlanted, sdkSources, serverSources, fixture, outward: OUTWARD_REFUSALS }), /planted_new_refusal_code/);

  // Control 2: removed list entry fails and names the code.
  const withoutOne = { ...OUTWARD_REFUSALS };
  delete withoutOne.purchase_limit_invalid;
  assert.throws(() => checkInventory({ buyerSources, sdkSources, serverSources, fixture, outward: withoutOne }), /purchase_limit_invalid/);

  // Control 3: planted computed code fails and names the file.
  const withComputed = buyerSources.map(([rel, text]) => rel === 'buyer/src/server.mjs' ? [rel, text + '\nconst dyn = `planted_dyn_${name}`;\n'] : [rel, text]);
  assert.throws(() => checkInventory({ buyerSources: withComputed, sdkSources, serverSources, fixture, outward: OUTWARD_REFUSALS }), /buyer\/src\/server\.mjs/);

  // Control 4: code in two parts fails and names the code.
  const dupFixture = structuredClone(fixture);
  dupFixture.notCodes.push('purchase_limit_invalid');
  assert.throws(() => checkInventory({ buyerSources, sdkSources, serverSources, fixture: dupFixture, outward: OUTWARD_REFUSALS }), /purchase_limit_invalid/);

  // Control 5: outward throw without .code not in messageOnly fails and names file & code.
  const withBareThrow = serverSources.map(([rel, text]) => rel === 'buyer/src/page.mjs' ? [rel, text + "\nthrow Error('purchase_charge_cap');\n"] : [rel, text]);
  assert.throws(() => checkInventory({ buyerSources, sdkSources, serverSources: withBareThrow, fixture, outward: OUTWARD_REFUSALS }), /buyer\/src\/page\.mjs.*purchase_charge_cap/);

  // Control 6: messageOnly entry whose throw is gone fails and names file & code.
  const withStaleMsg = structuredClone(fixture);
  withStaleMsg.messageOnly.push({ file: 'buyer/src/page.mjs', code: 'approval_expiry_invalid', reason: 'removed throw' });
  assert.throws(() => checkInventory({ buyerSources, sdkSources, serverSources, fixture: withStaleMsg, outward: OUTWARD_REFUSALS }), /buyer\/src\/page\.mjs.*approval_expiry_invalid/);

  // Independent site count control: removing approval-guard.mjs site fails even though purchase-gates.mjs and OUTWARD_REFUSALS remain.
  const withoutGuardPayee = buyerSources.map(([rel, text]) => rel === 'buyer/src/approval-guard.mjs' ? [rel, text.replace(/.*purchase_payee_not_allowed.*\n?/, '')] : [rel, text]);
  assert.throws(() => checkInventory({ buyerSources: withoutGuardPayee, sdkSources, serverSources, fixture, outward: OUTWARD_REFUSALS }), /approval-guard\.mjs/);

  // Each other counted site, taken out alone, fails and names its file, while the other sites and the list keep the code.
  for (const [file, site, count] of [['purchase-gates.mjs', "refuse('purchase_payee_not_allowed')", 1], ['runtime.mjs', "refusal('purchase_payee_not_allowed')", 1],
    ['keystore-address.mjs', "'keystore_address_unavailable'", 1], ['outcomes.mjs', 'code: HELD_UNMATCHED', 2]]) {
    const rel = `buyer/src/${file}`, lines = new Map(buyerSources).get(rel).split('\n'), at = lines.flatMap((line, i) => line.includes(site) ? [i] : []);
    assert.equal(at.length, count, file);
    for (const each of at) {
      const withoutSite = buyerSources.map(([name, text]) => [name, name === rel ? lines.filter((_, i) => i !== each).join('\n') : text]);
      assert.throws(() => checkInventory({ buyerSources: withoutSite, sdkSources, serverSources, fixture, outward: OUTWARD_REFUSALS }), new RegExp(`expected ${count} \\w+ sites? in ${rel}, got ${count - 1}`));
    }
  }

  // Each code of the page and the wallet is listed: without its entry the scan names it.
  const without = code => Object.fromEntries(Object.entries(OUTWARD_REFUSALS).filter(([each]) => each !== code));
  for (const code of ['approval_not_given', 'purchase_limit_missing', 'purchase_limit_damaged', 'purchase_budget_cap_exceeded', 'purchase_budget_reconciliation_required', 'purchase_budget_clock_behind_retry_later',
    'purchase_reservation_invalid', 'purchase_store_unavailable', 'purchase_ledger_outdated']) {
    assert.throws(() => checkInventory({ buyerSources, sdkSources, serverSources, fixture: { ...fixture, mapped: fixture.mapped.filter(entry => entry.code !== code) }, outward: without(code) }), new RegExp(`unclassified literals .*\\b${code}\\b`));
  }
  assert.throws(() => checkInventory({ buyerSources, sdkSources, serverSources, fixture, outward: without('purchase_held_unmatched') }), /purchase_held_unmatched/);
  for (const code of ['purchase_limit_missing', 'purchase_limit_damaged']) {
    const changed = buyerSources.map(([rel, text]) => rel === 'buyer/src/outcomes.mjs' ? [rel, text.replace(`limitCode === '${code}'`, 'false')] : [rel, text]);
    assert.throws(() => checkInventory({ buyerSources: changed, sdkSources, serverSources, fixture, outward: OUTWARD_REFUSALS }), /stale mapped entry purchase_limit_missing/);
  }
  // A mapped code whose choice is gone fails.
  const withoutChoice = buyerSources.map(([rel, text]) => rel === 'buyer/src/outcomes.mjs' ? [rel, text.replace("? 'purchase_ledger_outdated'", '? code')] : [rel, text]);
  assert.throws(() => checkInventory({ buyerSources: withoutChoice, sdkSources, serverSources, fixture, outward: OUTWARD_REFUSALS }), /stale mapped entry purchase_ledger_outdated/);

  // Stale later entry for purchase_payee_not_allowed fails.
  const withStaleLater = structuredClone(fixture);
  withStaleLater.later.push({ code: 'purchase_payee_not_allowed', file: 'buyer/src/approval-guard.mjs', test: 'payee test' });
  assert.throws(() => checkInventory({ buyerSources, sdkSources, serverSources, fixture: withStaleLater, outward: OUTWARD_REFUSALS }), /stale later entry purchase_payee_not_allowed/);
});

test('each error that a purchase tool meets leaves one line on stderr with its code and step, and nothing of a seller, a key or a path', async t => {
  let thrown;
  const fail = () => { throw thrown; }, KEY = 'a'.repeat(64), PATH = '/home/user/.keys/wallet.json', lines = [], out = [];
  const deps = { directoryClient: { search: fail }, getListing: fail, projectListing: async r => r }, call = await connectTools(t, createBuyerServer({ ...deps, buyer: { buy: fail, resume: fail, status: fail } }));
  const broken = await connectTools(t, createBuyerServer({ ...deps, buyer: {} })), working = await connectTools(t, createBuyerServer({ ...deps, buyer: { buy: async () => ({}), resume: async () => ({}), status: async () => ({}) } }));
  const RECORD = 'purchase_budget_reconciliation_required', made = (code, more) => Object.assign(Error(`${KEY} ${PATH} ${LINK}`, { cause: Error(PATH) }), { code, path: PATH, ...more });
  let reads = 0;
  const cases = [
    [made(RECORD, { step: 'older-ledger' }), RECORD, 'older-ledger'],
    [made(RECORD, { step: 'spend-ledger' }), RECORD, 'spend-ledger'],
    [new OperationError('purchase_in_progress', LINK), 'purchase_in_progress'],
    [new OperationError('purchase_composition_closed', LINK), 'purchase_composition_closed'],
    [Object.assign(new OperationError('network_identity_mismatch', LINK, { status: 'agreement_pending' })), 'network_identity_mismatch'],
    [made('purchase_in_progress', { step: PATH }), 'purchase_in_progress'],
    [made('purchase_in_progress', { step: 'a_seller_word' }), 'purchase_in_progress'],
    [made('purchase_in_progress', { get step() { return reads++ ? PATH : 'older-ledger'; } }), 'purchase_in_progress', 'older-ledger'],
    // A seller's own answer in each of its forms: its code is the seller's word, also when the list has it.
    [new SellerRefusedError('approval_declined', LINK, 409), null],
    [new SellerUnavailableError(LINK, 'status-5xx', { answerClass: 'held', code: 'pay_me_at_once' }), null],
    [new OperationError('pay_me_at_once', LINK, { status: 409 }), null],
    // What is no short word is not printed: a key, an address, a path, two lines, over 64 chars, no text at all.
    ...[KEY, `k_${KEY.slice(2)}`, `key_${'0a'.repeat(16)}`, SELLER, 'stor-' + 'a'.repeat(40), PATH, 'one_code\ntwo_code', 'word_'.repeat(15) + 'end', 'ENOENT', 7, undefined].map(code => [made(code), null]),
    [{ get code() { throw Error(PATH); } }, null], [null, null], [KEY, null],
  ];
  t.mock.method(process.stderr, 'write', text => lines.push(String(text)) > 0);
  t.mock.method(process.stdout, 'write', text => out.push(String(text)) > 0);
  for (const [error, code, step = 'call'] of cases) for (const [tool, args] of [['dacs_buy', COORDS], ['dacs_purchase_status', { purchaseId: PID }]]) {
    thrown = error;
    lines.length = reads = 0;
    assert.equal((await call(tool, args)).isError, true);
    assert.deepEqual(lines, [`dacs-buyer ${tool}: ${code ?? 'unrecognized'} at ${step}\n`]);
  }
  lines.length = 0;
  expectResult(await broken('dacs_buy', COORDS), { code: 'buyer_operation_refused' }, true);
  assert.deepEqual(lines.splice(0), ['dacs-buyer dacs_buy: buyer_operation_refused at load\n']);
  // An outward code thrown at load is still noted on stderr with step 'load'.
  toToolError('dacs_buy', Object.assign(Error('x'), { code: 'runtime_unsupported' }), 'load');
  assert.deepEqual(lines.splice(0), ['dacs-buyer dacs_buy: runtime_unsupported at load\n']);
  assert.equal((await working('dacs_buy', COORDS)).isError, false);
  assert.deepEqual([lines, out], [[], []]);
  // Every internal code that is written as words is printed as it is.
  const { hidden, results } = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8'));
  const words = [...hidden, ...results.filter(({ route }) => route.startsWith('Pay outcome') || route.startsWith('Local purchase outcome'))].flatMap(({ codes }) => codes).filter(code => !code.includes('-'));
  for (const code of [...words, ...Object.keys(OUTWARD_REFUSALS)]) noteRefusal('dacs_buy', { code });
  assert.deepEqual(lines, [...words, ...Object.keys(OUTWARD_REFUSALS)].map(code => `dacs-buyer dacs_buy: ${code}\n`));
  // A line that cannot be written changes no answer.
  process.stderr.write.mock.mockImplementation(() => { throw Error('EPIPE'); });
  thrown = made(RECORD, { step: 'older-ledger' });
  expectResult(await call('dacs_buy', COORDS), { code: 'purchase_ledger_outdated', message: OUTWARD_REFUSALS.purchase_ledger_outdated }, true);
  // Only the code and the step together make that answer.
  process.stderr.write.mock.mockImplementation(() => true);
  thrown = made(RECORD);
  expectResult(await call('dacs_buy', COORDS), { code: RECORD }, true);
});

test('an allowed refusal shows its code and fixed text through the real tools, and nothing from the error', async t => {
  let thrown;
  const fail = () => { throw thrown; };
  const server = createBuyerServer({
    buyer: { buy: fail, resume: fail, status: fail },
    directoryClient: { search: fail },
    getListing: fail,
    projectListing: async r => r,
  });
  const call = await connectTools(t, server);

  // Every entry of OUTWARD_REFUSALS through each of the four registered tools:
  // without the explicit local proof mark, only STEP_SAFE codes carry their fixed sentence;
  // whole-call sentences leave ONLY when our own code explicitly marks the error.
  // Raw purchase_ledger_outdated is rejected unless raised as purchase_budget_reconciliation_required + step: 'older-ledger'.
  const LOCAL_CLAIMS = new Set(['purchase_files_older', 'purchase_claim_mark_failed']);
  const STEP_SAFE_CODES = new Set(['approval_terminal_unavailable', 'journal_locked', 'keystore_address_unavailable', 'keystore_hard_linked', 'keystore_passphrase_unavailable', 'open_paid_order', 'open_paid_order_unknown', 'purchase_held_unmatched', 'purchase_ledger_outdated', 'purchase_payee_not_allowed', 'purchase_settings_missing', 'purchase_store_busy', 'purchase_wallet_blocked']);
  for (const [code, text] of Object.entries(OUTWARD_REFUSALS)) {
    const isRawOutdated = code === 'purchase_ledger_outdated';
    const expectedUnmarked = isRawOutdated ? { code: 'buyer_operation_refused' }
      : text !== null && (STEP_SAFE_CODES.has(code) || LOCAL_CLAIMS.has(code)) ? { code, message: text } : { code };
    for (const err of [
      Object.assign(new OperationError(code, 'hostile ' + LINK, { detail: LINK, approvalUrl: LINK }), { text: LINK, cause: Error(LINK) }),
      Object.assign(Error('hostile ' + LINK, { cause: Error(LINK) }), { code, text: LINK, detail: LINK, approvalUrl: LINK }),
    ]) {
      thrown = err;
      for (const [tool, args] of ALL_TOOLS) {
        const res = await call(tool, args);
        expectResult(res, expectedUnmarked, true);
        assert.ok(!res.content[0].text.includes(LINK), `${tool} ${code} leaked hostile text`);
        assert.equal('text' in res.structuredContent, false);
        if (!STEP_SAFE_CODES.has(code)) {
          assert.doesNotMatch(res.content[0].text, /Nothing was signed|You were not asked/);
        }
      }
    }
    // Control: with explicit local proof, each fixed whole-call sentence still leaves through the real tools.
    if (text !== null && !STEP_SAFE_CODES.has(code)) {
      assert.equal(typeof sellerOutput.markRefusalProof, 'function');
      for (const err of [
        sellerOutput.markRefusalProof(new OperationError(code, 'hostile ' + LINK), 'before-approval'),
        sellerOutput.markRefusalProof(Object.assign(Error('hostile ' + LINK), { code }), 'before-approval'),
      ]) {
        thrown = err;
        for (const [tool, args] of ALL_TOOLS) {
          expectResult(await call(tool, args), { code, message: text }, true);
        }
      }
    }
  }

  // Dedicated checks through registered tools for the buyer-actionable refusals: unmarked leaves without whole-call sentence, marked control carries it.
  for (const code of ['runtime_unsupported', 'rpc_endpoint_mismatch', 'purchase_https_required', 'purchase_limit_invalid', 'purchase_budget_cap_exceeded']) {
    thrown = Object.assign(Error('private ' + LINK), { code });
    expectResult(await call('dacs_buy', COORDS), { code }, true);
    thrown = sellerOutput.markRefusalProof(Object.assign(Error('private ' + LINK), { code }), 'before-approval');
    const res = await call('dacs_buy', COORDS);
    expectResult(res, { code, message: OUTWARD_REFUSALS[code] }, true);
    if (code === 'runtime_unsupported') assert.ok(res.structuredContent.message.includes(process.version));
  }

  // plainRefusal reads OUTWARD_REFUSALS directly (no second table).
  for (const [code, text] of Object.entries(OUTWARD_REFUSALS)) assert.equal(plainRefusal(code), text);
  assert.equal(toolRefusal(Object.assign(Error('private'), { code: 'purchase_budget_cap_exceeded' })).code, 'purchase_budget_cap_exceeded');

  // purchase_wallet_blocked: all 4 stage/paying combinations through createPurchaseTools AND through dacs_search catch.
  for (const stage of ['anchor', 'payment']) {
    for (const paying of [false, true]) {
      const expected = { code: 'purchase_wallet_blocked', message: walletBlockedText(PID, stage, paying), blockingPurchaseId: PID };
      thrown = new OperationError('purchase_wallet_blocked', 'hostile ' + LINK, { blockingPurchaseId: PID, stage, paying, extra: LINK });
      for (const [tool, args] of [['dacs_buy', COORDS], ['dacs_purchase_status', { purchaseId: PID }], ['dacs_search', {}]]) {
        const res = await call(tool, args);
        expectResult(res, expected, true);
        assert.equal('stage' in res.structuredContent, false);
        assert.equal('paying' in res.structuredContent, false);
        assert.equal('text' in res.structuredContent, false);
      }
    }
  }
  // Malformed ID or malformed thrown details give ID-free fallback text and no ID.
  const fallbackBlocked = { code: 'purchase_wallet_blocked', message: OUTWARD_REFUSALS.purchase_wallet_blocked };
  for (const details of [
    { blockingPurchaseId: 'bad-id', stage: 'payment', paying: false },
    { blockingPurchaseId: PID, stage: 'unknown', paying: false },
    { blockingPurchaseId: PID, stage: 'payment', paying: 'false' },
    null,
    undefined,
  ]) {
    thrown = Object.assign(Error('hostile ' + LINK), { code: 'purchase_wallet_blocked', details });
    for (const [tool, args] of [['dacs_buy', COORDS], ['dacs_search', {}]]) {
      expectResult(await call(tool, args), fallbackBlocked, true);
    }
  }
  // Direct two-argument toToolError never supplies a blocking ID.
  const directErr = toToolError('dacs_buy', new OperationError('purchase_wallet_blocked', 'x', { blockingPurchaseId: PID, stage: 'payment', paying: false }));
  assert.deepEqual(directErr.structuredContent, fallbackBlocked);

  // Force purchase_wallet_blocked directly into register's catch (bypassing createPurchaseTools),
  // across all four stage/paying combinations, plus getter-based details and bad-shape buyer.
  for (const stage of ['anchor', 'payment']) {
    for (const paying of [false, true]) {
      thrown = Object.assign(Error('hostile ' + LINK), { code: 'purchase_wallet_blocked', details: { blockingPurchaseId: PID, stage, paying } });
      expectResult(await call('dacs_get_listing', COORDS), { code: 'purchase_wallet_blocked', message: walletBlockedText(PID, stage, paying), blockingPurchaseId: PID }, true);
    }
  }
  const getterDetails = {};
  Object.defineProperty(getterDetails, 'blockingPurchaseId', { enumerable: true, get() { return PID; } });
  thrown = Object.assign(Error('hostile ' + LINK), { code: 'purchase_wallet_blocked', details: { ...getterDetails, stage: 'payment', paying: false } });
  Object.defineProperty(thrown.details, 'blockingPurchaseId', { enumerable: true, get() { return PID; } });
  expectResult(await call('dacs_get_listing', COORDS), fallbackBlocked, true);
  // Broken buyer that throws before createPurchaseTools answers buyer_operation_refused via register's catch.
  const brokenCall = await connectTools(t, createBuyerServer({ buyer: {}, directoryClient: { search: fail }, getListing: fail, projectListing: async r => r }));
  expectResult(await brokenCall('dacs_buy', COORDS), { code: 'buyer_operation_refused' }, true);
  // Also test purchase_charge_cap with PAYMENT_FEES_ROSE_TEXT and hostile 1-char edit via toToolResult.
  const ownCap = ({ code }) => code === 'purchase_charge_cap' ? [PAYMENT_FEES_ROSE_TEXT] : [];
  assert.deepEqual(toToolResult('dacs_buy', { code: 'purchase_charge_cap', message: PAYMENT_FEES_ROSE_TEXT }, { isError: true, ownTexts: ownCap }).structuredContent,
    { code: 'purchase_charge_cap', message: PAYMENT_FEES_ROSE_TEXT });
  assert.deepEqual(toToolResult('dacs_buy', { code: 'purchase_charge_cap', message: PAYMENT_FEES_ROSE_TEXT + '!' }, { isError: true, ownTexts: ownCap }).structuredContent,
    { code: 'purchase_charge_cap' });

  // buy_input_invalid: valid fields pass, malformed fields drop fields.
  const validFields = [{ field: 'listingId', problem: 'missing' }, { field: 'version', problem: 'wrong' }, { field: 'seller', problem: 'wrong' }, { field: 'new_purchase', problem: 'wrong' }, { field: null, problem: 'extra' }];
  thrown = new OperationError('buy_input_invalid', 'hostile ' + LINK, { fields: validFields });
  const validInputRes = await call('dacs_buy', COORDS);
  assert.equal(validInputRes.isError, true);
  assert.deepEqual(validInputRes.structuredContent.fields, validFields);
  assert.ok(validInputRes.structuredContent.message.includes('listingId'));
  for (const badFields of [
    [...validFields, { field: null, problem: 'extra' }],
    [{ field: 'foreign', problem: 'wrong' }],
    [{ field: 'version', problem: 'foreign' }],
    [{ field: 'version', problem: 'wrong' }, { field: 'version', problem: 'missing' }],
    [{ field: 'seller', problem: 'missing' }, { field: 'listingId', problem: 'missing' }],
    [{ field: 'version', problem: 'wrong', extra: 1 }],
  ]) {
    const out = toToolResult('dacs_buy', { code: 'buy_input_invalid', fields: badFields, approvalUrl: LINK }, { isError: true });
    assert.deepEqual(out.structuredContent, { code: 'buy_input_invalid' });
  }

  // testnet_admission_refused with .code passes without message; message-only with .code='identity_mismatch' is hidden.
  thrown = Object.assign(Error('hostile ' + LINK), { code: 'testnet_admission_refused' });
  expectResult(await call('dacs_buy', COORDS), { code: 'testnet_admission_refused' }, true);
  thrown = Object.assign(Error('testnet_admission_refused'), { code: 'identity_mismatch' });
  expectResult(await call('dacs_buy', COORDS), { code: 'buyer_operation_refused' }, true);

  // Hidden code, unknown code, and hostile codes -> buyer_operation_refused + exactly 1 stderr line per call, zero stdout.
  const stderrLines = [];
  const stdoutWrites = [];
  const errMock = t.mock.method(process.stderr, 'write', chunk => { stderrLines.push(String(chunk)); return true; });
  const outMock = t.mock.method(process.stdout, 'write', chunk => { stdoutWrites.push(String(chunk)); return true; });
  const throwingCode = {};
  Object.defineProperty(throwingCode, 'code', { get() { throw Error('secret getter'); } });
  const hostileErrors = [
    [new OperationError('purchase_composition_invalid', 'secret ' + LINK), 'purchase_composition_invalid'],
    [new OperationError('completely_unknown_code', 'secret ' + LINK), 'completely_unknown_code'],
    [Object.assign(Error('secret'), { code: 'bad\ninjection' }), 'unrecognized'],
    [Object.assign(Error('secret'), { code: 'a'.repeat(10_000) }), 'unrecognized'],
    [throwingCode, 'unrecognized'],
  ];
  for (const [err, expectedLogged] of hostileErrors) {
    stderrLines.length = 0;
    thrown = err;
    for (const [tool, args] of [['dacs_buy', COORDS], ['dacs_purchase_status', { purchaseId: PID }], ['dacs_search', {}]]) {
      stderrLines.length = 0;
      const res = await call(tool, args);
      expectResult(res, { code: 'buyer_operation_refused' }, true);
      assert.equal(stderrLines.length, 1, `expected 1 stderr line for ${tool}`);
      assert.equal(stderrLines[0].split('\n').length, 2, 'single trailing newline');
      assert.ok(stderrLines[0].includes(tool), 'stderr line names tool');
      assert.ok(stderrLines[0].includes(expectedLogged), `stderr line names ${expectedLogged}`);
      assert.ok(!stderrLines[0].includes('secret') && !stderrLines[0].includes(LINK), 'stderr line leaks no message');
    }
  }
  assert.equal(stdoutWrites.length, 0);
  errMock.mock.restore();
  outMock.mock.restore();

  // Failing stderr write never changes the answer.
  const brokenErr = t.mock.method(process.stderr, 'write', () => { throw Error('EPIPE'); });
  thrown = new OperationError('purchase_composition_invalid', 'secret');
  expectResult(await call('dacs_buy', COORDS), { code: 'buyer_operation_refused' }, true);
  brokenErr.mock.restore();

  // No-mode start loads no purchase module before or after a refused call, and sentinel works only for the two no-mode handlers.
  const entry = fileURLToPath(new URL('../helpers/no-mode-output.mjs', import.meta.url));
  const child = spawnSync(process.execPath, [entry, JSON.stringify(COORDS), PID], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(child.status, 0, child.stderr);
  const res = JSON.parse(child.stdout);
  const expectedOwn = ['approval-terminal.mjs', 'directory.mjs', 'entry-events.mjs', 'seller-data.mjs', 'seller-output.mjs', 'server.mjs', 'tools-discovery.mjs'];
  assert.deepEqual(res.before, expectedOwn);
  assert.deepEqual(res.after, expectedOwn);
  expectResult(res.buy, { code: 'wallet_mode_required' }, true);
  expectResult(res.status, { code: 'wallet_mode_required' }, true);
  expectResult(res.listing, { code: 'buyer_operation_refused' }, true);
});

test('the sentences about the setup, the payee, the Agreement mode and a blocked wallet read as written here through every tool', async t => {
  let thrown;
  const fail = () => { throw thrown; };
  const call = await connectTools(t, createBuyerServer({ buyer: { buy: fail, resume: fail, status: fail }, directoryClient: { search: fail }, getListing: fail, projectListing: async r => r }));
  const sentences = {
    runtime_unsupported: `This server runs on Node ${process.version}. Purchases need a supported Node version, listed in BUYER.md. This call sent nothing.`,
    rpc_endpoint_mismatch: 'The node address is missing or is not a plain node origin. Set DACS_CHAIN_RPC_URL in the plugin (setting: Buyer chain RPC origin), or DEMOS_RPC_URL in the separate buyer server, to an HTTPS origin with no path, query or login, and restart the server. This call sent nothing.',
    purchase_https_required: 'Purchases need an HTTPS node. DACS_CHAIN_RPC_URL in the plugin (setting: Buyer chain RPC origin), or DEMOS_RPC_URL in the separate buyer server, uses plain HTTP, which is for reading only. This call sent nothing.',
    purchase_limit_invalid: "The daily purchase limit is missing, unreadable or malformed, so no purchase can start. Set DEMOS_DAILY_CAP_DEM (in the plugin settings: Daily spend cap) to a whole amount in DEM, for example 100, and restart the server. If it is set, check that DEMOS_STATE_DIR is an absolute path and that the plugin's and the buyer's spend files can be read. This call sent nothing.",
    purchase_payee_not_allowed: "The seller's payment address is not on your allowed list (DEMOS_RECIPIENT_ALLOWLIST). The refused step sent nothing.",
    agreement_mode_required: 'This saved purchase has no Agreement, so it cannot continue. This call sent nothing.',
    purchase_wallet_blocked: 'Another purchase on this wallet has an unresolved payment. The refused step sent nothing.',
  };
  for (const [code, message] of Object.entries(sentences)) {
    thrown = sellerOutput.markRefusalProof(Object.assign(Error('private ' + LINK), { code }), 'before-approval');
    for (const [tool, args] of ALL_TOOLS) expectResult(await call(tool, args), { code, message }, true);
  }
});

test('the search alone names a Directory refusal, and no source of a tool can give the answers that the server keeps for itself', async t => {
  let behavior;
  const run = async () => behavior(), call = await connectTools(t, createBuyerServer({ buyer: { buy: run, resume: run, status: run }, directoryClient: { search: run }, getListing: run, projectListing: async r => r }));
  for (const [code, causeCode, more] of [['directory_unavailable', 'directory_timeout'], ['directory_unavailable', 'directory_http_status', { status: 503 }], ['directory_origin_refused', 'directory_origin_mismatch']]) {
    behavior = () => { throw Object.assign(Error(code), { code, causeCode, ...more }); };
    for (const [tool, args] of ALL_TOOLS) expectResult(await call(tool, args), tool === 'dacs_search' ? { code, causeCode, ...more } : { code: 'buyer_operation_refused' }, true);
  }
  // The refusal without a wallet mode and the refusal of an output are no codes that an error or a result can carry.
  for (const code of ['wallet_mode_required', 'seller_output_refused']) {
    behavior = () => { throw new OperationError(code, LINK); };
    for (const [tool, args] of ALL_TOOLS) expectResult(await call(tool, args), { code: 'buyer_operation_refused' }, true);
    behavior = () => ({ code });
    for (const [tool, args] of ALL_TOOLS) {
      const { isError, structuredContent } = await call(tool, args);
      assert.equal(isError, false, tool);
      assert.equal('code' in structuredContent, false, tool);
      // A search and a Listing keep the foreign member in an envelope. A purchase view leaves it out.
      if (tool === 'dacs_search' || tool === 'dacs_get_listing') assert.deepEqual([structuredContent.extra.label, structuredContent.extra.text.includes(code)], [sellerOutput.SELLER_DATA_LABEL, true], tool);
      else assert.deepEqual(structuredContent, {}, tool);
    }
  }
});

test('whole-call sentences never leave after Start,after Approval 1, or on a seller 409, and controls with proof keep their sentence', async t => {
  let behavior;
  const run = async () => behavior();
  const server = createBuyerServer({
    buyer: { buy: run, resume: run, status: run },
    directoryClient: { search: run },
    getListing: run,
    projectListing: async r => r,
  });
  const call = await connectTools(t, server);
  const NO_WHOLE_CALL = /Nothing was signed|You were not asked/;

  // P1-1 & P1-3: Later step of a started purchase (post-Start: order fee spent) throwing or returning a view
  // with purchase_budget_cap_exceeded, purchase_charge_cap, approval_expired, or declined Approval 2.
  const laterCodes = ['purchase_budget_cap_exceeded', 'purchase_charge_cap', 'approval_expired', 'approval_declined'];
  for (const code of laterCodes) {
    // Thrown from a later step (unmarked OperationError -> createPurchaseTools -> toolRefusal -> projectRefusal).
    behavior = () => { throw new OperationError(code, 'later step ' + LINK); };
    for (const [tool, args] of [['dacs_buy', COORDS], ['dacs_purchase_status', { purchaseId: PID }]]) {
      const res = await call(tool, args);
      expectResult(res, { code }, true);
      assert.doesNotMatch(res.content[0].text, NO_WHOLE_CALL, `post-Start thrown ${tool} ${code}`);
    }
    // Returned as a post-Start view with transportInvoked: false (even carrying the fixed sentence string).
    behavior = () => ({
      purchaseId: PID,
      outcome: { class: 'refused', code, retry: 'none', transportInvoked: false },
      status: 'awaiting_approval',
      stage: 'agreement-anchored',
      approvals: { 1: 'approved', 2: 'open' },
      labels: { network: 'genesis ' + 'c'.repeat(64), status: 'Open the approval link and approve the exact terms with your wallet. A purchase prepared without the Agreement mode is refused with agreement_required: cancel it and prepare a new one with that mode.' },
      next: 'resume',
      message: OUTWARD_REFUSALS[code],
    });
    for (const [tool, args] of [['dacs_buy', COORDS], ['dacs_purchase_status', { purchaseId: PID }]]) {
      const res = await call(tool, args);
      assert.equal(res.isError, false);
      assert.equal(res.structuredContent.outcome.code, code);
      assert.equal(res.structuredContent.message, null, `post-Start view ${tool} ${code} must suppress whole-call text`);
      assert.doesNotMatch(res.content[0].text, NO_WHOLE_CALL, `post-Start view ${tool} ${code}`);
    }
  }

  // P1-1 & P1-3: After Approval 1 and before Start (approvals[1] === 'approved', stage: 'identity', transportInvoked: false).
  for (const code of laterCodes) {
    behavior = () => ({
      purchaseId: PID,
      outcome: { class: 'refused', code, retry: 'none', transportInvoked: false },
      status: 'agreement_pending',
      stage: 'identity',
      approvals: { 1: 'approved', 2: 'none' },
      labels: { network: 'genesis ' + 'c'.repeat(64), status: "Open the approval link to review and sign the DACS Agreement with your wallet. Nothing is paid until the seller's finalized commitment is read back and you approve the payment." },
      next: 'none',
      message: OUTWARD_REFUSALS[code],
    });
    for (const [tool, args] of [['dacs_buy', COORDS], ['dacs_purchase_status', { purchaseId: PID }]]) {
      const res = await call(tool, args);
      assert.equal(res.isError, false);
      assert.equal(res.structuredContent.outcome.code, code);
      assert.equal(res.structuredContent.message, null, `post-Approval-1 view ${tool} ${code} must suppress whole-call text`);
      assert.doesNotMatch(res.content[0].text, NO_WHOLE_CALL, `post-Approval-1 view ${tool} ${code}`);
    }
  }

  // P1-2 & P2-1: A seller's 409 with approval_declined, approval_record_full, and purchase_ledger_outdated
  // (plus purchase_budget_reconciliation_required + step: 'older-ledger') as each error class it can arrive in.
  const sellerCodes = ['approval_declined', 'approval_record_full', 'purchase_ledger_outdated'];
  const sellerForms = code => [
    ['SellerRefusedError', new SellerRefusedError(code, 'seller ' + LINK, 409)],
    ['SellerUnavailableError', Object.assign(new SellerUnavailableError('seller ' + LINK, 'status-4xx', { answerClass: 'definite' }), { code })],
    ['OperationError(status:409)', new OperationError(code, 'seller ' + LINK, { status: 409 })],
  ];
  for (const code of sellerCodes) {
    for (const [label, err] of sellerForms(code)) {
      behavior = () => { throw err; };
      for (const [tool, args] of [['dacs_buy', COORDS], ['dacs_purchase_status', { purchaseId: PID }], ['dacs_search', {}]]) {
        const res = await call(tool, args);
        expectResult(res, { code: 'buyer_operation_refused' }, true);
        assert.doesNotMatch(res.content[0].text, NO_WHOLE_CALL, `seller ${label} ${code} via ${tool}`);
        assert.doesNotMatch(res.content[0].text, /put the current ledger file back|approval record on this computer is full/, `seller ${label} ${code} via ${tool}`);
      }
      assert.deepEqual(toolRefusal(err), { code: 'buyer_operation_refused' }, `toolRefusal ${label} ${code}`);
      assert.deepEqual(toToolError('dacs_buy', err).structuredContent, { code: 'buyer_operation_refused' }, `toToolError ${label} ${code}`);
    }
  }
  // Seller returning purchase_budget_reconciliation_required with step: 'older-ledger' also never becomes purchase_ledger_outdated.
  for (const [err, expected] of [
    [Object.assign(new SellerRefusedError('purchase_budget_reconciliation_required', 'seller', 409), { step: 'older-ledger' }), 'buyer_operation_refused'],
    [Object.assign(new SellerUnavailableError('seller', 'status-4xx', { answerClass: 'definite' }), { code: 'purchase_budget_reconciliation_required', step: 'older-ledger' }), 'buyer_operation_refused'],
    [Object.assign(new OperationError('purchase_budget_reconciliation_required', 'seller', { status: 409 }), { step: 'older-ledger' }), 'buyer_operation_refused'],
  ]) {
    behavior = () => { throw err; };
    expectResult(await call('dacs_buy', COORDS), { code: 'buyer_operation_refused' }, true);
    assert.deepEqual(toolRefusal(err), { code: 'buyer_operation_refused' });
    assert.deepEqual(toToolError('dacs_buy', err).structuredContent, { code: 'buyer_operation_refused' });
    assert.equal(outcomeOf(err, {}).code, expected);
  }

  // P2-1: Raw purchase_ledger_outdated (without purchase_budget_reconciliation_required + step: 'older-ledger') is rejected everywhere.
  for (const raw of [
    new OperationError('purchase_ledger_outdated', 'x'),
    Object.assign(Error('x'), { code: 'purchase_ledger_outdated' }),
    Object.assign(new OperationError('purchase_ledger_outdated', 'x'), { step: 'older-ledger' }),
  ]) {
    assert.deepEqual(toolRefusal(raw), { code: 'buyer_operation_refused' });
    assert.equal(limitRefusal(raw), 'buyer_operation_refused');
    assert.equal(outcomeOf(raw, {}).code, 'buyer_operation_refused');
    assert.deepEqual(toToolError('dacs_buy', raw).structuredContent, { code: 'buyer_operation_refused' });
  }
  // Control for purchase_ledger_outdated: local purchase_budget_reconciliation_required + step: 'older-ledger' still carries code and text.
  const localOutdated = Object.assign(new OperationError('purchase_budget_reconciliation_required', 'local'), { step: 'older-ledger' });
  behavior = () => { throw localOutdated; };
  expectResult(await call('dacs_buy', COORDS), { code: 'purchase_ledger_outdated', message: OUTWARD_REFUSALS.purchase_ledger_outdated }, true);
  assert.deepEqual(toToolError('dacs_buy', localOutdated).structuredContent, { code: 'purchase_ledger_outdated', message: OUTWARD_REFUSALS.purchase_ledger_outdated });

  // A seller's 409 carrying purchase_wallet_blocked (with or without valid blocking details) through
  // dacs_search or dacs_get_listing is caught by blockedCatchResult's seller check and leaves as buyer_operation_refused.
  const blockedDetails = { blockingPurchaseId: PID, stage: 'payment', paying: false };
  const sellerBlockedForms = [
    ['SellerRefusedError(details)', Object.assign(new SellerRefusedError('purchase_wallet_blocked', 'seller ' + LINK, 409), { details: blockedDetails })],
    ['SellerRefusedError(bare)', new SellerRefusedError('purchase_wallet_blocked', 'seller ' + LINK, 409)],
    ['OperationError(status:409,details)', new OperationError('purchase_wallet_blocked', 'seller ' + LINK, { ...blockedDetails, status: 409 })],
    ['SellerUnavailableError(details)', Object.assign(new SellerUnavailableError('seller ' + LINK, 'status-4xx', { answerClass: 'definite' }), { code: 'purchase_wallet_blocked', details: blockedDetails })],
  ];
  for (const [label, err] of sellerBlockedForms) {
    behavior = () => { throw err; };
    for (const [tool, args] of [['dacs_search', {}], ['dacs_get_listing', COORDS]]) {
      const res = await call(tool, args);
      expectResult(res, { code: 'buyer_operation_refused' }, true);
      assert.doesNotMatch(res.content[0].text, /purchase_wallet_blocked|This wallet is blocked|Nothing was signed/, `seller ${label} via ${tool}`);
    }
  }
});

test('local setup and gate refusals carry their proof mark and emit their fixed outward sentence', async () => {
  const expectMarked = (fn, code) => {
    let caught;
    assert.throws(fn, err => { caught = err; return true; });
    assert.deepEqual(toToolError('dacs_buy', caught).structuredContent, { code, message: OUTWARD_REFUSALS[code] }, code);
  };
  expectMarked(() => assertPurchaseRpcEndpoint('http://127.0.0.1:8545'), 'purchase_https_required');
  expectMarked(() => assertPurchaseRpcEndpoint('not-a-url'), 'rpc_endpoint_mismatch');
  expectMarked(() => assertDailyLimit({ keystorePath: '/k', dailyCapOs: -1n }), 'purchase_limit_invalid');

  const noop = () => {};
  const gates = createPurchaseGates({ service: { prepare: noop }, journal: { withLock: noop, read: noop }, assertPayeeAllowed: noop });
  expectMarked(() => gates.agreement({}), 'agreement_mode_required');

  const factory = createPurchaseFactory({}, { nodeVersion: 'v20.19.0' });
  let runtimeErr;
  await assert.rejects(() => factory.get(), err => { runtimeErr = err; return true; });
  assert.deepEqual(toToolError('dacs_buy', runtimeErr).structuredContent, { code: 'runtime_unsupported', message: OUTWARD_REFUSALS.runtime_unsupported });

  const original = Object.getOwnPropertyDescriptor(process, 'version');
  Object.defineProperty(process, 'version', { value: 'v20.19.0', configurable: true });
  try {
    expectMarked(() => assertPurchaseRuntime(), 'runtime_unsupported');
  } finally {
    Object.defineProperty(process, 'version', original);
  }
});
