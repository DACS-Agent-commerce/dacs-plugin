import {canonicalize, sha256Hex} from '@kynesyslabs/dacs';
import {agreementRequestHash, isPurchaseOperationId} from '@kynesyslabs/dacs-client';

/** The SDK's check of a purchase ID, shared with the journal: returns a boolean and never throws. */
export {isPurchaseOperationId};

/** Maximum UTF-8 bytes per ordinary record entry. */
export const MAX_SIGN_BYTES = 65_536;
/** Maximum bytes per CREATE request, original or preimage. */
export const MAX_CREATE_ENTRY_BYTES = 262_144;
/** Maximum canonical bytes of the CREATE data object. */
export const MAX_CREATE_DATA_BYTES = 131_072;
/** Maximum renewal round for one purchase. */
export const MAX_REAPPROVAL_ROUNDS = 256;
/** Combined byte budget for both approval maps. */
export const MAX_APPROVAL_SECTION_BYTES = 786_432;

function freeze(value) {
  if (value && typeof value === 'object') Object.values(value).forEach(freeze);
  return Object.freeze(value);
}

/** Wallet request kinds in approval order. */
export const APPROVAL_KINDS = freeze({
  1: ['session-begin', 'delegation', 'identity-presentation', 'agreement-signature', 'anchor-create'],
  2: ['approval-proof', 'payment'], R: ['delegation'],
});

const invalid = 'approval_intent_invalid';
const unknown = 'approval_write_unknown';
const badMaterial = 'approval_material_invalid';
const badBinding = 'approval_binding_invalid';
const MAX_DEPTH = 32;
const OS_PER_DEM = 1_000_000_000n;
const forbidden = new Set([
  'privatekey', 'secretkey', 'signingkey', 'seed', 'mnemonic', 'phrase', 'passphrase',
  'rpcauthorization', 'rpcauthenticationheader', 'authorization', 'effectpass', 'lockowner',
  'journalowner', 'lockcapability', 'ownercapability', 'keycapability', 'token', 'apikey', 'password',
]);

function refuse(code) { throw Object.assign(new Error(code), {code}); }
function requireValid(condition) { if (!condition) throw new TypeError(); }
function checked(code, action) {
  try { return action(); } catch { refuse(code); }
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const string = value => typeof value === 'string';
const text = limit => value => string(value) && value.length > 0 && Buffer.byteLength(value) <= limit && !/\p{Cc}/u.test(value);
const hex = value => string(value) && /^[a-f0-9]{64}$/.test(value);
const os = value => string(value) && /^[1-9][0-9]{0,38}$/.test(value);
const uint = value => Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
const positive = value => uint(value) && value > 0;
const shape = fields => value => object(value) && Object.keys(value).length === Object.keys(fields).length &&
  Object.entries(fields).every(([key, test]) => Object.hasOwn(value, key) && test(value[key]));
const matches = (a, b, keys) => keys.every(key => canonicalize(a[key]) === canonicalize(b[key]));
const mapValues = (value, fn) => Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fn(v)]));

// The SDK rejects accessors, cycles, sparse arrays and non-JSON containers.
// Also reject values it would omit, normalize or round.
function scan(value, depth = 1) {
  requireValid(value !== undefined && (!string(value) || value === value.normalize()));
  if (typeof value === 'number') requireValid(Number.isSafeInteger(value) && !Object.is(value, -0));
  if (value && typeof value === 'object') {
    requireValid(depth <= MAX_DEPTH);
    for (const [key, child] of Object.entries(value)) {
      requireValid(key === key.normalize() && !forbidden.has(key.toLowerCase()));
      scan(child, depth + 1);
    }
  }
}

function encode(value, limit = MAX_SIGN_BYTES) {
  const json = canonicalize(value);
  requireValid(Buffer.byteLength(json) <= limit);
  scan(value);
  return json;
}

const pin = shape({listingId: text(128), version: positive, contentHash: hex});
const shared = {operationId: text(128), seller: text(256), listingPin: pin, jobId: text(128), expiresAt: uint};
const purchase = {buyer: text(256), purchaseId: isPurchaseOperationId, address: text(256), ...shared};
const terms = {priceOs: os, payee: text(256)};
const agreement = shape({...terms, rail: text(64), deadlineAt: uint,
  parties: list => Array.isArray(list) && list.length >= 2 && list.length <= 8 && list.every(object)});
const bindingShapes = {
  1: shape({...purchase, agreement}),
  2: shape({...purchase, ...terms, challenge: object, feeCeilingOs: os}),
};
const roundNumber = n => positive(n) && n <= MAX_REAPPROVAL_ROUNDS;
const renewal = shape({...shared, round: roundNumber, sessionPublicKey: hex, messageSha256: hex});

/** Copy and freeze a decoded approval binding or throw approval_binding_invalid. */
export function approvalBinding(input) {
  return checked(badBinding, () => {
    canonicalize(input);
    const {approval, binding} = input;
    requireValid(shape({approval: n => n === 1 || n === 2, binding: object})(input));
    const copy = JSON.parse(encode(binding));
    requireValid(bindingShapes[approval](copy));
    return freeze(copy);
  });
}

/** Build an open renewal with its digest or throw approval_binding_invalid. */
export function reapprovalBinding(input) {
  return checked(badBinding, () => {
    const copy = JSON.parse(encode(input));
    requireValid(renewal(copy));
    const body = {version: 1, ...copy};
    return freeze({...body, bindingHash: sha256Hex(encode(body)), closed: false});
  });
}

/** Return the paid stage or null for a message. Throw approval_write_unknown for other kinds. */
export function stageOf(kind) {
  if (kind === 'anchor-create') return 'anchor';
  if (kind === 'payment') return 'payment';
  if (Object.values(APPROVAL_KINDS).some(kinds => kinds.includes(kind))) return null;
  refuse(unknown);
}

const proofPayload = shape({requestId: text(128), jobId: text(128), buyer: text(256), seller: text(256),
  listingPin: pin, scopeHash: hex, expiresAt: uint});
const materials = {
  'session-begin': {proofPayload},
  delegation: {payload: object, bindingDigests: shape({recordDigest: hex, localDigest: hex, authorityDigest: hex, profile: object})},
  'identity-presentation': {bundleSession: object, challenge: object},
  'agreement-signature': {plan: object},
  'approval-proof': {challengeFields: object},
  'anchor-create': {feeCeilingOs: os, createPreimage: op => object(op) && object(op.data)},
  payment: {feeCeilingOs: os, transactionSummary: shape({from: text(256), to: text(256), amountOs: os,
    network: text(256), networkBinding: object})},
};

function parseSlot(slot) {
  const match = string(slot) && /^(1|2|R[1-9][0-9]{0,2}):([a-z-]+)(#[1-9][0-9]{0,3})?$/.exec(slot);
  if (!match) return null;
  const [, owner, kind, suffix] = match;
  const approval = owner[0];
  const round = approval === 'R' ? Number(owner.slice(1)) : null;
  if (!APPROVAL_KINDS[approval].includes(kind) || (round && !roundNumber(round))) return null;
  const paid = stageOf(kind) !== null;
  if (suffix && !paid) return null;
  return {approval, round, kind, paid, replaced: !!suffix};
}

const callback = shape({method: m => m === 'sendTransaction', address: text(256),
  purpose: text(MAX_CREATE_ENTRY_BYTES), content: object});
const normalizedAddress = value => value.toLowerCase().replace(/^0x/, '');
const sameAddress = (a, b) => string(a) && string(b) && normalizedAddress(a) === normalizedAddress(b);
const amountOs = value => positive(value) ? String(BigInt(value) * OS_PER_DEM) : value;
const unsigned = shape({content: object, signature: s => s === null, hash: h => h === '',
  status: s => s === '', blockNumber: b => b === null});
const envelope = {kind: k => k === 'devnet-agreement-storage-create', network: text(256), owner: text(256),
  artifactKind: k => k === 'Agreement', jobId: text(128), logicalAddress: text(256), contentHash: hex, envelopeHash: hex};
const create = shape({...envelope, profile: p => p === 'devnet-agreement', transaction: unsigned});
const pair = list => Array.isArray(list) && list.length === 2;

function checkPaid(kind, preview, material, original) {
  requireValid(shape({method: m => m === 'sendTransaction', params: p => Array.isArray(p) && p.length === 1})(original));
  const native = kind === 'payment';
  const [input] = original.params;
  requireValid(native ? unsigned(input) : create(input));
  const tx = (native ? input : input.transaction).content;
  const details = preview.content;
  requireValid(details.feeCeilingOs === material.feeCeilingOs &&
    (!Object.hasOwn(details, 'referenceBlock') || uint(details.referenceBlock)));
  requireValid(positive(tx.timestamp) && positive(tx.nonce) && sameAddress(tx.from, preview.address) &&
    tx.nonce === details.nonce && tx.nonce === details.observedNonce);
  requireValid(pair(tx.data) && tx.data[0] === tx.type);
  const op = tx.data[1];
  if (native) {
    const summary = material.transactionSummary;
    // The wallet's payment preview shows no timestamp today; one that does must show the transaction's own.
    requireValid(!Object.hasOwn(details, 'timestamp') || tx.timestamp === details.timestamp);
    requireValid(tx.type === 'native' && shape({nativeOperation: v => v === 'send', args: pair})(op));
    requireValid([tx.from, details.from].every(from => sameAddress(from, summary.from)) &&
      [tx.to, op.args[0], details.to].every(to => sameAddress(to, summary.to)) &&
      [tx.amount, op.args[1]].every(amount => amountOs(amount) === summary.amountOs) &&
      matches(summary, details, ['amountOs', 'network', 'networkBinding']));
  } else {
    encode(material.createPreimage.data, MAX_CREATE_DATA_BYTES);
    requireValid(tx.type === 'storageProgram' && op.operation === 'CREATE_STORAGE_PROGRAM' &&
      canonicalize(op) === canonicalize(material.createPreimage) && tx.timestamp === details.timestamp &&
      matches(input, details, Object.keys(envelope)));
  }
}

/** Compare complete callbacks. Only two numbered previews may differ in height. */
export function paidContentMatches(kept, fresh) {
  function comparable(value) {
    const copy = JSON.parse(encode(value, MAX_CREATE_ENTRY_BYTES));
    requireValid(callback(copy));
    if (Object.hasOwn(copy.content, 'referenceBlock')) {
      requireValid(uint(copy.content.referenceBlock));
      copy.content.referenceBlock = 0;
    }
    return canonicalize(copy);
  }
  try { return comparable(kept) === comparable(fresh); } catch { return false; }
}

/** Only a pair of previews with heights can establish that the node is behind. */
export const previewBehind = (before, after) => Object.hasOwn(before, 'referenceBlock') && Object.hasOwn(after, 'referenceBlock') &&
  uint(before.referenceBlock) && uint(after.referenceBlock) && after.referenceBlock < before.referenceBlock;

const sign = shape({method: m => m === 'sign', address: text(256), message: string});
const prepared = shape({method: m => m === 'preparedWrite', operationId: text(128), content: callback});

/** Encode and hash a request. Refuse unknown writes or invalid material, including incomplete paid pairs. */
export function keptRequest(input) {
  const descriptor = checked(badMaterial, () => {
    canonicalize(input);
    return parseSlot(input.slot);
  });
  if (!descriptor || descriptor.replaced) refuse(unknown);
  const {kind, paid} = descriptor;
  const {slot, request, material, originalRequest} = input;
  if (request?.method !== undefined && request.method !== (paid ? 'preparedWrite' : 'sign')) refuse(unknown);
  return checked(badMaterial, () => {
    requireValid(shape({slot: string, request: paid ? prepared : sign, material: shape(materials[kind]),
      ...paid ? {originalRequest: object} : {}})(input));
    const limit = kind === 'anchor-create' ? MAX_CREATE_ENTRY_BYTES : MAX_SIGN_BYTES;
    const json = encode(request, limit);
    const texts = Object.fromEntries(Object.entries(material).map(([key, value]) =>
      [key, encode(value, key === 'createPreimage' ? MAX_CREATE_ENTRY_BYTES : MAX_SIGN_BYTES)]));
    const kept = {slot, request: json, requestHash: sha256Hex(json), material: texts, materialHashes: mapValues(texts, sha256Hex)};
    if (paid) {
      kept.originalRequest = encode(originalRequest, limit);
      kept.originalRequestHash = sha256Hex(kept.originalRequest);
      checkPaid(kind, request.content, material, originalRequest);
    }
    return freeze(kept);
  });
}

function readBinding(id, approval, record) {
  const {version, bindingHash, closed, closedRevision, ...body} = record;
  requireValid(version === 1 && typeof closed === 'boolean' &&
    (closed ? positive(closedRevision) : !Object.hasOwn(record, 'closedRevision')));
  if (approval === 'R') {
    const renewalRecord = reapprovalBinding(body);
    requireValid(renewalRecord.bindingHash === bindingHash);
    return renewalRecord;
  }
  requireValid(shape({binding: string})(body));
  const binding = approvalBinding({approval: Number(approval), binding: JSON.parse(body.binding)});
  requireValid(binding.purchaseId === id && canonicalize(binding) === body.binding && sha256Hex(body.binding) === bindingHash);
  return binding;
}

function readBindings(id, records) {
  requireValid(isPurchaseOperationId(id) && object(records));
  const bindings = {};
  for (const [approval, record] of Object.entries(records)) {
    requireValid(Object.hasOwn(APPROVAL_KINDS, approval) && object(record));
    bindings[approval] = readBinding(id, approval, record);
  }
  if (bindings.R) requireValid(matches(bindings.R, bindings[1], ['operationId', 'listingPin', 'seller', 'jobId']));
  return bindings;
}

function checkOwner({kind, paid, round}, {request, material}, binding, current) {
  if (paid) {
    requireValid(request.operationId === binding.operationId && sameAddress(request.content.address, binding.address));
    const details = request.content.content;
    if (kind === 'payment') {
      requireValid(sameAddress(details.to, binding.payee) && details.amountOs === binding.priceOs &&
        details.feeCeilingOs === binding.feeCeilingOs);
    } else requireValid(details.jobId === binding.jobId);
  } else {
    requireValid(request.address === binding.address);
    if (round) {
      requireValid(sha256Hex(request.message) === current.messageSha256 &&
        matches(material.payload, current, ['sessionPublicKey', 'listingPin', 'seller', 'jobId']));
    }
    if (kind === 'session-begin') requireValid(matches(material.proofPayload, binding, ['buyer', 'seller', 'listingPin', 'jobId']));
  }
}

/**
 * What only an order record can be between `approved` and its end. `claimed`: its first request has not started, because `issued` is always saved
 * before that. `unsent`: it never will. A claim that was saved as `issued` at once says neither.
 */
const CLAIM_STATES = ['claimed', 'unsent'], WRITE_STEPS = {approved: ['issued', 'claimed'], claimed: ['issued', 'unsent']};
/**
 * What the process that ended an order record as `unsent` saves with the close when the key was never called for it. Only the shape is
 * checked here. Whether it fits the purchase, the claim, the wallet, the network and the order's bytes is for the reconciliation to say.
 */
const proofFields = {purchaseId: string, bindingHash: hex, requestHash: hex, originalRequestHash: hex, storageAddress: string,
  wallet: string, walletJournalId: string, network: string, chainIdentity: string};
const unclaimedFields = {...proofFields, neverClaimed: value => value === true, clientRequestHash: hex};
const unsignedProof = shape(proofFields), olderProof = shape(unclaimedFields), neverClaimedProof = shape({...unclaimedFields, nonce: positive});

function readSlot(slot, intent, records, bindings) {
  const descriptor = parseSlot(slot);
  requireValid(descriptor && object(intent));
  const {approval, round, kind, paid, replaced} = descriptor;
  const record = records[approval];
  const {version, closed, bindingHash, requestHash, materialHashes} = intent;
  requireValid(record && version === 1 && typeof closed === 'boolean' && hex(bindingHash) && hex(requestHash));
  if (round && round < record.round) requireValid(closed);
  else requireValid((!round || round === record.round) && bindingHash === record.bindingHash);
  const hashes = {version, closed, bindingHash, requestHash, materialHashes};
  requireValid(shape(mapValues(materials[kind], () => hex))(materialHashes));
  const hasState = Object.hasOwn(intent, 'writeState');
  // A missing open state cannot prove that the wallet was never called.
  const state = hasState ? intent.writeState : 'issued';
  if (paid) {
    requireValid(!closed || hasState);
    requireValid(hex(intent.originalRequestHash) && (state === 'approved' || (!replaced && (state === 'issued' || (kind === 'anchor-create' && CLAIM_STATES.includes(state))))));
    hashes.originalRequestHash = intent.originalRequestHash;
    if (hasState) hashes.writeState = state;
  }
  if (closed) {
    // Older closes lack the client's digest. They can still be read, but cannot prove an unsigned CREATE.
    if (Object.hasOwn(intent, 'clientRequestHash')) {
      requireValid(kind === 'anchor-create' && state === 'unsent' && hex(intent.clientRequestHash));
      hashes.clientRequestHash = intent.clientRequestHash;
    }
    if (Object.hasOwn(intent, 'unsigned')) {
      requireValid(kind === 'anchor-create' && state === 'unsent' && (unsignedProof(intent.unsigned) || olderProof(intent.unsigned) || neverClaimedProof(intent.unsigned)));
      hashes.unsigned = intent.unsigned;
    }
    requireValid(canonicalize(intent) === canonicalize(hashes));
    return null;
  }
  requireValid(!replaced && !record.closed && string(intent.request) && object(intent.material));
  if (slot === '1:anchor-create' && CLAIM_STATES.includes(state) && hex(intent.settledRefusal)) hashes.settledRefusal = intent.settledRefusal;
  const decoded = {slot, request: JSON.parse(intent.request), material: mapValues(intent.material, JSON.parse)};
  if (paid) decoded.originalRequest = JSON.parse(intent.originalRequest);
  const {slot: encodedSlot, ...encoded} = keptRequest(decoded);
  // Re-encoding checks canonical spelling, all digests and the exact open record shape together.
  requireValid(encodedSlot === slot && canonicalize(intent) === canonicalize({...hashes, ...encoded}));
  checkOwner(descriptor, decoded, bindings[round ? 1 : approval], bindings.R);
  return {...decoded, bindingHash, requestHash, materialHashes: encoded.materialHashes,
    ...paid ? {originalRequestHash: intent.originalRequestHash, writeState: state} : {}};
}

function inspectSection(section, selector) {
  return checked(invalid, () => {
    encode(section, MAX_APPROVAL_SECTION_BYTES);
    requireValid(object(section) && Object.keys(section).every(key => ['approvals', 'useIntents'].includes(key)));
    const {approvals = {}, useIntents = {}} = section;
    requireValid(object(approvals) && object(useIntents));
    requireValid(Object.values(useIntents).filter(slots => slots['1:anchor-create']?.settledRefusal).length <= 1);
    if (Object.keys(section).length < 2) encode({approvals, useIntents}, MAX_APPROVAL_SECTION_BYTES);
    const purchases = new Set([...Object.keys(approvals), ...Object.keys(useIntents)]);
    let result;
    for (const id of purchases) {
      const records = Object.hasOwn(approvals, id) ? approvals[id] : {};
      const bindings = readBindings(id, records);
      const slots = Object.hasOwn(useIntents, id) ? useIntents[id] : {};
      requireValid(object(slots));
      let requestedSlot;
      if (selector?.purchaseId === id && [1, 2, 'R'].includes(selector.approval) &&
          APPROVAL_KINDS[selector.approval].includes(selector.kind)) {
        const owner = selector.approval === 'R' ? `R${bindings.R?.round}` : selector.approval;
        requestedSlot = `${owner}:${selector.kind}`;
      }
      for (const [slot, intent] of Object.entries(slots)) {
        const decoded = readSlot(slot, intent, records, bindings);
        if (slot === requestedSlot) result = decoded;
      }
    }
    return result;
  });
}

/** Check both stored maps, throwing approval_intent_invalid for any inconsistent record. */
export function validateApprovalSection(section) {
  inspectSection(section);
}

/** Return a fresh frozen open request. Distinguish invalid, missing and closed intents. */
export function readKeptRequest(section, selector) {
  if (!isPurchaseOperationId(selector?.purchaseId)) refuse(invalid);
  const result = inspectSection(section, selector);
  if (result === undefined) refuse('approval_intent_missing');
  if (result === null) refuse('approval_slot_closed');
  return freeze(result);
}

const spent = 'approval_write_spent';
const slotClosed = 'approval_slot_closed';
const same = (left, right) => canonicalize(left) === canonicalize(right);

/** The saved approvals and slots of one purchase in a section, each empty when nothing is saved. */
export function purchaseRecords(section, id) {
  if (!isPurchaseOperationId(id)) refuse(badBinding);
  return {records: section.approvals?.[id] ?? {}, slots: section.useIntents?.[id] ?? {}};
}

function commitSection({approvals = {}, useIntents = {}}, id, records, slots) {
  const next = {approvals: {...approvals, [id]: records}, useIntents: {...useIntents}};
  if (slots) next.useIntents[id] = slots;
  try { validateApprovalSection(next); } catch (error) {
    if (jsonBytes(next) > MAX_APPROVAL_SECTION_BYTES) error.sectionFull = true;
    throw error;
  }
  return freeze(structuredClone(next));
}

/** Add a binding once. Return the same section on a repeat and refuse changes or closed bindings. */
export function addBinding(section, {purchaseId, approval, binding}) {
  if (approval !== 1 && approval !== 2) refuse(unknown);
  const {records} = purchaseRecords(section, purchaseId);
  const json = canonicalize(approvalBinding({approval, binding}));
  if (binding.purchaseId !== purchaseId) refuse(badBinding);
  const current = records[approval];
  if (current?.closed) refuse('approval_binding_closed');
  if (current) {
    if (current.binding !== json) refuse('approval_binding_changed');
    return section;
  }
  const record = {version: 1, closed: false, binding: json, bindingHash: sha256Hex(json)};
  return commitSection(section, purchaseId, {...records, [approval]: record});
}

function intentFor(slot, kept, bindingHash, paid) {
  if (!object(kept)) refuse(invalid);
  const {slot: name, ...body} = kept;
  if (name !== slot || Object.keys(body).some(key => ['version', 'closed', 'writeState', 'bindingHash'].includes(key))) refuse(invalid);
  return {version: 1, closed: false, bindingHash, ...body, ...paid ? {writeState: 'approved'} : {}};
}

/** Keep one complete request. Return the input on a repeat and refuse conflicting bytes. */
export function addIntent(section, {purchaseId, slot, kept}) {
  const {records, slots} = purchaseRecords(section, purchaseId);
  const descriptor = parseSlot(slot);
  if (!descriptor || descriptor.replaced) refuse(unknown);
  const {approval, round, paid} = descriptor;
  const binding = records[approval], current = slots[slot];
  if (!binding) refuse('approval_binding_missing');
  if (binding.closed || current?.closed || (round && round < binding.round)) refuse(slotClosed);
  if (round && round !== binding.round) refuse(unknown);
  const intent = intentFor(slot, kept, binding.bindingHash, paid);
  if (current) {
    validateApprovalSection(section);
    checked(invalid, () => readSlot(slot, intent, records, readBindings(purchaseId, records)));
    if (!same(intent, paid ? {...current, writeState: 'approved'} : current)) refuse(spent);
    return section;
  }
  return commitSection(section, purchaseId, records, {...slots, [slot]: intent});
}

function unissued(section, purchaseId, slot) {
  const {records, slots} = purchaseRecords(section, purchaseId);
  const descriptor = parseSlot(slot);
  if (!descriptor?.paid || descriptor.replaced) refuse(unknown);
  const binding = records[descriptor.approval], current = slots[slot];
  if (!binding) refuse('approval_binding_missing');
  if (binding.closed || current?.closed) refuse(slotClosed);
  if (!current) refuse('approval_intent_missing');
  if (current.writeState !== 'approved') refuse('approval_write_issued');
  return {records, slots, current};
}

/** Claim an approved paid request once. An issued or uncertain request cannot be claimed again. */
export function markIssued(section, {purchaseId, slot, writeState = 'issued'}) {
  const {records, slots, current} = unissued(section, purchaseId, slot);
  return commitSection(section, purchaseId, records, {...slots, [slot]: {...current, writeState}});
}
/** End the claim of an order record: `issued` right before its first request, or `unsent`, after which no request of it can start. */
export function endClaim(section, {purchaseId, slot, writeState}) {
  const {records, slots} = purchaseRecords(section, purchaseId), current = slots[slot];
  if (current?.closed !== false || current.writeState !== 'claimed') refuse('approval_write_unclaimed');
  return commitSection(section, purchaseId, records, {...slots, [slot]: {...current, writeState}});
}

function hashesOnly({version, bindingHash, requestHash, materialHashes, originalRequestHash, writeState, originalRequest}) {
  return {version, closed: true, bindingHash, requestHash, materialHashes,
    ...writeState === 'unsent' ? {clientRequestHash: agreementRequestHash(JSON.parse(originalRequest).params[0])} : {},
    ...originalRequestHash ? {originalRequestHash, writeState: writeState ?? 'issued'} : {}};
}

function nextArchive(slots, slot) {
  let n = 1;
  while (slots[slot + '#' + n]) n++;
  return slot + '#' + n;
}

/**
 * What a fresh preview may show differently: the chain height, the network fee and the total built from it. An anchor
 * CREATE may also name another fee limit. The limit of a payment is part of its approval and never changes.
 */
const FRESH_DEBIT = {networkFeeDem: string, totalDem: string, totalOs: os};
const FRESH_DETAILS = {'anchor-create': {feeCeilingOs: os}, payment: {}};
/**
 * A payment also names the connection it was previewed on, which every process opens anew. It is no part of what the buyer approved. Before a
 * preview is saved or claimed, approval-paid-writes.mjs requires it to name the connection of its own process.
 */
const FRESH_CONNECTION = {'anchor-create': {}, payment: {connectionId: text(256)}};

function withoutMembers(value, tests) {
  for (const [name, test] of Object.entries(tests)) {
    requireValid(test(value[name]));
    delete value[name];
  }
}

/** A copy of a wallet preview with only what a fresh one must repeat. The purpose names the total, so that number is left out of it. */
function repeatedPreview(kind, given) {
  requireValid(callback(given));
  const preview = structuredClone(given), details = preview.content;
  preview.purpose = preview.purpose.replace(`Total debit ${details.debit.totalDem} DEM`, 'Total debit');
  withoutMembers(details.debit, FRESH_DEBIT);
  if (Object.hasOwn(details, 'referenceBlock')) withoutMembers(details, {referenceBlock: uint});
  withoutMembers(details, FRESH_DETAILS[kind]);
  withoutMembers(details.networkBinding, FRESH_CONNECTION[kind]);
  return preview;
}
/** Whether a fresh preview of the wallet changes nothing that a refresh refuses. The renewed page uses the same rule. A malformed preview throws. */
export const repeatsPreview = (kind, before, after) => same(repeatedPreview(kind, before), repeatedPreview(kind, after));

/** Everything of a stored write that a fresh one must repeat. */
function repeatedPart(kind, {request, material, originalRequest}) {
  const {content, ...kept} = JSON.parse(request), limits = {...material};
  if (FRESH_DETAILS[kind].feeCeilingOs) delete limits.feeCeilingOs;
  if (kind === 'payment') {
    limits.transactionSummary = JSON.parse(limits.transactionSummary);
    withoutMembers(limits.transactionSummary.networkBinding, FRESH_CONNECTION[kind]);
  }
  return {kept, preview: repeatedPreview(kind, content), limits, originalRequest};
}

const freshPreview = (kind, before, after) => before.writeState === 'approved' && after.writeState === 'approved' &&
  same(repeatedPart(kind, before), repeatedPart(kind, after));

/** Archive an unissued preview and replace it with a fresh one. Refuse changes to the approved transaction. */
export function replaceStaleIntent(section, {purchaseId, slot, kept}) {
  const {records, slots, current} = unissued(section, purchaseId, slot);
  const intent = intentFor(slot, kept, current.bindingHash, true);
  if (checked(invalid, () => same(current, intent))) return section;
  if (!checked(spent, () => freshPreview(parseSlot(slot).kind, current, intent))) refuse(spent);
  if (checked(invalid, () => previewBehind(JSON.parse(current.request).content.content, JSON.parse(intent.request).content.content))) refuse(invalid);
  return commitSection(section, purchaseId, records, {...slots, [nextArchive(slots, slot)]: hashesOnly(current), [slot]: intent});
}

function closeOwned(slots, approval, round) {
  const prefix = (approval === 'R' ? 'R' + round : approval) + ':';
  return Object.fromEntries(Object.entries(slots).map(([name, intent]) =>
    [name, name.startsWith(prefix) && !intent.closed ? hashesOnly(intent) : intent]));
}

/** Advance a renewal and close the previous slot together. Refuse skipped rounds or changed scope. */
export function replaceReapprovalRound(section, {purchaseId, binding}) {
  const {records, slots} = purchaseRecords(section, purchaseId);
  if (!records[1]) refuse('approval_binding_missing');
  if (positive(binding?.round) && binding.round > MAX_REAPPROVAL_ROUNDS) refuse('approval_round_limit');
  const next = reapprovalBinding(binding), round = records.R?.round ?? 0;
  if (next.round !== round + 1 || !matches(next, JSON.parse(records[1].binding), ['operationId', 'listingPin', 'seller', 'jobId']))
    refuse(badBinding);
  return commitSection(section, purchaseId, {...records, R: next}, closeOwned(slots, 'R', round));
}

/** Close a binding and remove its slot bodies once. Refuse missing bindings or invalid first revisions. `unsigned` is the proof kept with an unsent order record. */
export function closeSlots(section, {purchaseId, approval, closedRevision, unsigned}) {
  if (![1, 2, 'R'].includes(approval)) refuse(unknown);
  const {records, slots} = purchaseRecords(section, purchaseId);
  const binding = records[approval];
  if (!binding) refuse('approval_binding_missing');
  if (binding.closed) return section;
  if (!positive(closedRevision)) refuse(badBinding);
  const closed = closeOwned(slots, approval, binding.round);
  if (unsigned) closed['1:anchor-create'] = {...closed['1:anchor-create'], unsigned};
  return commitSection(section, purchaseId, {...records, [approval]: {...binding, closed: true, closedRevision}}, closed);
}

function checkBindings(before, after) {
  for (const key of Object.keys(before)) requireValid(after[key]);
  for (const [key, record] of Object.entries(after)) {
    const old = before[key];
    if (!old || (key === 'R' && record.round !== old.round)) {
      requireValid(!record.closed && (key !== 'R' || record.round === (old?.round ?? 0) + 1));
    } else if (!old.closed && record.closed) {
      requireValid(same(record, {...old, closed: true, closedRevision: record.closedRevision}));
    } else requireValid(same(record, old));
  }
}

function checkSlots(before, after, records) {
  const archives = new Set();
  for (const [name, old] of Object.entries(before)) {
    const next = after[name];
    requireValid(next);
    if (same(old, next)) continue;
    requireValid(!old.closed);
    const {approval, round, kind} = parseSlot(name);
    const binding = records[approval];
    if (binding.closed || (round && round < binding.round)) {
      requireValid(same(next, {...hashesOnly(old), ...next.unsigned && {unsigned: next.unsigned}}));
    } else if (!old.settledRefusal && next.settledRefusal) {
      requireValid(old.writeState === 'claimed' && same(next, {...old, settledRefusal: next.settledRefusal}));
    } else if (WRITE_STEPS[old.writeState]?.includes(next.writeState)) {
      requireValid(same(next, {...old, writeState: next.writeState}));
    } else {
      requireValid(freshPreview(kind, old, next));
      const archive = nextArchive(before, name);
      requireValid(same(after[archive], hashesOnly(old)));
      archives.add(archive);
    }
  }
  for (const [name, intent] of Object.entries(after)) {
    if (before[name] || archives.has(name)) continue;
    requireValid(!intent.closed && (!parseSlot(name).paid || intent.writeState === 'approved'));
  }
}

/** Refuse deletions and any change outside a close, renewal, paid claim or fresh preview. */
export function checkApprovalTransition(prev, next) {
  checked('approval_transition_invalid', () => {
    validateApprovalSection(next);
    for (const key of ['approvals', 'useIntents'])
      for (const id of Object.keys(prev[key] ?? {})) requireValid(next[key]?.[id]);
    for (const [id, records] of Object.entries(next.approvals ?? {})) {
      checkBindings(prev.approvals?.[id] ?? {}, records);
      checkSlots(prev.useIntents?.[id] ?? {}, next.useIntents?.[id] ?? {}, records);
    }
  });
}

/**
 * The longest stored text, in UTF-8 bytes, that a new record may hold, per approval and request kind. Each limit holds the largest value
 * of the format that fills it: the wallet refuses CREATE data over 24 KiB, and the request text holds that data twice, escaped once more.
 * Only new values are refused. A saved record may be longer and stays readable.
 */
export const NEW_TEXT_BYTES = freeze({
  1: {binding: 4096}, 2: {binding: 4096},
  'session-begin': {request: 2048, proofPayload: 1024},
  delegation: {request: 2048, payload: 2048, bindingDigests: 1024},
  'identity-presentation': {request: 1024, bundleSession: 2048, challenge: 2048},
  'agreement-signature': {request: 1024, plan: 26_624},
  'anchor-create': {request: 108_544, originalRequest: 28_672, createPreimage: 27_648, feeCeilingOs: 64},
  'approval-proof': {request: 4096, challengeFields: 3072},
  payment: {request: 5120, originalRequest: 2048, transactionSummary: 2048, feeCeilingOs: 64},
});
/** Refuse a new text that is longer than its format fills, before anything is signed for it. */
export function requireTextSizes(kind, texts) {
  if (Object.entries(texts).some(([name, json]) => Buffer.byteLength(json) > NEW_TEXT_BYTES[kind][name])) refuse('approval_text_too_long');
}

/** How often a purchase may do what has no limit of its own: fresh previews per paid write, and per stage the day moves and settlement records. */
const PREVIEWS = 4, DAY_MOVES = 3, SETTLEMENTS = 4;
/** `active` and the first use of a section, and the digits of the largest revision. */
const SLACK_BYTES = 240, REVISION_DIGITS = 16;
const jsonBytes = value => Buffer.byteLength(JSON.stringify(value));
/** What one more member or list row takes, with its comma. */
const memberBytes = (key, value) => jsonBytes({[key]: value}) - 1, rowBytes = row => jsonBytes(row) + 1;
// A text is JSON inside the journal's JSON, so at worst each of its bytes takes two. A free ID may be all control characters, which take six.
const escaped = limit => '"'.repeat(limit), freeId = '\u0001'.repeat(256);
const last = Number.MAX_SAFE_INTEGER, anyHash = '0'.repeat(64), anyId = 'pur_' + '0'.repeat(16), anyUuid = '0'.repeat(36), code = 'x'.repeat(64);
const anyOs = '9'.repeat(39), parts = {priceOs: anyOs, networkFeeOs: anyOs, storageFeeOs: anyOs};
const stageRow = {stage: 'payment', key: JSON.stringify([anyId, 'payment'])};

function largestIntent(kind) {
  const {request, originalRequest, ...material} = mapValues(NEW_TEXT_BYTES[kind], escaped);
  return {version: 1, closed: false, bindingHash: anyHash, request, requestHash: anyHash, material, materialHashes: mapValues(material, () => anyHash),
    ...originalRequest ? {originalRequest, originalRequestHash: anyHash, writeState: 'approved'} : {}};
}
const LARGEST = freeze({
  binding: mapValues({1: 1, 2: 2}, n => memberBytes(n, {version: 1, closed: false, binding: escaped(NEW_TEXT_BYTES[n].binding), bindingHash: anyHash, closedRevision: last})),
  slot: Object.fromEntries([1, 2].flatMap(n => APPROVAL_KINDS[n].map(kind => [`${n}:${kind}`, memberBytes(`${n}:${kind}`, largestIntent(kind))]))),
  preview: Object.fromEntries([[1, 'anchor-create'], [2, 'payment']].map(([n, kind]) => [`${n}:${kind}`, memberBytes(`${n}:${kind}#${9999}`, hashesOnly(largestIntent(kind)))])),
  renewed: memberBytes('R256:delegation', largestIntent('delegation')),
  renewal: memberBytes('R', {version: 1, operationId: escaped(128), seller: escaped(256),
    listingPin: {listingId: escaped(128), version: last, contentHash: anyHash}, jobId: escaped(128), expiresAt: last, round: 256, sessionPublicKey: anyHash,
    messageSha256: anyHash, bindingHash: anyHash, closed: false, closedRevision: last}),
  closing: 40,
  entry: memberBytes(anyId, {payment: 'approved', agreementAnchor: 'approved', termsHash: anyHash, state: 'executed', reservation: anyId, payee: '0x' + anyHash,
    amountOs: anyOs, feeCeilingOs: anyOs}),
  reservation: rowBytes({...stageRow, purchaseId: anyId, intentId: anyUuid, state: 'closed-refused', parts, code, ledgerRevision: last,
    binding: {operationId: anyId, reservedWriteId: freeId}}),
  outcome: DAY_MOVES * rowBytes({...stageRow, moveId: freeId + ':payment', state: 'open'}) + SETTLEMENTS * rowBytes({...stageRow, purchaseId: anyId,
    intentId: anyUuid, settlementId: freeId, release: false, retained: parts, historySeq: last, expectedRevision: last, state: 'closed-refused', code}),
});

// A close may create an empty slot map. An open settlement can still acquire a fully escaped refusal code.
const refusalGrowth = jsonBytes({state: 'closed-refused', code: freeId}) - jsonBytes({state: 'open'});
export function otherClosings({approvals = {}, useIntents = {}, settlementIntents = []}, id) {
  let section = 0, other = 0;
  for (const [key, records] of Object.entries(approvals)) {
    if (key === id) continue;
    const count = Object.values(records).filter(record => !record.closed).length;
    if (count) section += count * LARGEST.closing + (useIntents[key] ? 0 : memberBytes(key, {}));
  }
  for (const row of settlementIntents) if (row.purchaseId !== id && row.state === 'open') other += refusalGrowth;
  return {section, other};
}

/**
 * The most bytes purchase `id` can still add to a journal: `section` to its approval maps, `other` outside them, and `renewal`, the part of
 * `section` that the record of one more renewal takes. For a purchase the journal does not know, that is the largest whole purchase.
 */
export function largestRest(document, id) {
  const {revision, approvals = {}, useIntents = {}, entries, reservations = [], settlementIntents = []} = document;
  const records = approvals[id] ?? {}, slots = useIntents[id] ?? {}, open = records.R && !records.R.closed;
  // A renewal that is saved may still have to save its one delegation, so that stays counted until the next record replaces it.
  const renewal = records[1]?.closed && !open ? 0 : LARGEST.renewal + LARGEST.closing;
  let section = (renewal && renewal + LARGEST.renewed) + (open ? LARGEST.closing : 0);
  let other = SLACK_BYTES + REVISION_DIGITS - String(revision).length + (entries[id] ? 0 : LARGEST.entry);
  for (const map of [approvals, useIntents]) if (!Object.hasOwn(map, id)) section += memberBytes(id, {});
  for (const n of [1, 2]) {
    if (records[n]?.closed) continue;
    section += records[n] ? LARGEST.closing : LARGEST.binding[n];
    for (const slot of APPROVAL_KINDS[n].map(kind => `${n}:${kind}`)) {
      const saved = slots[slot];
      // A saved text stays as it is, except that a fresh preview may replace an approved paid write.
      if (saved && saved.writeState !== 'approved') continue;
      section += Math.max(0, LARGEST.slot[slot] - (saved ? memberBytes(slot, saved) : 0));
      if (LARGEST.preview[slot]) section += Math.max(0, PREVIEWS - Object.keys(slots).filter(name => name.startsWith(slot + '#')).length) * LARGEST.preview[slot];
    }
  }
  for (const stage of ['anchor', 'payment']) {
    const own = row => row.purchaseId === id && row.stage === stage, held = reservations.find(row => own(row) && ['open', 'linked'].includes(row.state));
    if (!held?.binding) other += Math.max(0, LARGEST.reservation - (held ? rowBytes(held) : 0));
    if (!settlementIntents.some(row => own(row) && row.state === 'done')) other += LARGEST.outcome;
  }
  // Include these closes in the move before a claim too, even if they cost more than a fresh preview.
  const claiming = document.active === null && entries[id]?.payment === 'approved' && slots['2:payment']?.writeState === 'approved';
  if (claiming || (document.active === id && entries[id]?.payment === 'issued')) {
    const closing = otherClosings(document, id);
    section += closing.section;
    other += closing.other;
  }
  return {section, other, renewal};
}

/** The exact text of the archive file: per purchase, its closed records as the journal held them. */
const archiveText = moved => JSON.stringify({version: 1, moved});
const recordOf = ({approvals, useIntents = {}}, id) => ({approvals: approvals[id], useIntents: useIntents[id] ?? {}});
const without = (map = {}, ids) => Object.fromEntries(Object.entries(map).filter(([id]) => !ids.includes(id)));
/** The seal covers only purchases that left the journal, so a move that was cut short does not look like damage. */
const sealOf = moved => Object.keys(moved).length ? sha256Hex(archiveText(moved)) : undefined;

// The journal and archive index plain JSON records by purchase ID. Only own data belongs to a purchase.
const ownRecord = (records, id) => Object.getOwnPropertyDescriptor(records, id)?.value;
const laneLists = ['reservations', 'moves', 'settlementIntents', 'resolutionAudit'];
const stageKey = (id, stage) => JSON.stringify([id, stage]);
const belongs = (name, id, row) => name === 'moves' ? row.key === stageKey(id, row.stage) : row.purchaseId === id;

/** The most bytes of the archive file, on both read and write. The file only grows. */
export const APPROVAL_ARCHIVE_MAX_BYTES = 8_388_608;

/** The exact rows to file, including refused attempts and the operator's proof. A purchase that never started has no entry. */
export function purchaseAccounting(document, id) {
  const entry = ownRecord(document.entries ?? {}, id), account = entry === undefined ? {} : {entry};
  for (const name of laneLists) account[name] = document[name]?.filter(row => belongs(name, id, row)) ?? [];
  return account;
}
/** The purchase of a row. A day move names it only in its key. */
function ownerOf(name, row) {
  if (name !== 'moves') return row.purchaseId;
  try { const [id] = JSON.parse(row.key); return belongs(name, id, row) ? id : undefined; } catch { return undefined; }
}
/** Every purchase that `document` holds an entry or a row of. */
export const accountingIds = document => new Set([...Object.keys(document.entries ?? {}),
  ...laneLists.flatMap(name => (document[name] ?? []).map(row => ownerOf(name, row)))]);

// The old seal may already cover the approvals. Until the journal commits, exclude only the new
// part of that record, and only if every row reads back exactly as it is in the journal.
function partition(moved, document) {
  const both = [], sealed = {...moved}, present = accountingIds(document);
  for (const [id, record] of Object.entries(moved)) {
    if (record?.accounting && present.has(id)) {
      const {accounting, ...rest} = record;
      if (!same(accounting, purchaseAccounting(document, id))) refuse('approval_archive_conflict');
      sealed[id] = rest;
    }
    if (Object.hasOwn(document.approvals ?? {}, id)) {
      if (!same(ownRecord(sealed, id), recordOf(document, id))) refuse('approval_archive_conflict');
      both.push(id);
      delete sealed[id];
    }
  }
  return {sealed, both};
}

/**
 * Read an archive against its journal. `moved` is all it holds, `both` the purchases the journal still holds too, and
 * `sealed` the rest. Throws approval_archive_conflict if two copies differ and approval_archive_invalid without the journal's seal.
 */
export function readApprovalArchive(text = archiveText({}), document) {
  const moved = checked('approval_archive_invalid', () => {
    const {moved: purchases} = JSON.parse(text);
    requireValid(object(purchases) && archiveText(purchases) === text);
    return purchases;
  });
  const {sealed, both} = partition(moved, document);
  if (sealOf(sealed) !== document.approvalArchive ||
      Object.values(sealed).some(record => record?.accounting) !== (document.archivedAccounting === true)) refuse('approval_archive_invalid');
  return {moved, sealed, both};
}

/** The paid stages a purchase may have used, or null while Approval 1 is missing or any approval or slot is open. */
export function closedStages({approvals = {}, useIntents = {}}, id) {
  const bindings = approvals[id] ?? {}, slots = useIntents[id] ?? {};
  if (!bindings[1] || [bindings, slots].flatMap(Object.values).some(record => record.closed !== true)) return null;
  return Object.keys(slots).filter(slot => slots[slot].writeState !== 'approved').map(slot => stageOf(parseSlot(slot).kind)).filter(Boolean);
}

/** Whether purchase `id` claimed a paid write and each one it claimed is saved as never sent. Its amounts stay reserved. */
export function isUnsentOnly({useIntents = {}}, id) {
  const claimed = Object.entries(useIntents[id] ?? {}).filter(([slot, {writeState}]) => writeState !== 'approved' && stageOf(parseSlot(slot).kind));
  return claimed.length > 0 && claimed.every(([, {writeState}]) => writeState === 'unsent');
}

/** The archive text that adds purchases `ids`, those in `whole` with their accounting, and the journal members left. The archive only grows. */
export function movedApprovals(document, {moved}, ids, whole = []) {
  const all = {...moved}, members = {approvals: without(document.approvals, ids), useIntents: without(document.useIntents, ids)};
  for (const id of ids) all[id] ??= recordOf(document, id);
  if (whole.length) {
    for (const id of whole) all[id] = {...ownRecord(all, id), accounting: purchaseAccounting(document, id)};
    members.archivedAccounting = true;
    members.entries = without(document.entries, whole);
    for (const name of laneLists) if (document[name]) members[name] = document[name].filter(row => !whole.includes(ownerOf(name, row)));
  }
  members.approvalArchive = sealOf(partition(all, {...document, ...members}).sealed);
  return {text: archiveText(all), members};
}

/** Allow one deletion: closed purchases whose same copy is in the archive on disk, sealed in the same change. */
export function checkApprovalMove(prev, next, archive, whole = []) {
  const ids = archive.both.filter(id => !Object.hasOwn(next.approvals, id));
  checked('approval_transition_invalid', () => {
    requireValid((ids.length || whole.length) && ids.every(id => closedStages(prev, id)));
    requireValid(whole.every(id => archive.moved[id]?.accounting));
    const {members} = movedApprovals(prev, archive, ids, whole);
    const active = whole.includes(prev.active) ? null : prev.active;
    requireValid(same(whole.length ? {...prev, ...members, active} : members, next));
  });
}

/** What the SDK ends a purchase with, apart from `settled_verified`. A status or stage it adds later does not count as over. */
const OVER = ['payment_failed', 'payment_mismatch', 'expired', 'terms_changed', 'cancelled', 'superseded', 'agreement_rejected'];
const REJECTED = ['agreement-rejected', 'claim-rejected', 'evidence-rejected', 'delivery-rejected', 'bundle-rejected'];

/**
 * Close every approval that is still open of a purchase whose end the caller has proved. A missing one is skipped, and a close that fails
 * stops neither the next one nor the caller. Resolves true only when none stayed open, so that a later read can repeat it.
 */
export async function closeOpenApprovals({guard, journal}, owner, {purchaseId, reason}) {
  let records, isAllClosed = true;
  try { records = journal.approvalView(owner).approvals[purchaseId] ?? {}; } catch { return false; }
  for (const approval of [1, 2, 'R']) {
    if (!records[approval] || records[approval].closed) continue;
    try { await guard.closeBinding(owner, {purchaseId, approval, reason}); } catch { isAllClosed = false; }
  }
  return isAllClosed;
}

/** Whether a saved purchase can never go on. A paid one is over once it is rejected, or completed with the buyer's copy read back. */
export function operationIsOver(operation) {
  if (operation?.status !== 'settled_verified') return OVER.includes(operation?.status);
  const protocol = operation.state?.protocol;
  if (!protocol) return !operation.terms?.protocol;
  return REJECTED.includes(protocol.stage) || (protocol.stage === 'completed' && protocol.bundle?.buyerCopyReadBack === true);
}

/** The client's key call records the finalized transaction, including its reference block. Newer clients also save the content that the hash
 * names, and their own closing record of it. A row that passes only ever says that the key was called. */
export function calledKey(row) {
  if (row?.stage !== 'key-called') return false;
  const {contentJson, closing, ...call} = row;
  if (Object.hasOwn(row, 'contentJson') && (!string(contentJson) || sha256Hex(contentJson) !== row.hash)) return false;
  if (Object.hasOwn(row, 'closing') && (closing === null || typeof closing !== 'object')) return false;
  return Object.keys(call).length === 6 && hex(row.requestHash) && hex(row.hash)
    && string(row.requestId) && row.requestId.length > 0 && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(row.requestId)
    && Number.isSafeInteger(row.nonce) && row.nonce > 0 && Number.isSafeInteger(row.referenceBlock) && row.referenceBlock >= 0;
}

/** The two client key rows that precede or exclude a call. Unknown fields or a partial row prove nothing. */
export function beforeKey(row) {
  if (!hex(row?.requestHash)) return false;
  if (row.stage === 'key-closed') return Object.keys(row).length === 2;
  return row.stage === 'request-taken' && Object.keys(row).length === 4 && Number.isSafeInteger(row.nonce) && row.nonce > 0
    && string(row.requestId) && row.requestId.length > 0;
}
