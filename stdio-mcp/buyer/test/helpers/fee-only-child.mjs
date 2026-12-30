import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {bindTp1Profile, TP1_APPROVED_IDENTITY_RECORD} from '@kynesyslabs/dacs/wire';
import {
  createCoordinateStore, createPurchaseService, createSqlitePurchaseStore, PURCHASE_STATE_SCHEMA,
} from '@kynesyslabs/dacs-client';

Date.now = () => 1793102400000;
const local = {endpoint: 'https://rpc.example.invalid/', transportAuthority: 'test', connectionId: 'test'};
const binding = await bindTp1Profile({
  record: TP1_APPROVED_IDENTITY_RECORD, local,
  readAuthority: async scope => ({local, chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity,
    provenance: 'test', sessionId: scope.sessionId, participants: []}),
});
const operationId = 'purchase', token = 'example', accountId = 'buyer';
const createdAt = new Date(Date.now()).toISOString(), expiresAt = new Date(Date.now() + 60_000).toISOString();
// Retained signed CREATE charge: 3 DEM storage, 1 gas, 1 network and 1 RPC.
const content = {from: 'buyer', transaction_fee: {network_fee: 1, rpc_fee: 1, additional_fee: 0},
  gcr_edits: [3, 1].map(amount => ({type: 'balance', operation: 'remove', account: 'buyer', amount}))};
const hash = createHash('sha256').update(JSON.stringify(content)).digest('hex');
const agreement = {signedProjection: {hash, content}, anchorReceipt: {transactionRef: {value: hash}}};
const operation = {
  state: {protocol: {agreement}},
  id: operationId, accountId, kind: 'purchase', status: 'approved', expiresAt,
  terms: {buyer: {wallet: 'buyer'}, seller: {claim: 'seller', payee: 'seller'},
    listing: {listingId: 'listing', version: '1'}, price: {amountOs: '19000000000'},
    protocol: {profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1', sellerAgreementProjection: 'public-signed-create',
      nativePayment: 'native-dem-once-after-public-agreement-and-fixture-commitment'}},
};
// An Agreement payment is prepared inside its wallet's lane. No other payment runs here, so the lane only runs the work.
const protocol = {withNativePaymentLane: (_operation, work) => work()};
const db = new DatabaseSync(':memory:');
try {
  db.exec(PURCHASE_STATE_SCHEMA);
  db.exec("INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES ('buyer','test','buyer','test')");
  db.prepare(`INSERT INTO operations (id,account_id,kind,idempotency_key,request_hash,status,terms,terms_hash,
    handoff_token_hash,handoff_expires_at,expires_at,created_at,updated_at)
    VALUES (?,?,'purchase','first','test','approved',?,'test',?,?,?,?,?)`)
    .run(operationId, accountId, JSON.stringify(operation.terms), createHash('sha256').update('dacs-handoff-hash:' + token).digest('hex'), expiresAt, expiresAt, createdAt, createdAt);
  let reads = 0;
  const listingRead = new Error('listing read');
  const service = createPurchaseService({
    admission: {binding, currentLocal: () => local}, db, coordinates: createCoordinateStore({db}),
    ops: {getByHandoff: (id, value) => id === operationId && value === token ? operation : null},
    config: {demAmountEncoding: 'os-string'}, accounts: {}, challenges: {}, protocol, store: createSqlitePurchaseStore(),
    purposes: {APPROVE_PURCHASE: 'purchase-approval'}, feeCeilingOs: '18000000000',
    chain: {network: 'testnet', getTransactionFees: async () => BigInt(process.argv[2]),
      getAddressBalance: async () => 100_000_000_000n},
    verifier: {verify() { reads++; throw listingRead; }},
  });
  try {
    await service.prepareHandoff({operationId, token});
    throw new Error('unexpected handoff');
  } catch (error) {
    if (error !== listingRead && error.name !== 'OperationError') throw error;
    process.stdout.write(JSON.stringify({reads, result: error === listingRead ? 'listing' : error.code}) + '\n');
  }
} finally {
  db.close();
}
