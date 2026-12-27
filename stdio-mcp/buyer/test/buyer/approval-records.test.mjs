import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import * as fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {isPurchaseOperationId} from '@kynesyslabs/dacs-client';
import * as journalModule from '../../src/journal.mjs';
import {canonicalize, sha256Hex} from '@kynesyslabs/dacs';
import * as records from '../../src/approval-records.mjs';
import {createRealDelegation} from './delegation-fixture.mjs';

const {
  APPROVAL_KINDS, MAX_APPROVAL_SECTION_BYTES, MAX_CREATE_DATA_BYTES, MAX_CREATE_ENTRY_BYTES,
  MAX_REAPPROVAL_ROUNDS, MAX_SIGN_BYTES, approvalBinding, keptRequest, paidContentMatches,
  readKeptRequest, reapprovalBinding, stageOf, validateApprovalSection,
} = records;

const purchaseId = 'pur_ABCDEFGHIJKLMNOP';
const address = '0x' + 'ab'.repeat(32);
const payee = '0x' + 'cd'.repeat(32);
const priceOs = '1000000000';
const feeCeilingOs = '18000000000';
const timestamp = 1_700_000_000_000;
const paidKinds = ['anchor-create', 'payment'];
const replacedSlot = (slot, index) => slot + '#' + index;
const refusal = code => ({code, message: code});
const badBinding = refusal('approval_binding_invalid');
const badMaterial = refusal('approval_material_invalid');
const invalid = refusal('approval_intent_invalid');
const unknown = refusal('approval_write_unknown');
const size = value => Buffer.byteLength(canonicalize(value));
const mapValues = (object, fn) => Object.fromEntries(Object.entries(object).map(([k, v]) => [k, fn(v)]));
const reload = value => JSON.parse(JSON.stringify(value));

function bindingFor(approval) {
  const agreement = {priceOs, payee, rail: 'native', deadlineAt: timestamp, parties: [{}, {}]};
  return {
    purchaseId, operationId: approval === 1 ? 'start' : 'pay', address, expiresAt: timestamp,
    buyer: 'did:demos:agent:' + address.slice(2), seller: 'did:demos:agent:' + payee.slice(2),
    jobId: '01K7FZ8Q9W3V5T2R1N0M8K6J4H',
    listingPin: {listingId: 'approved-identity', version: 1, contentHash: 'd'.repeat(64)},
    ...approval === 1 ? {agreement} : {priceOs, payee, feeCeilingOs, challenge: {}},
  };
}

function paidCase(kind) {
  const native = kind === 'payment';
  const approval = native ? 2 : 1;
  const binding = bindingFor(approval);
  const {jobId, operationId} = binding;
  const network = 'demos-testnet';
  const networkBinding = {
    network, chainIdentity: 'ab'.repeat(32), pinVersion: 'vector', endpoint: 'https://rpc.example.invalid/',
    transportAuthority: 'vector-authority', connectionId: 'vector-conn-1',
  };
  const transactionSummary = {from: address, to: payee, amountOs: priceOs, network, networkBinding};
  const logicalAddress = 'dacs3:agreement:' + jobId;
  const metadata = {logicalAddress, artifactKind: 'Agreement', contentHash: 'c'.repeat(64), envelopeHash: 'e'.repeat(64)};
  const envelope = {kind: 'devnet-agreement-storage-create', ...metadata, jobId, network, owner: binding.buyer};
  const storageAddress = 'stor-' + 'e'.repeat(40);
  const programName = logicalAddress.replaceAll(':', '%3A');
  const op = {
    operation: 'CREATE_STORAGE_PROGRAM', storageAddress, programName, encoding: 'json', salt: '',
    storageLocation: 'onchain', acl: {mode: 'public'}, metadata: {...metadata, networkBinding},
    data: {artifactType: 'Agreement', jobId},
  };
  const type = native ? 'native' : 'storageProgram';
  const transaction = {
    content: {
      type, from: address, to: native ? payee : storageAddress, amount: native ? priceOs : 0,
      data: [type, native ? {nativeOperation: 'send', args: [payee, priceOs]} : op], nonce: 7, timestamp,
      transaction_fee: {network_fee: 0, rpc_fee: 0, additional_fee: 0, rpc_address: null},
    },
    signature: null, hash: '', status: '', blockNumber: null,
  };
  const original = native ? transaction : {...envelope, profile: 'devnet-agreement', transaction};
  const originalRequest = {method: 'sendTransaction', params: [structuredClone(original)]};
  const debit = {
    sellerAmountDem: native ? '1' : '0', sdkGasDem: '1', networkFeeDem: '0', rpcFeeDem: '0',
    additionalFeeDem: '0', totalDem: '2', totalOs: '2000000000', note: 'Total debit',
    ...native ? {} : {storageFeeDem: '1'},
  };
  const content = {
    nonce: 7, observedNonce: 7, debit, evidence: 'Testnet pin', sending: 'One send', feeCeilingOs, referenceBlock: 100,
    ...native ? {
      ...structuredClone(transactionSummary), action: 'native DEM transfer', amountDem: '1', nonceSource: 'prepared-native-plus-chain',
    } : {
      ...envelope, action: 'immutable DACS storage anchor CREATE', wallet: address, storageAddress, programName,
      contentHashProfile: 'signed scope', chainIdentity: networkBinding.chainIdentity, networkBinding: {...networkBinding},
      storageBytes: size(op.data), exactStorageBytes: JSON.stringify(op.data), exactCreate: JSON.stringify(op),
      timestamp, nonceSource: 'anchor-plan-plus-chain',
    },
  };
  const callback = {method: 'sendTransaction', address, purpose: content.action, content};
  const request = {method: 'preparedWrite', operationId, content: callback};
  const material = native ? {transactionSummary, feeCeilingOs} : {createPreimage: op, feeCeilingOs};
  return {purchaseId, approval, binding, slot: `${approval}:${kind}`, request, material, originalRequest};
}

function messageCase(kind = 'session-begin') {
  const approval = kind === 'approval-proof' ? 2 : 1;
  const binding = bindingFor(approval);
  const {buyer, seller, listingPin, jobId, expiresAt} = binding;
  const proofPayload = {buyer, seller, listingPin: {...listingPin}, jobId, expiresAt, requestId: 'proof', scopeHash: 'f'.repeat(64)};
  const bindingDigests = {profile: {}, recordDigest: 'a'.repeat(64), localDigest: 'b'.repeat(64), authorityDigest: 'c'.repeat(64)};
  const material = {
    'session-begin': {proofPayload}, delegation: {payload: {}, bindingDigests},
    'identity-presentation': {bundleSession: {}, challenge: {}},
    'agreement-signature': {plan: {}}, 'approval-proof': {challengeFields: {}},
  }[kind];
  return {purchaseId, approval, binding, slot: `${approval}:${kind}`, request: {method: 'sign', address, message: 'wallet'}, material};
}

function inputOf({slot, request, material, originalRequest}) {
  return {slot, request, material, ...originalRequest === undefined ? {} : {originalRequest}};
}

// Encode independently so even inconsistent pairs can have correct digests.
function encode({slot, request, material, originalRequest}) {
  const texts = mapValues(material, canonicalize);
  return {
    slot, request: canonicalize(request), requestHash: sha256Hex(canonicalize(request)),
    material: texts, materialHashes: mapValues(texts, sha256Hex),
    ...originalRequest ? {originalRequest: canonicalize(originalRequest), originalRequestHash: sha256Hex(canonicalize(originalRequest))} : {},
  };
}

function sectionOf(example, encoded = encode(example)) {
  const {slot, ...fields} = encoded;
  const binding = canonicalize(example.binding);
  const bindingHash = sha256Hex(binding);
  const record = {version: 1, closed: false, bindingHash, binding};
  const intent = {version: 1, closed: false, bindingHash, ...fields, ...example.originalRequest ? {writeState: 'approved'} : {}};
  return {approvals: {[purchaseId]: {[example.approval]: record}}, useIntents: {[purchaseId]: {[slot]: intent}}};
}

function closedSlot({bindingHash, requestHash, materialHashes, originalRequestHash, writeState}) {
  return {version: 1, closed: true, bindingHash, requestHash, materialHashes,
    ...originalRequestHash ? {originalRequestHash, writeState} : {}};
}

function assertFrozen(value) {
  if (value && typeof value === 'object') {
    assert.ok(Object.isFrozen(value));
    Object.values(value).forEach(assertFrozen);
  }
}

function rejectsSection(section, approval, kind) {
  assert.throws(() => validateApprovalSection(section), invalid);
  assert.throws(() => readKeptRequest(section, {purchaseId, approval, kind}), invalid);
}

test('binding and renewed binding reject invalid expiry', async () => {
  const renewal = (await createRealDelegation({round: 1})).binding;
  for (const approval of [1, 2, 'R']) {
    const build = binding => approval === 'R' ? reapprovalBinding(binding) : approvalBinding({approval, binding});
    const valid = approval === 'R' ? renewal : bindingFor(approval);
    assertFrozen(build({...valid, expiresAt: Number.MAX_SAFE_INTEGER}));
    for (const expiresAt of [undefined, NaN, '1', -1, 1.5, Infinity, -0, 2 ** 53]) {
      const input = {...valid, expiresAt};
      if (expiresAt === undefined) delete input.expiresAt;
      assert.throws(() => build(input), badBinding);
    }
  }
});

function checkBound(body, owner, key, limit, build, error = badMaterial) {
  owner[key] = '';
  owner[key] = 'x'.repeat(limit - size(body));
  assert.equal(size(body), limit);
  assertFrozen(build());
  owner[key] += 'x';
  assert.equal(size(body), limit + 1);
  assert.throws(build, error);
}

test('kept request copies and bounds the complete callback and material', () => {
  assert.deepEqual([MAX_SIGN_BYTES, MAX_CREATE_DATA_BYTES, MAX_CREATE_ENTRY_BYTES], [65_536, 131_072, 262_144]);
  assertFrozen(APPROVAL_KINDS);
  assert.deepEqual(APPROVAL_KINDS, {
    1: ['session-begin', 'delegation', 'identity-presentation', 'agreement-signature', 'anchor-create'],
    2: ['approval-proof', 'payment'], R: ['delegation'],
  });
  assert.throws(() => stageOf('unknown'), unknown);
  for (const kind of [...APPROVAL_KINDS[1], ...APPROVAL_KINDS[2]]) {
    const paid = paidKinds.includes(kind);
    assert.equal(stageOf(kind), paid ? (kind === 'payment' ? 'payment' : 'anchor') : null);
    const example = paid ? paidCase(kind) : messageCase(kind);
    const input = inputOf(example);
    const expected = encode(input);
    const kept = keptRequest(input);
    assertFrozen(kept);
    assert.deepEqual(keptRequest(input), kept);
    const section = sectionOf(example, kept);
    const saved = reload(section);
    assert.doesNotThrow(() => validateApprovalSection(section));
    input.slot = 'wrong';
    input.request.method = 'other';
    for (const key of Object.keys(input.material)) input.material[key] = null;
    if (paid) input.originalRequest.params.length = 0;
    assert.throws(() => keptRequest(input), unknown);
    assert.deepEqual(kept, expected);
    assert.deepEqual(section, saved);
  }
  for (const approval of [1, 2]) {
    const binding = bindingFor(approval);
    const build = () => approvalBinding({approval, binding});
    const copy = build();
    assertFrozen(copy);
    const nested = approval === 1 ? binding.agreement.parties[0] : binding.challenge;
    checkBound(binding, nested, 'padding', MAX_SIGN_BYTES, build, badBinding);
    assert.deepEqual(copy, bindingFor(approval));
  }
  const sign = inputOf(messageCase());
  checkBound(sign.request, sign.request, 'message', MAX_SIGN_BYTES, () => keptRequest(sign));
  for (const kind of ['delegation', 'identity-presentation', 'agreement-signature', 'approval-proof']) {
    for (const key of Object.keys(messageCase(kind).material)) {
      const input = inputOf(messageCase(kind));
      const body = input.material[key];
      checkBound(body, body.profile ?? body, 'padding', MAX_SIGN_BYTES, () => keptRequest(input));
    }
  }
  const proof = inputOf(messageCase());
  const fields = proof.material.proofPayload;
  fields.listingPin.version = fields.expiresAt = Number.MAX_SAFE_INTEGER;
  for (const key of ['buyer', 'seller', 'jobId', 'requestId', 'listingId']) {
    const target = key === 'listingId' ? fields.listingPin : fields;
    target[key] = 'x'.repeat(['buyer', 'seller'].includes(key) ? 256 : 128);
    keptRequest(proof);
    target[key] += 'x';
    assert.throws(() => keptRequest(proof), badMaterial);
    target[key] = target[key].slice(1);
  }
  for (const kind of paidKinds) {
    const limit = kind === 'payment' ? MAX_SIGN_BYTES : MAX_CREATE_ENTRY_BYTES;
    const input = inputOf(paidCase(kind));
    checkBound(input.request, input.request.content.content, 'padding', limit, () => keptRequest(input));
    const original = inputOf(paidCase(kind));
    const tx = original.originalRequest.params[0];
    checkBound(original.originalRequest, (tx.transaction ?? tx).content, 'padding', limit, () => {
      const kept = keptRequest(original);
      assert.equal(kept.originalRequest, canonicalize(original.originalRequest));
      return kept;
    });
    const fee = inputOf(paidCase(kind));
    for (const length of [39, 40]) {
      fee.request.content.content.feeCeilingOs = fee.material.feeCeilingOs = '9'.repeat(length);
      if (length === 39) keptRequest(fee);
      else assert.throws(() => keptRequest(fee), badMaterial);
    }
  }
  const payment = inputOf(paidCase('payment'));
  const summary = payment.material.transactionSummary;
  payment.request.content.content.networkBinding = summary.networkBinding;
  checkBound(payment.request, summary.networkBinding, 'padding', MAX_SIGN_BYTES, () => {
    return keptRequest(payment);
  });
  const create = inputOf(paidCase('anchor-create'));
  const op = create.material.createPreimage;
  const unsigned = create.originalRequest.params[0].transaction.content;
  unsigned.data[1] = op;
  checkBound(op.data, op.data, 'padding', MAX_CREATE_DATA_BYTES, () => keptRequest(create));
  op.data.padding = '';
  checkBound(create.originalRequest, op, 'padding', MAX_CREATE_ENTRY_BYTES, () => keptRequest(create));
  const nonCanonical = inputOf(messageCase());
  nonCanonical.request.message = 'e\u0301';
  assert.throws(() => keptRequest(nonCanonical), badMaterial);
});

const forbiddenNames = [
  'privatekey', 'secretkey', 'signingkey', 'seed', 'mnemonic', 'phrase', 'passphrase',
  'rpcauthorization', 'rpcauthenticationheader', 'authorization', 'effectpass', 'lockowner',
  'journalowner', 'lockcapability', 'ownercapability', 'keycapability', 'token', 'apikey', 'password',
];

test('kept request rejects forbidden authority fields', () => {
  for (const name of forbiddenNames.flatMap(key => [key, key.toUpperCase()])) {
    const input = inputOf(paidCase('payment'));
    for (const target of [input, input.request, input.request.content.content.debit, input.material,
      input.originalRequest, input.originalRequest.params[0].content]) {
      target[name] = null;
      assert.throws(() => keptRequest(input), badMaterial);
      delete target[name];
    }
    const example = messageCase('delegation');
    example.material.payload.nested = [{[name]: true}];
    assert.throws(() => keptRequest(inputOf(example)), badMaterial);
    rejectsSection(sectionOf(example), 1, 'delegation');
  }
  const input = inputOf(messageCase('delegation'));
  input.material.payload = {
    sessionPublicKey: 'b'.repeat(64), publicKey: 'd'.repeat(64), transportAuthority: 'public',
    connectionId: 'vector', owner: 'owner', signature: 'public', signatures: [], label: 'token',
  };
  keptRequest(input);
  input.material.bindingDigests.local = {};
  assert.throws(() => keptRequest(input), badMaterial);
  delete input.material.bindingDigests.local;
  input.material.binding = {};
  assert.throws(() => keptRequest(input), badMaterial);
});

async function renewalSection(round, change = () => {}) {
  const {binding, message, payload, bindingDigests} = structuredClone(await createRealDelegation({round}));
  const request = {method: 'sign', address, message};
  change(binding, request, payload);
  const renewal = reapprovalBinding(binding);
  assertFrozen(renewal);
  const body = {version: 1, ...binding};
  assert.deepEqual(renewal, {...body, bindingHash: sha256Hex(canonicalize(body)), closed: false});
  const first = messageCase();
  first.binding = approvalBinding({approval: 1, binding: first.binding});
  const section = sectionOf(first);
  section.approvals[purchaseId].R = renewal;
  const {slot, ...fields} = keptRequest({slot: `R${round}:delegation`, request, material: {payload, bindingDigests}});
  section.useIntents[purchaseId] = {[slot]: {version: 1, closed: false, bindingHash: renewal.bindingHash, ...fields}};
  return reload(section);
}

test('renewal reload compares the digest of the exact wallet message', async () => {
  const slot = 'R1:delegation';
  const selector = {purchaseId, approval: 'R', kind: 'delegation'};
  const section = await renewalSection(1);
  assert.equal(validateApprovalSection(section), undefined);
  const read = readKeptRequest(section, selector);
  assertFrozen(read);
  assert.equal(read.slot, slot);
  assert.equal(sha256Hex(read.request.message), section.approvals[purchaseId].R.messageSha256);
  for (const change of [
    (binding, request, payload) => { binding.messageSha256 = sha256Hex(canonicalize(payload)); },
    (binding, request) => { request.message += '!'; },
    (binding, request, payload) => { payload.sessionPublicKey = '1'.repeat(64); },
    (binding, request, payload) => { payload.listingPin.version++; },
    (binding, request, payload) => { payload.seller += '!'; },
    (binding, request, payload) => { payload.jobId += '!'; },
  ]) rejectsSection(await renewalSection(1, change), 'R', 'delegation');
  for (const approval of ['R', 1, 2]) {
    const candidate = approval === 2 ? sectionOf(paidCase('payment')) : reload(section);
    candidate.useIntents = {};
    const record = candidate.approvals[purchaseId][approval];
    record.closedRevision = 1;
    rejectsSection(candidate, approval, 'delegation');
    record.closed = true;
    validateApprovalSection(candidate);
    for (const revision of [0, -1, 1.1, '1', 2 ** 53, undefined]) {
      record.closedRevision = revision;
      rejectsSection(reload(candidate), approval, 'delegation');
    }
  }
  const slots = section.useIntents[purchaseId];
  slots[slot] = closedSlot(slots[slot]);
  Object.assign(section.approvals[purchaseId].R, {closed: true, closedRevision: 7});
  validateApprovalSection(section);
  assert.throws(() => readKeptRequest(section, selector), refusal('approval_slot_closed'));
  delete slots[slot];
  Object.assign(section.approvals[purchaseId].R, {closed: false});
  delete section.approvals[purchaseId].R.closedRevision;
  for (const empty of [section, {approvals: {[purchaseId]: {1: section.approvals[purchaseId][1]}}}, {}]) {
    validateApprovalSection(empty);
    assert.throws(() => readKeptRequest(empty, selector), refusal('approval_intent_missing'));
  }
});

test('the first wallet message is its own approval kind with a fixed proof payload', () => {
  assert.equal(APPROVAL_KINDS[1][0], 'session-begin');
  assert.equal(stageOf('session-begin'), null);
  const example = messageCase();
  example.binding = approvalBinding({approval: 1, binding: example.binding});
  const input = inputOf(example);
  const expected = encode(input);
  const kept = keptRequest(input);
  assert.deepEqual(kept, expected);
  assertFrozen(kept);
  const section = reload(sectionOf(example, kept));
  validateApprovalSection(section);
  const selector = {purchaseId, approval: 1, kind: 'session-begin'};
  const read = readKeptRequest(section, selector);
  assertFrozen(read);
  assert.deepEqual(read, {...input, bindingHash: sha256Hex(canonicalize(example.binding)),
    requestHash: kept.requestHash, materialHashes: kept.materialHashes});
  const proof = input.material.proofPayload;
  for (const key of Object.keys(proof)) {
    const missing = {...proof};
    delete missing[key];
    for (const proofPayload of [missing, {...proof, [key]: true}]) {
      assert.throws(() => keptRequest({...input, material: {proofPayload}}), badMaterial);
    }
  }
  for (const diff of [{extra: 1}, {expiresAt: 2 ** 53}, {expiresAt: 1.5}, {scopeHash: 'g'.repeat(64)}]) {
    assert.throws(() => keptRequest({...input, material: {proofPayload: {...proof, ...diff}}}), badMaterial);
  }
  assert.throws(() => keptRequest({...input, material: {...input.material, extra: {}}}), badMaterial);
  assert.throws(() => keptRequest({...input, originalRequest: {}}), badMaterial);
  for (const slot of ['2:session-begin', 'R1:session-begin']) assert.throws(() => keptRequest({...input, slot}), unknown);
  for (const key of ['buyer', 'seller', 'listingPin', 'jobId']) {
    const other = structuredClone(example);
    other.material.proofPayload[key] = key === 'listingPin' ? {...proof.listingPin, version: 2} : 'other';
    rejectsSection(reload(sectionOf(other, keptRequest(inputOf(other)))), 1, 'session-begin');
  }
  proof.buyer = 'changed';
  assert.deepEqual(kept, expected);
});

test('a fresh paid preview matches the approved one only when nothing but the block height differs', () => {
  for (const kind of paidKinds) {
    const kept = paidCase(kind).request.content;
    const fresh = structuredClone(kept);
    fresh.content.referenceBlock++;
    const before = structuredClone([kept, fresh]);
    assert.equal(paidContentMatches(kept, fresh), true);
    for (const key of ['nonce', 'feeCeilingOs', 'extra', ...kind === 'payment' ? ['amountOs', 'to'] : ['timestamp']]) {
      const changed = structuredClone(fresh);
      changed.content[key] = 'different';
      assert.equal(paidContentMatches(kept, changed), false);
    }
    for (const change of [
      d => { delete d.debit; }, d => { d.debit.rpcFeeDem = '2'; }, d => { d.debit.totalOs = '7'; },
      d => { d.networkBinding.network = 'other'; }, d => { d.networkBinding.referenceBlock = 100; },
    ]) {
      const changed = structuredClone(fresh);
      change(changed.content);
      assert.equal(paidContentMatches(kept, changed), false);
    }
    for (const height of ['1', -1, -0, 0.1, 2 ** 53, null, undefined]) {
      const changed = structuredClone(fresh);
      changed.content.referenceBlock = height;
      assert.equal(paidContentMatches(kept, changed), false);
      assert.equal(paidContentMatches(changed, fresh), false);
    }
    assert.deepEqual([kept, fresh], before);
    delete kept.content.referenceBlock;
    assert.equal(paidContentMatches(kept, fresh), false);
    assert.equal(paidContentMatches(fresh, kept), false);
    delete fresh.content.referenceBlock;
    assert.equal(paidContentMatches(kept, fresh), true);
    for (const target of [fresh, fresh.content, fresh.content.debit, fresh.content.networkBinding]) {
      for (const [key, value] of Object.entries(target)) {
        delete target[key];
        assert.equal(paidContentMatches(kept, fresh), false, key);
        target[key] = value;
      }
    }
  }
});

test('the write state of a paid slot is read strictly and a missing state counts as issued', () => {
  for (const kind of paidKinds) {
    const example = paidCase(kind);
    const {approval, slot} = example;
    const section = sectionOf(example);
    const slots = section.useIntents[purchaseId];
    for (const state of ['approved', 'issued', undefined]) {
      if (state === undefined) delete slots[slot].writeState;
      else slots[slot].writeState = state;
      validateApprovalSection(section);
      const read = readKeptRequest(section, {approval, kind, purchaseId});
      assertFrozen(read);
      const {bindingHash, requestHash, materialHashes, originalRequestHash} = slots[slot];
      assert.deepEqual(read, {...inputOf(example), bindingHash, requestHash, materialHashes, originalRequestHash, writeState: state ?? 'issued'});
      assert.notEqual(read.request, readKeptRequest(section, {approval, kind, purchaseId}).request);
      assert.equal(Object.hasOwn(slots[slot], 'writeState'), state !== undefined);
    }
    for (const state of ['Approved', 'ISSUED', 'done', '', true, 1, null, [], {}]) {
      slots[slot].writeState = state;
      rejectsSection(section, approval, kind);
    }
    slots[slot].writeState = 'issued';
    const open = slots[slot];
    slots[slot] = closedSlot(open);
    validateApprovalSection(section);
    for (const key of ['request', 'material', 'originalRequest']) {
      slots[slot][key] = open[key];
      rejectsSection(section, approval, kind);
      delete slots[slot][key];
    }
    slots[replacedSlot(slot, 1)] = closedSlot(open);
    rejectsSection(section, approval, kind);
    delete slots[replacedSlot(slot, 1)];
    delete slots[slot].writeState;
    rejectsSection(section, approval, kind);
    slots[slot].writeState = 'issued';
    delete slots[slot].originalRequestHash;
    rejectsSection(section, approval, kind);
  }
  const section = sectionOf(messageCase());
  section.useIntents[purchaseId]['1:session-begin'].writeState = 'issued';
  rejectsSection(section, 1, 'session-begin');
});

test('the section validator refuses every bound and shape it states', async () => {
  assert.equal(MAX_APPROVAL_SECTION_BYTES, 786_432);
  const full = {approvals: {}, useIntents: {}};
  const add = (i, length) => {
    const example = messageCase('approval-proof');
    example.binding.purchaseId = 'pur_' + String(i).padStart(16, '0');
    example.binding.challenge.padding = 'x'.repeat(length);
    full.approvals[example.binding.purchaseId] = sectionOf(example).approvals[purchaseId];
  };
  for (let i = 0; i < 12; i++) add(i, 64_000);
  add(12, 0);
  const remaining = MAX_APPROVAL_SECTION_BYTES - size(full);
  add(12, remaining);
  assert.equal(size(full), MAX_APPROVAL_SECTION_BYTES);
  validateApprovalSection(full);
  add(12, remaining + 1);
  assert.equal(size(full), MAX_APPROVAL_SECTION_BYTES + 1);
  assert.throws(() => validateApprovalSection(full), invalid);
  assert.equal(MAX_REAPPROVAL_ROUNDS, 256);
  const section = await renewalSection(256);
  validateApprovalSection(section);
  const slots = section.useIntents[purchaseId];
  const last = slots['R256:delegation'];
  slots['R1:delegation'] = {...closedSlot(last), bindingHash: 'f'.repeat(64)};
  validateApprovalSection(section);
  for (const slot of ['R0:delegation', 'R01:delegation', 'R257:delegation', replacedSlot('R1:delegation', 1), 'R2:delegation']) {
    slots[slot] = slot === 'R2:delegation' ? last : closedSlot(last);
    rejectsSection(section, 'R', 'delegation');
    delete slots[slot];
  }
  delete section.approvals[purchaseId][1];
  rejectsSection(section, 'R', 'delegation');
  const renewal = (await createRealDelegation({round: 1})).binding;
  assert.throws(() => reapprovalBinding({...renewal, round: 257}), badBinding);
  const excessive = await renewalSection(256);
  const body = {version: 1, ...renewal, round: 257};
  excessive.approvals[purchaseId].R = {...body, bindingHash: sha256Hex(canonicalize(body)), closed: false};
  excessive.useIntents = {};
  rejectsSection(excessive, 'R', 'delegation');
  for (const diff of [{operationId: 'other'}, {seller: 'other'}, {jobId: 'other'}, {listingPin: {...renewal.listingPin, version: 2}}]) {
    const changed = await renewalSection(1, binding => Object.assign(binding, diff));
    changed.useIntents = {};
    rejectsSection(changed, 'R', 'delegation');
  }
  for (const count of [1, 2, 8, 9]) {
    const example = messageCase();
    example.binding.agreement.parties = Array.from({length: count}, () => ({}));
    if ([2, 8].includes(count)) validateApprovalSection(sectionOf(example));
    else rejectsSection(sectionOf(example), 1, 'session-begin');
  }
  for (const kind of paidKinds) {
    const example = paidCase(kind);
    const {slot, approval, request, originalRequest} = example;
    const valid = sectionOf(example, keptRequest(inputOf(example)));
    validateApprovalSection(valid);
    assert.deepEqual(readKeptRequest(valid, {purchaseId, approval, kind}).request.content, request.content);
    const entries = valid.useIntents[purchaseId];
    for (const suffix of ['1', '9999', '0', '01', '10000']) {
      entries[replacedSlot(slot, suffix)] = closedSlot(entries[slot]);
      if (['1', '9999'].includes(suffix)) validateApprovalSection(valid);
      else rejectsSection(valid, approval, kind);
      delete entries[replacedSlot(slot, suffix)];
    }
    entries[replacedSlot(slot, 1)] = entries[slot];
    rejectsSection(valid, approval, kind);
    delete entries[replacedSlot(slot, 1)];
    Object.assign(valid.approvals[purchaseId][approval], {closed: true, closedRevision: 1});
    rejectsSection(valid, approval, kind);
    const envelope = {...example, request: originalRequest};
    assert.throws(() => keptRequest(inputOf(envelope)), unknown);
    rejectsSection(sectionOf(envelope), approval, kind);
    const onlyProjection = sectionOf(example);
    delete onlyProjection.useIntents[purchaseId][slot].originalRequest;
    delete onlyProjection.useIntents[purchaseId][slot].originalRequestHash;
    rejectsSection(onlyProjection, approval, kind);
    for (const content of [originalRequest, {...request.content, params: []}, {...request.content, extra: 1}]) {
      const wrong = {...example, request: {...request, content}};
      assert.throws(() => keptRequest(inputOf(wrong)), badMaterial);
      rejectsSection(sectionOf(wrong), approval, kind);
    }
  }
});

test('purchase identifiers must match the SDK format and their map key', () => {
  const valid = sectionOf(messageCase());
  for (const id of ['pur_abcdefghijklmn_-', 'pur_abcdefghijklmno', 'pur_abcdefghijklmnopq', 'pur_abcdefghijklmno+',
    'Pur_ABCDEFGHIJKLMNOP', purchaseId + ' ', undefined, null, 123]) {
    for (const approval of [1, 2]) {
      const binding = {...bindingFor(approval), purchaseId: id};
      if (id === 'pur_abcdefghijklmn_-') approvalBinding({approval, binding});
      else assert.throws(() => approvalBinding({approval, binding}), badBinding);
      rejectsSection(sectionOf({...(approval === 1 ? messageCase() : paidCase('payment')), binding}), approval, 'delegation');
    }
    if (id === 'pur_abcdefghijklmn_-') continue;
    for (const key of ['approvals', 'useIntents']) assert.throws(() => validateApprovalSection({[key]: {[id]: {}}}), invalid);
    assert.throws(() => readKeptRequest(valid, {purchaseId: id, approval: 1, kind: 'session-begin'}), invalid);
  }
  assert.throws(() => readKeptRequest({}, {approval: 1, kind: 'session-begin'}), invalid);
});

test('bindings require complete bounded fields and canonical positive prices', async () => {
  const renewal = (await createRealDelegation({round: 1})).binding;
  for (const approval of [1, 2, 'R']) {
    const build = binding => approval === 'R' ? reapprovalBinding(binding) : approvalBinding({approval, binding});
    const valid = approval === 'R' ? renewal : bindingFor(approval);
    for (const key of Object.keys(valid)) {
      const missing = {...valid};
      delete missing[key];
      assert.throws(() => build(missing), badBinding);
      assert.throws(() => build({...valid, [key]: true}), badBinding);
    }
    for (const diff of [{extra: 1}, {operationId: ''}, {operationId: 'é'.repeat(65)}, {seller: 'e\u0301'},
      {seller: '\t'}, {jobId: 'x'.repeat(129)}, {listingPin: 'pin'}, {listingPin: {...valid.listingPin, version: 0}},
      {listingPin: {...valid.listingPin, contentHash: 'A'.repeat(64)}}, {listingPin: {...valid.listingPin, extra: 1}}]) {
      assert.throws(() => build({...valid, ...diff}), badBinding);
    }
    if (approval === 'R') {
      for (const diff of [{round: 0}, {round: 1.5}, {sessionPublicKey: 'short'}, {messageSha256: 'wrong'}]) {
        assert.throws(() => build({...valid, ...diff}), badBinding);
      }
      continue;
    }
    for (const priceOs of ['0', '-1', '01', '1.0', '1e3', '9'.repeat(40), 1]) {
      const wrong = structuredClone(valid);
      (wrong.agreement ?? wrong).priceOs = priceOs;
      assert.throws(() => build(wrong), badBinding);
      if (approval === 2) assert.throws(() => build({...valid, feeCeilingOs: priceOs}), badBinding);
    }
    for (const diff of approval === 1 ? [{parties: [{}, []]}, {deadlineAt: -1}, {rail: 'a'.repeat(65)}, {extra: 1}] :
      [{challenge: []}, {challenge: {token: null}}, {payee: ''}]) {
      assert.throws(() => build(approval === 1 ? {...valid, agreement: {...valid.agreement, ...diff}} : {...valid, ...diff}), badBinding);
    }
  }
  assert.throws(() => approvalBinding({approval: '1', binding: bindingFor(1)}), badBinding);
});

test('paid records compare the unsigned transaction with the preview and material', () => {
  for (const kind of paidKinds) {
    const native = kind === 'payment';
    const changes = [
      ({c}) => { c.from = payee; }, ({p}) => { p.address = payee; },
      ({c}) => { c.nonce++; }, ({d}) => { d.nonce++; }, ({d}) => { d.observedNonce++; },
      ({c}) => { c.timestamp = 0; }, ({c}) => { c.timestamp = -1; }, ({c}) => { c.type = 'wrong'; },
      ({c}) => { c.data[0] = 'wrong'; }, ({tx}) => { tx.signature = 'signed'; }, ({tx}) => { tx.hash = 'sent'; },
      ({tx}) => { tx.status = 'other'; }, ({tx}) => { tx.blockNumber = 1; }, ({tx}) => { tx.extra = true; },
      ({d}) => { d.referenceBlock = -1; }, ({d}) => { d.feeCeilingOs = '7'; }, ({m}) => { m.feeCeilingOs = '7'; },
      ({p}) => { delete p.purpose; }, ({p}) => { p.method = 'sign'; },
      ...native ? [
        ({c}) => { c.to = address; }, ({c}) => { c.amount = '1'; },
        ({op}) => { op.args[0] = address; }, ({op}) => { op.args[1] = '1'; },
        ({op}) => { op.nativeOperation = 'other'; }, ({op}) => { op.args.push(1); },
        ({s}) => { s.from = payee; }, ({s}) => { s.to = address; }, ({s}) => { s.amountOs = '1'; },
        ({d}) => { d.from = payee; }, ({d}) => { d.to = address; }, ({d}) => { d.amountOs = '1'; },
        ({d}) => { d.network = 'other'; }, ({s}) => { s.networkBinding.pinVersion = 'other'; },
        ({s}) => { s.extra = 1; }, ({c, op}) => { c.amount = op.args[1] = '01000000000'; },
        ({c, d}) => { d.timestamp = c.timestamp++; }, ({c, d}) => { d.timestamp = String(c.timestamp); }, ({d}) => { d.timestamp = null; },
      ] : [
        ({t}) => { t.profile = 'other'; }, ({t}) => { t.extra = true; }, ({c}) => { c.timestamp++; },
        ({op}) => { op.operation = 'other'; }, ({op}) => { op.data.jobId = 'other'; },
        ({m}) => { m.createPreimage.salt = 'x'; }, ({op, m}) => { op.data = m.createPreimage.data = []; },
        ...['kind', 'network', 'owner', 'artifactKind', 'jobId', 'logicalAddress', 'contentHash', 'envelopeHash']
          .map(key => ({t}) => { t[key] += '!'; }),
      ],
    ];
    for (const change of changes) {
      const example = paidCase(kind);
      const p = example.request.content;
      const t = example.originalRequest.params[0];
      const tx = t.transaction ?? t;
      const c = tx.content;
      const m = example.material;
      change({p, d: p.content, t, tx, c, op: c.data[1], m, s: m.transactionSummary});
      assert.throws(() => keptRequest(inputOf(example)), badMaterial, String(change));
      rejectsSection(sectionOf(example), example.approval, kind);
    }
    const example = paidCase(kind);
    delete example.request.content.content.referenceBlock;
    const t = example.originalRequest.params[0];
    const c = (t.transaction ?? t).content;
    c.from = address.slice(2).toUpperCase();
    if (native) {
      c.amount = 1;
      c.data[1].args[0] = payee.slice(2).toUpperCase();
    }
    const kept = keptRequest(inputOf(example));
    assert.deepEqual(kept, encode(example));
    validateApprovalSection(sectionOf(example, kept));
    for (const originalRequest of [null, example.request.content, {method: 'sign', params: [t]},
      {method: 'sendTransaction', params: []}, {method: 'sendTransaction', params: [t, t]}]) {
      assert.throws(() => keptRequest({...inputOf(example), originalRequest}), badMaterial);
    }
    const {slot, request, material} = example;
    assert.throws(() => keptRequest({slot, request, material}), badMaterial);
    const dated = paidCase(kind);
    dated.request.content.content.timestamp = timestamp;
    validateApprovalSection(sectionOf(dated, keptRequest(inputOf(dated))));
  }
});

test('open paid requests match the operation, address and terms of their owning binding', () => {
  for (const kind of paidKinds) {
    for (const diff of [{operationId: 'other'}, {address: payee}, ...kind === 'payment' ?
      [{priceOs: '1'}, {payee: address}, {feeCeilingOs: '1'}] : [{jobId: 'other'}]]) {
      const example = paidCase(kind);
      Object.assign(example.binding, diff);
      rejectsSection(sectionOf(example, keptRequest(inputOf(example))), example.approval, kind);
    }
  }
});

test('kept requests refuse lossy values, excessive nesting, unknown methods and supplied hashes', () => {
  const input = inputOf(paidCase('payment'));
  const content = input.originalRequest.params[0].content;
  const cyclic = {};
  cyclic.self = cyclic;
  const accessor = Object.defineProperty({}, 'value', {enumerable: true, get: () => assert.fail('getter read')});
  for (const value of [cyclic, accessor, {[Symbol()]: 0}, Object.defineProperty({}, 'x', {value: 1}),
    Array(1), Object.assign([], {extra: 1}), new Date(0), undefined, 1.1, -0, 'e\u0301', 1n, () => {}]) {
    content.extra = value;
    assert.throws(() => keptRequest(input), badMaterial);
  }
  const sign = inputOf(messageCase('agreement-signature'));
  let current = sign.material.plan;
  for (let depth = 1; depth < 32; depth++) current = current.child = {};
  keptRequest(sign);
  current.child = {};
  assert.throws(() => keptRequest(sign), badMaterial);
  for (const key of ['requestHash', 'materialHashes', 'originalRequestHash']) {
    assert.throws(() => keptRequest({...inputOf(paidCase('payment')), [key]: {}}), badMaterial);
  }
  assert.throws(() => keptRequest({...input, request: {method: 'other'}, originalRequest: {}}), unknown);
});

test('reload checks canonical text, every digest and exact material keys before returning a request', async () => {
  for (const change of [
    (slot, record) => { record.bindingHash = 'a'.repeat(64); }, slot => { slot.bindingHash = 'a'.repeat(64); },
    slot => { slot.requestHash = 'a'.repeat(64); }, slot => { slot.originalRequestHash = 'a'.repeat(64); },
    slot => { slot.materialHashes.feeCeilingOs = 'a'.repeat(64); }, slot => { delete slot.materialHashes.transactionSummary; },
    slot => { slot.materialHashes.other = 'a'.repeat(64); }, slot => { slot.request += ' '; slot.requestHash = sha256Hex(slot.request); },
    slot => { slot.originalRequest = slot.originalRequest.replace(`${timestamp}`, `${timestamp + 1}`); },
    slot => { slot.originalRequest = 'bad'; }, slot => { delete slot.originalRequest; }, slot => { delete slot.originalRequestHash; },
    slot => { slot.material.feeCeilingOs += ' '; slot.materialHashes.feeCeilingOs = sha256Hex(slot.material.feeCeilingOs); },
  ]) {
    const section = sectionOf(paidCase('payment'));
    change(section.useIntents[purchaseId]['2:payment'], section.approvals[purchaseId][2]);
    rejectsSection(section, 2, 'payment');
  }
  for (const kind of ['session-begin', 'delegation', 'identity-presentation', 'agreement-signature', 'approval-proof']) {
    const example = messageCase(kind);
    example.request.address = payee;
    rejectsSection(sectionOf(example), example.approval, kind);
    for (const key of Object.keys(example.material)) {
      const wrong = messageCase(kind);
      wrong.material[key] = [];
      assert.throws(() => keptRequest(inputOf(wrong)), badMaterial);
      rejectsSection(sectionOf(wrong), example.approval, kind);
      delete wrong.material[key];
      assert.throws(() => keptRequest(inputOf(wrong)), badMaterial);
      rejectsSection(sectionOf(wrong), example.approval, kind);
    }
  }
  const section = await renewalSection(1);
  section.approvals[purchaseId].R.bindingHash = section.useIntents[purchaseId]['R1:delegation'].bindingHash = 'f'.repeat(64);
  rejectsSection(section, 'R', 'delegation');
});

test('only absent section maps default to empty records', () => {
  for (const key of ['approvals', 'useIntents']) {
    validateApprovalSection({[key]: {}});
    for (const value of [null, undefined, [], false, 0, '']) {
      assert.throws(() => validateApprovalSection({[key]: value}), invalid);
      assert.throws(() => validateApprovalSection({[key]: {[purchaseId]: value}}), invalid);
    }
  }
});

const {createPurchaseJournal, PURCHASE_JOURNAL_MAX_BYTES} = journalModule;
const {addBinding, addIntent, checkApprovalTransition, closeSlots, markIssued, replaceReapprovalRound, replaceStaleIntent} = records;
const spent = refusal('approval_write_spent');
const closed = refusal('approval_slot_closed');
const transitionError = refusal('approval_transition_invalid');
const missing = refusal('approval_binding_missing');
const uncertain = refusal('purchase_journal_commit_uncertain');
const oldId = '12345678-1234-1234-1234-123456789abc';
const sections = ({approvals = {}, useIntents = {}}) => ({approvals, useIntents});
const bind = (approval, binding = bindingFor(approval)) => s => addBinding(s, {purchaseId: binding.purchaseId, approval, binding});
const insert = example => s => addIntent(s, {purchaseId, slot: example.slot, kept: keptRequest(inputOf(example))});
const renew = binding => s => replaceReapprovalRound(s, {purchaseId, binding});
const close = (approval, closedRevision) => s => closeSlots(s, {purchaseId, approval, closedRevision});
const slotOf = (s, slot) => s.useIntents[purchaseId][slot];
const recordOf = (s, approval) => s.approvals[purchaseId][approval];
const readSlot = (s, {approval, slot}) => readKeptRequest(sections(s), {purchaseId, approval, kind: slot.split(':')[1]});

function directory(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'buyer-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}

async function journalCase(t) {
  const keystorePath = join(directory(t), 'wallet'), path = keystorePath + '.purchases.json';
  fs.writeFileSync(keystorePath, '');
  const fault = {writes: 0, bytesRead: 0}, failure = new Error('disk');
  function fail(point) {
    if (fault.point === point) { fault.point = null; throw failure; }
  }
  const fsImpl = {...fs,
    openSync(file, ...args) {
      if (file.endsWith('.tmp')) fault.writes++;
      return fs.openSync(file, ...args);
    },
    readSync(...args) { const n = fs.readSync(...args); fault.bytesRead += n; return n; },
    writeSync(fd, bytes, ...args) {
      if (Buffer.isBuffer(bytes)) fail('write');
      return fs.writeSync(fd, bytes, ...args);
    },
    fsyncSync(fd) { fail(fs.fstatSync(fd).isDirectory() ? 'directory' : 'file'); fs.fsyncSync(fd); },
    renameSync(...args) { fail('rename'); fs.renameSync(...args); },
  };
  const fresh = () => createPurchaseJournal({keystorePath, fsImpl});
  let journal = fresh();
  await journal.open();
  const bytes = () => fs.readFileSync(path, 'utf8'), disk = () => JSON.parse(bytes());
  const set = value => fs.writeFileSync(path, JSON.stringify(value));
  const lock = fn => journal.withLock(owner => fn(owner, change => journal.updateApprovals(owner, change)));
  const update = change => lock((owner, save) => save(change));
  const reopen = async () => { journal = fresh(); return journal.open(); };
  async function refuses(run, error) {
    const before = bytes(), writes = fault.writes;
    await assert.rejects(run, error);
    assert.equal(bytes(), before);
    assert.equal(fault.writes, writes);
  }
  async function malformed(edit, error = invalid) {
    const original = bytes(), doc = disk();
    edit(doc);
    set(doc);
    try { await refuses(() => fresh().open(), error); } finally { fs.writeFileSync(path, original); }
  }
  async function raw(edit, error = transitionError) {
    await refuses(() => lock(owner => journal.updateUnderOwner(owner, edit)), error);
    await journal.read();
    await refuses(() => journal.update(edit), error);
  }
  return {get journal() { return journal; }, path, bytes, disk, set, lock, update, reopen, refuses, raw, malformed, fault, failure};
}

test('binding is immutable after the first durable revision', async t => {
  const h = await journalCase(t);
  for (const id of [purchaseId, 'pur_ABCdef0123_-ABCD']) {
    assert.ok(isPurchaseOperationId(id));
    for (const approval of [1, 2]) {
      const binding = {...bindingFor(approval), purchaseId: id};
      const save = bind(approval, binding);
      await h.update(save);
      const section = sections(await h.reopen());
      assert.equal(section.approvals[id][approval].binding, canonicalize(binding));
      assert.equal(save(section), section);
      const before = h.bytes();
      assert.deepEqual(await h.update(save), {revision: h.disk().revision, unchanged: true});
      assert.equal(h.bytes(), before);
      const changed = bind(approval, {...binding, operationId: 'other'});
      await h.refuses(() => h.update(changed), refusal('approval_binding_changed'));
      assert.throws(() => checkApprovalTransition(section, changed({})), transitionError);
    }
  }
  const {binding} = await createRealDelegation({round: 1});
  for (const approval of [1, 2, 'R']) for (const expiresAt of [undefined, NaN, '1', -1, 1.5, Infinity, -0, 2 ** 53]) {
    const input = {...(approval === 'R' ? binding : bindingFor(approval)), expiresAt};
    if (expiresAt === undefined) delete input.expiresAt;
    await h.refuses(() => h.update(approval === 'R' ? renew(input) : bind(approval, input)), badBinding);
  }
});

test('open rejects malformed approval sections', async t => {
  const h = await journalCase(t), example = paidCase('payment');
  await h.update(bind(2));
  await h.update(insert(example));
  assert.deepEqual(sections(await h.reopen()), sectionOf(example));
  for (const id of [oldId, 'bad_ABCDEFGHIJKLMNOP', purchaseId.slice(0, -1), purchaseId + 'a', purchaseId + ' '])
    await h.malformed(doc => {
      const binding = canonicalize({...example.binding, purchaseId: id}), bindingHash = sha256Hex(binding);
      doc.approvals = {[id]: {2: {...recordOf(doc, 2), binding, bindingHash}}};
      doc.useIntents = {[id]: {[example.slot]: {...slotOf(doc, example.slot), bindingHash}}};
    });
  for (const id of [undefined, 1]) await h.refuses(() => h.update(bind(1, {...bindingFor(1), purchaseId: id})), badBinding);
  for (const key of ['approvals', 'useIntents']) {
    for (const value of [[], 'wrong', null]) {
      const edit = doc => { doc[key] = value; };
      await h.malformed(edit, refusal('purchase_journal_unreadable'));
      await h.raw(edit, refusal('purchase_journal_write_refused'));
      await h.refuses(() => h.update(s => ({...s, [key]: value})), refusal('purchase_journal_write_refused'));
    }
    for (const name of ['extra', ...forbiddenNames]) await h.malformed(doc => { doc[key][purchaseId][name] = {}; });
  }
  for (const [path, edit] of [
    ['extra', doc => { doc.extra = true; }],
    ['entries.' + oldId + '.extra', doc => { doc.entries[oldId] = {extra: true}; }],
    ['reservations.0.extra', doc => { doc.reservations = [{extra: true}]; }],
  ]) await h.malformed(edit, {code: 'purchase_journal_field_unknown', path});
  for (const edit of [
    doc => { doc.approvals[purchaseId].extra = {}; },
    doc => { Object.assign(recordOf(doc, 2), {closed: true, closedRevision: 2}); },
    ...[{request: 3}, {request: ' {}'}, {request: 'x'.repeat(MAX_SIGN_BYTES + 1)}, {requestHash: 'bad'},
      {writeState: 'unknown'}, {request: canonicalize(example.originalRequest)}].map(change =>
      doc => { Object.assign(slotOf(doc, example.slot), change); }),
    doc => { slotOf(doc, example.slot).request = slotOf(doc, example.slot).request.replace('100', '101'); },
    ...[false, true].map(done => doc => {
      const slot = slotOf(doc, example.slot);
      doc.useIntents[purchaseId][replacedSlot(example.slot, 1)] = done ? {...closedSlot(slot), writeState: 'issued'} : slot;
    }),
  ]) await h.malformed(edit);
});

test('binding intent and close each use one compare and swap', async t => {
  const h = await journalCase(t);
  await h.lock(async (owner, save) => {
    for (const change of [bind(1), insert(messageCase()), close(1, 3)]) {
      const writes = h.fault.writes, revision = h.disk().revision + 1;
      assert.deepEqual(await save(change), {revision, unchanged: false});
      assert.equal(h.fault.writes, writes + 1);
      assert.equal(h.journal.liveView().revision, revision);
    }
    h.set({...h.disk(), revision: 4});
    await h.refuses(() => save(bind(2)), refusal('purchase_journal_conflict'));
  });
});

async function delegation(round = 1) {
  const {binding, message, payload, bindingDigests} = await createRealDelegation({round});
  return {binding, approval: 'R', slot: 'R' + round + ':delegation', request: {method: 'sign', address, message},
    material: {payload, bindingDigests}};
}

test('new renewal round replaces the old round atomically', async t => {
  const h = await journalCase(t), first = await delegation(), second = await delegation(2);
  await h.refuses(() => h.update(renew(first.binding)), missing);
  await h.update(bind(1));
  for (const change of [{round: 2}, {seller: 'other'}])
    await h.refuses(() => h.update(renew({...first.binding, ...change})), badBinding);
  await h.refuses(() => h.update(renew({...first.binding, round: MAX_REAPPROVAL_ROUNDS + 1})), refusal('approval_round_limit'));
  await h.update(renew(first.binding));
  const pending = sections(await h.reopen());
  assert.throws(() => readSlot(pending, first), refusal('approval_intent_missing'));
  await h.update(insert(first));
  const before = await h.reopen();
  assert.equal(readSlot(sections(before), first).request.message, first.request.message);
  await h.refuses(() => h.update(renew(first.binding)), badBinding);
  await h.lock(async (owner, save) => {
    h.set({...before, revision: before.revision + 1});
    await h.refuses(() => save(renew(second.binding)), refusal('purchase_journal_conflict'));
  });
  const revision = h.disk().revision + 1;
  assert.deepEqual(await h.update(renew(second.binding)), {revision, unchanged: false});
  assert.deepEqual(slotOf(h.disk(), first.slot), closedSlot(slotOf(before, first.slot)));
  assert.deepEqual(recordOf(h.disk(), 'R'), reapprovalBinding(second.binding));
  await h.refuses(() => h.update(insert(first)), closed);
  await h.update(insert(second));
  assert.equal(readSlot(sections(await h.reopen()), second).slot, 'R2:delegation');
});

async function boundPurchase(t) {
  const h = await journalCase(t), renewal = await delegation();
  for (const change of [bind(1), bind(2), renew(renewal.binding)]) await h.update(change);
  return {h, renewal};
}

test('closing slots irreversibly drops copied request and material', async t => {
  for (const approval of [1, 2, 'R']) {
    const {h, renewal} = await boundPurchase(t);
    const examples = [messageCase(), messageCase('approval-proof'), ...paidKinds.map(paidCase), renewal];
    for (const example of examples) await h.update(insert(example));
    const before = h.disk(), revision = before.revision + 1;
    const owned = examples.filter(item => item.approval === approval);
    const expected = reload(sections(before));
    Object.assign(recordOf(expected, approval), {closed: true, closedRevision: revision});
    for (const {slot} of owned) expected.useIntents[purchaseId][slot] = closedSlot(slotOf(before, slot));
    const {slot} = owned.at(-1), tombstone = slotOf(expected, slot);
    await h.raw(doc => { doc.useIntents[purchaseId][slot] = tombstone; });
    for (const key of ['requestHash', 'originalRequestHash', 'materialHashes'].filter(key => key in tombstone))
      await h.raw(doc => {
        Object.assign(doc, reload(expected));
        const hashes = slotOf(doc, slot);
        if (key === 'materialHashes') hashes.materialHashes[Object.keys(hashes.materialHashes)[0]] = 'a'.repeat(64);
        else hashes[key] = 'a'.repeat(64);
      });
    for (const key of ['request', 'material', 'originalRequest'].filter(key => key in slotOf(before, slot)))
      await h.raw(doc => { Object.assign(doc, reload(expected)); slotOf(doc, slot)[key] = slotOf(before, slot)[key]; }, invalid);
    await h.raw(doc => { Object.assign(doc, reload(expected)); doc.useIntents[purchaseId][slot] = slotOf(before, slot); }, invalid);
    if (approval === 'R') await h.raw(doc => {
      const changed = reapprovalBinding({...renewal.binding, expiresAt: timestamp});
      Object.assign(doc, reload(expected));
      Object.assign(recordOf(doc, 'R'), changed, {closed: true});
      slotOf(doc, slot).bindingHash = changed.bindingHash;
    });
    await h.lock(async (owner, save) => {
      assert.deepEqual(await save(close(approval, h.journal.liveView().revision + 1)), {revision, unchanged: false});
    });
    const after = sections(await h.reopen());
    assert.deepEqual(after, expected);
    for (const item of owned) {
      assert.throws(() => readSlot(after, item), closed);
      await h.refuses(() => h.update(insert(item)), closed);
    }
    assert.throws(() => checkApprovalTransition(after, sections(before)), transitionError);
    if (approval !== 'R') await h.refuses(() => h.update(bind(approval)), refusal('approval_binding_closed'));
    assert.deepEqual(await h.update(close(approval)), {revision, unchanged: true});
  }
});

test('the packed buyer ships and loads the approval records', async t => {
  const buyer = fileURLToPath(new URL('../..', import.meta.url));
  const names = fs.readdirSync(join(buyer, 'src')).map(name => 'src/' + name);
  for (const omitted of [null, 'src/approval-records.mjs', 'src/journal.mjs']) {
    const cwd = directory(t), out = directory(t), unpack = directory(t);
    for (const name of ['src', 'dist', 'package.json']) fs.cpSync(join(buyer, name), join(cwd, name), {recursive: true});
    const manifest = join(cwd, 'package.json'), pkg = JSON.parse(fs.readFileSync(manifest));
    pkg.files = pkg.files.filter(name => name !== omitted);
    fs.writeFileSync(manifest, JSON.stringify(pkg));
    function pack(...args) {
      const results = JSON.parse(execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--offline', ...args], {cwd}));
      assert.equal(results.length, 1);
      const files = results[0].files.map(file => file.path);
      for (const path of [...names, 'dist/storage_tx.js']) assert.equal(files.includes(path), path !== omitted, path);
      return results[0].filename;
    }
    pack('--dry-run');
    const archive = join(out, pack('--pack-destination', out));
    assert.ok(fs.statSync(archive).isFile());
    execFileSync('tar', ['-xzf', archive, '-C', unpack]);
    const root = join(unpack, 'package');
    fs.symlinkSync(join(buyer, 'node_modules'), join(root, 'node_modules'), 'dir');
    const load = path => import(pathToFileURL(join(root, path)).href);
    if (omitted) {
      assert.equal(fs.existsSync(join(root, omitted)), false);
      await assert.rejects(load(omitted), {code: 'ERR_MODULE_NOT_FOUND', url: pathToFileURL(join(root, omitted)).href});
    } else {
      const packed = await load('src/approval-records.mjs');
      assert.deepEqual(Object.keys(packed), Object.keys(records));
      for (const operation of [addBinding, addIntent, checkApprovalTransition, closeSlots, markIssued, replaceReapprovalRound, replaceStaleIntent])
        assert.equal(typeof packed[operation.name], 'function');
      const journal = await load('src/journal.mjs');
      assert.equal(journal.PURCHASE_JOURNAL_MAX_BYTES, 1_048_576);
      const instance = journal.createPurchaseJournal({keystorePath: join(root, 'wallet')});
      for (const name of ['approvalView', 'updateApprovals']) assert.equal(typeof instance[name], 'function');
    }
  }
});

test('approval transitions are checked on every journal write path', async t => {
  const {h, renewal} = await boundPurchase(t), example = paidCase('payment'), {slot} = example;
  const ownerError = refusal('purchase_lane_owner_required');
  async function denied(owner) {
    assert.throws(() => h.journal.approvalView(owner), ownerError);
    await h.refuses(() => h.journal.updateApprovals(owner, bind(1)), ownerError);
  }
  await denied({});
  const other = await journalCase(t);
  const released = await h.lock(async (owner, save) => {
    await other.lock(denied);
    for (const transition of [1, undefined]) await h.refuses(() => h.journal.updateApprovals(owner, transition), transitionError);
    await h.refuses(() => save(null), transitionError);
    await h.refuses(() => h.journal.update(() => {}), refusal('journal_update_not_locked'));
    assert.deepEqual(Object.keys(h.journal.liveView()).sort(), ['entries', 'moves', 'reservations', 'resolutionAudit', 'revision', 'settlementIntents']);
    await save(insert(renewal));
    assert.deepEqual(await save(insert(example)), {revision: 5, unchanged: false});
    const bytes = h.bytes();
    assert.deepEqual(await save(insert(example)), {revision: 5, unchanged: true});
    assert.equal(h.bytes(), bytes);
    return owner;
  });
  await denied(released);
  assert.deepEqual(readSlot(sections(await h.reopen()), renewal).request, renewal.request);
  const original = sections(h.disk());
  await h.update(close(2, 6));
  for (const edit of [
    s => { s.approvals[purchaseId][1] = recordOf(bind(1, {...bindingFor(1), expiresAt: 0})({}), 1); },
    s => { Object.assign(s, original); },
    s => { delete slotOf(s, slot).requestHash; },
    s => { delete s.useIntents[purchaseId][slot]; },
    s => { delete s.approvals[purchaseId][2]; delete s.useIntents[purchaseId][slot]; },
    s => { delete s.approvals[purchaseId]; delete s.useIntents[purchaseId]; },
  ]) {
    const error = {code: /^approval_/};
    await h.refuses(() => h.update(s => { edit(s); return {...s}; }), error);
    await h.raw(edit, error);
  }
  for (const approval of ['1', 'R']) await h.refuses(() => h.update(bind(approval, bindingFor(1))), unknown);
  await h.refuses(() => h.update(close('1', 7)), unknown);
});

function verifyPaid(section, example) {
  const record = slotOf(sectionOf(example), example.slot);
  assert.deepEqual(slotOf(section, example.slot), record);
  const decoded = readSlot(section, example);
  assertFrozen(decoded);
  assert.deepEqual(decoded, {...inputOf(example), bindingHash: record.bindingHash, requestHash: record.requestHash,
    originalRequestHash: record.originalRequestHash, materialHashes: record.materialHashes, writeState: 'approved'});
}

test('The journal keeps the complete wallet request within its limits', async t => {
  for (const kind of paidKinds) {
    const h = await journalCase(t), input = paidCase(kind), example = paidCase(kind);
    const {slot, approval} = input;
    await h.update(bind(approval));
    await h.lock(async (owner, save) => {
      const kept = keptRequest(inputOf(input));
      for (const body of [input.originalRequest, input.request, input.material]) body.changed = true;
      assert.deepEqual(await save(s => addIntent(s, {purchaseId, slot, kept})), {revision: 2, unchanged: false});
      const view = h.journal.approvalView(owner);
      assertFrozen(view);
      verifyPaid(view, example);
      verifyPaid(h.disk(), example);
      const bytes = h.bytes();
      assert.deepEqual(await save(insert(example)), {revision: 2, unchanged: true});
      assert.equal(h.bytes(), bytes);
      await h.refuses(() => save(s => addIntent(s, {purchaseId, slot, kept: {...kept, originalRequestHash: 'a'.repeat(64)}})), invalid);
      for (const edit of [
        x => { delete x.originalRequest; }, x => { x.originalRequest.method = 'sign'; },
        x => { x.originalRequest.params = []; }, x => { x.originalRequest.params.push({}); },
        x => { x.request.content.content.nonce++; },
        x => { x.originalRequest.params[0].padding = 'x'.repeat(MAX_CREATE_ENTRY_BYTES); },
        x => { x.originalRequest = paidCase(paidKinds.find(name => name !== kind)).originalRequest; },
        x => { if (approval === 1) x.material.createPreimage.data.extra = true; else x.request.content.content.to = address; },
      ]) {
        const bad = paidCase(kind);
        edit(bad);
        await h.refuses(() => save(insert(bad)), badMaterial);
      }
      await h.refuses(() => save(insert({...example, originalRequest: example.request, request: example.originalRequest})), unknown);
      await h.refuses(() => save(insert({...messageCase(), originalRequest: example.originalRequest})), badMaterial);
    });
    if (approval === 2) await h.raw(doc => {
      const other = paidCase(kind);
      other.originalRequest.params[0].content.timestamp++;
      doc.useIntents[purchaseId][slot] = slotOf(sectionOf(other), slot);
      validateApprovalSection(sections(doc));
    });
  }
});

test('stored renewal record has exactly the filed members and a binding hash', async t => {
  const {h, renewal} = await boundPurchase(t);
  const body = {version: 1, ...renewal.binding};
  const expected = {...body, bindingHash: sha256Hex(canonicalize(body)), closed: false};
  assert.equal(Object.keys(expected).length, 11);
  assert.deepEqual(recordOf(await h.reopen(), 'R'), expected);
  for (const key of Object.keys(expected)) await h.malformed(doc => { delete recordOf(doc, 'R')[key]; });
  for (const change of [{extra: true}, {expiresAt: 0}, {bindingHash: 'c'.repeat(64)}])
    await h.malformed(doc => { Object.assign(recordOf(doc, 'R'), change); });
  await h.update(close('R', 4));
  assert.deepEqual(recordOf(h.disk(), 'R'), {...expected, closed: true, closedRevision: 4});
});

test('two writers to one slot: the first bytes win and the other is refused', async t => {
  for (const different of [true, false]) {
    const h = await journalCase(t), first = paidCase('payment'), other = paidCase('payment');
    if (different) other.originalRequest.params[0].content.timestamp++;
    await h.update(bind(2));
    await h.lock(async (owner, save) => {
      const writes = h.fault.writes;
      const one = save(insert(first)), two = save(insert(other));
      assert.deepEqual(await one, {revision: 2, unchanged: false});
      if (different) await assert.rejects(two, spent);
      else assert.deepEqual(await two, {revision: 2, unchanged: true});
      assert.equal(h.fault.writes, writes + 1);
      verifyPaid(h.journal.approvalView(owner), first);
    });
  }
});

function sizeError(update = false) {
  return error => {
    assert.equal(error.code, 'purchase_journal_invalid');
    assert.equal(error.message, 'purchase journal' + (update ? ' update' : '') + ' larger than 1048576 bytes');
    assert.ok(!('cause' in error));
    return true;
  };
}

test('every committed write step reloads after the journal is reopened', async t => {
  const h = await journalCase(t), world = paidWorld('anchor-create'), first = await delegation();
  const holder = 'pur_HOLDER0123456789';
  assert.ok([purchaseId, holder].every(isPurchaseOperationId));
  const older = {active: holder, entries: {[holder]: {payment: 'issued', agreementAnchor: 'done'}}};
  h.set({...h.disk(), ...older});
  const bytes = h.bytes();
  assert.equal((await h.reopen()).version, 3);
  assert.equal(h.bytes(), bytes);
  await h.refuses(() => h.update(bind(1, {...bindingFor(1), purchaseId: oldId})), badBinding);
  const original = world.preview();
  world.advance();
  for (const change of [bind(1), insert(messageCase()), insert(original), world.replace(world.preview()), world.claim,
    close(1, 6), renew(first.binding), insert(first), renew((await delegation(2)).binding)]) {
    const {revision} = await h.update(change);
    const saved = h.bytes(), doc = await h.reopen();
    assert.equal(JSON.stringify(doc), saved);
    assert.deepEqual(Object.keys(doc.approvals), [purchaseId]);
    if (revision > 1) assert.deepEqual(Object.keys(doc.useIntents), [purchaseId]);
    for (const key of Object.keys(older)) assert.deepEqual(doc[key], older[key]);
    if (revision <= 3) assert.deepEqual(await h.update(change), {revision, unchanged: true});
  }
  h.fault.point = 'directory';
  await h.refuses(() => h.update(bind(1)), refusal('approval_binding_closed'));
  await assert.rejects(h.update(bind(2)), uncertain);
  const oversized = 'x'.repeat(PURCHASE_JOURNAL_MAX_BYTES + 50);
  fs.writeFileSync(h.path, oversized);
  for (const run of [() => h.journal.read(), () => h.journal.withLock(assert.fail), () => h.reopen(),
    () => h.journal.read(), () => h.journal.update(assert.fail), () => h.journal.withLock(assert.fail)]) {
    h.fault.bytesRead = 0;
    await h.refuses(run, sizeError());
    assert.ok(h.fault.bytesRead <= PURCHASE_JOURNAL_MAX_BYTES + 1);
  }
});

test('reopening keeps the original wallet input and checks every paid digest', async t => {
  for (const kind of paidKinds) {
    const h = await journalCase(t), example = paidCase(kind);
    await h.update(bind(example.approval));
    await h.update(insert(paidCase(kind)));
    await h.reopen();
    await h.lock(owner => verifyPaid(h.journal.approvalView(owner), example));
    for (const edit of [
      ...['originalRequest', 'originalRequestHash'].map(key => intent => { delete intent[key]; }),
      intent => { intent.originalRequestHash = 'd'.repeat(64); },
      intent => { intent.originalRequest += ' '; },
      intent => { intent.originalRequest = 'x'.repeat(MAX_CREATE_ENTRY_BYTES + 1); },
      intent => { [intent.originalRequest, intent.request] = [intent.request, intent.originalRequest]; },
      intent => { intent.bindingHash = 'a'.repeat(64); },
      intent => { intent.material.feeCeilingOs = '"1"'; },
      intent => { intent.request = intent.request.replace('100', '101'); },
      intent => {
        const input = JSON.parse(intent.originalRequest), tx = input.params[0];
        if (kind === 'payment') tx.content.to = address;
        else tx.transaction.content.data[1].data.jobId = 'other';
        intent.originalRequest = canonicalize(input);
        intent.originalRequestHash = sha256Hex(intent.originalRequest);
      },
    ]) await h.malformed(doc => {
      edit(slotOf(doc, example.slot));
      assert.throws(() => readSlot(sections(doc), example), invalid);
    });
  }
});

test('paid records fit both limits after escaping', async t => {
  assert.equal(PURCHASE_JOURNAL_MAX_BYTES, 1_048_576);
  const anchor = paidCase('anchor-create'), payment = paidCase('payment'), preimage = anchor.material.createPreimage;
  preimage.data.fill = '';
  preimage.data.fill = 'x'.repeat(MAX_CREATE_DATA_BYTES - size(preimage.data));
  anchor.originalRequest.params[0].transaction.content.data[1] = preimage;
  const reservation = i => ({stage: 'payment', key: JSON.stringify([String(i), 'payment']), intentId: 'intent-' + i,
    purchaseId: String(i), state: 'open', parts: {priceOs, networkFeeOs: '0', storageFeeOs: '0'}});
  for (const whole of [false, true]) {
    const h = await journalCase(t);
    const id = 'pur_' + 'Z'.repeat(16);
    await h.update(bind(1, {...bindingFor(1), purchaseId: id}));
    await h.update(s => addIntent(s, {purchaseId: id, slot: messageCase().slot, kept: keptRequest(inputOf(messageCase()))}));
    await h.update(s => closeSlots(s, {purchaseId: id, approval: 1, closedRevision: 3}));
    for (const example of [anchor, payment]) {
      await h.update(bind(example.approval));
      await h.update(insert(example));
    }
    const candidate = reload(h.disk());
    candidate.revision++;
    const room = () => whole ? PURCHASE_JOURNAL_MAX_BYTES - Buffer.byteLength(JSON.stringify(candidate))
      : MAX_APPROVAL_SECTION_BYTES - size(sections(candidate));
    if (whole) candidate.reservations = Array.from({length: 3200}, (_, i) => reservation(i));
    let last;
    for (let i = 0; room() > 0; i++) {
      const key = 'pur_' + String(i).padStart(16, '0');
      const binding = {...bindingFor(2), purchaseId: key, challenge: {fill: ''}};
      function fill(n) {
        binding.challenge.fill = 'x'.repeat(n);
        const text = canonicalize(binding);
        candidate.approvals[key] = {2: {binding: text, bindingHash: sha256Hex(text), version: 1, closed: false}};
      }
      fill(0);
      const n = Math.min(60_000, room());
      fill(n);
      last = () => fill(n + 1);
    }
    assert.equal(room(), 0);
    const fit = reload(candidate);
    last();
    assert.equal(room(), -1);
    const store = doc => { Object.assign(doc, candidate, {revision: doc.revision}); };
    await h.raw(store, whole ? sizeError(true) : invalid);
    await h.journal.update(doc => { Object.assign(doc, fit, {revision: doc.revision}); });
    assert.equal(h.bytes(), JSON.stringify(fit));
    const section = sections(await h.reopen());
    for (const example of [anchor, payment]) verifyPaid(section, example);
  }
});

test('a failed or uncertain write grants nothing and a retry after reading the revision changes nothing', async t => {
  for (const point of ['write', 'file', 'rename', 'directory']) {
    const h = await journalCase(t), change = insert(paidCase('payment'));
    await h.update(bind(2));
    await h.lock(async (owner, save) => {
      const before = h.bytes(), view = h.journal.approvalView(owner);
      h.fault.point = point;
      if (point === 'directory') {
        await assert.rejects(save(change), {...uncertain, cause: h.failure});
        assert.throws(() => h.journal.approvalView(owner), uncertain);
        await h.refuses(() => save(change), uncertain);
      } else {
        await assert.rejects(save(change), h.failure);
        assert.equal(h.bytes(), before);
        assert.deepEqual(h.journal.approvalView(owner), view);
        assert.deepEqual(await save(change), {revision: 2, unchanged: false});
      }
    });
    const before = h.bytes();
    assert.deepEqual(await h.update(change), {revision: 2, unchanged: true});
    assert.equal(h.bytes(), before);
    verifyPaid(h.disk(), paidCase('payment'));
  }
});

function paidWorld(kind) {
  let height = 100;
  const counts = {approvals: 0, signatures: 0, sends: 0};
  const {slot} = paidCase(kind);
  function preview() {
    const example = paidCase(kind);
    example.request.content.content.referenceBlock = height;
    return example;
  }
  function permit(example) {
    if (example.request.content.content.referenceBlock !== height) throw Object.assign(new Error(), {code: 'paid_approval_stale'});
    return example;
  }
  function request(view, allowed, stop) {
    if (readSlot(view, allowed).writeState !== 'issued') throw new Error('unclaimed');
    if (stop === 'refusal') throw new Error('paid_approval_mismatch');
    counts.signatures++;
    if (stop === 'signature') throw new Error('interrupted');
    counts.sends++;
    if (stop === 'lost') throw new Error('interrupted');
  }
  return {preview, permit, request, counts, advance() { height++; }, approve() { counts.approvals++; return preview(); },
    claim: s => markIssued(s, {purchaseId, slot}),
    replace: example => s => replaceStaleIntent(s, {purchaseId, slot, kept: encode(example)})};
}

test('a stale unsigned approval gets a fresh preview and exactly one later write', async t => {
  for (const kind of paidKinds) for (const rounds of [1, 2]) {
    const h = await journalCase(t), world = paidWorld(kind);
    let example = world.approve();
    const {approval, slot} = example;
    await h.update(bind(approval));
    await h.update(insert(example));
    assert.deepEqual(await h.update(world.replace(example)), {revision: 2, unchanged: true});
    await h.refuses(() => h.update(s => replaceStaleIntent(s, {purchaseId, slot, kept: {...encode(example), extra: 1n}})), invalid);
    for (let i = 1; i <= rounds; i++) {
      world.advance();
      assert.throws(() => world.permit(example), {code: 'paid_approval_stale'});
      assert.deepEqual(world.counts, {approvals: i, signatures: 0, sends: 0});
      const before = slotOf(await h.reopen(), slot);
      assert.equal(before.writeState, 'approved');
      const fresh = world.approve();
      if (rounds === 1) {
        const content = fresh.request.content;
        for (const target of [content, content.content]) for (const key of Object.keys(target)) {
          if (key === 'referenceBlock' || key === 'content') continue;
          const bad = reload(fresh);
          delete (target === content ? bad.request.content : bad.request.content.content)[key];
          assert.equal(paidContentMatches(example.request.content, bad.request.content), false);
          await h.refuses(() => h.update(world.replace(bad)), spent);
        }
        const present = reload(fresh);
        present.request.content.content.referenceBlock = undefined;
        assert.throws(() => keptRequest(inputOf(present)), badMaterial);
        const negativeZero = reload(fresh);
        negativeZero.request.content.content.referenceBlock = -0;
        assert.throws(() => keptRequest(inputOf(negativeZero)), badMaterial);
        for (const referenceBlock of [null, -1, 1.5, '1']) {
          const bad = reload(fresh);
          bad.request.content.content.referenceBlock = referenceBlock;
          await h.refuses(() => h.update(world.replace(bad)), spent);
        }
        for (const key of ['originalRequest', 'material'])
          await h.refuses(() => h.update(world.replace({...fresh, [key]: {...fresh[key], extra: true}})), spent);
        const lower = reload(fresh);
        lower.request.content.content.referenceBlock = example.request.content.content.referenceBlock - 1;
        await h.refuses(() => h.update(world.replace(lower)), invalid);
        await h.raw(doc => { doc.useIntents[purchaseId][slot] = slotOf(sectionOf(fresh), slot); });
        await h.raw(doc => { doc.useIntents[purchaseId][replacedSlot(slot, 1)] = closedSlot(before); });
      }
      await h.update(world.replace(fresh));
      assert.deepEqual(slotOf(h.disk(), replacedSlot(slot, i)), closedSlot(before));
      example = fresh;
    }
    await h.lock(async (owner, save) => {
      const permit = world.permit(example);
      assert.throws(() => world.request(h.journal.approvalView(owner), permit), /unclaimed/);
      assert.deepEqual(await save(world.claim), {revision: rounds + 3, unchanged: false});
      world.request(h.journal.approvalView(owner), permit);
    });
    assert.deepEqual(world.counts, {approvals: rounds + 1, signatures: 1, sends: 1});
  }
});

test('a changed network fee replaces an unsigned preview, and no other change of its members does', async t => {
  for (const kind of paidKinds) {
    const h = await journalCase(t), world = paidWorld(kind);
    const debited = (networkFee, {debit, purpose = '', ...details} = {}) => {
      const example = world.preview(), {content} = example.request, total = 2 + networkFee;
      Object.assign(content.content, details);
      Object.assign(content.content.debit, {networkFeeDem: String(networkFee), totalDem: String(total), totalOs: `${total}000000000`}, debit);
      content.purpose = `Pay${purpose}. Total debit ${total} DEM (one node).`;
      return example;
    };
    let example = debited(3);
    const {approval, slot} = example;
    await h.update(bind(approval));
    await h.update(insert(example));
    const otherNonce = fresh => {
      const [input] = fresh.originalRequest.params, transaction = kind === 'payment' ? input : input.transaction;
      transaction.content.nonce = 8;
      return fresh;
    };
    const otherLimit = fresh => {
      fresh.material.feeCeilingOs = '7';
      return fresh;
    };
    for (const [round, networkFee, blocks] of [[1, 5, 1], [2, 1, 1], [3, 4, 0]]) {
      for (let n = 0; n < blocks; n++) world.advance();
      const refused = [{purpose: ' more'}, {evidence: 'other'}, {sending: 'other'}, {debit: {note: 'other'}}, {debit: {rpcFeeDem: '1'}}, {debit: {sdkGasDem: '2'}},
        {debit: {additionalFeeDem: '1'}}, {debit: {sellerAmountDem: '3'}}, {debit: {networkFeeDem: 3}}, {debit: {totalOs: '-1'}}].map(change => debited(networkFee, change));
      refused.push(otherNonce(debited(networkFee, {nonce: 8, observedNonce: 8})));
      const wrongText = debited(networkFee);
      wrongText.request.content.purpose = 'Pay. Total debit 99 DEM (one node).';
      refused.push(wrongText);
      if (kind === 'payment') refused.push(otherLimit(debited(networkFee, {feeCeilingOs: '7'})));
      for (const bad of refused) await h.refuses(() => h.update(world.replace(bad)), spent);
      const old = slotOf(h.disk(), slot);
      example = debited(networkFee);
      await h.update(world.replace(example));
      assert.deepEqual(slotOf(h.disk(), replacedSlot(slot, round)), closedSlot(old));
      assert.equal(slotOf(await h.reopen(), slot).writeState, 'approved');
    }
    if (kind === 'anchor-create') await h.update(world.replace(otherLimit(debited(4, {feeCeilingOs: '7'}))));
    await h.update(world.claim);
    world.advance();
    await h.refuses(() => h.update(world.replace(debited(6))), refusal('approval_write_issued'));
  }
});

test('a preview from another connection replaces an unsigned payment, and a change of any approved field does not', async t => {
  const other = '0x' + '77'.repeat(32);
  /** A preview of the next block from another connection, with one more change. */
  function previewed(change = () => {}, kind = 'payment') {
    const example = reload(paidCase(kind)), details = example.request.content.content, summary = example.material.transactionSummary;
    details.referenceBlock = 101;
    for (const place of [details, summary ?? details]) place.networkBinding.connectionId = 'vector-conn-2';
    change({example, details, summary, transaction: example.originalRequest.params[0].content});
    return example;
  }
  const declared = members => ({details, summary}) => { for (const place of [details, summary]) Object.assign(place.networkBinding, members); };
  const dearer = part => ({details: {debit}}) => { Object.assign(debit, {[part]: '9', totalDem: '10', totalOs: '10000000000'}); };
  const groups = {
    'the network': [declared({chainIdentity: 'cd'.repeat(32)}), declared({pinVersion: 'other'}), declared({endpoint: 'https://other.example.invalid/'}),
      declared({transportAuthority: 'other'}), place => { declared({network: 'other'})(place); place.details.network = place.summary.network = 'other'; }],
    'the wallet, the payee, the amount and the nonce': [
      ({example, details, summary, transaction}) => { example.request.content.address = details.from = summary.from = transaction.from = other; },
      ({details, summary, transaction}) => { details.to = summary.to = transaction.to = transaction.data[1].args[0] = other; },
      ({details, summary, transaction}) => { details.amountOs = summary.amountOs = transaction.amount = transaction.data[1].args[1] = '2'; },
      ({details, transaction}) => { details.nonce = details.observedNonce = transaction.nonce = 8; }],
    'the fees': ['sdkGasDem', 'rpcFeeDem', 'additionalFeeDem'].map(dearer),
    'the fee limit': [({example, details}) => { details.feeCeilingOs = example.material.feeCeilingOs = '17000000000'; }],
    'the time of the transaction': [({transaction}) => { transaction.timestamp++; }],
    'the purchase': [({example}) => { example.request.operationId = 'other'; }],
    'the form of the connection ID': [...['', 7, null, 'a'.repeat(257), 'conn\n2'].map(connectionId => declared({connectionId})),
      ({details, summary}) => { for (const place of [details, summary]) delete place.networkBinding.connectionId; }],
  };
  const {slot} = paidCase('payment'), replace = (example, name = slot) => s => replaceStaleIntent(s, {purchaseId, slot: name, kept: encode(example)});
  async function kept(subtest, example = paidCase('payment')) {
    const h = await journalCase(subtest);
    await h.update(bind(example.approval));
    await h.update(insert(example));
    await h.reopen();
    return h;
  }
  for (const [group, changes] of Object.entries(groups)) await t.test(`${group} must stay the same`, async subtest => {
    const h = await kept(subtest);
    for (const change of changes) await h.refuses(() => h.update(replace(previewed(change))), spent);
  });
  await t.test('an Agreement CREATE names no connection, so its declaration stays whole', async subtest => {
    const example = paidCase('anchor-create'), h = await kept(subtest, example);
    await h.refuses(() => h.update(replace(previewed(undefined, 'anchor-create'), example.slot)), spent);
  });
  for (const [name, change] of [
    ['the connection alone may differ, and the new preview is claimed once', ({details}) => { details.referenceBlock = 100; }],
    ['the connection and the block height may both differ, and the new preview is claimed once', () => {}],
  ]) await t.test(name, async subtest => {
    const h = await kept(subtest), before = slotOf(h.disk(), slot), claim = s => markIssued(s, {purchaseId, slot}), next = previewed(change);
    await h.update(replace(next));
    assert.deepEqual(slotOf(h.disk(), replacedSlot(slot, 1)), closedSlot(before));
    verifyPaid(h.disk(), next);
    await h.update(claim);
    for (const action of [claim, replace(paidCase('payment'))]) await h.refuses(() => h.update(action), refusal('approval_write_issued'));
  });
});

test('a write that may have been signed is never replaced, signed or sent again, also after a restart', async t => {
  for (const kind of paidKinds) for (const stop of ['claim', 'refusal', 'signature', 'lost', 'directory', 'missing state']) {
    const h = await journalCase(t), world = paidWorld(kind);
    const example = world.approve(), {slot, approval} = example;
    const issued = refusal('approval_write_issued');
    await h.update(bind(approval));
    const actions = name => [s => markIssued(s, {purchaseId, slot: name}),
      s => replaceStaleIntent(s, {purchaseId, slot: name, kept: encode(example)})];
    if (stop === 'claim') {
      for (const name of ['1:session-begin', replacedSlot(slot, 1), 'unknown'])
        for (const action of actions(name)) await h.refuses(() => h.update(action), unknown);
      for (const action of actions(slot)) await h.refuses(() => h.update(action), refusal('approval_intent_missing'));
    }
    await h.update(insert(example));
    await h.lock(async (owner, save) => {
      const permit = world.permit(example);
      if (stop === 'missing state') {
        const doc = h.disk();
        delete slotOf(doc, slot).writeState;
        h.set(doc);
      } else if (stop === 'directory') {
        h.fault.point = stop;
        await assert.rejects(save(world.claim), uncertain);
      } else {
        const first = save(world.claim), second = save(world.claim);
        assert.deepEqual(await first, {revision: 3, unchanged: false});
        await assert.rejects(second, issued);
        if (stop !== 'claim') assert.throws(() => world.request(h.journal.approvalView(owner), permit, stop),
          stop === 'refusal' ? /paid_approval_mismatch/ : /interrupted/);
      }
    });
    const bytes = h.bytes(), counts = {...world.counts};
    assert.equal(counts.signatures, Number(stop === 'signature' || stop === 'lost'));
    assert.equal(counts.sends, Number(stop === 'lost'));
    world.advance();
    const loaded = readSlot(sections(await h.reopen()), paidCase(kind));
    assert.deepEqual(loaded.originalRequest, paidCase(kind).originalRequest);
    assert.equal(loaded.writeState, 'issued');
    const fresh = world.preview();
    for (const action of [world.claim, world.replace(fresh)]) await h.refuses(() => h.update(action), issued);
    await h.refuses(() => h.update(insert(fresh)), spent);
    assert.equal((await h.update(insert(example))).unchanged, true);
    await h.raw(doc => { slotOf(doc, slot).writeState = 'approved'; });
    await h.raw(doc => { delete doc.useIntents[purchaseId][slot]; });
    await h.raw(doc => { Object.assign(slotOf(doc, slot), {request: encode(fresh).request, requestHash: encode(fresh).requestHash}); });
    assert.equal(h.bytes(), bytes);
    assert.deepEqual(world.counts, counts);
    await h.update(close(approval, h.disk().revision + 1));
    for (const action of actions(slot)) await h.refuses(() => h.update(action), closed);
  }
});

test('the claim of an order record is a saved state of its own, which ends once, as issued or as unsent', async t => {
  const {endClaim} = records, unclaimed = refusal('approval_write_unclaimed'), issued = refusal('approval_write_issued');
  const order = paidCase('anchor-create'), {slot} = order, claimAs = writeState => s => markIssued(s, {purchaseId, slot, writeState});
  const end = writeState => s => endClaim(s, {purchaseId, slot, writeState});
  /** Every other state that a writer could put in place of the saved one is refused. */
  const refusesStates = async (h, states) => { for (const state of states) await h.raw(doc => { slotOf(doc, slot).writeState = state; }); };
  for (const last of ['issued', 'unsent']) {
    const h = await journalCase(t);
    await h.update(bind(1));
    await h.refuses(() => h.update(end(last)), unclaimed);
    await h.update(insert(order));
    await h.refuses(() => h.update(end(last)), unclaimed);
    await refusesStates(h, ['unsent']);
    await h.update(claimAs('claimed'));
    const {request, ...kept} = readSlot(sections(await h.reopen()), order);
    assert.equal(kept.writeState, 'claimed');
    assert.deepEqual([request, kept.originalRequest], [order.request, order.originalRequest]);
    // No second claim and no other preview takes the place of a claimed one.
    for (const action of [claimAs('claimed'), claimAs('issued'), s => replaceStaleIntent(s, {purchaseId, slot, kept: encode(order)})]) await h.refuses(() => h.update(action), issued);
    await refusesStates(h, ['approved']);
    await h.raw(doc => { delete slotOf(doc, slot).writeState; });
    await h.update(end(last));
    assert.equal(readSlot(sections(await h.reopen()), order).writeState, last);
    for (const next of ['issued', 'unsent']) await h.refuses(() => h.update(end(next)), unclaimed);
    await h.refuses(() => h.update(claimAs('claimed')), issued);
    await refusesStates(h, ['approved', 'claimed', last === 'issued' ? 'unsent' : 'issued']);
    await h.update(close(1, h.disk().revision + 1));
    const {writeState, closed: isClosed, request: body} = slotOf(await h.reopen(), slot);
    assert.deepEqual([writeState, isClosed, body], [last, true, undefined]);
    await h.refuses(() => h.update(end('unsent')), unclaimed);
  }
  // A payment is saved as issued with its claim, and a replaced preview was never claimed.
  const h = await journalCase(t), payment = paidCase('payment');
  await h.update(bind(2));
  await h.update(insert(payment));
  await h.refuses(() => h.update(s => markIssued(s, {purchaseId, slot: payment.slot, writeState: 'claimed'})), invalid);
  for (const state of ['claimed', 'unsent']) {
    await h.malformed(doc => { slotOf(doc, payment.slot).writeState = state; });
    const section = sectionOf(order), open = section.useIntents[purchaseId][slot];
    section.useIntents[purchaseId][replacedSlot(slot, 1)] = {...closedSlot(open), writeState: state};
    assert.throws(() => validateApprovalSection(section), invalid);
  }
});

test('a session begin request is kept once and only for the approved purchase', async t => {
  const h = await journalCase(t), first = messageCase();
  await h.refuses(() => h.update(insert(first)), missing);
  await h.update(bind(1));
  for (const key of ['buyer', 'seller', 'listingPin', 'jobId']) {
    const bad = messageCase(), proof = bad.material.proofPayload;
    if (key === 'listingPin') proof.listingPin.version++;
    else proof[key] = 'other';
    await h.refuses(() => h.update(insert(bad)), invalid);
  }
  assert.deepEqual(await h.update(insert(first)), {revision: 2, unchanged: false});
  assert.deepEqual(readSlot(sections(await h.reopen()), first).material, first.material);
  assert.deepEqual(await h.update(insert(first)), {revision: 2, unchanged: true});
  const other = messageCase();
  other.material.proofPayload.requestId = 'other';
  await h.refuses(() => h.update(insert(other)), spent);
  await h.update(close(1, 3));
  await h.refuses(() => h.update(insert(first)), closed);
});

test('the first close revision is stored once and never changes', async t => {
  for (const approval of [1, 2, 'R']) {
    const {h} = await boundPurchase(t), original = recordOf(h.disk(), approval);
    for (const n of [undefined, 0, '4', 1.5]) await h.refuses(() => h.update(close(approval, n)), badBinding);
    await h.raw(doc => { recordOf(doc, approval).closedRevision = 4; }, invalid);
    for (const n of [3, 5]) await h.raw(doc => { Object.assign(recordOf(doc, approval), {closed: true, closedRevision: n}); });
    await h.update(close(approval, 4));
    await h.journal.update(doc => { doc.moves = []; });
    const before = h.bytes();
    await h.reopen();
    assert.deepEqual(await h.update(close(approval, 6)), {revision: 5, unchanged: true});
    assert.equal(h.bytes(), before);
    assert.deepEqual(recordOf(h.disk(), approval), {...original, closed: true, closedRevision: 4});
    for (const n of [3, 6]) await h.raw(doc => { recordOf(doc, approval).closedRevision = n; });
    const drop = doc => { delete recordOf(doc, approval).closedRevision; };
    await h.raw(drop, invalid);
    await h.malformed(drop);
    const future = h.disk();
    recordOf(future, approval).closedRevision = 6;
    h.set(future);
    await h.refuses(() => h.reopen(), invalid);
    await h.refuses(() => h.journal.withLock(assert.fail), invalid);
    await h.refuses(() => h.journal.update(assert.fail), invalid);
  }
});

const entryWrites = {'anchor-create': 'agreementAnchor', payment: 'payment'};
const purchaseEntry = (writes = {}) => ({
  termsHash: 'a'.repeat(64), state: 'started', reservation: purchaseId, payee, amountOs: priceOs, feeCeilingOs,
  agreementAnchor: 'approved', payment: 'approved', ...writes,
});
const issueSlot = (doc, slot) => { Object.assign(doc, markIssued(sections(doc), {purchaseId, slot})); };
const issueEntry = (doc, write) => { doc.entries[purchaseId][write] = 'issued'; doc.active = purchaseId; };

/** A journal that holds one approved paid request and its approved purchase entry under the same ID. */
async function approvedPurchase(t, kind) {
  const h = await journalCase(t), {approval, slot} = paidCase(kind);
  await h.update(bind(approval));
  await h.update(insert(paidCase(kind)));
  await h.journal.update(doc => { doc.entries[purchaseId] = purchaseEntry(); });
  const save = mutator => h.lock(owner => h.journal.updateUnderOwner(owner, mutator));
  return {h, slot, write: entryWrites[kind], save};
}

test('one save marks the approved payment and its purchase entry as issued under the same SDK purchase ID', async t => {
  for (const kind of paidKinds) {
    const {h, slot, write, save} = await approvedPurchase(t, kind);
    const {writes} = h.fault, {revision} = h.disk();
    await save(doc => { issueSlot(doc, slot); issueEntry(doc, write); });
    assert.equal(h.fault.writes, writes + 1);
    const saved = await h.reopen();
    assert.equal(saved.revision, revision + 1);
    assert.equal(slotOf(saved, slot).writeState, 'issued');
    assert.deepEqual(saved.entries, {[purchaseId]: purchaseEntry({[write]: 'issued'})});
    assert.equal(saved.active, purchaseId);
    await h.raw(doc => { doc.entries[purchaseId][write] = 'done'; }, refusal('purchase_journal_active_holder_invalid'));
  }
});

test('a stop during that save leaves both marks out, and an unclear end of it shows both or none after a reopen', async t => {
  for (const kind of paidKinds) for (const point of ['between the marks', 'write', 'file', 'rename', 'directory']) {
    const {h, slot, write, save} = await approvedPurchase(t, kind);
    const before = h.bytes(), unclear = point === 'directory';
    h.fault.point = point;
    await assert.rejects(save(doc => {
      issueSlot(doc, slot);
      if (point === 'between the marks') throw h.failure;
      issueEntry(doc, write);
    }), unclear ? {...uncertain, cause: h.failure} : h.failure);
    if (!unclear) assert.equal(h.bytes(), before);
    const state = unclear ? 'issued' : 'approved';
    for (const open of [() => h.journal.open(), h.reopen]) {
      const saved = await open();
      assert.equal(slotOf(saved, slot).writeState, state, point);
      assert.deepEqual(saved.entries, {[purchaseId]: purchaseEntry({[write]: state})}, point);
      assert.equal(saved.active, unclear ? purchaseId : null, point);
    }
  }
});

test('renewal between paid preview formats archives the earlier approval before one claim', async t => {
  const issued = refusal('approval_write_issued');
  for (const kind of paidKinds) for (const startWithHeight of [false, true]) {
    const h = await journalCase(t), world = paidWorld(kind);
    const first = world.approve(), next = reload(first), {approval, slot} = first;
    delete (startWithHeight ? next : first).request.content.content.referenceBlock;
    await h.update(bind(approval));
    await h.update(insert(first));
    const previous = slotOf(await h.reopen(), slot);
    assert.equal(paidContentMatches(first.request.content, next.request.content), false);
    await h.update(world.replace(next));
    const saved = await h.reopen();
    assert.deepEqual(slotOf(saved, replacedSlot(slot, 1)), closedSlot(previous));
    assert.deepEqual(slotOf(saved, slot), slotOf(sectionOf(next), slot));
    await h.update(world.claim);
    await h.refuses(() => h.update(world.replace(first)), issued);
    await h.refuses(() => h.update(world.claim), issued);
  }
});
