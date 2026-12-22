import {canonicalize, sha256Hex} from '@kynesyslabs/dacs';
import {isPurchaseOperationId} from '@kynesyslabs/dacs-client';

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

/** Compare checked callbacks apart from the preview height. Return false on malformed input. */
export function paidContentMatches(kept, fresh) {
  function comparable(value, required) {
    const copy = JSON.parse(encode(value, MAX_CREATE_ENTRY_BYTES));
    requireValid(callback(copy));
    if (required || Object.hasOwn(copy.content, 'referenceBlock')) requireValid(uint(copy.content.referenceBlock));
    delete copy.content.referenceBlock;
    return canonicalize(copy);
  }
  try { return comparable(kept, false) === comparable(fresh, true); } catch { return false; }
}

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
    requireValid(hex(intent.originalRequestHash) && (state === 'approved' || (!replaced && state === 'issued')));
    hashes.originalRequestHash = intent.originalRequestHash;
    if (hasState) hashes.writeState = state;
  }
  if (closed) {
    requireValid(canonicalize(intent) === canonicalize(hashes));
    return null;
  }
  requireValid(!replaced && !record.closed && string(intent.request) && object(intent.material));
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
