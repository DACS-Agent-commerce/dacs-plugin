// The fee limits of a step, called directly. No wallet is opened, and nothing is signed or sent.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import ts from 'typescript';
import {createLocalPurchaseAccount, createPurchaseOperations, PAID_WRITE_FEE_CEILING_OS, paymentFeeCeilingOs} from '@kynesyslabs/dacs-client';
import {reservationKey, SpendLedger} from '../../dist/spend.js';
import {networkFeeCeilingOs, stepFeeCeilings} from '../../src/fee-ceilings.mjs';
import {reservationParts} from '../../src/fees.mjs';
import {EIGHT_DEM, EIGHT_DEM_AND_ONE_OS, withSignedCreate} from '../helpers/saved-create.mjs';
import {openStore, purchaseId, storeWorld} from './store-fixture.mjs';

const dem = 1_000_000_000n, WHOLE = '18000000000', LEFT = '10000000000', LEFT_LESS_ONE = '9999999999';
const BUYER = '0x' + 'b'.repeat(64), DAY = 86_400_000;
const both = limit => ({sessionCeilingOs: limit, passCeilingOs: limit});
const unsigned = Object.freeze({id: purchaseId('fees'), kind: 'purchase', terms: {buyer: {wallet: BUYER}}, state: {protocol: {}}});
const operation = withSignedCreate(unsigned, EIGHT_DEM), dearer = withSignedCreate(unsigned, EIGHT_DEM_AND_ONE_OS);
const invalid = field => ({code: 'purchase_composition_invalid', message: 'purchase_composition_invalid', details: {field}});
const unreadable = {code: 'write-fee-cap', details: {reason: 'agreement_fee_unreadable'}};

test('a payment gets what the signed Agreement left of the 18 DEM, and every other step the whole limit', () => {
  // The saved purchases first: the client itself reads these two costs.
  assert.deepEqual([operation, dearer].map(saved => paymentFeeCeilingOs(saved, PAID_WRITE_FEE_CEILING_OS)), [LEFT, LEFT_LESS_ONE]);
  assert.deepEqual([PAID_WRITE_FEE_CEILING_OS, networkFeeCeilingOs()], [WHOLE, WHOLE]);

  // The price is part of no limit: a low one and one far above 18 DEM give the same.
  for (const priceOs of [1n, 7n * dem, 50n * dem, 10n ** 30n]) {
    assert.deepEqual(stepFeeCeilings({stages: ['payment'], priceOs, operation}), both(LEFT));
    assert.deepEqual(stepFeeCeilings({stages: ['payment'], priceOs, operation: dearer}), both(LEFT_LESS_ONE));
  }
  // The CREATE's cost and the limit it leaves are 18 DEM together, to the OS.
  assert.deepEqual([8n * dem + BigInt(LEFT), 8n * dem + 1n + BigInt(LEFT_LESS_ONE)], [18n * dem, 18n * dem]);

  const unread = name => { throw Error(`${name} was read`); };
  for (const stages of [[], ['anchor']]) {
    assert.deepEqual(stepFeeCeilings({stages, get priceOs() { return unread('priceOs'); }, get operation() { return unread('operation'); }}), both(WHOLE));
    for (const priceOs of [undefined, 7, '7', 'x', -1n]) assert.deepEqual(stepFeeCeilings({stages, priceOs}), both(WHOLE));
  }
  for (const stages of [[], ['anchor'], ['payment']]) assert.ok(Object.isFrozen(stepFeeCeilings({stages, priceOs: 1n, operation})));
});

test('a payment without a price, a purchase or a readable signed CREATE is refused, whatever the form, and no limit is put in its place', () => {
  const pay = more => stepFeeCeilings({stages: ['payment'], priceOs: 7n, operation, ...more});
  assert.deepEqual(pay(), both(LEFT));
  for (const priceOs of [undefined, null, 7, '7', Object(7n), true, NaN, 0n, -1n]) assert.throws(() => pay({priceOs}), invalid('priceOs'), String(priceOs));
  assert.throws(() => stepFeeCeilings({stages: ['payment'], operation}), invalid('priceOs'));

  // eslint-disable-next-line no-sparse-arrays
  const holes = [,];
  for (const stages of [undefined, null, 'payment', {0: 'payment', length: 1}, new Set(['payment']), ['Payment'], ['pay'], [''], [undefined], [null], [1], [['payment']], holes, ['anchor', 'other'],
    ['anchor', 'anchor'], ['payment', 'payment'], ['anchor', 'payment', 'anchor']]) assert.throws(() => pay({stages}), invalid('stages'));
  for (const step of [undefined, null, {}, 'payment']) assert.throws(() => stepFeeCeilings(step), invalid('stages'));

  // A step with both stages is opened before any CREATE is signed.
  assert.throws(() => stepFeeCeilings({stages: ['anchor', 'payment'], priceOs: 7n, operation: unsigned}), unreadable);
  assert.throws(() => stepFeeCeilings({stages: ['anchor', 'payment'], operation}), invalid('priceOs'));

  const changed = change => { const copy = structuredClone(operation); change(copy.state.protocol.agreement.signedProjection.content, copy); return copy; };
  const oneByte = changed(content => { content.transaction_fee.network_fee = 3; });
  const saved = {'no purchase': undefined, 'a null purchase': null, 'a promise': Promise.resolve(operation), 'no signed CREATE': unsigned, 'one changed digit': oneByte,
    'no kind': changed((content, copy) => { delete copy.kind; }), 'another buyer': changed((content, copy) => { copy.terms.buyer.wallet = '0x' + 'c'.repeat(64); }),
    'another receipt': changed((content, copy) => { copy.state.protocol.agreement.anchorReceipt.transactionRef.value = 'a'.repeat(64); }),
    'a third balance edit': withEdit(edits => [...edits, edits[0]]), 'one balance edit': withEdit(edits => edits.slice(1)),
    'a gas that is no amount': withSignedCreate(unsigned, {...EIGHT_DEM, gas: 'one'}), 'a fee that is no amount': withSignedCreate(unsigned, {...EIGHT_DEM, networkFee: '4.5'}),
    'no fee': withSignedCreate(unsigned, {...EIGHT_DEM, rpcFee: undefined}), 'a negative fee': withSignedCreate(unsigned, {...EIGHT_DEM, rpcFee: -1})};
  for (const [name, given] of Object.entries(saved)) assert.throws(() => pay({operation: given}), unreadable, name);
  // Nothing is left for a payment when the CREATE took it all.
  assert.throws(() => pay({operation: withSignedCreate(unsigned, {...EIGHT_DEM, networkFee: 14})}), {code: 'write-fee-cap'});
});

/** The purchase with other balance edits under a hash that fits them, so that only the edits are wrong. */
function withEdit(change) {
  const copy = structuredClone(operation), {agreement} = copy.state.protocol, {content} = agreement.signedProjection;
  content.gcr_edits = change(content.gcr_edits);
  const hash = createHash('sha256').update(JSON.stringify(content)).digest('hex');
  Object.assign(agreement, {signedProjection: {hash, content}, anchorReceipt: {transactionRef: {value: hash}}});
  return copy;
}

test('the whole limit is the reserved network fee of each write, and reading a limit changes no reservation', t => {
  const dir = mkdtempSync(join(tmpdir(), 'step-fees-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const parts = reservationParts(50n * dem, 2n * dem), limit = BigInt(networkFeeCeilingOs()), id = purchaseId('reserved');
  assert.deepEqual(parts, {anchor: {priceOs: 0n, networkFeeOs: limit, storageFeeOs: 2n * dem}, payment: {priceOs: 50n * dem, networkFeeOs: limit, storageFeeOs: 0n}});
  const ledger = new SpendLedger(dir, 100n * dem, () => new Date(Date.UTC(2026, 0, 1))), file = join(dir, 'spend-ledger.json');
  for (const [stage, part] of Object.entries(parts)) ledger.reserveKeyed(reservationKey(id, stage), part, 'purchase');
  const before = readFileSync(file), rows = ledger.keyedAll().length;
  assert.deepEqual([rows, ledger.spentToday()], [2, 88n * dem]);

  const left = BigInt(stepFeeCeilings({stages: ['payment'], priceOs: 50n * dem, operation}).passCeilingOs);
  assert.ok(left < parts.payment.networkFeeOs);
  assert.deepEqual([readFileSync(file), ledger.keyedAll().length, ledger.spentToday()], [before, rows, 88n * dem]);
});

const READER = `
  import {DatabaseSync} from 'node:sqlite';
  const [file, id, module] = process.argv.slice(1), {stepFeeCeilings} = await import(module), db = new DatabaseSync(file, {readOnly: true});
  const row = db.prepare('SELECT id, kind, terms, state FROM operations WHERE id = ?').get(id);
  db.close();
  try { console.log(JSON.stringify(stepFeeCeilings({stages: ['payment'], priceOs: 1n, operation: {...row, terms: JSON.parse(row.terms), state: JSON.parse(row.state)}}))); }
  catch ({code, details}) { console.log(JSON.stringify({code, reason: details?.reason})); }`;

test('another process reads the same limit from the saved purchase, and never the whole one again', async t => {
  const w = await storeWorld(t), store = await openStore(w.journal, w.keystorePath);
  const {accountId} = createLocalPurchaseAccount({db: store.db, store: store.store, wallet: BUYER});
  const ops = createPurchaseOperations({db: store.db, store: store.store, handoffSecret: 'a'.repeat(64), handoffTtlMs: DAY});
  const save = ({terms, state}, key) => ops.createIdempotent({accountId, kind: 'purchase', idempotencyKey: key, request: {key}, status: 'approved', terms, termsHash: 'c'.repeat(64),
    state, expiresAt: new Date(Date.now() + DAY).toISOString()}).operation.id;
  const ids = [save(operation, 'one'), save(dearer, 'two')];
  store.close();
  const module = new URL('../../src/fee-ceilings.mjs', import.meta.url).href;
  const elsewhere = async id => JSON.parse((await promisify(execFile)(process.execPath, ['--input-type=module', '-e', READER, w.file, id, module], {timeout: 60_000})).stdout);
  assert.deepEqual(await Promise.all(ids.map(elsewhere)), [both(LEFT), both(LEFT_LESS_ONE)]);

  // One digit of the saved CREATE is another one now.
  w.sql(db => db.prepare(`UPDATE operations SET state = replace(state, '"rpc_fee":1', '"rpc_fee":0') WHERE id = ?`).run(ids[0]));
  assert.deepEqual(await elsewhere(ids[0]), {code: 'write-fee-cap', reason: 'agreement_fee_unreadable'});
});

test('the module has one amount of its own, compares the installed limit with it and gives out only the client\'s numbers', () => {
  const url = new URL('../../src/fee-ceilings.mjs', import.meta.url), file = ts.createSourceFile(url.pathname, readFileSync(url, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const numbers = [], uses = [], imports = {}, amounts = [];
  (function walk(node) {
    if (ts.isImportDeclaration(node)) imports[node.moduleSpecifier.text] = node.importClause.namedBindings.elements.map(element => element.getText());
    if (ts.isNumericLiteral(node) || ts.isBigIntLiteral(node)) numbers.push(node.getText());
    if (ts.isStringLiteralLike(node) && /^[\d_]+$/.test(node.text)) amounts.push(node.text);
    if (ts.isIdentifier(node) && node.text === 'OWNER_FEE_LIMIT_OS') uses.push(node.parent.getText());
    ts.forEachChild(node, walk);
  })(file);
  assert.deepEqual(imports, {'@kynesyslabs/dacs-client': ['PAID_WRITE_FEE_CEILING_OS', 'paymentFeeCeilingOs'], '../dist/amount.js': ['OS_PER_DEM']});
  assert.deepEqual(uses, ['OWNER_FEE_LIMIT_OS = 18n * OS_PER_DEM', 'BigInt(installed) !== OWNER_FEE_LIMIT_OS']);
  assert.deepEqual([numbers.filter(text => BigInt(text.replace(/n$/, '')) >= dem), amounts], [[], []]);
  assert.deepEqual(numbers.filter(text => text.endsWith('n')), ['18n', '0n']);
});

test('the module exports the two limits and nothing else', async () => {
  assert.deepEqual(Object.keys(await import('../../src/fee-ceilings.mjs')), ['networkFeeCeilingOs', 'stepFeeCeilings']);
});
