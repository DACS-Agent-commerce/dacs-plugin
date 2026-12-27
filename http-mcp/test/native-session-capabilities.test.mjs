// The native inputs of a buyer session and the unpaid prepare they open, in the shipped server: the purchase hold stands in
// every test here, so a purchase can be prepared and nothing after that can run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { contentHash } from '@kynesyslabs/dacs';
import * as installedClient from '@kynesyslabs/dacs-client';
import { OperationError, PAID_WRITE_FEE_CEILING_OS } from '@kynesyslabs/dacs-client';
import * as installedNodeWallet from '@kynesyslabs/dacs-client/node-wallet';
import * as installedReceipts from '@kynesyslabs/dacs-client/dacs/sr2-receipts';
import { PURCHASE_LIMITS } from '../src/config.mjs';
import { NATIVE_SESSION_PARTS, PURCHASE_SERVICE_ACTIVE, SESSION_BEGIN_ACTIONS, readActivationSeams } from '../src/sdk/activation-seams.mjs';
import { BUYER_MANDATE_CAP_OS, checkNativeInputs, createNativeSessionCapabilities } from '../src/sdk/native-session-capabilities.mjs';
import { purchasePathHeld } from '../src/sdk/purchase-hold.mjs';
import * as composition from '../src/sdk/switch-on.mjs';
import { createLogger } from '../src/util/log.mjs';
import { fixtureListing } from './fixtures/listings.mjs';
import { DECLARATIONS, NATIVE_FUNCTIONS, SELLER, SELLER_ENDPOINT, admittedSessionWorld, sessionProtocolClient, verifiedListing } from './helpers/admitted-session.mjs';
import { databaseRows } from './helpers/database-rows.mjs';
import { linkedUser, tool, toolRaw } from './helpers/flows.mjs';
import { paymentApproval, paymentWorld } from './helpers/payment-approval.mjs';
import { assertListingPayable, verifiedListingWorld } from './helpers/purchase-hold-world.mjs';
import { START_ROUTES, startBody } from './helpers/start-routes.mjs';
import { NODE_ORIGIN, accountOf, postJson, prepareArgs, recordingClient, recoveryRow } from './helpers/switch-on-world.mjs';

const HELD = { code: 'purchase_path_held', message: 'the paid purchase path is held, so this purchase action is refused' };
// Room for the further open purchases some tests make for one buyer.
const ROOM = { purchaseLimits: { ...PURCHASE_LIMITS, maxUnpaidPerAccount: 4, maxUnpaidPerWallet: 4 } };
const PROTOCOL_MEMBERS = ['closePayment', 'demDeliveryContext', 'nativeAgreementPayment', 'nativeDemDelivery', 'nativePaymentEvidence', 'nativeSellerCommitment', 'sellerTransport', 'signedLane', 'walletAgreement'];

const sourceClosed = (source) => source.observeBinding().then(() => false, (error) => error?.code === 'transport_closed');
const calls = (world, name) => world.captured.native.filter((call) => call.name === name);
const evidenceSources = (world) => calls(world, 'createKeylessEvidenceSource').map(({ result }) => result?.evidenceSourceCapability).filter(Boolean);
const prepare = (world, buyer, key) => world.h.app.services.purchases.prepare(world.prepareArgs(buyer, key));
const refusal = (work) => work.then(() => assert.fail('not refused'), (error) => error);
const purchaseRows = (world) => world.h.app.db.prepare("SELECT * FROM operations WHERE kind = 'purchase' ORDER BY rowid").all();
const countRows = (h, table) => h.app.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const tokenOf = (approvalUrl) => new URLSearchParams(new URL(approvalUrl).hash.slice(1)).get('t');
const buyerProtocol = (world, buyer) => ({ ...world.captured.protocols.find(({ buyerAccess }) => {
  try { buyerAccess.assertWallet(buyer.wallet); return true; } catch { return false; }
}).dacsProtocol });
const sessionKey = ({ accountId, wallet }) => JSON.stringify([accountId, wallet]);

function gate() {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release };
}

/**
 * What a payment would leave: seller and wallet requests, bridges, node writes, saved CREATE deliveries, relay grants and the wallet
 * journal. `reservations` counts the recovery rows beyond the one that is saved with each purchase.
 */
async function effects(world) {
  const { h, captured, counters, node } = world;
  return { sellerRequests: counters.sellerRequests, walletRequests: counters.walletRequests, bridges: captured.bridges.length, broadcasts: node.writes.length,
    deliveries: countRows(h, 'agreement_create_deliveries'), relayGrants: countRows(h, 'relay_capabilities'), reservations: countRows(h, 'purchase_session_recovery') - purchaseRows(world).length,
    journal: JSON.stringify(await h.app.services.clientJournal.entries()) };
}

/** Removes `buyer`'s wallet link and answers a function that puts the same row back. */
function unlink(world, buyer) {
  const { db } = world.h.app, row = db.prepare('SELECT * FROM wallets WHERE address = ?').get(buyer.wallet), names = Object.keys(row);
  db.prepare('DELETE FROM wallets WHERE address = ?').run(buyer.wallet);
  return () => db.prepare(`INSERT INTO wallets (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...Object.values(row));
}

/** The names among `names` that occur as a member of `value` at any depth. */
function membersIn(value, names, found = new Set()) {
  if (value && typeof value === 'object') for (const [name, member] of Object.entries(value)) {
    if (names.includes(name)) found.add(name);
    membersIn(member, names, found);
  }
  return [...found];
}

/** The inputs factory over plain functions. `sources` lists the evidence sources with their close counts. */
function plainNative(changed = {}, { pins = {}, missing = [], owned = () => 'account', logger = createLogger({ level: 'error', sink: () => {} }) } = {}) {
  const sourcePins = { endpoint: `${NODE_ORIGIN}/`, network: 'demos-testnet', chainIdentity: 'c'.repeat(64) }, sources = [], seen = [];
  const maker = (name, make) => (options) => { seen.push({ name, options }); return make(options); };
  const functions = { admitTp1Authority: async () => ({}), createDevnetNativeCommitmentCapability: () => ({}), createNativePaymentEvidenceConsumer: () => ({}),
    createDemDeliveryContextRouteCaller: () => ({}), createNativeDemDeliveryCapability: () => ({}), createAuthenticatedReceiptReader: () => ({}),
    keylessEvidenceSource: async () => {
      const source = { pins: { ...sourcePins, ...pins }, closes: 0, async close() { source.closes += 1; } };
      sources.push(source);
      return { evidenceSourceCapability: source };
    }, ...changed };
  const capabilities = createNativeSessionCapabilities({ accounts: { walletOwner: owned }, owner: {}, stopped: () => false, feeCeilingOs: '18', missing, logger,
    ...Object.fromEntries(Object.entries(functions).map(([name, make]) => [name, typeof make === 'function' ? maker(name, make) : make])) });
  const sourceCapability = { pins: sourcePins }, binding = {};
  const ask = ({ session = 'a', admission = { binding, currentLocal() {} }, rpcUrl = sourcePins.endpoint } = {}) => capabilities.forSession({ session, accountId: 'account', wallet: 'wallet',
    admission, parts: { journal: {}, sourceCapability, rpcUrl, network: sourcePins.network } });
  return { capabilities, ask, sources, seen, sourceCapability };
}

test('a paid prepare through the admitted session returns terms that name native payment, payment evidence, the seller commitment and the seller transport', async (t) => {
  const OTHER_ORIGIN = 'https://other-seller.example';
  const listings = [SELLER_ENDPOINT, OTHER_ORIGIN, null].map((publicEndpoint, index) => fixtureListing(SELLER, { version: index + 1, publicEndpoint }));
  const verify = async ({ seller, version }) => ({ ...verifiedListing(seller), version, listing: listings[version - 1], contentHash: contentHash(listings[version - 1]) });
  const world = await admittedSessionWorld(t, { settings: ROOM, appOptions: { listingVerifierFactory: () => ({ verify }) } });
  const buyer = await world.linkBuyer(), before = await effects(world);
  const ask = (version) => world.h.app.services.purchases.prepare({ ...world.prepareArgs(buyer, `version-${version}`), version });
  const { operation, approvalUrl } = await ask(1);
  assert.equal(operation.status, 'agreement_pending');
  assert.equal(new URL(approvalUrl).pathname, `/portal/purchase/${operation.id}`);
  const { protocol } = operation.terms, [options] = world.captured.protocols, { dacsProtocol, admission } = options;
  assert.deepEqual(DECLARATIONS.filter((name) => !protocol[name]), []);
  assert.equal(typeof protocol.sellerTransport.profile, 'string');
  assert.equal(protocol.sellerAgent, SELLER_ENDPOINT);
  assert.deepEqual(protocol.transportBinding, dacsProtocol.walletAgreement.sourceCapability.transportBinding);

  // The protocol gets exactly the eight inputs, each made once for this session from the session's own references, and the
  // composition's one payment close.
  assert.deepEqual(Reflect.ownKeys(dacsProtocol).sort(), PROTOCOL_MEMBERS);
  assert.deepEqual([world.captured.protocols.length, world.captured.services.size], [1, 1]);
  const made = Object.fromEntries(NATIVE_SESSION_PARTS.map(({ name }) => {
    assert.equal(calls(world, name).length, 1, `${name} was called once`);
    return [name, calls(world, name)[0]];
  }));
  const token = made.admitTp1Authority.result, { sourceCapability } = dacsProtocol.walletAgreement;
  const given = (name, expected) => {
    assert.deepEqual(Object.keys(made[name].options).sort(), Object.keys(expected).sort(), name);
    for (const [member, value] of Object.entries(expected)) assert.equal(made[name].options[member], value, `${name}: ${member}`);
  };
  given('admitTp1Authority', { binding: admission.binding, currentLocal: admission.currentLocal });
  given('createDevnetNativeCommitmentCapability', { authority: token, binding: admission.binding });
  given('createDemDeliveryContextRouteCaller', { authority: token, binding: admission.binding });
  given('createAuthenticatedReceiptReader', { rpcUrl: sourceCapability.pins.endpoint, sourceCapability });
  const { submit, reconcile, read, verifyReceipt } = made.createNativeDemDeliveryCapability.options;
  given('createNativeDemDeliveryCapability', { authority: token, binding: admission.binding, submit, reconcile, read, verifyReceipt });
  assert.equal(dacsProtocol.nativeSellerCommitment, made.createDevnetNativeCommitmentCapability.result);
  assert.equal(dacsProtocol.demDeliveryContext, made.createDemDeliveryContextRouteCaller.result);
  assert.equal(dacsProtocol.nativeDemDelivery, made.createNativeDemDeliveryCapability.result);
  assert.equal(dacsProtocol.nativePaymentEvidence, made.createNativePaymentEvidenceConsumer.result);

  // The purchase is the one the session's own client service made.
  const [service] = world.captured.services.values();
  assert.equal((await service.prepare({ ...world.prepareArgs(buyer, 'version-1'), version: 1 })).operation.id, operation.id);

  // The seller's address is read from each verified Listing and never remembered.
  const [row] = purchaseRows(world);
  const second = await ask(2);
  assert.equal(second.operation.terms.protocol.sellerAgent, OTHER_ORIGIN);
  assert.deepEqual(purchaseRows(world)[0], row, 'the first purchase is unchanged');
  assert.equal((await refusal(ask(3))).code, 'seller_agent_unavailable');
  assert.equal(purchaseRows(world).length, 2, 'a Listing with no address saves no purchase');
  assert.deepEqual(await effects(world), before);
});

test("a buyer's delivery input publishes nothing and answers a delivery as present only when the reader has it", async () => {
  const asked = [], answers = [];
  const reader = { async read(...args) { asked.push(args); const answer = answers.shift(); if (answer instanceof Error) throw answer; return answer; }, verifyReceipt: (input) => ({ verified: input }) };
  const { ask, seen } = plainNative({ createAuthenticatedReceiptReader: () => reader });
  await ask();
  const { submit, reconcile, read, verifyReceipt } = seen.find(({ name }) => name === 'createNativeDemDeliveryCapability').options;
  assert.deepEqual(await submit({ anything: true }), { status: 'rejected', reason: 'the buyer publishes no seller delivery' });
  assert.equal(reconcile, read);
  for (const scope of [undefined, {}, { logicalAddress: 'delivery' }, { deliveryBinding: {} }, { logicalAddress: 1, deliveryBinding: {} }]) {
    assert.deepEqual(await read(scope), { status: 'rejected', reason: 'the delivery read scope differs' });
  }
  assert.equal(asked.length, 0, 'a missing scope reads nothing');
  const scope = { logicalAddress: 'delivery', deliveryBinding: { job: 1 } };
  answers.push({ status: 'present', artifact: 'a', receipt: 'r', more: true }, { status: 'absent' }, { status: 'indeterminate', reason: 'late' }, {}, new OperationError('transport_closed', 'closed'));
  assert.deepEqual(await read(scope), { status: 'present', artifact: 'a', receipt: 'r' });
  assert.deepEqual(asked, [['delivery', { expectedArtifactKind: 'Deliverable', expectedDeliveryBinding: scope.deliveryBinding }]]);
  assert.equal((await read(scope)).status, 'absent');
  assert.deepEqual(await read(scope), { status: 'indeterminate', reason: 'late' });
  assert.equal((await read(scope)).status, 'indeterminate');
  await assert.rejects(read(scope), { code: 'transport_closed' });
  assert.deepEqual(verifyReceipt('input'), { verified: 'input' });
});

// Each checked input with the client function that makes it; the payment is the session's own Agreement source.
const INPUTS = { nativeSellerCommitment: 'createDevnetNativeCommitmentCapability', nativeAgreementPayment: null, nativePaymentEvidence: 'createNativePaymentEvidenceConsumer',
  sellerTransport: null, demDeliveryContext: 'createDemDeliveryContextRouteCaller', nativeDemDelivery: 'createNativeDemDeliveryCapability' };
for (const [input, maker] of Object.entries(INPUTS)) test(`a paid prepare refuses with its named cause and no effect when the ${input} is missing or wrong`, async (t) => {
  const code = input === 'nativeSellerCommitment' ? 'seller_commitment_unavailable' : 'seller_agent_unavailable';
  // Another buyer's genuine object. A payment source is closed with its session, so that buyer's own source is first accepted for A.
  let handedTransport = null, acceptForA = null;
  const purchaseClientNamespace = { ...installedClient, createSourceDemoSellerTransport: (options) => handedTransport ?? installedClient.createSourceDemoSellerTransport(options) };
  const nodeWalletNamespace = { ...installedNodeWallet, async createKeylessPurchaseSource(options) {
    const built = await installedNodeWallet.createKeylessPurchaseSource(options);
    acceptForA?.(built.sourceCapability);
    return built;
  } };
  const world = await admittedSessionWorld(t, { settings: ROOM, appOptions: { purchaseClientNamespace }, nodeWalletNamespace });
  const a = await world.linkBuyer(), b = await world.linkBuyer();
  const own = await world.openSession(a), genuine = buyerProtocol(world, a), before = await effects(world), rows = purchaseRows(world);
  const madeForA = maker && calls(world, maker)[0].result;
  world.hooks.native = (name, make) => (name === maker ? madeForA : make());
  if (input === 'sellerTransport') handedTransport = genuine.sellerTransport;
  if (input === 'nativeAgreementPayment') acceptForA = (source) => {
    const dacsProtocol = { ...genuine, nativeAgreementPayment: source };
    checkNativeInputs({ session: sessionKey(a), made: dacsProtocol, dacsProtocol });
  };
  const crossed = await refusal(prepare(world, b));
  if (input === 'sellerTransport') {
    assert.ok(crossed instanceof TypeError);
    assert.equal(crossed.message, 'the seller transport does not carry the inputs of this buyer session');
  } else assert.deepEqual([crossed.code, crossed.details], [code, { input }]);
  assert.equal(world.captured.protocols.length, 1, 'no protocol was built for the other buyer');
  const closed = await Promise.all([world.captured.sources[1].sourceCapability, ...evidenceSources(world).slice(1)].map(sourceClosed));
  assert.ok(closed.every(Boolean), "the other buyer's own sources closed");
  assert.deepEqual(await Promise.all([own.sourceCapability, evidenceSources(world)[0]].map(sourceClosed)), [false, false], "the first buyer's sources stay open");
  assert.deepEqual([purchaseRows(world), await effects(world)], [rows, before]);
  world.hooks.native = handedTransport = acceptForA = null;
  await world.openSession(b);
  assert.equal((await prepare(world, a, 'still-open')).created, true, 'the first buyer still prepares');

  // The same input absent, a plain look-alike, and a copy of the genuine object.
  const saved = purchaseRows(world);
  for (const value of [[], [Object.freeze({})], [Object.freeze({ ...genuine[input] })]]) {
    const refused = await refusal(world.prepareWithInput(a, input, ...value));
    assert.deepEqual([refused.code, refused.details], [code, { input }]);
  }
  const absent = { ...genuine, [input]: undefined };
  assert.throws(() => checkNativeInputs({ session: sessionKey(a), made: absent, dacsProtocol: absent }), { code, details: { input } });
  assert.deepEqual([purchaseRows(world), await effects(world)], [saved, before]);
  assert.equal((await world.prepareWithInput(a, input, genuine[input])).created, true, 'the genuine input prepares');
});

test("the client's own checks refuse a session without a native input, but not one without its delivery inputs, which only this server's check stops", async (t) => {
  const world = await admittedSessionWorld(t, { settings: { purchaseLimits: { ...ROOM.purchaseLimits, maxUnpaidPerAccount: 9, maxUnpaidPerWallet: 9 } } });
  const buyer = await world.linkBuyer();
  await world.openSession(buyer);
  const before = await effects(world), rows = purchaseRows(world).length;
  const DELIVERY = ['nativeDemDelivery'], EVIDENCE = ['nativePaymentEvidence', ...DELIVERY], PAYMENT = ['nativeAgreementPayment', ...EVIDENCE];
  const without = (names, replaced) => world.protocolWithout(buyer, names, replaced);
  for (const [names, code] of [[['nativeSellerCommitment', ...PAYMENT], 'seller_commitment_unavailable'], [PAYMENT, 'seller_agent_unavailable'], [EVIDENCE, 'seller_agent_unavailable'],
    [['sellerTransport'], 'seller_agent_unavailable'], [['buyerAccess'], 'buyer_access_closed']]) {
    const refused = await refusal(without(names).prepare(world.prepareArgs(buyer, `without-${names.join('-')}`)));
    assert.equal(refused.code, code, names.join());
    if (names.includes('buyerAccess')) assert.equal(refused.details.buyerAccessMissing, true);
  }
  assert.throws(() => without(['demDeliveryContext']), { name: 'TypeError', message: 'native DEM delivery requires DEM context and native payment evidence' });
  assert.throws(() => without(['nativeSellerCommitment']), TypeError);
  assert.throws(() => without(['nativeAgreementPayment']), TypeError);
  for (const input of Object.keys(INPUTS)) assert.throws(() => without([], { [input]: Object.freeze({}) }), Error, `a plain ${input}`);
  assert.equal(purchaseRows(world).length, rows);
  // The client returns a purchase that could never show a delivery.
  for (const names of [['demDeliveryContext', ...DELIVERY], DELIVERY]) {
    const { created, operation } = await without(names).prepare(world.prepareArgs(buyer, `without-${names.join('-')}`));
    assert.deepEqual([created, operation.terms.protocol.nativeDelivery], [true, undefined]);
  }
  assert.deepEqual(await effects(world), before);
});

test('a session build that fails after some capabilities were made closes what it opened, drops the session and builds anew on the next call', async (t) => {
  const world = await admittedSessionWorld(t);
  const failing = (name, error) => ({ hook: (called, make) => { if (called === name) throw error; return make(); }, error });
  const rejecting = (name, error) => ({ hook: (called, make) => (called === name ? Promise.reject(error) : make()), error });
  const answering = (name, value) => ({ hook: (called, make) => (called === name ? value : make()) });
  const refused = (code) => new OperationError(code, 'refused by this test');
  const invalid = (step, part) => ({ ...step, error: undefined, part, cause: step.error });
  const thrown = new Error('the constructor failed');
  const cases = {
    'the token check': { ...rejecting('admitTp1Authority', refused('tp1_authority_timeout')), evidence: 0 },
    'the seller commitment': { ...failing('createDevnetNativeCommitmentCapability', thrown), evidence: 0 },
    'the receipt reader': { ...invalid(failing('createAuthenticatedReceiptReader', refused('source-held')), 'delivery'), evidence: 0 },
    'the delivery context': { ...invalid(failing('createDemDeliveryContextRouteCaller', thrown), 'delivery'), evidence: 0 },
    'the delivery capability': { ...invalid(failing('createNativeDemDeliveryCapability', thrown), 'delivery'), evidence: 0 },
    'a delivery context that is no object': { ...invalid(answering('createDemDeliveryContextRouteCaller', undefined), 'delivery'), evidence: 0 },
    'a delivery capability that is no object': { ...invalid(answering('createNativeDemDeliveryCapability', undefined), 'delivery'), evidence: 0 },
    'an unbound authority': { ...failing('createDemDeliveryContextRouteCaller', refused('authority_unbound')), evidence: 0 },
    'a profile that is not admitted': { ...failing('createDemDeliveryContextRouteCaller', refused('profile_not_admitted')), evidence: 0 },
    'the evidence source': { ...rejecting('createKeylessEvidenceSource', refused('source-held')), evidence: 0 },
    'an evidence source that is no object': { ...invalid(answering('createKeylessEvidenceSource', Promise.resolve({})), 'evidence'), evidence: 0 },
    'the evidence consumer': { ...invalid(failing('createNativePaymentEvidenceConsumer', new TypeError('not admitted')), 'evidence'), evidence: 1 },
    'an evidence consumer that is not admitted': { ...failing('createNativePaymentEvidenceConsumer', refused('profile_not_admitted')), evidence: 1 },
    'an evidence consumer that is no object': { ...invalid(answering('createNativePaymentEvidenceConsumer', null), 'evidence'), evidence: 1 },
    'the protocol': { protocol: thrown, error: thrown, evidence: 1 },
  };
  for (const [label, { hook = null, protocol, error, part, cause, evidence }] of Object.entries(cases)) {
    const buyer = await world.linkBuyer(), before = await effects(world), rows = purchaseRows(world);
    const sources = evidenceSources(world).length;
    world.hooks.native = hook;
    if (protocol) world.hooks.beforeProtocol = () => { throw protocol; };
    const failure = await refusal(prepare(world, buyer));
    if (part) assert.deepEqual([failure.code, failure.details, failure.cause], ['native_capability_invalid', { part }, cause], label);
    else assert.equal(failure, error, label);
    const opened = evidenceSources(world).slice(sources);
    assert.equal(opened.length, evidence, `${label}: evidence sources built`);
    const own = world.captured.sources.at(-1).sourceCapability;
    for (const source of [own, ...opened]) assert.equal(await sourceClosed(source), true, `${label}: a source stayed open`);
    assert.deepEqual([purchaseRows(world), await effects(world)], [rows, before], label);
    world.hooks.native = world.hooks.beforeProtocol = null;
    const fresh = await world.openSession(buyer);
    assert.notEqual(fresh.sourceCapability, own, `${label}: the next call builds anew`);
    assert.equal(await sourceClosed(evidenceSources(world).at(-1)), false);
  }
});

test('an evidence source is closed exactly once, and a close that fails is logged and never rejects', async () => {
  const logs = [], logger = createLogger({ level: 'debug', sink: (line) => logs.push(JSON.parse(line)) });
  const consumer = { ok: true };
  const { capabilities, ask, sources } = plainNative({ createNativePaymentEvidenceConsumer: () => { if (!consumer.ok) throw new TypeError('no'); return {}; } }, { logger });
  await ask({ session: 'a' });
  await ask({ session: 'open' });
  await Promise.all([capabilities.closeSession('a'), capabilities.closeSession('a')]);
  assert.deepEqual(sources.map(({ closes }) => closes), [1, 0], "the other session's source stays open");
  consumer.ok = false;
  await assert.rejects(ask({ session: 'b' }), { code: 'native_capability_invalid' });
  await capabilities.closeSession('b');
  // Dropped while its source is being made, and then its build fails too.
  const late = refusal(ask({ session: 'late' }));
  await capabilities.closeSession('late');
  assert.equal((await late).code, 'native_capability_invalid');
  consumer.ok = true;
  await ask({ session: 'c' });
  sources[4].close = async () => { sources[4].closes += 1; throw new OperationError('source_close_failed', 'the source did not close'); };
  await capabilities.close();
  await capabilities.close();
  assert.deepEqual(sources.map(({ closes }) => closes), [1, 1, 1, 1, 1]);
  assert.deepEqual(logs.map(({ event, cause }) => [event, cause]), [['native_evidence_close_failed', 'source_close_failed']]);
  await assert.rejects(ask({ session: 'd' }), { code: 'native_capabilities_closed' });
  assert.equal(sources.length, 5, 'nothing is built after the process closed');

  // A dropped build that fails later leaves the one that replaced it to its session, which still closes it.
  const failures = [new TypeError('no')];
  const again = plainNative({ createNativePaymentEvidenceConsumer: () => { if (failures.length) throw failures.pop(); return {}; } });
  const old = refusal(again.ask()), dropped = again.capabilities.closeSession('a'), replacement = again.ask();
  assert.equal((await old).code, 'native_capability_invalid');
  await dropped;
  assert.equal(await again.ask(), await replacement);
  assert.deepEqual(again.sources.map(({ closes }) => closes), [1, 0]);
  await again.capabilities.close();
  assert.deepEqual(again.sources.map(({ closes }) => closes), [1, 1]);
});

test('a missing client part refuses with its name before native capabilities are built', async (t) => {
  const installed = { root: installedClient, nodeWallet: installedNodeWallet, receipts: installedReceipts };
  assert.deepEqual(NATIVE_SESSION_PARTS.map(({ name }) => name).sort(), Object.values(NATIVE_FUNCTIONS).flat().sort());
  for (const { part, name, namespace, member } of NATIVE_SESSION_PARTS) {
    const { [name]: real, ...rest } = installed[namespace];
    assert.equal(typeof real, 'function');
    const read = (value) => {
      const spaces = { ...installed, [namespace]: value };
      return readActivationSeams(spaces.root, { nodeWalletNamespace: spaces.nodeWallet, receiptsNamespace: spaces.receipts });
    };
    assert.equal(read(installed[namespace])[member], real);
    for (const value of [rest, { ...rest, [name]: 'no function' }]) {
      const seam = read(value);
      assert.equal(seam[member], null);
      assert.ok(seam.missing.some((entry) => entry.part === part && entry.name === name));
    }
    const spaces = { ...installed, [namespace]: rest };
    const world = await admittedSessionWorld(t, { appOptions: { purchaseClientNamespace: spaces.root, receiptsNamespace: spaces.receipts }, nodeWalletNamespace: spaces.nodeWallet });
    const buyer = await world.linkBuyer(), before = await effects(world);
    const refused = await refusal(prepare(world, buyer));
    assert.deepEqual([refused.code, refused.message, refused.details], ['sdk_part_missing', `sdk_part_missing: ${part} ${name}`, { part, name }]);
    assert.deepEqual([world.captured.native.length, world.captured.protocols.length, purchaseRows(world).length], [0, 0, 0], `${name}: nothing was made`);
    assert.equal(await sourceClosed(world.captured.sources[0].sourceCapability), true, `${name}: the session source closed`);
    assert.deepEqual(await effects(world), before);
    await world.close();
  }
  // The factory checks the functions it was given, also when the list says none is missing.
  const { ask, seen } = plainNative({ admitTp1Authority: undefined });
  await assert.rejects(ask(), { code: 'sdk_part_missing', message: 'sdk_part_missing: dacs-client admitTp1Authority' });
  assert.equal(seen.length, 0);
});

test('a missing entry refuses only the client function of its own part and name, also when that function is given', async () => {
  const name = 'admitTp1Authority', listed = (part) => plainNative({}, { missing: [{ part, name }] });
  assert.equal(Object.isFrozen(await listed('another-part').ask()), true, 'the same name in another part is another function');
  const { ask, seen } = listed('dacs-client');
  await assert.rejects(ask(), { code: 'sdk_part_missing', details: { part: 'dacs-client', name } });
  assert.equal(seen.length, 0);
});

test('the evidence source is built from the five keyless options only and holds no key', async (t) => {
  const world = await admittedSessionWorld(t);
  const { journal } = await world.openSession(await world.linkBuyer());
  const [{ options, result }] = calls(world, 'createKeylessEvidenceSource'), [protocol] = world.captured.protocols;
  assert.deepEqual(Object.keys(options).sort(), ['admission', 'feeCeilingOs', 'journal', 'owner', 'stopped']);
  assert.equal(options.journal, journal);
  assert.equal(options.owner, world.h.app.services.switchOn.owner);
  assert.deepEqual([options.admission, options.stopped, options.feeCeilingOs], [protocol.admission, protocol.stopped, protocol.feeCeilingOs]);
  const [{ options: consumer }] = calls(world, 'createNativePaymentEvidenceConsumer');
  assert.deepEqual(Object.keys(consumer).sort(), ['rpcUrl', 'sourceCapability']);
  assert.equal(consumer.sourceCapability, result.evidenceSourceCapability);
  assert.equal(consumer.rpcUrl, result.evidenceSourceCapability.pins.endpoint);
});

test("the payment capability is the session's one source capability and an endpoint that differs from the source's is refused", async () => {
  const own = plainNative();
  assert.equal((await own.ask()).nativeAgreementPayment, own.sourceCapability);
  for (const rpcUrl of ['https://other.chain.invalid/', 'not a url', undefined]) {
    const { ask, seen } = plainNative();
    await assert.rejects(ask({ rpcUrl: rpcUrl ?? null }), { code: 'network_identity_mismatch' });
    assert.equal(seen.length, 0, 'nothing was made');
  }
  for (const pins of [{ endpoint: 'https://other.chain.invalid/' }, { network: 'demos-mainnet' }, { chainIdentity: 'd'.repeat(64) }]) {
    const { ask, sources, seen } = plainNative({}, { pins });
    await assert.rejects(ask(), { code: 'network_identity_mismatch' });
    assert.deepEqual(sources.map(({ closes }) => closes), [1], 'the evidence source closed once');
    assert.equal(seen.some(({ name }) => name === 'createNativePaymentEvidenceConsumer'), false);
  }
});

test('buyer access accepts only the session wallet while its account owns the wallet', async (t) => {
  const world = await admittedSessionWorld(t);
  const buyer = await world.linkBuyer(), other = await world.linkBuyer();
  await world.openSession(buyer);
  const { assertWallet } = world.captured.protocols[0].buyerAccess;
  assert.equal(assertWallet(buyer.wallet), undefined);
  const refuses = (value) => assert.throws(() => assertWallet(value), (error) => error instanceof OperationError && error.code === 'buyer_access_closed' && error.details === undefined, String(value));
  for (const value of [other.wallet, `0x${'1'.repeat(64)}`, '', undefined, null, 7, {}, [buyer.wallet], buyer.wallet.toUpperCase(), `${buyer.wallet} `]) refuses(value);
  world.h.app.db.prepare('UPDATE wallets SET account_id = ? WHERE address = ?').run(other.accountId, buyer.wallet);
  refuses(buyer.wallet);
  unlink(world, buyer);
  refuses(buyer.wallet);
  // An owner that cannot be read is refused in the same way.
  const { ask } = plainNative({}, { owned: () => { throw new Error('the database is closed'); } });
  const { buyerAccess } = await ask();
  assert.throws(() => buyerAccess.assertWallet('wallet'), { code: 'buyer_access_closed' });
});

test('a restart keeps one journal and rebuilds native capabilities for a new purchase over the reopened file', async (t) => {
  const world = await admittedSessionWorld(t, { settings: ROOM });
  const a = await world.linkBuyer(), b = await world.linkBuyer();
  await world.openSession(a);
  await world.openSession(b);
  const journal = JSON.stringify(await world.h.app.services.clientJournal.entries()), old = [...evidenceSources(world), ...world.captured.sources.map(({ sourceCapability }) => sourceCapability)];
  await world.restart();
  for (const source of old) assert.equal(await sourceClosed(source), true, 'the first process closed its sources');
  assert.equal((await prepare(world, a, 'after-restart')).created, true);
  const { clientJournal } = world.h.app.services;
  assert.equal(calls(world, 'createKeylessEvidenceSource').at(-1).options.journal, clientJournal);
  assert.equal(world.captured.sources.at(-1).options.journal, clientJournal);
  assert.equal(world.captured.protocols.at(-1).dacsProtocol.walletAgreement.journal, clientJournal);
  assert.deepEqual([evidenceSources(world).length, world.captured.sources.length], [3, 3], 'one new session');
  assert.equal(JSON.stringify(await clientJournal.entries()), journal, 'the journal is unchanged');
});

test('a prepared purchase is held before session reconstruction after restart', async (t) => {
  const world = await admittedSessionWorld(t);
  const buyer = await world.linkBuyer();
  const { prepared, approvalUrl } = await world.openSession(buyer), operationId = prepared.id;
  world.h.app.services.switchOn.reserveEffectIds({ operationId, accountId: buyer.accountId, wallet: buyer.wallet, effect: 'agreementIdentity' });
  await world.restart();
  const row = recoveryRow(world.h, operationId), before = await effects(world), saved = purchaseRows(world);
  const made = [world.captured.native.length, world.captured.sources.length, world.captured.protocols.length], reads = world.node.reads.length;
  for (const name of ['agreementIdentity', 'approve', 'protocolRecheck']) await assert.rejects(world.h.app.services.purchases[name]({ operationId, token: tokenOf(approvalUrl) }), HELD, name);
  assert.deepEqual([world.captured.native.length, world.captured.sources.length, world.captured.protocols.length], made, 'no session was built');
  assert.equal(world.node.reads.length, reads);
  assert.deepEqual([recoveryRow(world.h, operationId), await effects(world), purchaseRows(world)], [row, before, saved]);
});

test("the receipt reservation uses the host's two ceilings and mandate cap and refuses a receipt that does not match", async (t) => {
  let time = Date.now();
  const world = await paymentWorld(t, admittedSessionWorld, { now: () => time }), buyer = await world.linkBuyer();
  const { prepared } = await world.openSession(buyer);
  const [options] = world.captured.protocols, { protocol } = world.captured.serviceOptions[0], agreementHash = 'a'.repeat(64);
  const session = await paymentApproval(prepared, buyer.user.wallet, options);
  assert.deepEqual([options.receiptFeeCeilings, options.buyerMandateCapOs], [{ payFeeCeilingOs: PAID_WRITE_FEE_CEILING_OS, anchorFeeCeilingOs: PAID_WRITE_FEE_CEILING_OS }, '200000000000']);
  const withReceipt = (reservedMaximumOs, amountOs = prepared.terms.price.amountOs) => ({ ...prepared, terms: { ...prepared.terms, price: { ...prepared.terms.price, amountOs } },
    state: { ...prepared.state, protocol: { ...prepared.state.protocol, ...session, agreement: { hash: agreementHash }, ...(reservedMaximumOs === null ? {} : { sellerReceipt: { agreementHash, reservedMaximumOs: String(reservedMaximumOs) } }) } } });
  const price = BigInt(prepared.terms.price.amountOs), fee = 7n, ceilings = 2n * BigInt(PAID_WRITE_FEE_CEILING_OS), cap = BigInt(BUYER_MANDATE_CAP_OS);
  const accepts = (...receipt) => assert.equal(protocol.assertSellerReceiptReservation(withReceipt(...receipt), fee), undefined);
  const refuses = (...receipt) => assert.throws(() => protocol.assertSellerReceiptReservation(withReceipt(...receipt), fee), { code: 'seller_receipt_reservation_insufficient' });
  for (const reserved of [price + fee, price + ceilings / 2n, price + ceilings]) accepts(reserved);
  for (const reserved of [price + fee - 1n, price + ceilings + 1n, null]) refuses(reserved);
  // Near the cap, the cap is the upper end.
  const high = String(cap - 1000n);
  accepts(cap, high);
  refuses(cap + 1n, high);
  assert.throws(() => protocol.assertSellerReceiptReservation({ ...withReceipt(price + fee), state: { protocol: { ...session, agreement: { hash: 'b'.repeat(64) }, sellerReceipt: { agreementHash, reservedMaximumOs: String(price + fee) } } } }, fee),
    { code: 'seller_receipt_reservation_insufficient' });
  const lastStart = session.sessionBegin.scope.expiresAt - 7 * 60_000;
  await t.test('one millisecond before the last payment start', () => {
    time = lastStart - 1;
    accepts(price + fee);
  });
  await t.test('exactly seven minutes remain', () => {
    time = lastStart;
    accepts(price + fee);
  });
  await t.test('one millisecond after the last payment start', () => {
    time = lastStart + 1;
    assert.throws(() => protocol.assertSellerReceiptReservation(withReceipt(price + fee), fee), { code: 'payment_time_too_short' });
  });
});

test('the mandate cap is larger than both receipt ceilings together', () => {
  assert.ok(BigInt(BUYER_MANDATE_CAP_OS) > 2n * BigInt(PAID_WRITE_FEE_CEILING_OS));
});

test('closing a swept session or the process closes its evidence source before the node connection', async (t) => {
  const world = await admittedSessionWorld(t);
  const [a, b] = [await world.linkBuyer(), await world.linkBuyer()];
  const held = await world.openSession(a), [evidence] = evidenceSources(world), before = await effects(world);
  const relink = unlink(world, a);
  await world.openSession(b);
  assert.deepEqual([await sourceClosed(evidence), await sourceClosed(held.sourceCapability)], [true, true], 'the sweep closed both sources');
  relink();
  await world.openSession(a);
  assert.equal(evidenceSources(world).length, 3, 'the wallet linked again gets a new session');
  assert.equal(await sourceClosed(evidenceSources(world)[2]), false);

  // A session swept while its evidence source is still being made keeps its Agreement source open until that one has closed.
  const late = await world.linkBuyer(), entered = gate(), building = gate();
  world.hooks.native = (name, make) => {
    if (name !== 'createKeylessEvidenceSource') return make();
    world.hooks.native = null;
    entered.release();
    return building.promise.then(() => make());
  };
  const lost = refusal(prepare(world, late));
  await entered.promise;
  const own = world.captured.sources.at(-1).sourceCapability;
  unlink(world, late);
  await world.openSession(b);
  await prepare(world, await world.linkBuyer());
  assert.equal(await sourceClosed(own), false, 'the Agreement source waits for the evidence source');
  building.release();
  assert.equal((await lost).code, 'not_found');
  const lateEvidence = calls(world, 'createKeylessEvidenceSource').filter(({ options }) => options.admission === world.captured.sources.find(({ sourceCapability }) => sourceCapability === own).options.admission);
  assert.deepEqual([await sourceClosed(lateEvidence[0].result.evidenceSourceCapability), await sourceClosed(own)], [true, true]);

  // The process waits in the same way before it closes the node connection.
  const last = await world.linkBuyer(), started = gate(), finishing = gate();
  world.hooks.native = (name, make) => {
    if (name !== 'createKeylessEvidenceSource') return make();
    started.release();
    return finishing.promise.then(() => make());
  };
  const stopped = refusal(prepare(world, last)), { owner } = world.h.app.services.switchOn;
  await started.promise;
  // The restart closes the whole process first, and the reopened one keeps the folder in which the sources look for a stop.
  const after = await effects(world), closing = world.restart();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(owner.currentLocal().endpoint, `${NODE_ORIGIN}/`, 'the node connection is still open');
  assert.equal(await sourceClosed(world.captured.sources.at(-1).sourceCapability), false);
  finishing.release();
  await closing;
  assert.equal((await stopped).code, 'not_found');
  assert.throws(() => owner.currentLocal());
  const every = [...evidenceSources(world), ...world.captured.sources.map(({ sourceCapability }) => sourceCapability)];
  const answers = await Promise.all(every.map((source) => source.observeBinding().then(() => 'open', ({ code }) => code)));
  assert.deepEqual(answers, every.map(() => 'transport_closed'));
  assert.deepEqual(after, before, 'opening and closing sessions had no effect');
});

test('two first purchase calls for one session build one evidence source', async (t) => {
  const world = await admittedSessionWorld(t), buyer = await world.linkBuyer();
  const [first, second] = await Promise.all([prepare(world, buyer), prepare(world, buyer)]);
  assert.equal(first.operation.id, second.operation.id);
  assert.equal(purchaseRows(world).length, 1);
  assert.deepEqual([calls(world, 'createKeylessEvidenceSource').length, world.captured.sources.length, world.captured.protocols.length], [1, 1, 1]);
  const { ask, sources } = plainNative();
  const [one, two] = await Promise.all([ask(), ask()]);
  assert.equal(one, two);
  assert.equal(sources.length, 1);
});

test('native capabilities asked again with another binding are refused and the first ones stay', async () => {
  const { capabilities, ask, sources } = plainNative();
  const first = await ask();
  assert.deepEqual(Object.keys(first).sort(), ['buyerAccess', 'buyerMandateCapOs', 'demDeliveryContext', 'nativeAgreementPayment', 'nativeDemDelivery', 'nativePaymentEvidence',
    'nativeSellerCommitment', 'receiptFeeCeilings']);
  assert.ok(Object.isFrozen(first));
  await assert.rejects(ask({ admission: { binding: {}, currentLocal() {} } }), { code: 'native_capabilities_changed' });
  assert.equal(await ask(), first);
  assert.deepEqual(sources.map(({ closes }) => closes), [0]);
  await capabilities.close();
});

test('a paid prepare signs and sends nothing when the recovery gate has failed', async (t) => {
  const world = await admittedSessionWorld(t), buyer = await world.linkBuyer();
  const signatures = t.mock.method(buyer.user.wallet, 'signHex').mock, before = await effects(world);
  world.h.app.db.exec('CREATE TRIGGER no_reservation BEFORE INSERT ON purchase_session_recovery BEGIN SELECT RAISE(ABORT, \'the recovery gate has failed\'); END');
  assert.throws(() => world.h.app.services.switchOn.reserveEffectIds({ operationId: 'pur_AAAAAAAAAAAAAAAA', accountId: buyer.accountId, wallet: buyer.wallet, effect: 'approve' }));
  // The purchase and its recovery row are saved together, so without the row there is no purchase either.
  await assert.rejects(prepare(world, buyer), /the recovery gate has failed/);
  assert.deepEqual(purchaseRows(world), []);
  assert.deepEqual([await effects(world), signatures.callCount()], [before, 0]);
  world.h.app.db.exec('DROP TRIGGER no_reservation');
  const { created, operation } = await prepare(world, buyer);
  assert.deepEqual([created, operation.status], [true, 'agreement_pending']);
  assert.deepEqual([await effects(world), signatures.callCount()], [before, 0]);
});

test('a call for a wallet its account no longer owns builds no native capability', async (t) => {
  const world = await admittedSessionWorld(t), buyer = await world.linkBuyer();
  unlink(world, buyer);
  const reads = world.node.reads.length;
  for (const args of [world.prepareArgs(buyer), { ...world.prepareArgs(buyer), walletAddress: buyer.wallet }]) {
    await assert.rejects(world.h.app.services.purchases.prepare(args), { code: 'not_found' });
  }
  assert.deepEqual([world.captured.native.length, world.captured.sources.length, world.node.reads.length - reads], [0, 0, 0]);
});

test('a repeated paid prepare returns the same purchase and builds nothing new', async (t) => {
  const world = await admittedSessionWorld(t), buyer = await world.linkBuyer();
  const first = await prepare(world, buyer), made = world.captured.native.length, rows = databaseRows(world.h.app.db);
  const again = await prepare(world, buyer);
  assert.deepEqual([again.created, again.operation.id, again.approvalUrl], [false, first.operation.id, first.approvalUrl]);
  assert.deepEqual([world.captured.native.length, world.captured.sources.length, world.captured.protocols.length], [made, 1, 1]);
  assert.equal(databaseRows(world.h.app.db), rows);
});

test('a portal purchase action on a prepared purchase stays held before any listing check or client action', async (t) => {
  const recorder = recordingClient(), world = await admittedSessionWorld(t, { appOptions: { purchaseClientNamespace: recorder.purchaseClientNamespace } }), { purchases } = world.h.app.services;
  const buyers = [await world.linkBuyer(), await world.linkBuyer()];
  for (const buyer of buyers) Object.assign(buyer, await world.openSession(buyer));
  const verified = world.verifierCalls.length, before = await effects(world), rows = purchaseRows(world);
  for (const { accountId, wallet, prepared, approvalUrl } of buyers) {
    const args = { operationId: prepared.id, token: tokenOf(approvalUrl), address: wallet };
    const page = await postJson(world.h, `/portal/api/purchase/${prepared.id}/challenge`, { token: args.token, address: wallet });
    assert.deepEqual([page.status, page.body.error], [409, HELD.code]);
    await assert.rejects(purchases.issueApprovalChallenge(args), HELD);
    const saved = databaseRows(world.h.app.db), row = recoveryRow(world.h, prepared.id);
    assert.deepEqual([row.state, row.revision], ['active', 1], 'the row that prepare saved');
    for (const action of SESSION_BEGIN_ACTIONS) {
      for (const named of [accountId, 'another']) {
        await assert.rejects(composition.invokeBuyerBegin(purchases, { accountId: named, wallet, action, args }), HELD, `${action}: the hold answers before the buyer is compared`);
        assert.deepEqual([recoveryRow(world.h, prepared.id), databaseRows(world.h.app.db)], [row, saved], `${action}: nothing was reserved`);
      }
    }
  }
  assert.equal(world.verifierCalls.length, verified, 'no Listing was verified');
  assert.deepEqual([...new Set(recorder.calls.filter(({ reader }) => !reader).map(({ name }) => name))], ['prepare'], "no session service was asked for a later action");
  assert.deepEqual([await effects(world), purchaseRows(world)], [before, rows]);

  // The begin entry belongs to the exact facade of a running composition.
  const { accountId, wallet, prepared, approvalUrl } = buyers[0];
  const request = { accountId, wallet, action: 'agreementBeginRequest', args: { operationId: prepared.id, token: tokenOf(approvalUrl), address: wallet } };
  for (const handle of [{ ...purchases }, Object.freeze({}), null, undefined]) await assert.rejects(composition.invokeBuyerBegin(handle, request), TypeError);
  await world.close();
  await assert.rejects(composition.invokeBuyerBegin(purchases, request), TypeError);
  assert.equal(world.verifierCalls.length, verified);
});

test("a correct, verified testnet DEM Listing can be prepared once and stays unpaid, and one that also accepts an unknown rail is refused by the client", async (t) => {
  assert.equal(purchasePathHeld(), true);
  const world = await verifiedListingWorld(t), { h, node, origins, listing, unknownRail } = world, { purchases } = h.app.services;
  await assertListingPayable(world);
  const user = await linkedUser(h), signatures = t.mock.method(user.wallet, 'signHex').mock, args = { ...prepareArgs(h, user), ...listing };
  const refused = await refusal(purchases.prepare({ ...args, ...unknownRail, idempotencyKey: 'unknown-rail' }));
  assert.equal(refused.code, 'listing_not_transactable');
  assert.deepEqual(refused.details.checks.filter(({ ok }) => !ok).map(({ name }) => name), ['standard-reader-verified']);
  assert.match(refused.details.checks.find(({ ok }) => !ok).detail, /unknown-rail/);
  const purchase = () => h.app.db.prepare("SELECT * FROM operations WHERE kind = 'purchase'").all();
  assert.equal(purchase().length, 0);
  const { operation, approvalUrl } = await purchases.prepare(args);
  assert.deepEqual(purchase().map(({ id, status }) => [id, status]), [[operation.id, 'agreement_pending']]);
  const rows = databaseRows(h.app.db), before = node.reads.length;
  const later = PURCHASE_SERVICE_ACTIVE.filter((name) => name !== 'prepare');
  assert.equal(later.length, 18);
  for (const name of later) await assert.rejects(purchases[name]({ operationId: operation.id, token: tokenOf(approvalUrl) }), HELD, name);
  assert.equal(databaseRows(h.app.db), rows, 'no later action wrote a row');
  assert.equal(node.reads.length, before);
  assert.deepEqual(node.reads.filter((name) => /write|send|broadcast|confirm/i.test(name)), []);
  assert.deepEqual(origins.filter((origin) => ![NODE_ORIGIN, h.chain.url, h.directory.url].includes(origin)), [], 'no seller request');
  assert.deepEqual([signatures.callCount(), countRows(h, 'relay_capabilities'), countRows(h, 'agreement_create_deliveries')], [0, 0, 0]);
});

test('Start and Pay are both refused while purchases are held, and nothing is signed or sent', async (t) => {
  const world = await admittedSessionWorld(t, { settings: { intentApproval: 'on' } }), buyer = await world.linkBuyer(), { ops, switchOn } = world.h.app.services;
  const signatures = ['signHex', 'signBytes'].map((name) => t.mock.method(buyer.user.wallet, name).mock);
  const { prepared, approvalUrl } = await world.openSession(buyer), rows = databaseRows(world.h.app.db), before = await effects(world);
  const holder = { token: tokenOf(approvalUrl), address: buyer.wallet }, signed = signatures.map((mock) => mock.callCount());
  const post = (step, body = holder) => postJson(world.h, `/portal/api/purchase/${prepared.id}/${step}`, body);
  // A complete body on each of the six Start routes stops at the hold, before any client step or reservation. Each request reads the purchase once before it, for a link that has ended.
  const reads = t.mock.method(ops, 'getByHandoff').mock, entered = world.captured.protocols.length, row = recoveryRow(world.h, prepared.id);
  assert.deepEqual([row.state, row.revision], ['active', 1], 'the row that prepare saved');
  for (const [index, step] of START_ROUTES.entries()) {
    const answer = await post(step, startBody(step, holder));
    assert.deepEqual([answer.status, answer.body.error, membersIn(answer.body, ['start', 'agreement', 'delegation', 'identity', 'delivery'])], [409, HELD.code, []], step);
    assert.deepEqual([reads.callCount(), switchOn.starts.current(prepared.id), recoveryRow(world.h, prepared.id)], [index + 1, null, row], step);
    assert.deepEqual([databaseRows(world.h.app.db), await effects(world), signatures.map((mock) => mock.callCount())], [rows, before, signed], step);
  }
  assert.equal(world.captured.protocols.length, entered);
  for (const step of ['agreement/identity', 'handoff']) {
    const answer = await post(step);
    assert.deepEqual([answer.status, answer.body.error], [409, HELD.code], step);
    assert.deepEqual(membersIn(answer.body, ['start', 'signRequest', 'payload', 'relayAccess']), [], step);
  }
  assert.deepEqual([databaseRows(world.h.app.db), await effects(world), signatures.map((mock) => mock.callCount())], [rows, before, signed]);
});

test('a purchase prepared while the purchase path is held caused no signature, wallet request, broadcast, seller request or payload, and each of the other eighteen purchase actions on it is refused', async (t) => {
  assert.equal(purchasePathHeld(), true);
  const world = await admittedSessionWorld(t, { settings: { intentApproval: 'on' } }), { h } = world, { purchases } = h.app.services;
  const [first, second] = [await world.linkBuyer(), await world.linkBuyer()];
  const signatures = [first, second].map(({ user }) => t.mock.method(user.wallet, 'signHex').mock), before = await effects(world);
  const prepared = await prepare(world, first);
  assert.deepEqual([prepared.created, prepared.operation.status], [true, 'agreement_pending']);
  const { accountId, protocol, ...asked } = world.prepareArgs(second);
  const answer = await tool(h, second.user, 'prepare_purchase', { ...asked, protocol });
  assert.equal(answer.error, undefined);
  assert.equal(accountId, accountOf(h, second.user));
  assert.deepEqual(purchaseRows(world).map(({ status }) => status), ['agreement_pending', 'agreement_pending']);
  const pages = await Promise.all([[prepared.operation.id, prepared.approvalUrl], [answer.operationId, answer.approvalUrl]].map(([id, url]) => postJson(h, `/portal/api/purchase/${id}/view`, { token: tokenOf(url) })));
  assert.deepEqual(pages.map(({ status }) => status), [200, 200]);
  assert.deepEqual(membersIn([prepared, answer, pages], ['payload', 'relayAccess', 'signRequest', 'start']), []);
  const now = await effects(world);
  for (const [name, value] of Object.entries(before)) assert.deepEqual(now[name], value, `preparing changed ${name}`);
  assert.deepEqual(signatures.map((mock) => mock.callCount()), [0, 0], 'signatures');

  // Every later action, on the service and over the saved CREATE route: refused before the recovery gate can reserve anything.
  const later = PURCHASE_SERVICE_ACTIVE.filter((name) => name !== 'prepare'), rows = databaseRows(h.app.db);
  const made = [world.captured.native.length, world.captured.sources.length, world.node.reads.length];
  assert.equal(later.length, 18);
  const args = { operationId: prepared.operation.id, token: tokenOf(prepared.approvalUrl), address: first.wallet };
  for (const name of later) {
    await assert.rejects(purchases[name](args), HELD, name);
    assert.equal(databaseRows(h.app.db), rows, `${name}: a row changed`);
  }
  const create = await postJson(h, `/portal/api/purchase/${args.operationId}/agreement-create/challenge`, { token: args.token, start: 'start' });
  assert.deepEqual([create.status, create.body.error], [409, HELD.code]);
  assert.equal(databaseRows(h.app.db), rows);
  assert.deepEqual([world.captured.native.length, world.captured.sources.length, world.node.reads.length], made, 'no session opened');
  assert.deepEqual([await effects(world), signatures.map((mock) => mock.callCount())], [before, [0, 0]]);
});

test("while the purchase path is held the page's automatic recheck of a prepared purchase only reads, with this server's own protocol and purchase service", async (t) => {
  let rechecks = 0;
  const purchaseClientNamespace = sessionProtocolClient(installedClient, { recheck: async (operation) => { rechecks += 1; return operation; } });
  const world = await admittedSessionWorld(t, { settings: { portalAutoAdvance: 'on', intentApproval: 'off' }, appOptions: { purchaseClientNamespace } });
  const { prepared, approvalUrl } = await world.openSession(await world.linkBuyer()), before = await effects(world), rows = purchaseRows(world);
  const post = () => postJson(world.h, `/portal/api/purchase/${prepared.id}/auto/recheck`, { token: tokenOf(approvalUrl) });
  for (let read = 0; read < 2; read += 1) {
    const { status, body } = await post();
    assert.deepEqual([status, body.error, body.verification?.outcome], [200, undefined, 'readback_only']);
  }
  assert.equal(rechecks, 0, 'recheck calls');
  assert.deepEqual([await effects(world), purchaseRows(world)], [before, rows]);
  await world.restart();
  const { status, body } = await post();
  assert.deepEqual([status, body.error, body.verification?.outcome], [200, undefined, 'readback_only']);
  assert.equal(rechecks, 0, 'recheck calls after the restart');
  assert.deepEqual([await effects(world), purchaseRows(world)], [before, rows]);
});

test("a prepared purchase's page still opens for its buyer after a restart, and once the wallet is unlinked its account still reads the status and evidence but nothing it can act on", async (t) => {
  const world = await admittedSessionWorld(t), buyer = await world.linkBuyer();
  const { prepared, approvalUrl } = await world.openSession(buyer);
  await world.restart();
  const made = [world.captured.native.length, world.captured.sources.length, world.captured.protocols.length], rows = purchaseRows(world), before = await effects(world);
  const view = () => postJson(world.h, `/portal/api/purchase/${prepared.id}/view`, { token: tokenOf(approvalUrl) });
  const verify = () => world.h.app.services.purchases.verifyDeal({ accountId: buyer.accountId, operationId: prepared.id });
  const page = await view();
  assert.deepEqual([page.status, page.body.error, page.body.status], [200, undefined, 'agreement_pending']);
  assert.equal((await verify()).verification.outcome, 'readback_only');
  assert.deepEqual([[world.captured.native.length, world.captured.sources.length, world.captured.protocols.length], purchaseRows(world), await effects(world)], [made, rows, before]);
  assert.equal(world.captured.passive.at(-1).passiveOnly, true);
  unlink(world, buyer);
  const { purchases } = world.h.app.services, { operation, approvalUrl: link } = purchases.status(buyer.accountId, prepared.id);
  assert.deepEqual([operation.id, operation.status, link], [prepared.id, 'agreement_pending', null]);
  assert.equal(purchases.portalEvidence(operation).actionable, false);
  assert.equal((await view()).status, 404);
  await assert.rejects(verify(), { code: 'not_found' });
  const other = await world.linkBuyer();
  assert.throws(() => purchases.status(other.accountId, prepared.id), { code: 'not_found' });
});

test('a status read of a held purchase through an open session changes no record and no wallet state, and one that cannot be made is no payment result', async (t) => {
  const world = await admittedSessionWorld(t), buyer = await world.linkBuyer(), { h } = world;
  const { prepared } = await world.openSession(buyer), operationId = prepared.id;
  h.app.services.switchOn.reserveEffectIds({ operationId, accountId: buyer.accountId, wallet: buyer.wallet, effect: 'prepareHandoff' });
  h.app.db.prepare("UPDATE operations SET status = 'payment_handoff' WHERE id = ?").run(operationId);
  const rows = databaseRows(h.app.db), before = await effects(world), read = () => toolRaw(h, buyer.user, 'get_purchase_status', { operationId });
  const answer = await read();
  assert.equal(answer.structuredContent.status, 'payment_handoff');
  assert.equal(h.app.services.purchases.status(buyer.accountId, operationId).operation.status, 'payment_handoff');
  assert.deepEqual([databaseRows(h.app.db), await effects(world)], [rows, before]);
  // Without a startup binding there is no reader: the answer names no status at all.
  world.node.chainIdentity = 'f'.repeat(64);
  await world.restart();
  const saved = purchaseRows(world), unread = await read();
  assert.equal(unread.isError, true);
  assert.equal(unread.structuredContent?.status, undefined);
  assert.doesNotMatch(unread.content[0].text, /not paid|unpaid|failed|cancelled/i);
  assert.deepEqual(purchaseRows(world), saved);
});

test("a session build that finishes late closes only its own evidence source and leaves the buyer's other wallet session usable", async (t) => {
  const world = await admittedSessionWorld(t, { settings: ROOM }), buyer = await world.linkBuyer(), second = await world.linkBuyer();
  // One account with two linked wallets: two sessions of one buyer.
  world.h.app.db.prepare('UPDATE wallets SET account_id = ? WHERE address = ?').run(buyer.accountId, second.wallet);
  const args = (wallet, key) => ({ ...world.prepareArgs(buyer, key), walletAddress: wallet }), { purchases } = world.h.app.services;
  const entered = gate(), building = gate();
  world.hooks.native = (name, make) => {
    if (name !== 'createKeylessEvidenceSource') return make();
    world.hooks.native = null;
    entered.release();
    return building.promise.then(() => make());
  };
  const late = refusal(purchases.prepare(args(buyer.wallet, 'late')));
  await entered.promise;
  unlink(world, buyer);
  assert.equal((await purchases.prepare(args(second.wallet, 'other'))).created, true);
  building.release();
  assert.equal((await late).code, 'not_found');
  const [own, other] = calls(world, 'createKeylessEvidenceSource').map(({ result }) => result.evidenceSourceCapability);
  assert.deepEqual([await sourceClosed(own), await sourceClosed(other)], [true, false]);
  assert.deepEqual(await Promise.all(world.captured.sources.map(({ sourceCapability }) => sourceClosed(sourceCapability))), [true, false]);
  assert.equal((await purchases.prepare(args(second.wallet, 'again'))).created, true, 'the other session still prepares');
  assert.deepEqual([world.captured.protocols.length, evidenceSources(world).length], [1, 2], 'and is reused');
});

const execFileAsync = promisify(execFile);

async function runIsolatedChild(relativePath, expectedTitle) {
  const childPath = fileURLToPath(new URL(relativePath, import.meta.url));
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  const { stdout, stderr } = await execFileAsync(process.execPath, ['--test', '--test-reporter=tap', childPath], {
    encoding: 'utf8',
    timeout: 120_000,
    env: childEnv,
  });
  assert.match(stdout, new RegExp(`ok 1 - ${expectedTitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`), `child output missing expected pass:\n${stdout}\n${stderr}`);
  assert.match(stdout, /# tests 1\b/, `child ran unexpected test count:\n${stdout}`);
  assert.match(stdout, /# pass 1\b/, `child did not pass:\n${stdout}`);
  assert.match(stdout, /# fail 0\b/, `child reported failures:\n${stdout}`);
}

test('a paid prepare with a signed fixture offer pins that seller and keeps the resolver empty before begin dispatch', async () => {
  assert.equal(purchasePathHeld(), true, 'parent file keeps the purchase hold closed');
  await runIsolatedChild(
    './helpers/native-session-seller-case.mjs',
    'a paid prepare with a signed fixture offer pins that seller and keeps the resolver empty before begin dispatch',
  );
});

test('the private begin entry refuses missing, switched-off, copied and closing purchase facades before dispatch or seller contact', async () => {
  assert.equal(purchasePathHeld(), true, 'parent file keeps the purchase hold closed');
  await runIsolatedChild(
    './helpers/begin-entry-refusals-case.mjs',
    'begin entry refuses missing, switched-off, copied and closing facades before dispatch or seller contact',
  );
});
