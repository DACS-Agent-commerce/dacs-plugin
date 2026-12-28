// Each buyer session's own seller transport: what it is built from, which purchase its resolver answers for, how it ends with
// the session and what the shipped purchase hold keeps shut. The app, its stores, the session registry, the node connection
// and the client's constructors are the real ones; the node is scripted and no seller is reached. The hold is never lifted
// here, so the sessions are opened through the composition's own private `openRecord`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import dns from 'node:dns/promises';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';

await import('./helpers/purchase-admission-hook.mjs');
const { setAdmission } = await import('./helpers/purchase-admission-double.mjs');

const SWITCH_ON = new URL('../src/sdk/switch-on.mjs', import.meta.url).href;
const observed = 'globalThis.testSellerSessions';
// [a line of the composition, the same line with its call observed]. Every value goes on unchanged unless a test sets a fault.
const SITES = [
  ['retireAll } = createBuyerSessions({', `retireAll } = ${observed}.registry(createBuyerSessions, {`],
  ['return owner.currentLocal();', `return ${observed}.local ?? owner.currentLocal();`],
  ['await admitTp1Authority({ binding, currentLocal });', `await ${observed}.admission(admitTp1Authority, { binding, currentLocal });`],
  ['isBuyerRecovery } = sellerGate,', `isBuyerRecovery } = ${observed}.gate(sellerGate),`],
  ['...sellerSessionInputs({ db,', `...${observed}.inputs(sellerSessionInputs, { db,`],
  ['boundary: effectBoundary({', `boundary: ${observed}.boundary(effectBoundary, {`],
];
registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (url !== SWITCH_ON) return loaded;
    let source = String(loaded.source);
    for (const [line, replacement] of SITES) {
      assert.equal(source.split(line).length, 2, `one place in the composition reads: ${line}`);
      source = source.replace(line, () => replacement);
    }
    return { ...loaded, source: `${source}\nexport { createDelegatedCommandsFor, sellerSessionParts };\n` };
  },
});

const { canonicalize, contentHash, sha256Hex } = await import('@kynesyslabs/dacs');
const installedClient = await import('@kynesyslabs/dacs-client');
const { OperationError, PAID_WRITE_FEE_CEILING_OS } = installedClient;
const { createDelegatedCommandsFor, sellerSessionParts } = await import(SWITCH_ON);
const { endpointProofFor } = await import('../src/sdk/seller-transport-inputs.mjs');
const { PURCHASE_SERVICE_ACTIVE, PURCHASE_SERVICE_PASSIVE, SESSION_BEGIN_ACTIONS, SESSION_RENEWALS } = await import('../src/sdk/activation-seams.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { startHarness } = await import('./helpers/harness.mjs');
const { AGREEMENT_PROFILE, tp1Node } = await import('./helpers/switch-on-world.mjs');
const { LISTING, SELLER, SELLER_ENDPOINT, admittedSessionWorld, verifiedListing } = await import('./helpers/admitted-session.mjs');

const HOUR = 3_600_000;
const OTHER_ENDPOINT = 'https://other.example';
const COMMITMENT = Object.freeze({ contentHash: 'c'.repeat(64), signer: SELLER.claim, committedAt: 1_700_000_000_000 });
const clone = (value) => structuredClone(value);
const refusalOf = (work) => work.then(() => assert.fail('the call was not refused'), (error) => error);
const sourceClosed = (source) => source.observeBinding().then(() => false, (error) => error?.code === 'transport_closed');

function gate() {
  let release, arrive;
  const released = new Promise((resolve) => { release = resolve; }), reached = new Promise((resolve) => { arrive = resolve; });
  return { release, reached, take() { arrive(); return released; } };
}

/** The terms and state of `buyer`'s purchase of LISTING for `jobId`, as the client saves them; `protocol` adds progress. */
function purchaseOf({ accountId, wallet }, jobId, protocol = {}) {
  const { listingId, listingVersion: version } = LISTING;
  return { terms: { buyer: { accountId, wallet }, seller: { claim: SELLER.claim, payee: SELLER.address }, network: 'demos-testnet', price: { amount: '2.5', amountOs: '2500000000' },
    listing: { listingId, version, contentHash: contentHash(LISTING), anchor: 'fixture' }, approvalExpiresAt: new Date(Date.now() + HOUR).toISOString(),
    protocol: { profile: AGREEMENT_PROFILE, jobId, sellerAgent: SELLER_ENDPOINT } }, state: { protocol: { stage: 'agreement-signing', listing: LISTING, ...protocol } } };
}

/**
 * The enabled app with everything a session build does recorded in `seen`: registries, admissions, session inputs, boundaries
 * and transports in the order they were made, and each session disposed of. A test may set `local` (what the node connection
 * then reports), `recovering` (the gate's answer to the resolver) and `faults` by step; each fault replaces that step's call.
 */
async function sessionWorld(t, options = {}) {
  const seen = globalThis.testSellerSessions = { registries: [], opens: 0, builds: 0, disposed: [], admissions: [], sessionInputs: [], boundaries: [], transports: [], services: 0,
    local: undefined, recovering: undefined, faults: {}, protocols: new WeakMap(),
    registry(create, given) {
      const made = create({ ...given, async build(args) {
        seen.builds += 1;
        const record = await given.build(args);
        await seen.faults.publication?.(record);
        return record;
      }, dispose(session) { seen.disposed.push(session); return given.dispose(session); } });
      const registry = { ...made, stopped: given.shuttingDown, openRecord(...args) { seen.opens += 1; return made.openRecord(...args); } };
      seen.registries.push(registry);
      return registry;
    },
    async admission(admit, given) {
      seen.admissions.push(given);
      return seen.faults.admission ? seen.faults.admission(admit, given) : admit(given);
    },
    gate: (real) => ({ readVerifiedSeller: real.readVerifiedSeller, isBuyerRecovery: (asked) => seen.recovering ?? real.isBuyerRecovery(asked) }),
    inputs(make, given) {
      const result = seen.faults.inputs ? seen.faults.inputs(make, given) : make(given);
      seen.sessionInputs.push({ given, result });
      return result;
    },
    boundary(make, given) {
      const result = seen.faults.boundary ? seen.faults.boundary(make, given) : make(given);
      seen.boundaries.push({ given, result });
      return result;
    } };
  const purchaseClientNamespace = { ...installedClient,
    createProtocolPurchases(given) {
      const protocol = installedClient.createProtocolPurchases(given);
      if (!given.passiveOnly) seen.protocols.set(given.admission, protocol);
      return protocol;
    },
    createSourceDemoSellerTransport(given) {
      const transport = seen.faults.transport ? seen.faults.transport(given) : installedClient.createSourceDemoSellerTransport(given);
      seen.transports.push({ given, transport });
      return transport;
    },
    createPurchaseService(given) {
      if (given.passiveOnly !== true && seen.faults.service) throw seen.faults.service();
      return installedClient.createPurchaseService(given);
    } };
  const world = await admittedSessionWorld(t, { ...options, appOptions: { purchaseClientNamespace } });
  let saved = 0;
  return Object.assign(world, { seen,
    openRecord: ({ accountId, wallet }) => seen.registries.at(-1).openRecord(accountId, wallet),
    recordOf: ({ accountId, wallet }) => seen.registries.at(-1).lookup(accountId, wallet),
    sessionOf: ({ accountId, wallet }) => JSON.stringify([accountId, wallet]),
    unlink: ({ wallet }) => world.h.app.db.prepare('DELETE FROM wallets WHERE address = ?').run(wallet),
    relink: ({ accountId, wallet }, challengeId) => world.h.app.services.accounts.linkWallet({ accountId, address: wallet, challengeId }),
    readPurchase: (...args) => world.h.app.services.switchOn.createSwitchOnEvidencePorts({ journal: world.h.app.services.clientJournal }).readPurchase(...args),
    /** Saves a purchase of LISTING for `buyer`; resolves nothing and returns `{ operation, handoffToken }`. */
    save(buyer, protocol) {
      const key = `seller-session-${++saved}`, { terms, state } = purchaseOf(buyer, `job-${key}`, protocol);
      return world.h.app.services.ops.createIdempotent({ accountId: buyer.accountId, kind: 'purchase', idempotencyKey: key, request: { key }, status: 'agreement_pending', terms,
        termsHash: contentHash(terms), jobId: terms.protocol.jobId, expiresAt: terms.approvalExpiresAt, state });
    },
    row: ({ accountId, id }) => world.h.app.services.ops.get(accountId, id) });
}

/** The purchase actions and begin steps that a session's own `service` has as a function, and those it has no member for. */
function sessionSteps(service) {
  const steps = [...PURCHASE_SERVICE_ACTIVE, ...SESSION_BEGIN_ACTIONS];
  return { present: steps.filter((name) => typeof service[name] === 'function'), absent: steps.filter((name) => !(name in service)) };
}

/** Asserts that `record`'s own resolver answers for the committed purchase `operation` and returns the answer. */
function selects(record, operation) {
  const found = record.transport.delegatedCommandsFor(operation);
  assert.deepEqual(Object.keys(found ?? {}), ['endpoint', 'approval']);
  assert.equal(found.endpoint, SELLER_ENDPOINT);
  return found;
}

/** Asserts that `record`, whose session ended, answers and makes nothing any more. */
function assertRetired(record, operation) {
  assert.equal(record.delegatedCommandsFor(operation), undefined);
  assert.equal(record.transport.delegatedCommandsFor(operation), undefined);
  assert.deepEqual([record.approvalReaderFor, record.boundary], [null, null]);
  assert.throws(() => record.admitted.currentLocal(), { code: 'tp1_local_binding_changed' });
}

test('each admitted buyer gets its own delegated seller transport', async (t) => {
  const world = await sessionWorld(t), { seen } = world;
  const [a, b] = [await world.linkBuyer(), await world.linkBuyer()];
  const [first, again] = await Promise.all([world.openRecord(a), world.openRecord(a)]), other = await world.openRecord(b);
  assert.equal(first, again, 'both first calls get the one record');
  assert.equal(await world.openRecord(a), first);
  assert.deepEqual([seen.builds, seen.admissions.length, seen.sessionInputs.length, seen.boundaries.length, seen.transports.length], [2, 2, 2, 2, 2]);

  for (const [index, [buyer, record]] of [[a, first], [b, other]].entries()) {
    const { given, transport } = seen.transports[index], { given: boundaryInputs, result: boundary } = seen.boundaries[index], { result: inputs } = seen.sessionInputs[index];
    assert.deepEqual([record.accountId, record.wallet, record.sources], [buyer.accountId, buyer.wallet, null]);
    assert.equal('protocol' in record, false);
    assert.equal(seen.protocols.get(record.admission), world.captured.serviceOptions[index].protocol, "the service got this buyer's protocol");
    assert.equal(world.recordOf(buyer), record, 'the action gate reads this very record');
    assert.equal(record.transport, transport);
    assert.equal(seen.admissions[index].binding, record.admission.binding);
    assert.equal(record.binding, record.admission.binding);
    assert.deepEqual(Object.keys(given).sort(), ['authority', 'binding', 'delegatedCommandsFor', 'effectBoundary', 'endpointProofFor', 'sessionPolicyFor']);
    for (const [name, value] of Object.entries({ authority: record.token, binding: record.admission.binding, sessionPolicyFor: inputs.sessionPolicyFor, endpointProofFor,
      effectBoundary: boundary, delegatedCommandsFor: record.delegatedCommandsFor })) assert.equal(given[name], value, name);
    for (const name of ['sessionPolicyFor', 'delegatedCommandsFor']) assert.equal(transport[name], record[name], name);
    assert.equal(transport.effectBoundary, record.boundary);
    assert.deepEqual([boundaryInputs.binding === record.admission.binding, boundaryInputs.currentLocal === record.admission.currentLocal, boundaryInputs.feeCeilingOs],
      [true, true, PAID_WRITE_FEE_CEILING_OS]);
    assert.equal(boundaryInputs.stopped, world.captured.serviceOptions[index].stopped);
    assert.deepEqual([Object.keys(boundary), Object.isFrozen(boundary)], [['signerFor'], true]);
    assert.throws(() => boundary.signerFor(), { code: 'session_signer_unsupported' });
    assert.equal(world.captured.protocols[index].dacsProtocol.sellerTransport, transport, 'that protocol was given this very transport');
    assert.equal(world.captured.serviceOptions[index].admission, record.admission);
  }
  for (const name of ['transport', 'token', 'boundary', 'delegatedCommandsFor', 'sessionPolicyFor', 'approvalReaderFor', 'service', 'verifier']) {
    assert.notEqual(first[name], undefined, name);
    assert.notEqual(first[name], other[name], `${name} is not shared`);
  }
  assert.notEqual(first.admission.binding, other.admission.binding);
  assert.equal('sellerSessionKeys' in world.h.app.services.switchOn, false);

  await t.test('each lookup makes a new approval reader for that purchase, which answers from the store', () => {
    seen.recovering = true;
    const [mine, second] = [world.save(a, { commitment: COMMITMENT }).operation, world.save(a, { commitment: COMMITMENT, sessionBegin: { approvalSnapshot: { signedRev: null } } }).operation];
    const [one, two] = [selects(first, mine).approval, selects(first, mine).approval];
    assert.notEqual(one, two);
    const missing = { current: false, code: 'approval_missing' };
    for (const reader of [one, two]) assert.deepEqual([reader.readBeginState(mine.id), reader.read(mine.id), reader.readBeginState(second.id)], [missing, missing, missing]);
    const { approval } = selects(first, second);
    assert.deepEqual([approval.readBeginState(second.id), approval.read(second.id), approval.readBeginState(mine.id)], [{ current: true }, missing, missing]);
    seen.recovering = undefined;
    assert.equal(first.delegatedCommandsFor(mine), undefined, 'outside a gated action there is no answer');
  });
  assert.equal(world.counters.sellerRequests, 0);
});

test('a session build that fails at any step publishes nothing, closes only its own source once and can be repeated', async (t) => {
  const world = await sessionWorld(t), { seen, captured } = world;
  const other = await world.linkBuyer(), kept = await world.openRecord(other), rows = () => databaseRows(world.h.app.db);
  const failure = new Error('TEST-step-failed'), fails = () => { throw failure; };
  const steps = { admission: [fails, (error) => error.code === 'tp1_authority_failed' && error.cause === failure], inputs: [fails], boundary: [fails], transport: [fails],
    service: [() => failure], publication: [fails],
    'a policy that is no function': ['inputs', (make, given) => ({ ...make(given), sessionPolicyFor: null }), (error) => error instanceof TypeError] };
  for (const [name, spec] of Object.entries(steps)) {
    const [step, fault, matches = (error) => error === failure] = typeof spec[0] === 'string' ? spec : [name, ...spec];
    const buyer = await world.linkBuyer(), before = rows(), disposed = seen.disposed.length, sources = captured.sources.length;
    seen.faults = { [step]: fault };
    const error = await refusalOf(world.openRecord(buyer));
    assert.ok(matches(error), `${name}: ${error}`);
    seen.faults = {};
    assert.equal(world.recordOf(buyer), null, name);
    assert.deepEqual(seen.disposed.slice(disposed), [world.sessionOf(buyer)], name);
    assert.deepEqual([captured.sources.length, await sourceClosed(captured.sources[sources].sourceCapability)], [sources + 1, true], name);
    assert.equal(rows(), before, `${name}: nothing was written`);
    const admissions = seen.admissions.length, record = await world.openRecord(buyer);
    assert.equal(seen.admissions.length, admissions + 1, 'the next call is admitted again');
    assert.equal(world.recordOf(buyer), record);
  }
  assert.equal(world.recordOf(other), kept);
  assert.equal(await sourceClosed(captured.sources[0].sourceCapability), false, "the other buyer's source stays open");
});

test('a foreign binding cannot construct a buyer transport', async (t) => {
  const world = await sessionWorld(t), { seen } = world, { createSourceDemoSellerTransport } = installedClient;
  const [a, b, c] = [await world.linkBuyer(), await world.linkBuyer(), await world.linkBuyer()];
  const [mine, foreign] = [await world.openRecord(a), await world.openRecord(b)], { given } = seen.transports[0];
  assert.ok(createSourceDemoSellerTransport(given), 'the unchanged inputs pass');
  for (const binding of [foreign.admission.binding, { ...mine.admission.binding }]) {
    assert.throws(() => createSourceDemoSellerTransport({ ...given, binding }), { code: 'authority_unbound' });
  }
  for (const effectBoundary of [undefined, {}, { signerFor: 'text' }]) assert.throws(() => createSourceDemoSellerTransport({ ...given, effectBoundary }), TypeError);

  // The same faults on the way into the composition's own call: nothing is published.
  const swapped = (changed) => (inputs) => createSourceDemoSellerTransport({ ...inputs, ...changed });
  for (const [name, fault, code] of [['another binding', { binding: mine.admission.binding }, 'authority_unbound'], ['another token', { authority: mine.token }, 'authority_unbound'],
    ['another boundary', { effectBoundary: mine.boundary }], ['another policy', { sessionPolicyFor: mine.sessionPolicyFor }], ['another resolver', { delegatedCommandsFor: mine.delegatedCommandsFor }],
    ['no resolver', { delegatedCommandsFor: undefined }]]) {
    seen.faults = { transport: swapped(fault) };
    const error = await refusalOf(world.openRecord(c));
    assert.ok(code ? error.code === code : error instanceof TypeError && /does not carry the inputs/.test(error.message), `${name}: ${error}`);
    assert.equal(world.recordOf(c), null, name);
  }
  // The node connection changes while the session is admitted.
  const { local } = world.h.app.services.switchOn.owner;
  seen.faults = { admission(admit, admission) { const admitted = admit(admission); seen.local = { ...local, connectionId: 'TEST-other-connection' }; return admitted; } };
  assert.equal((await refusalOf(world.openRecord(c))).code, 'tp1_local_binding_changed');
  assert.equal(world.recordOf(c), null);
  Object.assign(seen, { local: undefined, faults: {} });
  const opened = await world.openRecord(c);
  assert.equal(world.recordOf(c), opened, 'the unchanged inputs open the session');
  assert.equal(world.counters.sellerRequests, 0);
});

// Two buyers with a committed purchase each and the resolver asked as inside a recovery, so an open session does answer.
async function twoBuyers(t) {
  const world = await sessionWorld(t), { seen } = world;
  const [a, b] = [await world.linkBuyer(), await world.linkBuyer()], records = [await world.openRecord(a), await world.openRecord(b)];
  const [rowA, rowB] = [world.save(a, { commitment: COMMITMENT }).operation, world.save(b, { commitment: COMMITMENT }).operation];
  seen.recovering = true;
  selects(records[0], rowA);
  selects(records[1], rowB);
  return { world, seen, a, b, recordA: records[0], recordB: records[1], rowA, rowB, sources: world.captured.sources.map(({ sourceCapability }) => sourceCapability) };
}

test('ending a wallet session retires its seller transport', async (t) => {
  const { world, seen, a, b, recordA, recordB, rowA, rowB, sources } = await twoBuyers(t);
  world.unlink(a);
  assert.equal(recordA.transport.delegatedCommandsFor(rowA), undefined, 'refused before any call noticed the unlinked wallet');
  assert.equal(world.recordOf(a), null);
  assertRetired(recordA, rowA);
  await assert.rejects(world.openRecord(a), { code: 'not_found' });
  world.relink(a, 'TEST-relinked');
  const reopened = await world.openRecord(a);
  for (const name of ['transport', 'token', 'boundary', 'delegatedCommandsFor', 'admission']) assert.notEqual(reopened[name], recordA[name], name);
  selects(reopened, rowA);
  assertRetired(recordA, rowA);
  assert.equal(world.recordOf(b), recordB, "the other buyer's session stays");
  selects(recordB, rowB);
  assert.deepEqual(seen.disposed.filter((session) => session === world.sessionOf(a)).length, 2, 'the open session and the refused one, once each');
  assert.deepEqual(await Promise.all(sources.map(sourceClosed)), [true, false]);
});

for (const [title, change] of [
  ['replacing a buyer binding retires the previous reader', (record) => { record.admission.binding = { ...record.admission.binding }; }],
  ['changing the local connection retires the previous reader', (record, seen, local) => { seen.local = { ...local, connectionId: 'TEST-other-connection' }; }],
]) {
  test(title, async (t) => {
    const { world, seen, a, b, recordA, recordB, rowA, rowB, sources } = await twoBuyers(t);
    const { approval } = selects(recordA, rowA), { local } = world.h.app.services.switchOn.owner;
    change(recordA, seen, local);
    assert.equal(recordA.transport.delegatedCommandsFor(rowA), undefined, 'refused before any call noticed the change');
    assert.equal(world.recordOf(a), null);
    seen.local = undefined;
    assertRetired(recordA, rowA);
    const reopened = await world.openRecord(a);
    assert.notEqual(reopened, recordA);
    assert.notEqual(reopened.admission.binding, recordA.admitted.binding);
    assert.notEqual(selects(reopened, rowA).approval, approval);
    assert.equal(await sourceClosed(sources[0]), true);
    assertRetired(recordA, rowA);
    assert.equal(world.recordOf(b), recordB);
    selects(recordB, rowB);
    assert.equal(await sourceClosed(sources[1]), false);
  });
}

test('closing the app retires every published buyer before closing the connection', async (t) => {
  const { world, seen, a, b, recordA, recordB, rowA, rowB } = await twoBuyers(t), { switchOn } = world.h.app.services;
  // Two more first opens are under way: one waits for its admission, one is built and waits to be published.
  const [c, d] = [await world.linkBuyer(), await world.linkBuyer()], admitting = gate(), publishing = gate();
  let unpublished;
  seen.faults = { async admission(admit, given) { const token = await admit(given); await admitting.take(); return token; } };
  const pending = [refusalOf(world.openRecord(c))];
  await admitting.reached;
  seen.faults = { async publication(record) { unpublished = record; await publishing.take(); } };
  pending.push(refusalOf(world.openRecord(d)));
  await publishing.reached;
  const admissions = seen.admissions.length;

  const closing = switchOn.close();
  // In the same turn, with the node connection still open, every published session has ended.
  assert.equal(switchOn.owner.currentLocal(), switchOn.owner.local);
  assertRetired(recordA, rowA);
  assertRetired(recordB, rowB);
  assert.deepEqual(seen.disposed.toSorted(), [a, b].map(world.sessionOf).toSorted());
  admitting.release();
  publishing.release();
  for (const error of await Promise.all(pending)) assert.deepEqual([error.name, error.code, error.cause], ['OperationError', 'not_found', undefined]);
  await closing;
  assert.throws(() => switchOn.owner.currentLocal(), { code: 'transport_closed' });
  assert.deepEqual(seen.transports.map(({ transport }) => transport), [recordA.transport, recordB.transport, unpublished.transport], 'the build that was still being admitted made none');
  assert.equal(unpublished.transport.delegatedCommandsFor(world.save(d, { commitment: COMMITMENT }).operation), undefined);
  assert.deepEqual([c, d].map(world.recordOf), [null, null]);
  assert.deepEqual(seen.disposed.toSorted(), [a, b, c, d].map(world.sessionOf).toSorted(), 'each session once');
  assert.deepEqual(await Promise.all(world.captured.sources.map(({ sourceCapability }) => sourceClosed(sourceCapability))), [true, true, true, true]);
  await assert.rejects(world.openRecord(a), (error) => ['not_found', 'tp1_authority_failed'].includes(error.code));
  assert.equal(seen.admissions.length, admissions, 'nothing is admitted after the close');
});

test('the real protocol factory receives every held session input and the matching transport', async (t) => {
  const world = await sessionWorld(t), { seen, captured } = world, { db, services: { purchases, ops, coordinates, chain, clientJournal } } = world.h.app;
  const buyers = [await world.linkBuyer(), await world.linkBuyer()], signatures = buyers.map(({ user }) => t.mock.method(user.wallet, 'signHex').mock);
  const NATIVE = ['demDeliveryContext', 'nativeAgreementPayment', 'nativeDemDelivery', 'nativePaymentEvidence', 'nativeSellerCommitment', 'sellerTransport'];
  const made = (name, index) => captured.native.filter((call) => call.name === name)[index].result;
  const orders = [];
  for (const [index, buyer] of buyers.entries()) {
    const { prepared } = await world.openSession(buyer), record = world.recordOf(buyer), options = captured.protocols[index], { dacsProtocol } = options;
    orders.push(prepared.id);
    assert.equal(captured.protocols.length, index + 1, 'one factory call for each buyer');
    assert.deepEqual(Object.keys(options).sort(), ['admission', 'buyerAccess', 'buyerMandateCapOs', 'chain', 'coordinates', 'dacsProtocol', 'db', 'feeCeilingOs', 'fetchImpl', 'listingVerifier',
      'now', 'ops', 'receiptFeeCeilings', 'service', 'stopped', 'store']);
    const serviceOptions = captured.serviceOptions[index];
    for (const [name, value] of Object.entries({ admission: record.admission, db, ops, coordinates, chain: serviceOptions.chain, listingVerifier: record.verifier, stopped: serviceOptions.stopped,
      store: serviceOptions.store, now: serviceOptions.now, feeCeilingOs: PAID_WRITE_FEE_CEILING_OS, buyerMandateCapOs: '200000000000' })) assert.equal(options[name], value, name);
    assert.notEqual(options.chain, chain, "not the process's shared reader");
    for (const name of ['network', 'rpcOrigin', 'pinnedIdentity']) assert.equal(options.chain[name], chain[name], name);
    assert.deepEqual([options.receiptFeeCeilings, options.service], [{ payFeeCeilingOs: PAID_WRITE_FEE_CEILING_OS, anchorFeeCeilingOs: PAID_WRITE_FEE_CEILING_OS }, { kind: 'fixed-text' }]);
    assert.equal(options.buyerAccess.assertWallet(buyer.wallet), undefined);
    assert.throws(() => options.buyerAccess.assertWallet(buyers[1 - index].wallet), { code: 'buyer_access_closed' });

    assert.deepEqual(Reflect.ownKeys(dacsProtocol).sort(), ['closePayment', ...NATIVE, 'signedLane', 'walletAgreement']);
    assert.equal(dacsProtocol.signedLane({ operationId: prepared.id, kind: 'native' }), 'unsigned');
    assert.throws(() => dacsProtocol.signedLane({ operationId: prepared.id, kind: 'pay' }), { name: 'TypeError', message: 'signed_lane_kind_unknown' });
    assert.equal(typeof dacsProtocol.closePayment, 'function');
    const { walletAgreement } = dacsProtocol, { sourceCapability } = captured.sources[index];
    assert.deepEqual(Object.keys(walletAgreement).sort(), ['bridgeFor', 'journal', 'network', 'readAgreementDelivery', 'rpcUrl', 'sourceCapability']);
    assert.deepEqual([walletAgreement.journal === clientJournal, walletAgreement.sourceCapability === sourceCapability, walletAgreement.rpcUrl, walletAgreement.network],
      [true, true, sourceCapability.pins.endpoint, sourceCapability.pins.network]);
    for (const [name, value] of Object.entries({ demDeliveryContext: made('createDemDeliveryContextRouteCaller', index), nativeAgreementPayment: sourceCapability,
      nativeDemDelivery: made('createNativeDemDeliveryCapability', index), nativePaymentEvidence: made('createNativePaymentEvidenceConsumer', index),
      nativeSellerCommitment: made('createDevnetNativeCommitmentCapability', index), sellerTransport: seen.transports[index].transport })) assert.equal(dacsProtocol[name], value, name);
    assert.equal(record.transport, dacsProtocol.sellerTransport);
    assert.equal('protocol' in record, false);
    assert.equal(seen.protocols.get(record.admission), serviceOptions.protocol, 'the service got the protocol the factory returned');
    // The session's service is the client's over that protocol: its very readers, and its actions behind the hold.
    const client = captured.services.get(serviceOptions.protocol);
    assert.deepEqual(Object.keys(record.service), Object.keys(client));
    for (const name of PURCHASE_SERVICE_PASSIVE) assert.equal(record.service[name], client[name], name);
    assert.equal(prepared.terms.protocol.sellerAgent, SELLER_ENDPOINT);

    // Preparing captured no Listing for the seller gate, so the transport has no address for this purchase yet.
    assert.equal(world.verifierCalls.some(({ fresh }) => fresh === true), false);
    for (const { delegatedCommandsFor } of [record, record.transport]) assert.equal(delegatedCommandsFor(prepared), undefined);
  }
  const [one, two] = captured.protocols, [boundary, other] = seen.boundaries.map(({ result }) => result);
  for (const name of [...NATIVE, 'signedLane', 'closePayment']) assert.notEqual(one.dacsProtocol[name], two.dacsProtocol[name], `${name} is not shared`);
  const { operation: sameAccountOtherWallet } = ops.createIdempotent({ accountId: buyers[0].accountId, kind: 'purchase', subjectId: 'other',
    idempotencyKey: 'TEST-other-wallet', request: {}, status: 'agreement_pending', terms: { buyer: { accountId: buyers[0].accountId, wallet: buyers[1].wallet } },
    termsHash: 'ab'.repeat(32), state: {}, expiresAt: '2099-01-01T00:00:00.000Z' });
  const closing = (operationId, { accountId, wallet }) => ({ step: 'close', operationId, accountId, payer: wallet, network: chain.network, chainIdentity: chain.pinnedIdentity,
    payloadHash: 'e5'.repeat(32), payloadDigest: 'f6'.repeat(32), nonceFence: 0, ownEntry: null });
  for (const [index, protocol] of [one, two].entries()) {
    const { closePayment } = protocol.dacsProtocol, own = buyers[index], other = buyers[1 - index];
    assert.throws(() => closePayment(closing(orders[index], own)), { code: 'payment_close_refused' }, 'an own purchase reaches the closing action, which finds no payment');
    // A purchase of another session is not found, whichever buyer the question names.
    for (const named of [own, other]) assert.throws(() => closePayment(closing(orders[1 - index], named)), { code: 'not_found' });
    for (const input of [closing('pur_none', own), closing(undefined, own), undefined]) assert.throws(() => closePayment(input), { code: 'not_found' });
    assert.equal(protocol.dacsProtocol.signedLane({ operationId: orders[index], kind: 'native' }), 'unsigned');
    assert.throws(() => protocol.dacsProtocol.signedLane({ operationId: orders[1 - index], kind: 'native' }), { code: 'not_found' });
    assert.throws(() => protocol.dacsProtocol.signedLane({ operationId: 'pur_none', kind: 'native' }), { code: 'not_found' });
  }
  assert.throws(() => one.dacsProtocol.signedLane({ operationId: sameAccountOtherWallet.id, kind: 'native' }), { code: 'not_found' });
  assert.throws(() => one.dacsProtocol.closePayment(closing(sameAccountOtherWallet.id, { ...buyers[0], wallet: buyers[1].wallet })), { code: 'not_found' }, "the same account's other wallet");
  assert.notEqual(one.chain, two.chain, 'the chain reader is not shared');
  assert.notEqual(boundary, other);
  for (const effects of [boundary, other]) assert.deepEqual([Object.keys(effects), Object.isFrozen(effects)], [['signerFor'], true]);

  // The same inputs with one of them wrong stop before the factory, and the client itself takes no separate seller address.
  const { buildProtocolForBuyer } = sellerSessionParts.get(purchases), [{ accountId, wallet }] = buyers;
  for (const [label, changed] of Object.entries({ 'no receipt ceilings': { receiptFeeCeilings: undefined }, 'no mandate cap': { buyerMandateCapOs: undefined }, 'no buyer access': { buyerAccess: null },
    'a nested buyer access': { dacsProtocol: { ...one.dacsProtocol, buyerAccess: one.buyerAccess } }, 'a seller address': { dacsProtocol: { ...one.dacsProtocol, sellerEndpoint: undefined } },
    "another buyer's verifier": { listingVerifier: two.listingVerifier }, "another buyer's admission": { admission: two.admission } })) {
    assert.throws(() => buildProtocolForBuyer({ ...one, accountId, wallet, ...changed }), TypeError, label);
  }
  assert.throws(() => installedClient.createProtocolPurchases({ ...one, dacsProtocol: { ...one.dacsProtocol, sellerEndpoint: SELLER_ENDPOINT } }), { name: 'TypeError', message: 'sellerEndpoint is no longer accepted' });
  world.unlink(buyers[0]);
  await assert.rejects(purchases.prepare(world.prepareArgs(buyers[0])), { code: 'not_found' });
  assert.equal(captured.protocols.length, 2, 'no further factory call');
  assert.deepEqual([world.counters.sellerRequests, world.node.writes, captured.walletRequests, signatures.map((mock) => mock.callCount())], [0, [], [], [0, 0]]);
});

test("called directly with complete inputs, each session's own service holds all 17 client purchase actions, and the client's service under that hold reaches no seller, node or wallet", async (t) => {
  const world = await sessionWorld(t), { ops } = world.h.app.services;
  const buyers = [await world.linkBuyer(), await world.linkBuyer()], signatures = buyers.map(({ user }) => t.mock.method(user.wallet, 'signHex').mock);
  const lookups = t.mock.method(dns, 'lookup', async () => { throw new Error('TEST-no-network'); }).mock;
  syncBuiltinESMExports();
  const effects = () => [world.counters.sellerRequests, lookups.callCount(), world.node.writes, world.captured.walletRequests, signatures.map((mock) => mock.callCount())], NONE = [0, 0, [], [], [0, 0]];

  const clientActions = PURCHASE_SERVICE_ACTIVE.filter((name) => !SESSION_RENEWALS.includes(name));
  assert.equal(PURCHASE_SERVICE_ACTIVE.length, 19);
  assert.equal(clientActions.length, 17);
  const expectedHeld = Object.fromEntries(clientActions.map((action) => [action, action === 'prepare' ? 'resolved:agreement_pending' : 'refused:purchase_path_held']));
  const expectedDirect = {
    prepare: 'resolved:agreement_pending',
    issueApprovalChallenge: 'refused:agreement_payment_held',
    approve: 'refused:agreement_payment_held',
    prepareHandoff: 'refused:agreement_payment_held',
    nativePaymentLane: 'refused:native_payment_lane_held',
    reportWalletResult: 'refused:agreement_payment_held',
    cancel: 'resolved:cancelled',
    agreementIdentity: 'refused:network_identity_mismatch',
    agreementPlan: 'refused:network_identity_mismatch',
    agreementSubmit: 'refused:network_identity_mismatch',
    completionRequest: 'refused:invalid_state',
    completionCountersign: 'refused:invalid_state',
    protocolRecheck: 'resolved:agreement_pending',
    retireUnsentAgreementPlan: 'refused:dacs_protocol_unavailable',
    agreementDelegation: 'refused:network_identity_mismatch',
    agreementIdentityAccept: 'refused:network_identity_mismatch',
    agreementContextAccept: 'refused:network_identity_mismatch',
  };
  for (const buyer of buyers) {
    // The purchase to prepare again comes first: an account may hold only a few unpaid ones.
    const { prepared } = await world.openSession(buyer);
    const record = world.recordOf(buyer), probe = world.save(buyer), cancellable = world.save(buyer);
    for (const [service, expected] of [[record.service, expectedHeld], [world.captured.services.get(world.seen.protocols.get(record.admission)), expectedDirect]]) {
      const answers = {};
      for (const action of clientActions) {
        const { operation: { id }, handoffToken: token } = action === 'cancel' ? cancellable : probe;
        const args = {
          prepare: world.prepareArgs(buyer),
          issueApprovalChallenge: { operationId: id, token, address: buyer.wallet },
          approve: { operationId: id, token, challengeId: 'chg-test', signature: '00'.repeat(64) },
          prepareHandoff: { operationId: id, token },
          nativePaymentLane: { operationId: id, token, key: 'lane' },
          reportWalletResult: { operationId: id, token, walletError: 'declined' },
          cancel: { accountId: buyer.accountId, operationId: id },
          agreementIdentity: { operationId: id, token, address: buyer.wallet },
          agreementPlan: { operationId: id, token, signature: '00'.repeat(64), intentGeneratedAt: new Date().toISOString() },
          agreementSubmit: { operationId: id, token, agreementSignature: '00'.repeat(64), anchorSignature: '00'.repeat(64) },
          completionRequest: { operationId: id, token },
          completionCountersign: { operationId: id, token, bundleSignature: '00'.repeat(64), anchorSignature: '00'.repeat(64) },
          protocolRecheck: { operationId: id, token },
          retireUnsentAgreementPlan: { accountId: buyer.accountId, operationId: id },
          agreementDelegation: { operationId: id, token, delegationSignature: '00'.repeat(64) },
          agreementIdentityAccept: { operationId: id, token, presentationSignature: '00'.repeat(64) },
          agreementContextAccept: { operationId: id, token },
        }[action];
        try {
          const value = await service[action](args);
          answers[action] = `resolved:${value?.operation?.status ?? typeof value}`;
        } catch (error) {
          answers[action] = `refused:${error?.code ?? error?.name}`;
        }
        assert.deepEqual(effects(), NONE, action);
        // Once the client has answered, its purchase is ended, so that no later step is refused only for the number of unpaid ones.
        if (action === 'prepare' && service !== record.service) await service.cancel({ accountId: buyer.accountId, operationId: prepared.id });
      }
      assert.deepEqual(answers, expected);
      assert.equal(ops.get(buyer.accountId, probe.operation.id).status, 'agreement_pending');
    }
  }
});

test('off and refused startup expose no delegated transport', async (t) => {
  const seen = globalThis.testSellerSessions = { registry() { throw new Error('the composition is not built'); } };
  const off = await startHarness();
  t.after(() => off.close());
  assert.equal(off.app.services.switchOn, null);
  await assert.rejects(off.app.services.purchases.prepare({}), { code: 'sdk_purchases_off' });
  assert.equal(globalThis.testSellerSessions, seen);

  const node = tp1Node({ mode: 'unreachable' }), world = await sessionWorld(t, { node }), { switchOn, purchases } = world.h.app.services;
  assert.equal(switchOn.startupResult.ok, false);
  const buyer = await world.linkBuyer(), { operation: { id }, handoffToken } = world.save(buyer);
  node.mode = 'answer';
  const reads = node.reads.length, operation = world.readPurchase(id, handoffToken);
  assert.equal(operation.id, id, 'the passive read still answers');
  assert.equal(await switchOn.admittedBindingFor(operation), null);
  await assert.rejects(purchases.prepare(world.prepareArgs(buyer)), { code: switchOn.startupResult.failureCode });
  assert.deepEqual([world.seen.opens, world.seen.builds, world.seen.admissions.length, world.seen.transports.length, node.reads.length], [0, 0, 0, 0, reads]);
  assert.ok(await world.openRecord(buyer), 'the node would admit the buyer now');
});

/**
 * One resolver over scripted parts: a stored `row`, a `given` copy of it for the client's argument, the gate's answers and the
 * live session. `calls` counts what the resolver asked. Every approval reader it hands out throws when it is read.
 */
function resolverOver({ accountId = 'account-a', wallet = 'wallet-a', recovering = false } = {}) {
  const read = () => assert.fail('the resolver reads no approval');
  const local = { connectionId: `TEST-connection-${accountId}` }, binding = { localDigest: sha256Hex(canonicalize(local)) };
  const { terms, state } = purchaseOf({ accountId, wallet }, `job-${accountId}`, recovering ? { commitment: COMMITMENT } : {});
  const row = { id: `purchase-${accountId}`, kind: 'purchase', accountId, status: 'agreement_pending', terms: clone(terms), state: clone(state) };
  const world = { row, given: clone(row), local, current: true, owner: accountId, recovering, capture: { ...verifiedListing(SELLER.claim), listingId: LISTING.listingId, version: LISTING.listingVersion }, late: null, atPredicate: null, readers: [] };
  world.calls = { rows: [], recoveries: [], captures: [], approvals: [] };
  const { calls } = world;
  world.record = { accountId, wallet, admission: { binding, currentLocal: () => world.local }, approvalReaderFor(operation) {
    calls.approvals.push(operation);
    world.late?.();
    world.readers.push(Object.freeze({ readBeginState: read, read }));
    return world.readers.at(-1);
  } };
  world.parts = { record: world.record, ops: { get: (...args) => { calls.rows.push(args); return world.row; } }, accounts: { walletOwner: (asked) => (asked === wallet ? world.owner : null) },
    isCurrent: () => world.current, readVerifiedSeller(asked) {
      calls.captures.push(asked);
      if (world.capture instanceof Error) throw world.capture;
      return world.capture;
    }, isBuyerRecovery(asked) { calls.recoveries.push(asked); world.atPredicate?.(); return world.recovering; } };
  const delegatedCommandsFor = createDelegatedCommandsFor(world.parts);
  world.ask = () => delegatedCommandsFor(world.given);
  /** The unchanged fixture answers: one row read, the gate asked with the stored row, one new reader, no approval read. */
  world.control = () => {
    for (const list of [...Object.values(calls), world.readers]) list.length = 0;
    const found = world.ask();
    assert.deepEqual(Object.keys(found), ['endpoint', 'approval']);
    assert.equal(found.endpoint, SELLER_ENDPOINT);
    assert.equal(found.approval, world.readers[0]);
    assert.deepEqual([calls.rows, calls.recoveries.length, calls.captures.length, calls.approvals.length], [[[accountId, row.id]], 1, world.recovering ? 0 : 1, 1]);
    for (const asked of [...calls.recoveries, ...calls.captures]) assert.deepEqual([asked.operation === world.row, asked.binding === binding], [true, true]);
    assert.equal(calls.approvals[0], world.row);
    calls.approvals.length = 0;
  };
  return world;
}

/** Each named change to a fresh, answering resolver makes it answer undefined; `readers` is how many readers were then made. */
function assertEachRefuses(options, changes, readers = 0) {
  for (const [name, change] of Object.entries(changes)) {
    const world = resolverOver(options);
    world.control();
    change(world);
    assert.equal(world.ask(), undefined, name);
    assert.equal(world.calls.approvals.length, readers, `${name}: readers made`);
  }
}

const elsewhere = { listing: { ...LISTING, seller: { ...LISTING.seller, publicEndpoint: OTHER_ENDPOINT } } };
const both = (change) => (world) => { change(world.row); change(world.given); };
// Changes to the client's copy of the purchase alone.
const GIVEN_CHANGES = {
  'another purchase': ({ given }) => { given.id = 'purchase-other'; },
  'another kind': ({ given }) => { given.kind = 'publication'; },
  'another job': ({ given }) => { given.terms.protocol.jobId = 'job-other'; },
  'another seller origin': ({ given }) => { given.terms.protocol.sellerAgent = OTHER_ENDPOINT; },
  'another seller': ({ given }) => { given.terms.seller.claim = 'did:demos:agent:other'; },
  'another Listing id': ({ given }) => { given.terms.listing.listingId = 'other'; },
  'another Listing version': ({ given }) => { given.terms.listing.version += 1; },
  'another Listing hash': ({ given }) => { given.terms.listing.contentHash = 'd'.repeat(64); },
  'another Listing anchor': ({ given }) => { given.terms.listing.anchor = 'other'; },
  'another saved endpoint': ({ given }) => { given.state.protocol.listing.seller.publicEndpoint = OTHER_ENDPOINT; },
  'no terms': ({ given }) => { delete given.terms; },
  'no saved Listing': ({ given }) => { delete given.state.protocol.listing; },
  'no purchase': (world) => { world.given = undefined; },
  'a purchase id alone': (world) => { world.given = world.given.id; },
};
const ROW_CHANGES = {
  'no stored purchase': (world) => { world.row = null; },
  'a stored row with another id': ({ row }) => { row.id = 'purchase-other'; },
  'both rows of another kind': both((row) => { row.kind = 'publication'; }),
  'both rows without a job': both((row) => { row.terms.protocol.jobId = null; }),
  'both rows without a Listing anchor': both((row) => { delete row.terms.listing.anchor; }),
};
const LATE_CHANGES = {
  'the session ended': (world) => { world.current = false; },
  'the wallet has another owner': (world) => { world.owner = 'account-other'; },
  'the binding was replaced by an equal copy': ({ record }) => { record.admission.binding = { ...record.admission.binding }; },
  'the node connection changed': (world) => { world.local = { connectionId: 'TEST-other-connection' }; },
};
const lately = (hook) => Object.fromEntries(Object.entries(LATE_CHANGES).map(([name, change]) => [name, (world) => { world[hook] = () => change(world); }]));

test('a missing delegated capability refuses before a seller request', async (t) => {
  const world = await sessionWorld(t), buyer = await world.linkBuyer();
  const record = await world.openRecord(buyer), { given } = world.seen.transports[0];
  for (const name of ['sessionPolicyFor', 'endpointProofFor']) assert.throws(() => installedClient.createSourceDemoSellerTransport({ ...given, [name]: undefined }), TypeError, name);
  world.seen.recovering = true;
  const { seller: { publicEndpoint, ...seller }, ...rest } = LISTING, before = world.h.app.db.prepare('SELECT COUNT(*) AS n FROM operation_events').get().n;
  assert.equal(publicEndpoint, SELLER_ENDPOINT);
  selects(record, world.save(buyer, { commitment: COMMITMENT }).operation);
  assert.equal(record.transport.delegatedCommandsFor(world.save(buyer, { commitment: COMMITMENT, listing: { ...rest, seller } }).operation), undefined);
  assert.equal(world.h.app.db.prepare('SELECT COUNT(*) AS n FROM operation_events').get().n, before + 2, 'only the two purchases themselves were saved');
  assert.equal(world.counters.sellerRequests, 0);
  const endpointless = both((row) => { delete row.state.protocol.listing.seller.publicEndpoint; });
  assertEachRefuses({}, { 'no endpoint in the rows': endpointless,
    'no endpoint in the rows and the verified Listing': (fixture) => { endpointless(fixture); fixture.capture = { ...fixture.capture, listing: { ...rest, seller } }; } });
  assertEachRefuses({ recovering: true }, { 'no endpoint in the rows': endpointless });
});

test("seller commands use only the buyer's current verified Listing", async (t) => {
  await t.test('a new order needs the Listing this action verified, unchanged from the saved purchase', () => {
    assertEachRefuses({}, { ...GIVEN_CHANGES, ...ROW_CHANGES,
      'no verified Listing': (world) => { world.capture = new OperationError('seller_listing_unverified', 'TEST'); },
      'an empty answer': (world) => { world.capture = undefined; },
      'a directory summary': (world) => { world.capture = { ...world.capture, transactable: undefined }; },
      'a Listing that cannot be bought': (world) => { world.capture = { ...world.capture, transactable: false }; },
      ...Object.fromEntries(Object.entries({ listingId: 'other', version: 2, contentHash: 'd'.repeat(64), anchor: 'other', seller: 'did:demos:agent:other', ...elsewhere })
        .map(([name, value]) => [`a verified Listing with another ${name}`, (world) => { world.capture = { ...world.capture, [name]: value }; }])),
      'another pinned origin in both rows': both((row) => { row.terms.protocol.sellerAgent = OTHER_ENDPOINT; }) });
    for (const endpoint of [`${SELLER_ENDPOINT}/path`, 'https://seller.example?query']) {
      assertEachRefuses({}, { [`the endpoint ${endpoint}`]: (world) => {
        both((row) => { row.state.protocol.listing.seller.publicEndpoint = endpoint; })(world);
        world.capture = { ...world.capture, listing: world.row.state.protocol.listing };
      } });
    }
    assertEachRefuses({}, lately('late'), 1);
  });

  await t.test('until the commitment is saved an empty capture refuses, also when it is saved during the action', () => {
    assertEachRefuses({}, { 'no capture': (world) => { world.capture = new Error('TEST-no-capture'); }, 'a commitment and no capture': (world) => {
      both((row) => { row.state.protocol.commitment = { ...COMMITMENT }; })(world);
      world.capture = new Error('TEST-no-capture');
    } });
  });

  await t.test('a recovery of a committed purchase uses the retained seller and verifies no Listing', () => {
    const recovery = { recovering: true };
    for (const action of ['reportWalletResult', 'cancel', 'protocolRecheck', 'completionRequest', 'completionCountersign']) {
      const world = resolverOver(recovery);
      world.capture = new Error(`TEST-no-capture for ${action}`);
      world.control();
      world.control();
      world.recovering = false;
      assert.equal(world.ask(), undefined, `${action}: after the call ended`);
    }
    const commitment = (change) => (row) => { row.state.protocol.commitment = { ...COMMITMENT, ...change }; };
    assertEachRefuses(recovery, { ...GIVEN_CHANGES, ...ROW_CHANGES,
      'another pinned origin in both rows': both((row) => { row.terms.protocol.sellerAgent = OTHER_ENDPOINT; }),
      'no commitment in the given row': ({ given }) => { delete given.state.protocol.commitment; },
      'no commitment in the stored row': ({ row }) => { delete row.state.protocol.commitment; },
      'no commitment at all': both((row) => { delete row.state.protocol.commitment; }),
      ...Object.fromEntries(Object.entries({ contentHash: 'd'.repeat(64), signer: 'did:demos:agent:other', committedAt: 2 }).flatMap(([name, value]) => [
        [`another ${name} in the given row`, ({ given }) => commitment({ [name]: value })(given)], [`another ${name} in the stored row`, ({ row }) => commitment({ [name]: value })(row)],
        [`no ${name} in both rows`, both(commitment({ [name]: undefined }))]])),
      'another retained Listing in the given row': ({ given }) => { given.state.protocol.listing.title = 'other'; },
      'a retained Listing in both rows that the terms do not pin': both((row) => { row.state.protocol.listing.title = 'other'; }) });
    assertEachRefuses(recovery, lately('late'), 1);
    assertEachRefuses(recovery, lately('atPredicate'), 1);
  });

  await t.test('only a plain yes or no from the gate selects a path, whatever was verified', () => {
    for (const recovering of [false, true]) {
      assertEachRefuses({ recovering }, { 'a gate that throws': (world) => { world.atPredicate = () => { throw new Error('TEST-gate'); }; },
        ...Object.fromEntries([undefined, null, 0, 1, 'true', {}].map((answer) => [`the answer ${JSON.stringify(answer)}`, (world) => { world.recovering = answer; }])) });
      const world = resolverOver({ recovering });
      assert.equal(createDelegatedCommandsFor({ ...world.parts, isBuyerRecovery: undefined })(world.given), undefined, 'no gate');
      assert.deepEqual([world.calls.captures, world.calls.approvals], [[], []]);
    }
  });
});

test('held SDK purchase admission refuses active transport', async (t) => {
  const world = await sessionWorld(t), { seen } = world, buyer = await world.linkBuyer(), { operation: { id } } = world.save(buyer);
  const refused = async (fault) => {
    const disposed = seen.disposed.length, transports = seen.transports.length;
    seen.faults = fault;
    const error = await refusalOf(world.openRecord(buyer));
    seen.faults = {};
    setAdmission('testnet-tp1');
    assert.deepEqual([world.recordOf(buyer), seen.transports.length - transports, seen.disposed.length - disposed], [null, 0, 1]);
    assert.equal(world.h.app.services.purchases.status(buyer.accountId, id).operation.id, id, 'the passive read still answers');
    return error;
  };
  // The token is admitted; the client is held just before the transport is made.
  const late = await refused({ transport(given) { setAdmission('held'); return installedClient.createSourceDemoSellerTransport(given); } });
  assert.equal(late.code, 'profile_not_admitted');
  const held = new OperationError('profile_not_admitted', 'TEST-held');
  assert.equal(await refused({ admission() { throw held; } }), held, 'the very same error');
  for (const [code, answer] of [['tp1_local_binding_changed', 'tp1_local_binding_changed'], ['TEST-unrelated', 'tp1_authority_failed']]) {
    const cause = new OperationError(code, 'TEST-refused'), error = await refused({ admission() { throw cause; } });
    assert.deepEqual([error.code, error.cause === cause], [answer, true]);
  }
  // A session that ended while it was being admitted answers not_found, whether the admission passed or failed.
  for (const [index, finish] of [(admit, given) => admit(given), () => { throw held; }].entries()) {
    const transports = seen.transports.length;
    seen.faults = { admission(admit, given) { world.unlink(buyer); return finish(admit, given); } };
    assert.equal((await refusalOf(world.openRecord(buyer))).code, 'not_found');
    seen.faults = {};
    world.relink(buyer, `TEST-relinked-${index}`);
    assert.deepEqual([world.recordOf(buyer), seen.transports.length], [null, transports]);
  }
  assert.ok((await world.openRecord(buyer)).transport);
});

// The client's own refusal of the seller transport alone: it is held while the transport is made and admits every other part.
const transportHeld = { transport(given) {
  setAdmission('held');
  try { return installedClient.createSourceDemoSellerTransport(given); } finally { setAdmission('testnet-tp1'); }
} };

test('a session whose seller transport alone is not admitted opens without one for passive reads, and nothing that writes, signs or asks a seller gets through', async (t) => {
  const world = await sessionWorld(t), { seen, captured } = world, { db, services: { purchases, switchOn } } = world.h.app, buyer = await world.linkBuyer();
  const { accountId, wallet } = buyer, { operation: { id: operationId }, handoffToken: token } = world.save(buyer), signatures = t.mock.method(buyer.user.wallet, 'signHex').mock;
  const asked = () => [databaseRows(db), world.counters.walletRequests, captured.bridges.length, world.counters.sellerRequests, world.node.writes.length, signatures.callCount()], before = asked();
  seen.faults = transportHeld;
  const record = await world.openRecord(buyer);
  seen.faults = {};
  assert.deepEqual([record.transport, captured.protocols.at(-1).dacsProtocol.sellerTransport, world.recordOf(buyer) === record], [null, null, true]);

  const { operation, approvalUrl } = purchases.status(accountId, operationId);
  assert.deepEqual([operation.id, operation.status, approvalUrl, purchases.portalEvidence(operation).actionable], [operationId, 'agreement_pending', null, false], 'the page offers no step');
  await assert.rejects(purchases.nativePaymentLaneRead({ operationId, token, key: 'lane' }), { code: 'native_payment_lane_held' }, "the lane read reaches the client's own answer");

  const args = { accountId, operationId, token, address: wallet, txHash: 'a'.repeat(64) }, notAdmitted = { code: 'profile_not_admitted' };
  await assert.rejects(purchases.prepare(world.prepareArgs(buyer)), notAdmitted);
  const { present, absent } = sessionSteps(record.service);
  assert.deepEqual(absent, SESSION_RENEWALS, 'the client has every step but the two renewals');
  for (const name of present) {
    await assert.rejects(record.service[name](name === 'prepare' ? world.prepareArgs(buyer) : args), notAdmitted, name);
  }
  for (const name of absent) await assert.rejects(purchases[name](args), { code: 'purchase_path_held' }, `${name}: the server's own member is refused too`);
  await assert.rejects(async () => record.service.verifyDeal({ ...args, attachOnly: true }), notAdmitted, 'the check that saves a result');
  assert.equal(seen.registries.at(-1).lookup(accountId, wallet, { forRelay: true }), null, 'the wallet relay gets no session');
  assert.equal(await switchOn.admittedBindingFor(world.readPurchase(operationId, token)), null, 'no Start gets its binding');
  assert.deepEqual([asked(), seen.builds, world.recordOf(buyer) === record], [before, 1, true]);
});

test('any other refusal of the seller transport, and any refusal of another session part, opens no session', async (t) => {
  const world = await sessionWorld(t), { seen, hooks } = world, buyer = await world.linkBuyer(), notAdmitted = new OperationError('profile_not_admitted', 'TEST-held');
  const fails = (error) => () => { throw error; };
  const refusals = { 'another code': { transport: fails(new OperationError('authority_unbound', 'TEST-refused')) }, 'no code': { transport: fails(new Error('TEST-refused')) }, 'a wrong option': { transport: fails(new TypeError('TEST-refused')) },
    'no transport and no refusal': { transport: () => null }, 'the session admission': { ...transportHeld, admission: fails(notAdmitted) }, 'the session inputs': { ...transportHeld, inputs: fails(notAdmitted) },
    'the effect boundary': { ...transportHeld, boundary: fails(notAdmitted) }, 'the purchase service': { ...transportHeld, service: () => notAdmitted } };
  for (const name of ['admitTp1Authority', 'createDevnetNativeCommitmentCapability', 'createKeylessEvidenceSource', 'createNativePaymentEvidenceConsumer', 'createNativeDemDeliveryCapability']) refusals[name] = { ...transportHeld, native: name };
  for (const [label, { native, ...faults }] of Object.entries(refusals)) {
    const before = databaseRows(world.h.app.db), disposed = seen.disposed.length;
    seen.faults = faults;
    hooks.native = native ? (name, make) => { if (name === native) throw notAdmitted; return make(); } : null;
    const error = await refusalOf(world.openRecord(buyer));
    if (Object.hasOwn(faults, 'admission') || faults.transport === transportHeld.transport) assert.equal(error, notAdmitted, `${label}: that part's own refusal`);
    assert.deepEqual([world.recordOf(buyer), seen.disposed.length - disposed, databaseRows(world.h.app.db)], [null, 1, before], label);
  }
  seen.faults = {};
  hooks.native = null;
  assert.ok((await world.openRecord(buyer)).transport);
});

test("called directly on the session's own service, every purchase action but prepare and both begin steps are held and change nothing", async (t) => {
  const world = await sessionWorld(t), { db } = world.h.app, held = {}, changed = [];
  const { present: steps, absent } = sessionSteps((await world.openRecord(await world.linkBuyer())).service);
  // The client has no session renewal, so there is nothing to call on its service; this server's own members refuse both.
  assert.deepEqual(absent, SESSION_RENEWALS);
  assert.deepEqual(steps, ['prepare', 'issueApprovalChallenge', 'approve', 'prepareHandoff', 'nativePaymentLane', 'reportWalletResult', 'cancel', 'agreementIdentity', 'agreementPlan',
    'agreementSubmit', 'completionRequest', 'completionCountersign', 'protocolRecheck', 'retireUnsentAgreementPlan', 'agreementDelegation', 'agreementIdentityAccept',
    'agreementContextAccept', 'agreementBeginRequest', 'agreementBeginAccept']);
  // The client reaches a seller over its own connector, which looks the seller's host up first.
  const lookups = t.mock.method(dns, 'lookup', async () => { throw new Error('TEST-no-network'); }).mock;
  syncBuiltinESMExports();
  const asked = () => [world.counters.walletRequests, world.captured.bridges.length, world.counters.sellerRequests, lookups.callCount(), world.node.writes.length];
  for (const name of steps) {
    // Its own buyer and purchase for each step, so that what one step saves cannot hide what another one does.
    const buyer = await world.linkBuyer(), signatures = t.mock.method(buyer.user.wallet, 'signHex').mock;
    const { prepared, approvalUrl } = await world.openSession(buyer), { service } = world.recordOf(buyer), before = [databaseRows(db), asked()];
    const args = { accountId: buyer.accountId, operationId: prepared.id, token: new URLSearchParams(new URL(approvalUrl).hash.slice(1)).get('t'), address: buyer.wallet, txHash: 'a'.repeat(64) };
    if (name === 'prepare') {
      assert.equal((await service.prepare(world.prepareArgs(buyer))).operation.id, prepared.id, 'prepare is not held');
    } else held[name] = await service[name](args).then(() => 'not refused', ({ code }) => code);
    if (!isDeepStrictEqual([databaseRows(db), asked(), signatures.callCount()], [...before, 0])) changed.push(name);
  }
  assert.deepEqual([held, changed], [Object.fromEntries(steps.slice(1).map((name) => [name, 'purchase_path_held'])), []]);
});

test('admittedBindingFor returns only the current owned binding', async (t) => {
  const world = await sessionWorld(t), { seen } = world, { db, services: { switchOn } } = world.h.app;
  const [a, b] = [await world.linkBuyer(), await world.linkBuyer()], [mine, foreign] = [world.save(a), world.save(b)];
  const read = ({ operation: { id }, handoffToken }) => world.readPurchase(id, handoffToken);
  const operation = read(mine), before = databaseRows(db);
  for (const token of [undefined, '', foreign.handoffToken, `${mine.handoffToken}x`]) assert.equal(world.readPurchase(mine.operation.id, token), null);
  const changed = read(mine);
  changed.terms.buyer = { accountId: b.accountId, wallet: b.wallet };
  for (const [name, asked] of Object.entries({ nothing: null, text: mine.operation.id, 'a clone': clone(operation), 'a copy of its members': { ...operation }, 'the stored row': world.row(mine.operation),
    "a built object with another buyer's fields": { ...operation, accountId: b.accountId, terms: foreign.operation.terms }, 'a changed object': changed })) {
    assert.equal(await switchOn.admittedBindingFor(asked), null, name);
  }
  assert.deepEqual([seen.opens, seen.admissions.length, seen.transports.length], [0, 0, 0]);

  const binding = await switchOn.admittedBindingFor(operation), record = world.recordOf(a);
  assert.equal(binding, record.admission.binding);
  assert.equal(await switchOn.admittedBindingFor(read(mine)), binding, 'the open session is used again');
  assert.equal(await switchOn.admittedBindingFor(read(foreign)), world.recordOf(b).admission.binding);
  assert.notEqual(world.recordOf(b).admission.binding, binding);
  assert.deepEqual([seen.builds, databaseRows(db)], [2, before]);
  // A session whose binding is no longer the admitted one is replaced, and its successor's binding is the answer.
  record.admission.binding = { ...binding };
  const renewed = await switchOn.admittedBindingFor(operation);
  assert.equal(renewed, world.recordOf(a).admission.binding);
  assert.notEqual(world.recordOf(a), record);

  const past = new Date(Date.now() - 1000).toISOString();
  const update = (assignment, ...values) => ({ operation: { id } }) => db.prepare(`UPDATE operations SET ${assignment} WHERE id = ?`).run(...values, id);
  const changes = { 'the link ended': update('handoff_expires_at = ?', past), 'the status changed': update("status = 'cancelled'"), 'the terms changed': update("terms_hash = 'other'"),
    'the wallet was unlinked': (_, buyer) => world.unlink(buyer) };
  for (const [name, change] of Object.entries(changes)) {
    // Once before the call and once while it waits for the session's admission.
    const buyer = await world.linkBuyer(), saved = world.save(buyer), proven = read(saved), opens = seen.opens;
    const late = await world.linkBuyer(), lateSaved = world.save(late), lateProven = read(lateSaved);
    change(saved, buyer);
    assert.equal(await switchOn.admittedBindingFor(proven), null, name);
    assert.equal(seen.opens, opens, `${name}: no session was asked for`);
    seen.faults = { async admission(admit, given) { const token = await admit(given); change(lateSaved, late); return token; } };
    assert.equal(await switchOn.admittedBindingFor(lateProven), null, `${name} while the session opened`);
    seen.faults = {};
    assert.equal(seen.opens, opens + 1);
  }

  // The link's own time runs out and the stored row stays as it was: before the call, then while the session opens.
  const buyer = await world.linkBuyer(), saved = world.save(buyer), opens = seen.opens;
  update('handoff_expires_at = ?', past)(saved);
  assert.equal(await switchOn.admittedBindingFor(read(saved)), null);
  assert.equal(seen.opens, opens);
  update('handoff_expires_at = ?', new Date(Date.now() + HOUR).toISOString())(saved);
  const clock = Date.now;
  let later;
  seen.faults = { async admission(admit, given) { const token = await admit(given); later = t.mock.method(Date, 'now', () => clock() + 2 * HOUR); return token; } };
  const proven = read(saved), answer = await switchOn.admittedBindingFor(proven);
  later.mock.restore();
  assert.equal(answer, null, 'the link ended while the session opened');
  seen.faults = {};
  assert.equal(await switchOn.admittedBindingFor(proven), world.recordOf(buyer).admission.binding, 'within its time the same purchase gets its binding');
});

test('a clean restart reopens one admitted buyer record for Start', async (t) => {
  const world = await sessionWorld(t), { seen } = world, buyer = await world.linkBuyer();
  const { operation: { id }, handoffToken } = world.save(buyer), before = databaseRows(world.h.app.db);
  const closed = world.h.app.services.switchOn, operation = world.readPurchase(id, handoffToken);
  const bindings = await Promise.all([closed.admittedBindingFor(operation), closed.admittedBindingFor(operation)]);
  assert.equal(bindings[0], world.recordOf(buyer).admission.binding);
  assert.deepEqual([bindings[0] === bindings[1], seen.builds, seen.admissions.length, seen.transports.length], [true, 1, 1, 1]);
  const record = world.recordOf(buyer);

  await world.restart();
  const { switchOn } = world.h.app.services;
  assert.notEqual(switchOn, closed);
  assertRetired(record, operation);
  assert.equal(await closed.admittedBindingFor(operation), null);
  assert.equal(await switchOn.admittedBindingFor(operation), null, 'the object the closed app returned proves nothing here');
  assert.equal(seen.builds, 1);
  const fresh = world.readPurchase(id, handoffToken), reopened = await Promise.all([switchOn.admittedBindingFor(fresh), switchOn.admittedBindingFor(fresh)]);
  assert.equal(reopened[0], world.recordOf(buyer).admission.binding);
  assert.deepEqual([reopened[0] === reopened[1], reopened[0] === bindings[0], seen.builds, seen.transports.length], [true, false, 2, 2]);
  assert.equal(databaseRows(world.h.app.db), before, 'opening a session writes nothing');
});

test("one buyer never receives another buyer's delegated transport", async (t) => {
  await t.test('a purchase that names another buyer in any one place is refused', () => {
    const [a, b] = [{ accountId: 'account-a', wallet: 'wallet-a' }, { accountId: 'account-b', wallet: 'wallet-b' }];
    for (const recovering of [false, true]) {
      for (const [buyer, other] of [[a, b], [b, a]]) {
        assertEachRefuses({ ...buyer, recovering }, { 'the account of the row': ({ given }) => { given.accountId = other.accountId; },
          'the buyer account': ({ given }) => { given.terms.buyer.accountId = other.accountId; }, 'the buyer wallet': ({ given }) => { given.terms.buyer.wallet = other.wallet; },
          'the account of both rows': both((row) => { row.accountId = other.accountId; }), 'the buyer account of both rows': both((row) => { row.terms.buyer.accountId = other.accountId; }),
          'the buyer wallet of both rows': both((row) => { row.terms.buyer.wallet = other.wallet; }),
          "the other buyer's whole purchase": (world) => { const { row } = resolverOver({ ...other, recovering }); Object.assign(world, { row, given: clone(row) }); } });
      }
    }
  });

  await t.test('two open sessions answer for their own purchases only, also after one ends and after a restart', async (st) => {
    const { world, a, recordA, recordB, rowA, rowB } = await twoBuyers(st);
    const second = world.save(a, { commitment: COMMITMENT, sessionBegin: { approvalSnapshot: { signedRev: null } } }).operation;
    const crossed = (one, two, mine, theirs) => {
      assert.notEqual(selects(one, mine).approval, selects(two, theirs).approval);
      for (const [record, foreign, own] of [[one, theirs, mine], [two, mine, theirs]]) {
        assert.equal(record.transport.delegatedCommandsFor, record.delegatedCommandsFor);
        for (const asked of [foreign, { ...foreign, accountId: own.accountId }, { ...own, id: foreign.id }, { ...foreign, id: own.id }]) assert.equal(record.transport.delegatedCommandsFor(asked), undefined);
      }
    };
    crossed(recordA, recordB, rowA, rowB);
    // Another purchase of the same buyer keeps its own reader.
    assert.equal(recordA.transport.delegatedCommandsFor({ ...rowA, id: second.id }), undefined);
    assert.deepEqual(selects(recordA, rowA).approval.readBeginState(second.id), { current: false, code: 'approval_missing' });
    assert.deepEqual(selects(recordA, second).approval.readBeginState(second.id), { current: true });

    world.unlink(a);
    assert.equal(world.recordOf(a), null);
    for (const row of [rowA, rowB, second]) assert.equal(recordA.transport.delegatedCommandsFor(row), undefined);
    selects(recordB, rowB);
    world.relink(a, 'TEST-relinked');

    await world.restart();
    for (const row of [rowA, rowB]) for (const record of [recordA, recordB]) assert.equal(record.transport.delegatedCommandsFor(row), undefined);
    const buyerB = { accountId: rowB.accountId, wallet: rowB.terms.buyer.wallet };
    const [freshA, freshB] = [await world.openRecord(a), await world.openRecord(buyerB)];
    crossed(freshA, freshB, world.row(rowA), world.row(rowB));
    assertRetired(recordB, rowB);
  });
});

test('replacing the session local reader gives no binding', async (t) => {
  const world = await sessionWorld(t), { seen } = world, { switchOn } = world.h.app.services;
  const buyer = await world.linkBuyer(), saved = world.save(buyer, { commitment: COMMITMENT });
  const operation = world.readPurchase(saved.operation.id, saved.handoffToken);
  seen.faults = { publication(record) { record.admission.currentLocal = () => record.admitted.currentLocal(); } };
  assert.equal(await switchOn.admittedBindingFor(operation), null, 'a replaced local reader gives no binding');
  assert.equal(world.recordOf(buyer), null, 'no record is kept for a replaced local reader');
  seen.faults = {};

  const binding = await switchOn.admittedBindingFor(operation), record = world.recordOf(buyer);
  assert.equal(binding, record.admission.binding);
  seen.recovering = true;
  selects(record, saved.operation);
  record.admission.currentLocal = () => record.admitted.currentLocal();
  assert.equal(record.transport.delegatedCommandsFor(saved.operation), undefined, 'the retired resolver answers nothing');
  assert.equal(world.recordOf(buyer), null, 'the session is retired');
  assertRetired(record, saved.operation);
});

test('an ended session resolver answers nothing and reads no row', async (t) => {
  for (const recovering of [false, true]) {
    for (const [name, end] of Object.entries(LATE_CHANGES)) {
      const world = resolverOver({ recovering });
      world.control();
      for (const list of Object.values(world.calls)) list.length = 0;
      end(world);
      assert.equal(world.ask(), undefined, `${name} (recovering=${recovering})`);
      assert.deepEqual(world.calls.rows, [], `${name} (recovering=${recovering}): no row was read`);
      assert.deepEqual([world.calls.recoveries.length, world.calls.captures.length, world.calls.approvals.length], [0, 0, 0]);
    }
  }
  const { world, a, recordA, rowA } = await twoBuyers(t);
  const reads = t.mock.method(world.h.app.services.ops, 'get').mock;
  world.unlink(a);
  assert.equal(recordA.transport.delegatedCommandsFor(rowA), undefined);
  assert.equal(reads.callCount(), 0, 'no row was read after the session ended');
});

test('admittedBindingFor refuses without opening a session after close while the database is still open', async (t) => {
  const world = await sessionWorld(t), { seen } = world, { switchOn, ops } = world.h.app.services;
  const buyer = await world.linkBuyer(), saved = world.save(buyer);
  const operation = world.readPurchase(saved.operation.id, saved.handoffToken);
  const opened = await switchOn.admittedBindingFor(operation);
  assert.equal(opened, world.recordOf(buyer).admission.binding);

  const closing = switchOn.close();
  assert.equal(ops.get(buyer.accountId, saved.operation.id)?.id, saved.operation.id, 'the database is still open');
  const opensBefore = seen.opens, buildsBefore = seen.builds, readsBefore = world.node.reads.length;
  assert.equal(await switchOn.admittedBindingFor(operation), null, 'refused while close is in flight');
  assert.deepEqual([seen.opens, seen.builds, world.node.reads.length], [opensBefore, buildsBefore, readsBefore], 'no session open, build or node read during close');
  await closing;
  assert.equal(ops.get(buyer.accountId, saved.operation.id)?.id, saved.operation.id, 'the database stays open after switchOn.close()');
  assert.equal(await switchOn.admittedBindingFor(operation), null, 'refused after close');
  assert.deepEqual([seen.opens, seen.builds], [opensBefore, buildsBefore], 'no session open or build after close');
});

const execFileAsync = promisify(execFile);

test('each buyer uses only its own verified seller and approval reader for begin controls and approval guards', async () => {
  const childPath = fileURLToPath(new URL('./helpers/switch-on-seller-begin-case.mjs', import.meta.url));
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  const { stdout, stderr } = await execFileAsync(process.execPath, ['--test', '--test-reporter=tap', childPath], {
    encoding: 'utf8',
    timeout: 120_000,
    env: childEnv,
  });
  assert.match(
    stdout,
    /ok 1 - each buyer uses only its own verified seller and approval reader for begin controls and approval guards/,
    `child output missing expected pass:\n${stdout}\n${stderr}`,
  );
  assert.match(stdout, /# tests 1\b/, `child ran unexpected test count:\n${stdout}`);
  assert.match(stdout, /# pass 1\b/, `child did not pass:\n${stdout}`);
  assert.match(stdout, /# fail 0\b/, `child reported failures:\n${stdout}`);
});
