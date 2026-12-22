/** The SDK's canonical job ID, copied so that the wallet loads no SDK purchase code; a test compares the two. */
export const JOB_ID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
/** Freeze a journal tree and return it, including all nested records and arrays. */
export function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) { Object.freeze(value); for (const child of Object.values(value)) deepFreeze(child); }
  return value;
}
const field = kind => ({kind}), literal = is => ({is}), object = (fields, optional = {}) => ({fields, optional});
const tuple = (...tuple) => ({tuple}), none = literal(null), nullable = node => ({oneOf: [none, node]});
const text = field('text'), hash = field('hash'), time = field('revision'), positive = field('positive'), amount = field('amount');
const id = field('reservation'), claim = field('claim'), jobId = field('job'), dem = field('dem'), bytes = field('hex');
const network = literal('demos-testnet'), railId = literal('demos-native:DEM'), currency = literal('DEM'), version = literal('1');
const pin = {listingId: text, version: positive, contentHash: hash}, price = {amount: dem, currency};
const railResolution = nullable(object({disposition: field('resolution'), reason: text}, {authorityBasis: field('basis')}));
const common = {price: object({kind: literal('fixed'), ...price}), payee: text, network, rail: literal('pay-dem'), expiresAt: time};
const verification = field('verification'), separator = literal('dacs-payee-bound-agreement:v1:');
const party = role => object({role: literal(role), bundleHash: hash, primaryClaim: claim,
  vetRecordRef: object({anchor: object({kind: literal('storage-program'), locator: text}), contentHash: hash})});
const draft = object({payeeBoundAgreementVersion: version, jobId, listingRef: object(pin), parties: tuple(party('buyer'), party('seller')),
  derivedFromPattern: literal('fixed-price'), generatedAt: time, terms: object({price: object(price), deadline: time,
    deliverable: object({deliverableType: literal('storage-program'), hash}, {schemaUrl: text}), rail: object({railId, railVersion: literal(1)}),
    payoutBindings: tuple(object({railId, phaseIndex: literal(2), payeeAddress: text}))})});
const signer = role => object({role: literal(role), party: claim});
const plan = object({planVersion: version, draft, agreementHash: hash, separator, signedBytes: field('bytes'),
  requiredSigners: tuple(signer('buyer'), signer('seller')), planHash: hash});
const storage = {logicalAddress: text, contentHash: hash, envelopeHash: hash};
const payload = object({operation: literal('CREATE_STORAGE_PROGRAM'), storageAddress: text, programName: text, encoding: literal('json'),
  acl: object({mode: literal('public')}), salt: literal(''), storageLocation: literal('onchain'),
  metadata: object({...storage, artifactKind: literal('Agreement'), networkBinding: object({network})}),
  data: object({...storage, anchorKind: literal('dacs-stdio-mcp-buyer/agreement-signing-plan-anchor/v1'),
    artifactKind: literal('AgreementSigningPlan'), jobId, agreementHash: hash, planHash: hash, draft})});
const writes = tuple(
  object({kind: literal('delegation'), payloadHash: hash, bytes, payload: object({version, kind: literal('seller-session-delegation'),
    buyer: claim, sessionPublicKey: hash, seller: claim, listingPin: object(pin), jobId, notBefore: time, expiresAt: time})}),
  object({kind: literal('identity-presentation'), messageHash: hash, bytes, bundleHash: hash, bundle: object({bundleVersion: version,
    presentedBy: claim, presentedAt: time, sessionNonce: hash, claims: tuple(object({ref: claim}))})}),
  object({kind: literal('agreement-signature'), agreementHash: hash, separator, bytes, planHash: hash, plan}),
  object({...storage, kind: literal('agreement-anchor'), createPayloadHash: hash, maxFeeOs: amount, storageFeeOs: amount,
    anchorNonce: positive, programName: text, storageAddress: text, payload, sizeBytes: positive}));
const anchor = object({state: literal('simulated'), transactionHash: none}), signature = object({state: literal('simulated'), signature: none});
const intent = object({...common, listing: object({...pin, seller: claim, anchorLocator: text}), buyer: claim, generatedAt: time,
  identityEvidence: literal('synthetic-presenter-nonce'), feeCeiling: dem, railResolution, jobId, verification, writes});
/** Closed shape of a simulated purchase, including the complete plan needed on reopen. */
export const ENGINE_RECORD = deepFreeze(object({purchaseId: id, status: field('status'), request: field('request'),
  coords: {oneOf: [text, object({listingId: text}, {version: positive, seller: text})]},
  terms: object({...pin, ...common, seller: claim, deliverableHash: hash}), feeCeiling: dem, termsHash: hash, startHash: nullable(hash),
  expiresAt: time, createdAt: time, updatedAt: time, evidenceMode: literal('simulated-fixture'), verification, railResolution,
  jobId: nullable(jobId), intent: nullable(intent), anchor: nullable(anchor),
  startReceipt: nullable(object({kind: literal('purchase-start'), purchaseId: id, actualFeeOs: literal('0'), reservedMaximumOs: amount,
    writes: object({delegation: signature, identityPresentation: signature, agreementSignature: signature, agreementAnchor: anchor})})),
  receipt: nullable(object({kind: literal('simulated-receipt'), purchaseId: id, walletCall: positive, network, amount: dem, currency,
    actualSpendOs: literal('0'), transactionHash: none, chainSettlement: literal('not-performed'), delivery: literal('not-verified'), dacsJobId: none}))}));
/** Check an admitted record's purchase references and the two copies of its signing plan hash. */
export function engineRecordAgrees(id, record) {
  const write = record.intent?.writes[2];
  return [record, record.startReceipt, record.receipt].every(row => !row?.purchaseId || row.purchaseId === id)
    && (!write || write.planHash === write.plan.planHash);
}
