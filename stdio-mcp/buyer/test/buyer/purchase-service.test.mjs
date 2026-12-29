// The purchase service the store builds, on the installed client: its options, readers, stop check, restart, secrets and fee read.
// The seller, the chain and the Listing are scripted (purchase-world.mjs).
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';
import {inspect} from 'node:util';
import {SpendLedger} from '../../dist/spend.js';
import {doubles} from '../helpers/purchase-doubles.mjs';
import {answerSessions, awaitingApproval, call, client, createWorld, DAY, heldService, openSession, ORIGIN, party, pay, prepare, READ_BACK,
  refuse, scriptedChain, setStage} from './purchase-world.mjs';

const {buildPurchaseService, openPurchaseStore, PURCHASE_ROW_TTL_MS, readPaymentNetworkFeeOs} = await import('../../src/purchase-store.mjs');
const {isPurchaseId} = await import('../../src/purchase-id.mjs');
const {createKeystoreWalletActions} = await import('../../src/wallet-seam.mjs');
const {fullEntry, refusal} = await import('./store-fixture.mjs');

const code = expected => error => { assert.equal(error.code, expected, error.stack); return true; };
const MISSING = 'purchase_store_missing_reconciliation_required', UNKNOWN = 'pur_unknown000000000';
const NOT_FOUND = code('not_found');
/** The client's own rows, as text. */
const clientRows = ({store: {db}}) => JSON.stringify(['operations', 'operation_events', 'accounts', 'challenges', 'approvals', 'coordinates']
  .filter(name => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)).map(name => db.prepare(`SELECT * FROM ${name}`).all()));
const build = (world, changes = {}) => buildPurchaseService({db: world.store.db, store: world.store.store, coordinates: world.store.coordinates, ...world.input, ...changes});
async function opened(t, options) { const world = await createWorld(t, options); await world.open(); return world; }
async function restart(world) { world.close(); await world.open(); }
/** Lets `wrap` put another object in the place of what one client factory made, until the test ends. */
function change(t, factory, wrap) {
  doubles.change = (name, made) => name === factory ? wrap(made) : made;
  t.after(() => { doubles.change = (name, made) => made; });
}

test("a repeat lookup sees only this account's purchases", async t => {
  const reads = [];
  let failure = null;
  change(t, 'createPurchaseOperations', made => ({...made, findByKey(...args) { reads.push(args.at(-1)); if (failure) throw failure; return made.findByKey(...args); }}));
  const world = await opened(t), {id} = await prepare(world, 'k'), digits = await prepare(world, '5'), {db} = world.store;
  // The one shape check of a purchase ID is the client's own.
  assert.equal(isPurchaseId, client.isPurchaseOperationId);
  assert.deepEqual([id, digits.id, UNKNOWN].map(isPurchaseId), [true, true, true]);
  for (const wrong of ['', 'pur_', id.slice(0, -1), `${id}0`, `${id.slice(0, -1)}.`, ` ${id}`, id.replace('pur_', 'chg_'), randomUUID(), null, undefined, 7, {}])
    assert.equal(isPurchaseId(wrong), false, String(wrong));
  const other = build(world, {wallet: party('another buyer').address});
  // Setup: the client writes only purchases, so this row of another kind is written by hand.
  const row = {...db.prepare('SELECT * FROM operations WHERE id = ?').get(id), id: 'pub_other0000000000', kind: 'listing_publication', idempotency_key: 'other kind',
    handoff_token_hash: 'f'.repeat(64), job_id: null};
  db.prepare(`INSERT INTO operations (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`).run(...Object.values(row));
  const before = clientRows(world);
  for (let i = 0; i < 2; i++) {
    const {readers} = world;
    assert.equal(readers.operationByKey('k').id, id);
    assert.deepEqual(readers.operationByKey('k'), readers.operation(id));
    for (const key of ['unused', 'other kind']) assert.equal(readers.operationByKey(key), null);
    assert.equal(readers.operation(UNKNOWN), null);
    if (i === 0) assert.deepEqual([other.readers.operationByKey('k'), other.readers.operation(id)], [null, null]);
    reads.length = 0;
    for (const wrong of [undefined, null, '', 5, 5n, {}, ['k']]) assert.throws(() => readers.operationByKey(wrong), error => {
      assert.deepEqual({...error, message: error.message, cause: Object.hasOwn(error, 'cause')}, {...refusal('buy_input_invalid'), cause: false});
      return true;
    });
    assert.deepEqual(reads, []);
    failure = Error('the read failed');
    assert.throws(() => readers.operationByKey('k'), error => error === failure);
    failure = null;
    assert.equal(clientRows(world), before);
    if (i === 0) await restart(world);
  }
  await assert.rejects(prepare(world, 'k', {listingId: 'report-changed'}), code('idempotency_conflict'));
  // The purchases of one Listing: this account, this version and this seller.
  const {terms: {listing: {listingId, version}, seller: {claim}}} = world.readers.operation(id), of = {listingId, version, seller: claim}, {status, expiresAt} = world.readers.operation(id);
  assert.deepEqual(world.purchasesOf(of).filter(found => found.id === id).map(found => ({...found})), [{id, status, expiresAt}]);
  assert.deepEqual([build(world, {wallet: party('another buyer').address}).purchasesOf(of), ...[{listingId: 'report-changed'}, {version: version + 1}, {seller: 'demos:' + 'e'.repeat(64)}].map(change => world.purchasesOf({...of, ...change}))], [[], [], [], []]);
  assert.equal(clientRows(world), before);
});

test('journal and SQLite records hold no session key or seed, and nothing in them resumes a session', async t => {
  const world = await opened(t);
  answerSessions(world);
  const {id} = await prepare(world, 'session');
  await openSession(world, id);
  await world.store.savedPurchases.savePurchase(id, fullEntry(id));
  const keys = {'the session key': world.seller.session.seed, "the wallet's key": world.wallet.seed, "the seller's key": world.seller.party.seed};
  const files = () => Object.fromEntries(readdirSync(world.dir).filter(name => name.startsWith('ks.json')).map(name => [name, readFileSync(join(world.dir, name))]));
  const found = contents => Object.entries(contents).flatMap(([file, bytes]) => Object.entries(keys).flatMap(([name, key]) =>
    [key, ...['hex', 'base64', 'base64url'].map(form => key.toString(form))].filter(form => bytes.includes(form)).map(() => `${file}: ${name}`)));
  // A planted key is found in each form, so an empty answer means something.
  assert.equal(found({copy: Buffer.concat(['hex', 'base64', 'base64url'].map(form => Buffer.from(world.seller.session.seed.toString(form))).concat(world.seller.session.seed))}).length, 4);
  const {sessionDelegation, sessionBegin} = world.readers.operation(id).state.protocol;
  for (const again of [false, true]) {
    if (again) await restart(world);
    const contents = files();
    assert.ok(Object.keys(contents).includes('ks.json.purchases.sqlite') && Object.keys(contents).includes('ks.json.purchases.json'));
    assert.deepEqual(found(contents), []);
  }
  // Public parts of the session, which the client keeps in its own row: the claim, the signed delegation and the request records.
  assert.equal(sessionDelegation.payload.sessionPublicKey, world.seller.session.address.slice(2));
  assert.deepEqual(world.readers.operation(id).state.protocol.sessionBegin, sessionBegin);
  assert.throws(() => client.createSourceDemoSellerTransport({authority: 'test', binding: world.binding, sessionSignerFor: () => ({})}), code('session_signer_unsupported'));
  const before = readFileSync(`${world.keystorePath}.purchases.json`);
  await assert.rejects(world.journal.withLock(owner => world.journal.updateUnderOwner(owner, document => { document.custody = {session: 'x'}; })), code('purchase_journal_field_unknown'));
  assert.deepEqual(readFileSync(`${world.keystorePath}.purchases.json`), before);
});

test('purchase records survive restart in the wallet-wide SQLite store, and a second state directory on the same keystore sees the same purchase', async t => {
  const world = await createWorld(t), alias = join(world.dir, 'alias.json');
  symlinkSync(world.keystorePath, alias);
  const wallet = (state, keystorePath) => {
    const stateDir = join(world.dir, state), dailyCapOs = 100_000_000_000n;
    mkdirSync(stateDir);
    new SpendLedger(stateDir, dailyCapOs).setUserLimit(dailyCapOs);
    return createKeystoreWalletActions({stateDir, now: () => new Date(world.clock.now()), admitTestnet: refuse('admission'),
      config: {network: 'testnet', writesEnabled: true, stateDir, keystorePath, dailyCapOs},
      purchaseStore: Object.fromEntries(['savePurchase', 'getPurchase', 'listPurchases'].map(name => [name, (...args) => world.store.savedPurchases[name](...args)]))});
  };
  const first = await wallet('first', world.keystorePath);
  world.journal = first.journal;
  await world.open();
  const {id} = await awaitingApproval(world, 'kept');
  assert.equal((await pay(world, id)).operation.status, 'settled_verified');
  await first.journal.withLock(async owner => {
    await first.lane.reserveForPurchase(owner, {purchaseId: id, priceOs: 1_500_000_000n, storageReserveOs: 2_000_000_000n});
    const {entries} = await first.journal.updateUnderOwner(owner, document => { document.entries[id] = fullEntry(id); });
    await first.store.savePurchase(id, entries[id], {owner});
  });
  const saved = async ({store}) => [world.readers.operation(id), world.readers.history(id), await store.getPurchase(id), await store.listPurchases(), world.store.identity];
  const files = () => ['.purchases.json', '.purchase-budget/spend-ledger.json', '.purchase-initialized'].map(name => readFileSync(world.keystorePath + name, 'utf8'));
  const before = await saved(first), bytes = files(), effects = structuredClone([world.counts, world.seller.calls, world.native.calls]);
  assert.ok(before[1].some(({type}) => type === 'settled_verified'));
  await restart(world);
  assert.deepEqual(await saved(first), before);
  world.close();
  const second = await wallet('second', alias);
  world.journal = second.journal;
  assert.equal((await second.journal.read()).store.identity, before.at(-1));
  await world.open();
  assert.deepEqual(await saved(second), before);
  assert.equal(second.ledger.spentToday(), first.ledger.spentToday());
  assert.deepEqual([files(), structuredClone([world.counts, world.seller.calls, world.native.calls])], [bytes, effects]);
  assert.deepEqual(readdirSync(world.dir).filter(name => name.startsWith('alias.json')), ['alias.json']);
});

test('the purchase service built here refuses a fresh prepare with writes_stopped while the stop seam answers stopped', async t => {
  let answer = false;
  const read = [], world = await opened(t, {options: {stopped: () => { if (answer instanceof Error) throw answer; return answer; }}});
  change(t, 'createPurchaseOperations', made => ({...made, get(...args) { read.push('get'); return made.get(...args); }, findByKey(...args) { read.push('findByKey'); return made.findByKey(...args); }}));
  await restart(world);
  const before = clientRows(world);
  for (const [stop, expected] of [[true, 'writes_stopped'], [Error('no answer'), 'stop_check_failed']]) {
    answer = stop;
    await assert.rejects(prepare(world, 'stopped'), code(expected));
    assert.deepEqual([clientRows(world), read], [before, []]);
  }
  answer = false;
  await assert.rejects(prepare(world, 'no agreement', {protocol: undefined}), code('agreement_required'));
  assert.equal(clientRows(world), before);
  const {id} = await prepare(world, 'cleared');
  assert.equal(world.readers.operation(id).status, 'agreement_pending');
  assert.equal(JSON.parse(clientRows(world))[0].length, 1);
  // Both client factories get this one function.
  for (const name of ['createProtocolPurchases', 'createPurchaseService']) assert.equal(world.factories[name].options.stopped, world.input.stopped);
  doubles.factories = {};
  for (const stopped of [undefined, null, true, {}, async () => false, function* () {}])
    assert.throws(() => build(world, {stopped, clock: null}), {name: 'TypeError', message: 'stop_seam_invalid'});
  assert.deepEqual(doubles.factories, {});
});

test("the store builds ops, accounts and challenges from the client's exports only, on the same database and store", async t => {
  const world = await opened(t), {db, store} = world.store, {id} = await awaitingApproval(world, 'approve'), {address} = world.wallet;
  assert.equal(world.accountId, `local:${address}`);
  for (const [name, {options}] of Object.entries(world.factories)) {
    assert.equal(options.db, db, name);
    if (name !== 'createCoordinateStore') assert.equal(options.store, store, name);
  }
  const {challengeId, message} = await call(world, id, 'issueApprovalChallenge', {address}), before = clientRows(world);
  assert.ok(message.includes(ORIGIN));
  const signed = by => call(world, id, 'approve', {challengeId, signature: `0x${by.sign(Buffer.from(message, 'utf8')).toString('hex')}`});
  await assert.rejects(signed(party('stranger')), code('bad_signature'));
  assert.equal(clientRows(world), before);
  const {payload, operation} = await signed(world.wallet);
  assert.deepEqual([operation.status, payload.content.from], ['payment_handoff', address]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM approvals WHERE operation_id = ?').get(id).n, 1);

  const src = new URL('../../src/', import.meta.url), writes = /(?:INSERT(?: OR \w+)? INTO|UPDATE|DELETE FROM)\s+(?:operations|operation_events|accounts|challenges|approvals)\b/i;
  assert.match('INSERT INTO accounts VALUES (1)', writes);
  assert.deepEqual(readdirSync(src).filter(name => name.endsWith('.mjs') && writes.test(readFileSync(new URL(name, src), 'utf8'))), []);

  const taken = await createWorld(t), held = await taken.openStore();
  t.after(() => held.close());
  held.db.prepare("INSERT INTO accounts (id, auth_issuer, auth_subject, display_name, created_at) VALUES ('other', 'local-wallet', ?, NULL, 'then')").run(address);
  const accounts = () => held.db.prepare('SELECT * FROM accounts').all(), row = accounts();
  assert.throws(() => build({store: held, input: taken.input}), code('local_account_mismatch'));
  assert.deepEqual(accounts(), row);
});

test('the handoff value is stored in no file and is computed again after a restart', async t => {
  const world = await opened(t), {id, createdAt} = await prepare(world, 'token'), token = world.readers.token(id);
  const wrong = `${token.slice(0, -2)}${token.at(-2) === 'A' ? 'B' : 'A'}${token.at(-1)}`;
  const secret = () => world.store.db.prepare('SELECT handoff_secret AS secret FROM stdio_store_identity').get().secret, kept = secret();
  assert.match(kept, /^[0-9a-f]{64}$/);
  for (const again of [false, true]) {
    if (again) {
      world.clock.offset += 2 * 3_600_000;
      await restart(world);
    }
    assert.deepEqual([world.readers.token(id), secret()], [token, kept]);
    const held = heldService(world);
    assert.equal(held.status(world.accountId, id, token).operation.id, id);
    assert.ok(world.service.portalEvidence(id, token));
    assert.throws(() => held.status(world.accountId, id, wrong), NOT_FOUND);
    assert.throws(() => world.service.portalEvidence(id, wrong), NOT_FOUND);
    const [{handoff_expires_at: ends}] = world.store.db.prepare('SELECT handoff_expires_at FROM operations').all();
    assert.ok(Math.abs(Date.parse(ends) - Date.parse(createdAt) - PURCHASE_ROW_TTL_MS) < 1_000);
    for (const name of readdirSync(world.dir).filter(name => name.startsWith('ks.json'))) {
      const bytes = readFileSync(join(world.dir, name));
      assert.equal(bytes.includes(token), false, name);
      if (!name.includes('.sqlite')) assert.equal(bytes.includes(kept), false, name);
    }
  }
  assert.equal(statSync(`${world.keystorePath}.purchases.sqlite`).mode & 0o777, 0o600);
});

test('the handoff secret and every value made from it are absent from printed output, readers and every error', async t => {
  const printed = [], captured = [];
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream);
    // The runner reports over standard output, so each chunk is kept and passed on.
    t.mock.method(stream, 'write', (chunk, ...rest) => { printed.push(Buffer.from(chunk).toString('latin1')); return write(chunk, ...rest); });
  }
  for (const name of ['log', 'info', 'warn', 'error', 'debug', 'trace', 'dir']) t.mock.method(console, name, (...args) => { printed.push(inspect(args)); });
  const texts = value => {
    const seen = [];
    for (let each = value; each instanceof Error && !seen.includes(each); each = each.cause) seen.push(each);
    return [...seen.flatMap(error => [error.message, error.stack, ...Object.getOwnPropertyNames(error).map(name => inspect(error[name], {depth: null}))]),
      JSON.stringify(value) ?? '', inspect(value, {depth: null, showHidden: true})];
  };
  /** Runs one refused call and keeps its error. */
  async function refused(expected, run) {
    const error = await (async () => run())().then(() => assert.fail(`no refusal ${expected}`), caught => caught);
    assert.equal(error.code ?? error.message, expected, error.stack);
    captured.push(...texts(error));
    return error;
  }
  let stop = false;
  const world = await opened(t, {options: {stopped: () => stop}}), {id} = await awaitingApproval(world, 'settled'), unpaid = await prepare(world, 'unpaid');
  await pay(world, id);
  await restart(world);
  const {db} = world.store, {secret} = db.prepare('SELECT handoff_secret AS secret FROM stdio_store_identity').get();
  const tokens = [id, unpaid.id].map(world.readers.token), [token, unpaidToken] = tokens;
  const readers = ({readers: {operation, operationByKey, history}}) => [operation(id), operationByKey('settled'), history(id), operation(unpaid.id), history(unpaid.id)];
  const answers = readers(world);
  captured.push(...answers.flatMap(texts));
  assert.equal(inspect(answers, {depth: null}).includes('approvalUrl'), false);

  await refused('not_found', () => world.service.portalEvidence(id, 'x'.repeat(token.length)));
  await refused('not_found', () => world.service.portalEvidence(id, unpaidToken));
  stop = true;
  await refused('writes_stopped', () => prepare(world, 'stopped'));
  stop = false;
  setStage(world, id, 'completed', READ_BACK);
  await refused('not_found', () => call(world, id, 'protocolRecheck'));
  world.clock.offset += DAY;
  await refused('not_found', () => call(world, unpaid.id, 'prepareHandoff'));

  await refused('stop_seam_invalid', () => build(world, {stopped: secret}));
  const wrongOption = {code: 'purchase_store_option_invalid', message: 'purchase_store_option_invalid'}, given = {secret, now: secret};
  for (const [option, value] of Object.entries({clock: given, wallet: given, origin: given})) {
    const error = await refused(wrongOption.code, () => build(world, {[option]: value}));
    assert.deepEqual({...error, message: error.message}, {...wrongOption, option});
  }
  const {journal, keystoreRealPath, clock} = world;
  await journal.withLock(async owner => {
    for (const [option, value] of Object.entries({owner: secret, journal: given, keystoreRealPath: secret, clock: given}))
      assert.equal((await refused(wrongOption.code, () => openPurchaseStore({owner, journal, keystoreRealPath, clock, [option]: value}))).option, option);
  });
  const malformed = [secret.slice(1), `${secret}0`, secret.toUpperCase(), `${secret.slice(0, -1)}g`, ''], setSecret = db.prepare('UPDATE stdio_store_identity SET handoff_secret = ?');
  const missingSecret = async () => {
    const error = await refused(MISSING, () => build(world));
    assert.deepEqual([error.message, Object.hasOwn(error, 'cause')], ['purchase store handoff secret missing or malformed', false]);
    // The caller's handle stays open.
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM operations').get().n, 2);
  };
  for (const value of malformed) { setSecret.run(value); await missingSecret(); }
  const [row] = db.prepare('SELECT * FROM stdio_store_identity').all();
  db.exec('DELETE FROM stdio_store_identity');
  await missingSecret();
  db.prepare('INSERT INTO stdio_store_identity VALUES (?, ?)').run(row.identity, secret);

  const taken = await createWorld(t), other = await taken.openStore();
  other.db.prepare("INSERT INTO accounts (id, auth_issuer, auth_subject, display_name, created_at) VALUES ('other', 'local-wallet', ?, NULL, 'then')").run(taken.wallet.address);
  other.db.prepare('UPDATE stdio_store_identity SET handoff_secret = ?').run(secret);
  await refused('local_account_mismatch', () => build({store: other, input: taken.input}));
  other.db.prepare('UPDATE stdio_store_identity SET identity = ?').run('0'.repeat(32));
  other.close();
  await refused(MISSING, () => taken.openStore());
  const unnamed = await createWorld(t);
  writeFileSync(`${unnamed.keystorePath}.purchases.sqlite`, secret);
  await refused(MISSING, () => unnamed.openStore());

  const forms = value => ['utf8', 'base64', 'base64url'].map(form => Buffer.from(value).toString(form)), raw = Buffer.from(secret, 'hex');
  const slices = value => Array.from({length: Math.max(0, value.length - 11)}, (_, i) => value.slice(i, i + 12));
  const needles = [...forms(secret), secret.toUpperCase(), ...['base64', 'base64url', 'latin1'].map(form => raw.toString(form)),
    ...tokens.flatMap(value => [value, Buffer.from(value, 'base64url').toString('hex')]), ...malformed.filter(Boolean).flatMap(value => [value, ...slices(value)])];
  const leaks = list => needles.filter(needle => list.some(text => text.includes(needle)));
  assert.deepEqual([leaks(captured), leaks(printed)], [[], []]);
  // The scan finds each planted value.
  const planted = [];
  const {write} = process.stderr;
  process.stderr.write = chunk => { planted.push(String(chunk)); return true; };
  try { process.stderr.write(`${secret}\n`); } finally { process.stderr.write = write; }
  for (const list of [texts(Error('failed', {cause: Error(secret)})), planted, texts(Error(malformed[0].slice(5, 17)))]) assert.ok(leaks(list).length > 0);
});

test('the builder passes the verifier and service unchanged and reads a purchase by its own key', async t => {
  const world = await opened(t), {input, factories} = world, {options} = factories.createProtocolPurchases;
  const {id} = await prepare(world, 'own');
  assert.deepEqual([world.readers.operationByKey('own').id, world.seller.calls], [id, {}]);
  assert.equal(options.listingVerifier, input.verifier);
  assert.equal(factories.createPurchaseService.options.verifier, input.verifier);
  assert.equal(options.service, input.service);
  assert.equal(options.dacsProtocol, input.dacsProtocol);
  assert.equal(options.buyerAccess, input.buyerAccess);
  assert.equal(Object.hasOwn(options.dacsProtocol, 'sellerEndpoint'), false);
  assert.deepEqual(Object.keys(world.readers).sort(), ['history', 'linkEnded', 'operation', 'operationByKey', 'token']);

  const {dacsProtocol} = input, agreement = changes => ({dacsProtocol: {...dacsProtocol, walletAgreement: {...dacsProtocol.walletAgreement, ...changes}}}), before = clientRows(world);
  const attempt = changes => prepare({...world, ...build(world, changes)}, 'missing');
  // The client itself refuses a wallet setup with neither a source capability nor a bridge of the host.
  assert.throws(() => build(world, agreement({sourceCapability: undefined})), code('profile-held'));
  const native = {nativeAgreementPayment: undefined, nativePaymentEvidence: undefined, nativeSellerCommitment: undefined};
  for (const [name, changes] of Object.entries({dacsProtocol: {dacsProtocol: undefined}, service: {service: undefined}, 'wallet bridge': agreement({bridgeFor: 'none'}),
    'source capability': {dacsProtocol: {...agreement({sourceCapability: undefined, bridgeFor: () => ({})}).dacsProtocol, ...native}}})) {
    assert.equal(build(world, changes).protocol.supportsMode('dacs-sr2-wallet-agreement'), false, name);
    await assert.rejects(attempt(changes), code('dacs_protocol_unavailable'), name);
  }
  await assert.rejects(attempt({buyerAccess: undefined}), code('buyer_access_closed'));
  assert.throws(() => build(world, {dacsProtocol: {...dacsProtocol, sellerEndpoint: 'https://seller.example.com'}}), {name: 'TypeError', message: 'sellerEndpoint is no longer accepted'});
  assert.equal(clientRows(world), before);
});

test('an option of the builder that is missing or malformed is named, and the store stays open', async t => {
  const world = await opened(t), wrong = {clock: [undefined, {}, {now: 1}], wallet: [undefined, '', 5], origin: [undefined, '', null]};
  doubles.factories = {};
  const names = Object.keys(wrong);
  for (const [index, name] of names.entries()) for (const value of wrong[name]) {
    // Every later option is wrong too, and the first one is named.
    const changes = {...Object.fromEntries(names.slice(index).map(each => [each, undefined])), [name]: value};
    assert.throws(() => build(world, changes), error => {
      assert.ok(error instanceof TypeError);
      assert.deepEqual({...error, message: error.message}, {...refusal('purchase_store_option_invalid'), option: name});
      return true;
    });
  }
  assert.throws(() => buildPurchaseService(), {name: 'TypeError', message: 'stop_seam_invalid'});
  assert.deepEqual(doubles.factories, {});
  assert.equal(world.readers.operation(UNKNOWN), null);
});

test('Pay reads the current fee from its own service', async t => {
  const answers = [[], []], receivers = [], calls = [0, 0], worlds = [];
  for (const index of [0, 1]) {
    const {chain} = scriptedChain();
    chain.getTransactionFees = async function () { calls[index]++; receivers.push(this === chain); return answers[index].shift()(); };
    worlds.push(await opened(t, {options: {chain}}));
  }
  const [first, second] = worlds, next = (index, value) => answers[index].push(typeof value === 'function' ? value : () => value);
  const invalid = refusal('payment_fee_service_invalid'), fee = world => readPaymentNetworkFeeOs(world.service);
  calls.fill(0);
  for (const [index, value] of [[0, 5n], [1, 7n], [0, 0n], [1, 8n], [0, 6n]]) {
    next(index, value);
    const before = calls[index], other = calls[1 - index];
    assert.equal(await fee(worlds[index]), value);
    assert.deepEqual([calls[index], calls[1 - index]], [before + 1, other]);
  }
  assert.ok(receivers.every(Boolean));
  const before = [...calls];
  for (const wrong of [undefined, null, 'service', {}, {...first.service}, Object.create(first.service), first.protocol]) await assert.rejects(readPaymentNetworkFeeOs(wrong), invalid);
  assert.throws(() => build(first, {chain: {...first.input.chain, getTransactionFees: undefined}}), {name: 'TypeError', message: 'fee_ceiling_required'});
  assert.deepEqual(calls, before);
  const failure = Error('the chain did not answer');
  next(0, () => { throw failure; });
  await assert.rejects(fee(first), error => error === failure);
  for (const wrong of [-1n, 5, '5', undefined, null]) { next(0, wrong); await assert.rejects(fee(first), refusal('payment_network_fee_invalid')); }
  // The store closes while the chain is asked, and again afterwards.
  let answer;
  next(0, () => new Promise(resolve => { answer = resolve; }));
  const pending = assert.rejects(fee(first), invalid);
  first.close();
  answer(5n);
  await pending;
  const closed = calls[0];
  await assert.rejects(fee(first), invalid);
  assert.equal(calls[0], closed);
  next(1, 9n);
  assert.equal(await fee(second), 9n);
});
