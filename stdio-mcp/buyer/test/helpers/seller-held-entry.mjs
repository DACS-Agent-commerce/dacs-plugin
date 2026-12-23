// One purchase whose seller holds the session key, on the installed client and its real SQLite store, in a process of its own.
// The seller is a double: the client's HTTPS connector records the method and path of a request and then fails, as when an answer
// is lost. Everything else of the client runs unchanged, unless the caller names a cut.
//
// The one argument is JSON: {step, methods, rev, cut}. `step` is 'begin' (the first seller request), 'identity' (a later request of
// a saved purchase) or 'own-reader' (the client's own approval reader). `methods` lists the methods the approval reader has.
// `rev: 'changed'` makes it answer a revision with one other digit. `cut` is {from, to}: that text, which must be there once, is
// replaced in the client's protocol code. For 'begin', also reports whether the wallet signed before refusal.
import assert from 'node:assert/strict';
import {generateKeyPairSync, sign} from 'node:crypto';
import {registerHooks} from 'node:module';
import {DatabaseSync} from 'node:sqlite';
import {canonicalize, sha256Hex} from '@kynesyslabs/dacs';
import {
  bindTp1Profile, DACS_SELLER_HTTP_LIMITS, signSellerSessionDelegation, TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD,
} from '@kynesyslabs/dacs/wire';

const {step, methods = ['readBeginState', 'read'], rev = 'kept', cut} = JSON.parse(process.argv[2]);
const ACCOUNT = 'buyer', MINUTE = 60_000, HOUR = 60 * MINUTE;
const refuse = name => () => { throw new Error(`this session does not use ${name}`); };
const digest = value => sha256Hex(canonicalize(value));

const requests = globalThis.sellerRequests = [];
const changes = new Map([['seller-https-connector.mjs', {from: 'send(options) {', to: `async send(options) {
  await options.prepareTransmit?.();
  options.beforeTransmit?.();
  globalThis.sellerRequests.push([options.method, options.path]);
  throw new SellerHttpsConnectorError('response-headers', 'network', 'the answer was lost');`}]]);
if (cut) changes.set('protocol-purchases.mjs', cut);
const root = import.meta.resolve('@kynesyslabs/dacs-client');
const targets = new Map([...changes].map(([file, change]) => [new URL(`dacs/${file}`, root).href, change]));
registerHooks({load(url, context, next) {
  const loaded = next(url, context), change = targets.get(url);
  if (!change) return loaded;
  const source = String(loaded.source);
  assert.equal(source.split(change.from).length, 2, `${url} holds the replaced text once`);
  return {...loaded, source: source.replace(change.from, () => change.to)};
}});
globalThis.fetch = refuse('the network');
const client = await import('@kynesyslabs/dacs-client');

function createParty() {
  const {publicKey, privateKey} = generateKeyPairSync('ed25519');
  const key = publicKey.export({format: 'der', type: 'spki'}).subarray(-32).toString('hex');
  return {address: `0x${key}`, claim: `did:demos:agent:${key}`, sign: bytes => sign(null, Buffer.from(bytes), privateKey)};
}
const buyer = createParty(), seller = createParty(), session = createParty();
const local = {endpoint: 'https://rpc.example.invalid/', transportAuthority: 'test', connectionId: 'test'};
const {chainIdentity} = TP1_APPROVED_IDENTITY_RECORD;
const binding = await bindTp1Profile({record: TP1_APPROVED_IDENTITY_RECORD, local, readAuthority: async scope => ({
  local: {...scope.local}, chainIdentity, provenance: 'test', sessionId: scope.sessionId,
  participants: scope.participants.map(claim => ({claim, profile: {...binding.profile}, modules: TESTNET_PROFILE_TP1.tuple})),
})});

const db = new DatabaseSync(':memory:'), store = client.createSqlitePurchaseStore();
db.exec(client.PURCHASE_STATE_SCHEMA);
db.prepare("INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,'test',?,'test')").run(ACCOUNT, ACCOUNT);
const ops = client.createPurchaseOperations({db, store, handoffSecret: 'only for this test '.repeat(2), handoffTtlMs: HOUR});

// The buyer's approval as this test's own host keeps it. `binding` must be the object the client was admitted with.
function readApproval(id) {
  const {terms, expiresAt, state: {protocol: {sessionDelegation: {payload, signature}}}} = ops.get(ACCOUNT, id);
  const signedDelegation = {payload, signature}, signed = digest(signedDelegation);
  const other = (signed[0] === '0' ? '1' : '0') + signed.slice(1);
  return {current: true, purchaseId: id, buyer: buyer.claim, binding, signedDelegation, rev: rev === 'changed' ? other : signed,
    originalDeadline: Date.parse(terms.approvalExpiresAt), currentDeadline: Date.parse(expiresAt),
    approvedAt: null, approvedAmountOs: null, terminal: false, withdrawn: false};
}
const reader = {readBeginState: () => ({current: true}), read: readApproval};
const approval = Object.fromEntries(methods.map(name => [name, reader[name]]));
const endpoint = 'https://seller.example.com', sellerTransport = client.createSourceDemoSellerTransport({
  authority: 'TEST-seller-held', delegatedCommandsFor: () => ({endpoint, approval}),
  sessionPolicyFor: () => ({expiresAt: Date.now() + HOUR}), endpointProofFor: refuse('an endpoint proof'),
  effectBoundary: {signerFor: refuse('a session signer')},
});
const protocol = client.createProtocolPurchases({
  admission: {binding, currentLocal: () => local}, db, ops, store, coordinates: client.createCoordinateStore({db}),
  feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS, chain: {getTransactionFees: refuse('a network fee')}, dacsProtocol: {sellerTransport},
});

function savePurchase() {
  const expiresAt = new Date(Date.now() + 2 * HOUR).toISOString(), jobId = '1'.repeat(26);
  const terms = {approvalExpiresAt: expiresAt, buyer: {accountId: ACCOUNT, wallet: buyer.address},
    seller: {claim: seller.claim, payee: seller.address}, listing: {listingId: 'seller-held', version: 1, contentHash: 'd'.repeat(64)},
    price: {amount: '1', currency: 'DEM', amountOs: '1000000000'}, rail: 'demos-native:DEM',
    protocol: {jobId, profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1', sellerAgent: endpoint, wireProfile: binding.profile,
      sellerTransport: sellerTransport.declaration}};
  return ops.createIdempotent({accountId: ACCOUNT, kind: 'purchase', idempotencyKey: jobId, request: {jobId}, status: 'agreement_pending',
    terms, termsHash: digest(terms), expiresAt, jobId, state: {protocol: {stage: 'identity'}}}).operation;
}

// The buyer's delegation to the session key the seller holds.
function signDelegation({terms: {listing: listingPin, protocol: {jobId}}}, expiresAt) {
  const notBefore = Date.now() - DACS_SELLER_HTTP_LIMITS.maxClockSkewMs;
  return signSellerSessionDelegation({version: '1', kind: 'seller-session-delegation', buyer: buyer.claim,
    sessionPublicKey: session.address.slice(2), seller: seller.claim, listingPin, jobId, notBefore, expiresAt, profile: binding.profile},
  {claim: buyer.claim, sign: buyer.sign}, binding, local);
}

// The state after the seller's first two answers, which this double never gives: its session claim and its challenge.
async function saveSession(operation) {
  const {sessionBegin} = operation.state.protocol, {payload, signature} = await signDelegation(operation, sessionBegin.scope.expiresAt);
  const sessionDelegation = {payload, signature}, sessionNonce = 'c'.repeat(64);
  const approvalSnapshot = {...sessionBegin.approvalSnapshot, signedRev: digest(sessionDelegation)};
  const identity = client.buildUnsignedIdentityBundle({address: buyer.address, presentedAt: Date.now(), sessionNonce});
  return ops.transition(operation.id, operation.status, operation.status, {event: 'session-saved', state: {protocol: {...operation.state.protocol,
    sessionBegin: {...sessionBegin, claim: session.claim, approvalSnapshot}, sessionDelegation, identity,
    challenge: {sessionNonce, expiresAt: Date.now() + 10 * MINUTE}}}});
}

let signatures = 0;
const signText = text => {
  const signature = buyer.sign(Buffer.from(text, 'utf8')).toString('base64url');
  signatures += 1;
  return signature;
};
const steps = {
  begin: ({operation, message}) => protocol.sessionBeginAccept(operation, signText(message)),
  async identity({operation}) {
    const saved = await saveSession(operation);
    return protocol.sessionIdentityAccept(saved, signText(saved.state.protocol.identity.message));
  },
};

async function readOwn() {
  assert.equal(typeof client.createDelegatedPurchaseApprovalReader, 'function', 'the installed client has its own approval reader');
  const {operation: begun} = await protocol.sessionBeginRequest(savePurchase(), buyer.address), {id} = await saveSession(begun);
  const readerFor = (accountId, purchaseId) => client.createDelegatedPurchaseApprovalReader({db, accountId, purchaseId, binding});
  const own = readerFor(ACCOUNT, id).read(id);
  return {own, expected: readApproval(id), sameBinding: own.binding === binding, otherAccount: readerFor('another', id).read(id),
    otherPurchase: readerFor(ACCOUNT, id).read(`${id.slice(0, -1)}${id.endsWith('0') ? '1' : '0'}`)};
}

async function takeStep() {
  const operation = savePurchase();
  let started;
  try {
    started = await protocol.sessionBeginRequest(operation, buyer.address);
  } catch (error) {
    if (step !== 'begin' || error.code !== 'seller_agent_unavailable') throw error;
    assert.deepEqual(ops.get(ACCOUNT, operation.id), operation, 'no begin message was saved for signing');
    return {code: error.code, requests, signatures};
  }
  const error = await steps[step](started).then(() => assert.fail('the seller double answers nothing'), refusal => refusal);
  return {code: error.code ?? `${error.name}: ${error.message}`, requests, ...(step === 'begin' ? {signatures} : {})};
}

try {
  process.stdout.write(`${JSON.stringify(step === 'own-reader' ? await readOwn() : await takeStep())}\n`);
} finally {
  db.close();
}
