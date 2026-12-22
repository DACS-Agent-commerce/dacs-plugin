import assert from 'node:assert/strict';
import {test} from 'node:test';
import {canonicalize, sha256Hex} from '@kynesyslabs/dacs';
import {
  APPROVAL_KINDS, MAX_APPROVAL_SECTION_BYTES, MAX_CREATE_DATA_BYTES, MAX_CREATE_ENTRY_BYTES,
  MAX_REAPPROVAL_ROUNDS, MAX_SIGN_BYTES, approvalBinding, keptRequest, paidContentMatches,
  readKeptRequest, reapprovalBinding, stageOf, validateApprovalSection,
} from '../../src/approval-records.mjs';
import {createRealDelegation} from './delegation-fixture.mjs';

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

test('kept request rejects forbidden authority fields', () => {
  const names = [
    'privatekey', 'secretkey', 'signingkey', 'seed', 'mnemonic', 'phrase', 'passphrase',
    'rpcauthorization', 'rpcauthenticationheader', 'authorization', 'effectpass', 'lockowner',
    'journalowner', 'lockcapability', 'ownercapability', 'keycapability', 'token', 'apikey', 'password',
  ];
  for (const name of names.flatMap(key => [key, key.toUpperCase()])) {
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
    assert.equal(paidContentMatches(kept, fresh), true);
    assert.equal(paidContentMatches(fresh, kept), false);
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
