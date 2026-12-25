// Mandatory output projection for every buyer stdio tool. Keeps only reviewed local codes and
// identifiers raw; every other field and unknown subtree becomes a bounded seller-data envelope.
import { SELLER_DATA_BEGIN, SELLER_DATA_END, SELLER_DATA_LABEL, SELLER_DATA_MAX, sellerData } from './seller-data.mjs';

export { SELLER_DATA_BEGIN, SELLER_DATA_END, SELLER_DATA_LABEL, SELLER_DATA_MAX, sellerData };
// Lowered from 33,554,432 to fit @modelcontextprotocol/sdk's 10 MiB stdio ReadBuffer even at 8 bytes/code-point.
export const MAX_TOOL_RESULT_CODE_POINTS = 1_048_576, MAX_DELIVERY_CODE_POINTS = 65_536, SELLER_OUTPUT_REFUSED = 'seller_output_refused';

const NOTHING = 'Nothing was signed or paid.', REFUSED = 'buyer_operation_refused';
const LISTING_ID_RE = /^(?!\.+$)[A-Za-z0-9._~-]{1,128}$/, CLAIM_RE = /^did:demos:agent:[0-9a-f]{64}$/;
const HASH_RE = /^[0-9a-f]{64}$/, PID_RE = /^pur_[A-Za-z0-9_-]{16}$/, DEC_RE = /^(0|[1-9][0-9]{0,15})$/, NET_RE = /^genesis [0-9a-f]{64}$/;
const DELIVERABLE_LOCATOR_RE = /^dacs4:deliverable:[0-7][0-9A-HJKMNP-TV-Z]{25}$/, ESCAPED_PART = /\\ud[89ab]..\\ud[c-f]..|\\u....|\\.|./gu;
const words = text => new Set(text.split(' ')), nulled = text => Object.fromEntries(text.split(' ').map(c => [c, null]));
const DELIVERY_STATUSES = words('delivery-ready delivered');

/** The one fixed list of refusal codes a buyer may see, with their fixed local texts or null. */
export const OUTWARD_REFUSALS = Object.freeze({
  runtime_unsupported: `This server runs on Node ${process.version}. Purchases need a supported Node version, listed in BUYER.md. This call sent nothing.`,
  rpc_endpoint_mismatch: 'DACS_CHAIN_RPC_URL is missing or is not a plain node origin. Purchases need an HTTPS origin with no path, query or login. This call sent nothing.',
  purchase_https_required: 'Purchases need an HTTPS node. DACS_CHAIN_RPC_URL uses plain HTTP, which is for reading only. This call sent nothing.',
  purchase_limit_invalid: "The daily purchase limit is missing, unreadable or malformed, so no purchase can start. Check DEMOS_DAILY_CAP_DEM and the plugin's and the buyer's spend files. This call sent nothing.",
  purchase_limit_missing: `No daily limit is set on this computer, so no purchase can start. You were not asked to approve anything. ${NOTHING}`,
  purchase_limit_damaged: `The saved daily limit on this computer is damaged or cannot be read, so no purchase can start. You were not asked to approve anything. ${NOTHING}`,
  purchase_budget_cap_exceeded: `Your daily limit does not allow this purchase now. You were not asked to approve anything. ${NOTHING}`,
  keystore_passphrase_unavailable: 'The password of your keystore could not be read. Name a file that only you can read (chmod 600) in DEMOS_KEYSTORE_PASSPHRASE_FILE, or set DEMOS_KEYSTORE_PASSPHRASE, and restart the server. The refused step opened no wallet and sent nothing.',
  keystore_address_unavailable: 'Your keystore could not be found or read, or it shows no public address. Check the path in DEMOS_KEYSTORE, or make a wallet first if you have not set it, and restart the server. The refused step opened no wallet and sent nothing.',
  keystore_hard_linked: 'Your keystore file has more than one name (hard link), or the number of its names cannot be read. Stop both servers, keep the name that has the purchase files beside it, remove the other names, and check DEMOS_KEYSTORE. A set-up that was stopped can leave a second name that ends in .tmp. The refused step signed and sent nothing.',
  journal_locked: 'This wallet is in use, or a server stopped while using it. Try again when that server has finished. If this answer stays, stop both servers, check on the chain whether the last payment went out, then remove the file beside your keystore whose name ends in .purchase-lock. The refused step signed and sent nothing.',
  purchase_payee_not_allowed: "The seller's payment address is not on your allowed list (DEMOS_RECIPIENT_ALLOWLIST). The refused step sent nothing.",
  agreement_mode_required: 'This saved purchase has no Agreement, so it cannot continue. This call sent nothing.',
  purchase_wallet_blocked: 'Another purchase on this wallet has an unresolved payment. The refused step sent nothing.',
  approval_record_full: 'The approval record on this computer is full, so no new purchase can start. Nothing was prepared, approved or paid. Nothing was lost. Finish or cancel your open purchases, then try again. A purchase that ended before its order record was sent makes room once the day of its reservation is over (UTC). If none is open, keep the record file and ask for help. Do not delete it.',
  purchase_charge_cap: `The fees and storage for this purchase would cost more than this buyer's limit. You were not asked to approve anything. ${NOTHING}`,
  approval_expired: `The time to answer ran out. That is not an approval. ${NOTHING}`,
  approval_declined: `You declined. ${NOTHING}`,
  approval_not_given: 'This purchase ended before anything was sent, and nothing was paid.',
  approval_card_invalid: `The text to sign could not be shown in full, so you were not asked. ${NOTHING}`,
  approval_prompt_mismatch: `The text to sign is not the text you were shown. ${NOTHING}`,
  purchase_ledger_outdated: 'The spend ledger of this wallet is missing or older than its purchase journal, so nothing new can be reserved. Keep every file and put the current ledger file back. The buyer guide says how, under "Limits and cost".',
  purchase_held_unmatched: 'This purchase is held, because the records about it on this computer do not match. Nothing more is signed or sent for it, and any amount still reserved for it stays reserved. It cannot be resolved by hand yet. Do not buy it again.',
  ...nulled('buy_input_invalid purchase_id_invalid listing_mismatch listing_not_transactable profile_not_admitted terms_changed self_purchase idempotency_conflict funded_purchase_unavailable testnet_admission_refused writes_stopped directory_origin_required purchase_allowlist_invalid purchase_in_progress purchase_reconciliation_incomplete purchase_budget_reconciliation_required purchase_wallet_locked_reconcile_before_retry purchase_budget_clock_behind_retry_later seller_agent_unavailable seller_not_ready approval_terminal_unavailable approval_expiry_invalid approval_deadline_passed approval_binding_invalid approval_material_invalid purchase_not_found purchase_store_unavailable purchase_store_missing_reconciliation_required purchase_journal_missing_reconciliation_required purchase_journal_unreadable purchase_reservation_invalid seller_delegation_expiring seller_delegation_invalid'),
});

// The texts that claim nothing about the whole call. Every other fixed text needs our own explicit local proof mark.
const STEP_SAFE = words('journal_locked keystore_hard_linked keystore_passphrase_unavailable purchase_held_unmatched purchase_ledger_outdated purchase_payee_not_allowed purchase_wallet_blocked');
// The fixed texts that claim the buyer was not asked to approve anything (or nothing was prepared/approved).
const BEFORE_APPROVAL = words('approval_record_full purchase_limit_missing purchase_limit_damaged purchase_budget_cap_exceeded purchase_charge_cap approval_card_invalid');
const PROOFS = new WeakMap(), PROOF_LEVELS = new Set(['before-approval', 'before-signing']);
const DIR_CODES = words('directory_unavailable directory_response_invalid directory_response_too_large directory_not_found directory_origin_refused directory_listing_ambiguous directory_origin_required directory_list_oversize');
const DIR_CAUSES = words('directory_origin_required directory_origin_invalid directory_origin_mismatch directory_timeout directory_network_failed directory_http_status directory_redirect_refused directory_content_type_invalid directory_encoding_invalid directory_json_invalid directory_response_too_large directory_list_oversize directory_listing_not_found directory_listing_ambiguous directory_response_invalid');
const ORIGIN_PAIRS = new Set(['directory_origin_required directory_origin_required', 'directory_origin_refused directory_origin_invalid', 'directory_origin_refused directory_origin_mismatch']);
const CONTRACT_PROBLEMS = new Set(['revocation_missing', 'revocation_on_active_row', 'transaction_readiness_invalid', ...'sellerPrimaryClaim listingId listingVersion listingContentHash logicalAddress markerAnchor markerContentHash unknown'.split(' ').map(m => `revocation_member_invalid:${m}`)]);
const LISTING_REASONS = new Set([...CONTRACT_PROBLEMS, ...words('directory_row_invalid directory_unavailable listing_not_verified listing_unanchored listing_read_unavailable listing_hash_mismatch listing_coordinates_mismatch funded_purchase_unavailable listing_revoked listing_revocation_indeterminate listing_signature_unverifiable listing_validation_indeterminate listing_schema_invalid listing_outside_validity listing_signature_invalid listing_identity_invalid listing_pipeline_invalid listing_delivery_unsupported listing_rail_rejected listing_signer_uncontrolled listing_validation_failed pricing_not_fixed currency_not_dem price_invalid price_exceeds_limit price_not_canonical rail_not_dem negotiation_not_fixed_price pipeline_not_pay_dem purchase_unsupported_pipeline purchase_unsupported_rail purchase_unsupported_accepted_rails purchase_unsupported_deliverable purchase_unsupported_pricing purchase_unsupported_deadline purchase_unsupported_acceptance_model purchase_unsupported_price')]);
const LISTING_CHECKS = words('directory_summary anchor_read content_hash coordinates schema dacs_version validity_window listing_signature revocation identity_presentation pipeline rails seller_control');
const CHECK_DECISIONS = words('pass fail indeterminate'), LISTING_CAUSES = new Set([...DIR_CAUSES, 'directory_cause_unknown']);
const OUTCOME_CLASSES = words('result progress unknown suspended held readback-only not-started refused'), RETRIES = words('none resume explicit-new');
const NEXTS = words('re-approve resume none'), APPROVALS = words('none open approved'), STOP_REASONS = words('kill plugin_held');
const ENDINGS = words('cancelled_unpaid expired_unpaid order_recorded_never_paid ended_record_unknown');
const STATUS_KEYS = words('agreement_pending agreement_rejected awaiting_approval approved payment_handoff broadcast_reported payment_uncertain settled_verified payment_failed payment_mismatch expired terms_changed superseded cancelled order_recorded_never_paid');
const OUTCOME_CODES = new Set([...ENDINGS, ...STATUS_KEYS, ...words('not_found approval_write_spent unavailable seller_delegation_expired buyer_operation_refused operation_suspended seller_stopped explicit_resume_required seller_unavailable seller_tls_unusable')]);
// The wallet's own codes for a keystore that does not open. A seller can answer the same word, so they count only in an outcome that has
// `transportInvoked` and does not say there that a seller was reached.
const WALLET_CODES = words('keystore_unlock_failed keystore_unreadable keystore_address_mismatch');
const isOwnCode = ({ code, transportInvoked }) => hasOutward(code) || OUTCOME_CODES.has(code) || (WALLET_CODES.has(code) && [false, null].includes(transportInvoked));
const OUTCOME_CAUSES = words('writes_stopped stop_check_failed stop_check_invalid stop_check_timeout seller_stopped explicit_resume_required operation_suspended profile_not_admitted tls network response-auth status-4xx status-5xx client-sign timeout address redirect oversized other purchase_charge_cap paid_approval_stale approval_declined');
const POST_CREATE_STAGES = words('agreement-anchored seller-committed payment-observed payment-evidenced native-payment-evidence-held delivery-ready delivered delivery-rejected completed');
const STAGES = new Set([...words('identity agreement-signing agreement-rejected'), ...POST_CREATE_STAGES]);
const VER_LABELS = new Set(['Saved record only. Not verified.', 'Saved record only. Not verified, because the node address is not HTTPS.']);
const STATUS_HELP = new Set([
  "Open the approval link to review and sign the DACS Agreement with your wallet. Nothing is paid until the seller's finalized commitment is read back and you approve the payment.",
  'The DACS Agreement was refused, could not be bound to these terms, or its commitment did not verify. Nothing was paid. Prepare a new purchase if you still want it.',
  'Open the approval link and approve the exact terms with your wallet. A purchase prepared without the Agreement mode is refused with agreement_required: cancel it and prepare a new one with that mode.',
  'Approved; the portal is preparing the wallet transaction (re-open the link to continue). A purchase prepared without the Agreement mode is refused with agreement_required: cancel it and prepare a new one with that mode.',
  'The exact transfer was handed to your wallet once. Confirm it there; the portal reports the result. It is only read back from now on and never handed out again.',
  'Your wallet reported a transaction. Waiting for the configured Demos RPC node to report it included (call verify_deal).',
  'The payment is unresolved. Retry is blocked; provide the transaction hash from your wallet history to verify_deal.',
  'The configured Demos RPC node reports an included transfer matching the approved payer, payee, amount and reserved nonce slot. One node’s view only: not finality, not a purchase-specific receipt (a native DEM transfer carries no purchase commitment), and it does not trigger service fulfillment.',
  'The chain reports the transfer failed. Prepare a new purchase if you still want it.',
  'A transaction was found but it does not match the approved terms. Nothing was accepted as settlement.',
  'The approval window expired before approval. Prepare a new purchase.',
  'The listing changed or failed re-verification after approval; nothing was sent. Prepare a new purchase.',
  'This wallet nonce slot was consumed by a transaction that settled another of your operations, so this purchase can never be paid. Nothing was charged for it.',
  'Cancelled while the buyer wallet nonce proved the payment slot was not consumed, or (a payment handed to a wallet, with the nonce-slot gate on) once another transaction took the slot. A later confirmed read of the old transfer can still settle it.',
]);
const SEARCH_KEYS = words('evidenceMode discoveryOnly verified listings rejected cursor total');
const ROW_KEYS = words('listingId version contentHash status anchor seller title description category tags rails publicEndpoint artifactProfile contractProblem pricingHint revocationBinding transactionReadiness catalogObservedAt');
const LISTING_KEYS = words('evidenceMode verified reason purchaseReason purchasable purchaseProfileSupported fundedPurchaseAvailable coordinates anchor contentHash listing payee railResolution revocation catalog price checks directoryCause directoryStatus');
const DISPLAY_KEYS = words('title description category tags deliverable seller pricing pipeline acceptedRails terms validity requiredCapabilities');
const BUY_KEYS = words('purchaseId outcome status stage approvals labels next message blockingPurchaseId fundedPurchaseAvailable purchasable delivery');
const STATUS_ROOT = new Set([...BUY_KEYS, 'verified']), FIELD_ORDER = ['listingId', 'version', 'seller', 'new_purchase', null];
const SELLER_KEYS = words('primaryClaim displayName'), READY_KEYS = words('disposition reason'), CHECK_KEYS = words('check decision detail');
const OUTCOME_KEYS = words('class code cause reason retry transportInvoked'), LABEL_KEYS = words('network status verification'), APPR_KEYS = words('1 2');
const DELIVERY_FIELDS = ['delivery.status', 'delivery.fulfilmentId', 'delivery.deliverableRef.anchor.kind', 'delivery.deliverableRef.anchor.locator', 'delivery.deliverableRef.contentHash', 'delivery.deliverableRefOmitted', 'delivery.payloadHash', 'delivery.report'];

export const OUTPUT_FIELDS = Object.freeze({
  dacs_search: Object.freeze(['evidenceMode', 'discoveryOnly', 'verified', 'rejected', 'total', 'cursor', 'listings[].listingId', 'listings[].version', 'listings[].contentHash', 'listings[].status', 'listings[].catalogObservedAt', 'listings[].contractProblem', 'listings[].seller.primaryClaim', 'listings[].transactionReadiness.disposition']),
  dacs_get_listing: Object.freeze(['reason', 'purchaseReason', 'purchasable', 'fundedPurchaseAvailable', 'checks[].check', 'checks[].decision', 'directoryCause', 'directoryStatus', 'listing.*']),
  dacs_buy: Object.freeze(['purchaseId', 'outcome.class', 'outcome.code', 'outcome.cause', 'outcome.reason', 'outcome.retry', 'outcome.transportInvoked', 'status', 'stage', 'approvals.1', 'approvals.2', 'labels.network', 'labels.status', 'labels.verification', 'next', 'message', 'blockingPurchaseId', 'fundedPurchaseAvailable', 'purchasable', ...DELIVERY_FIELDS]),
  dacs_purchase_status: Object.freeze(['purchaseId', 'outcome.class', 'outcome.code', 'outcome.cause', 'outcome.reason', 'outcome.retry', 'outcome.transportInvoked', 'status', 'stage', 'approvals.1', 'approvals.2', 'labels.network', 'labels.status', 'labels.verification', 'next', 'message', 'blockingPurchaseId', 'verified', 'fundedPurchaseAvailable', 'purchasable', ...DELIVERY_FIELDS]),
});

const isPlain = v => v !== null && typeof v === 'object' && !Array.isArray(v), isNonNeg = v => Number.isSafeInteger(v) && v >= 0;
const isHttp = v => Number.isInteger(v) && v >= 100 && v <= 599, isPid = v => typeof v === 'string' && PID_RE.test(v);
const isCursor = v => typeof v === 'string' && DEC_RE.test(v) && Number.isSafeInteger(Number(v));
const keep = (v, ok) => v === undefined || v === null ? v : ok(v) ? v : sellerData(v), hasOutward = c => typeof c === 'string' && Object.hasOwn(OUTWARD_REFUSALS, c);
const refusedOutput = () => ({ content: [{ type: 'text', text: JSON.stringify({ code: SELLER_OUTPUT_REFUSED }) }], structuredContent: { code: SELLER_OUTPUT_REFUSED }, isError: true });
const projectObj = (input, fixed, fn) => {
  if (input === undefined || input === null) return input;
  if (!isPlain(input)) return sellerData(input);
  const out = {}, extra = {};
  let hasExtra = false;
  for (const k of Object.keys(input)) { const v = input[k]; if (v === undefined) continue; if (fixed.has(k)) { const p = fn(k, v, input); if (p !== undefined) out[k] = p; } else { extra[k] = v; hasExtra = true; } }
  if (hasExtra) out.extra = sellerData(extra);
  return out;
};
/** True iff `value` is a closed Directory refusal tuple `{code, causeCode, status?}`. Never throws. */
export function validDirectoryDiagnostic(value) {
  try {
    if (!isPlain(value)) return false;
    const keys = Object.keys(value), { code, causeCode, status } = value;
    if (!DIR_CODES.has(code) || !DIR_CAUSES.has(causeCode)) return false;
    if ((code.startsWith('directory_origin_') || causeCode.startsWith('directory_origin_')) && !ORIGIN_PAIRS.has(`${code} ${causeCode}`)) return false;
    return causeCode === 'directory_http_status' ? keys.length === 3 && Object.hasOwn(value, 'status') && isHttp(status) : keys.length === 2 && !Object.hasOwn(value, 'status');
  } catch { return false; }
}

const projectRow = row => projectObj(row, ROW_KEYS, (rk, rv) =>
  rk === 'listingId' ? keep(rv, x => typeof x === 'string' && LISTING_ID_RE.test(x)) : rk === 'version' ? keep(rv, x => Number.isSafeInteger(x) && x >= 1)
  : rk === 'contentHash' ? keep(rv, x => typeof x === 'string' && HASH_RE.test(x)) : rk === 'status' ? keep(rv, x => x === 'active' || x === 'revoked')
  : rk === 'catalogObservedAt' ? keep(rv, isNonNeg) : rk === 'contractProblem' ? keep(rv, x => CONTRACT_PROBLEMS.has(x))
  : rk === 'seller' ? projectObj(rv, SELLER_KEYS, (sk, sv) => sk === 'primaryClaim' ? keep(sv, x => typeof x === 'string' && CLAIM_RE.test(x)) : sellerData(sv))
  : rk === 'transactionReadiness' ? projectObj(rv, READY_KEYS, (tk, tv) => tk === 'disposition' ? keep(tv, x => x === 'unassessed') : sellerData(tv)) : sellerData(rv));

const projectSearch = value => projectObj(value, SEARCH_KEYS, (k, v) =>
  k === 'evidenceMode' ? keep(v, x => x === 'public-directory-read' || x === 'simulated-fixture') : k === 'discoveryOnly' ? keep(v, x => x === true)
  : k === 'verified' ? keep(v, x => x === false) : k === 'rejected' || k === 'total' ? keep(v, isNonNeg) : k === 'cursor' ? keep(v, isCursor)
  : k === 'listings' ? (Array.isArray(v) ? v.map(projectRow) : sellerData(v)) : sellerData(v));

const projectListingResult = value => projectObj(value, LISTING_KEYS, (k, v, root) =>
  k === 'purchasable' || k === 'fundedPurchaseAvailable' ? keep(v, x => typeof x === 'boolean') : k === 'reason' || k === 'purchaseReason' ? keep(v, x => LISTING_REASONS.has(x))
  : k === 'directoryCause' ? keep(v, x => LISTING_CAUSES.has(x)) : k === 'directoryStatus' ? keep(v, x => root.directoryCause === 'directory_http_status' && isHttp(x))
  : k === 'checks' ? (Array.isArray(v) ? v.map(c => projectObj(c, CHECK_KEYS, (ck, cv) => ck === 'check' ? keep(cv, x => LISTING_CHECKS.has(x)) : ck === 'decision' ? keep(cv, x => CHECK_DECISIONS.has(x)) : sellerData(cv))) : sellerData(v))
  : k === 'listing' ? projectObj(v, DISPLAY_KEYS, (_, lv) => sellerData(lv)) : sellerData(v));

const countCodePoints = text => { let count = 0; for (let i = 0; i < text.length; i++) { count++; if (text.codePointAt(i) > 0xffff) i++; } return count; };
const isEnvelopeObj = v => isPlain(v) && Object.hasOwn(v, 'label') && Object.hasOwn(v, 'text') && Object.hasOwn(v, 'truncated') && v.label === SELLER_DATA_LABEL;
const deliverySize = obj => countCodePoints(JSON.stringify(obj));

// Cut one sellerData envelope so JSON.stringify(envelope) uses at most `limit` code points.
// Preserves escape sequences and surrogate pairs and marks `truncated: true`.
function cutEnvelope(envelope, limit) {
  const head = `${SELLER_DATA_BEGIN}\n`, tail = `\n${SELLER_DATA_END}`;
  const line = envelope.text.slice(head.length, envelope.text.length - tail.length);
  const make = prefix => ({ label: SELLER_DATA_LABEL, text: `${head}${JSON.stringify(prefix)}${tail}`, truncated: true });
  const empty = make('');
  if (countCodePoints(JSON.stringify(empty)) > limit) return null;
  const parts = [...line.matchAll(ESCAPED_PART)].map(m => m[0]);
  const offsets = new Array(parts.length + 1);
  offsets[0] = 0;
  for (let i = 0; i < parts.length; i++) offsets[i + 1] = offsets[i] + parts[i].length;
  let lo = 0, hi = parts.length, best = empty;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = make(line.slice(0, offsets[mid]));
    if (countCodePoints(JSON.stringify(candidate)) <= limit) { best = candidate; lo = mid + 1; } else hi = mid - 1;
  }
  return best;
}

function shrinkDeliveryField(out, key) {
  if (!Object.hasOwn(out, key) || !isEnvelopeObj(out[key])) return;
  const current = deliverySize(out);
  if (current <= MAX_DELIVERY_CODE_POINTS) return;
  const target = countCodePoints(JSON.stringify(out[key])) - (current - MAX_DELIVERY_CODE_POINTS);
  const shrunk = target > 0 ? cutEnvelope(out[key], target) : null;
  if (!shrunk) { delete out[key]; return; }
  out[key] = shrunk;
  const left = deliverySize(out) - MAX_DELIVERY_CODE_POINTS;
  if (left > 0) {
    const fix = cutEnvelope(out[key], countCodePoints(JSON.stringify(out[key])) - left);
    if (fix) out[key] = fix; else delete out[key];
  }
}

function projectDeliveryRef(value) {
  if (value === undefined || value === null) return { ref: value, omitted: false };
  if (!isPlain(value)) {
    const env = sellerData(value);
    return env.truncated ? { ref: undefined, omitted: true } : { ref: env, omitted: false };
  }
  let omitted = false, hasExtra = false;
  const out = {}, extra = {};
  for (const k of Object.keys(value)) {
    const v = value[k];
    if (v === undefined) continue;
    if (k === 'anchor') {
      if (v === null) out.anchor = null;
      else if (!isPlain(v)) {
        const env = sellerData(v);
        if (env.truncated) omitted = true; else out.anchor = env;
      } else {
        const anchorOut = {}, anchorExtra = {};
        let hasAnchorExtra = false;
        for (const ak of Object.keys(v)) {
          const av = v[ak];
          if (av === undefined) continue;
          if (ak === 'kind') anchorOut.kind = keep(av, x => x === 'storage-program');
          else if (ak === 'locator') {
            if (av === null) anchorOut.locator = null;
            else if (typeof av === 'string' && DELIVERABLE_LOCATOR_RE.test(av)) anchorOut.locator = av;
            else {
              const env = sellerData(av);
              if (env.truncated) omitted = true; else anchorOut.locator = env;
            }
          } else { anchorExtra[ak] = av; hasAnchorExtra = true; }
        }
        if (hasAnchorExtra) anchorOut.extra = sellerData(anchorExtra);
        out.anchor = anchorOut;
      }
    } else if (k === 'contentHash') {
      if (v === null) out.contentHash = null;
      else if (typeof v === 'string' && HASH_RE.test(v)) out.contentHash = v;
      else {
        const env = sellerData(v);
        if (env.truncated) omitted = true; else out.contentHash = env;
      }
    } else { extra[k] = v; hasExtra = true; }
  }
  if (hasExtra) out.extra = sellerData(extra);
  return { ref: out, omitted };
}

function projectDelivery(value) {
  if (value === undefined || value === null) return value;
  if (!isPlain(value)) {
    const env = sellerData(value);
    return countCodePoints(JSON.stringify(env)) <= MAX_DELIVERY_CODE_POINTS ? env : cutEnvelope(env, MAX_DELIVERY_CODE_POINTS);
  }
  let hasExtra = false, omitted = false;
  const out = {}, extra = {};
  for (const k of Object.keys(value)) {
    const v = value[k];
    if (v === undefined) continue;
    if (k === 'status') out.status = keep(v, x => DELIVERY_STATUSES.has(x));
    else if (k === 'fulfilmentId') out.fulfilmentId = keep(v, x => typeof x === 'string' && HASH_RE.test(x));
    else if (k === 'payloadHash') out.payloadHash = keep(v, x => typeof x === 'string' && HASH_RE.test(x));
    else if (k === 'deliverableRef') {
      const { ref, omitted: refOmitted } = projectDeliveryRef(v);
      if (ref !== undefined) out.deliverableRef = ref;
      if (refOmitted) omitted = true;
    } else if (k === 'report') out.report = sellerData(v);
    else { extra[k] = v; hasExtra = true; }
  }
  if (hasExtra) out.extra = sellerData(extra);
  if (omitted) out.deliverableRefOmitted = true;

  // Enforce MAX_DELIVERY_CODE_POINTS without cutting the location or a valid hash.
  for (const dropExtra of [
    () => { delete out.extra; },
    () => { if (isPlain(out.deliverableRef)) delete out.deliverableRef.extra; },
    () => { if (isPlain(out.deliverableRef) && isPlain(out.deliverableRef.anchor)) delete out.deliverableRef.anchor.extra; },
  ]) {
    if (deliverySize(out) <= MAX_DELIVERY_CODE_POINTS) break;
    dropExtra();
  }
  for (const key of ['report', 'fulfilmentId', 'status']) {
    if (deliverySize(out) <= MAX_DELIVERY_CODE_POINTS) break;
    shrinkDeliveryField(out, key);
  }
  if (deliverySize(out) > MAX_DELIVERY_CODE_POINTS && Object.hasOwn(out, 'deliverableRef')) {
    if (isPlain(out.deliverableRef) && isPlain(out.deliverableRef.anchor) && Object.hasOwn(out.deliverableRef.anchor, 'locator')) {
      delete out.deliverableRef.anchor.locator;
      out.deliverableRefOmitted = true;
    }
    if (deliverySize(out) > MAX_DELIVERY_CODE_POINTS) {
      delete out.deliverableRef;
      out.deliverableRefOmitted = true;
    }
  }
  if (deliverySize(out) > MAX_DELIVERY_CODE_POINTS) shrinkDeliveryField(out, 'payloadHash');
  return out;
}

function projectView(toolName, value, ownTexts) {
  if (value === undefined || value === null) return value;
  if (!isPlain(value)) return sellerData(value);
  const allowedKeys = toolName === 'dacs_purchase_status' ? STATUS_ROOT : BUY_KEYS, purchaseId = isPid(value.purchaseId) ? value.purchaseId : null;
  const rawOut = isPlain(value.outcome) ? value.outcome : null, outCode = rawOut && isOwnCode(rawOut) ? rawOut.code : null;
  const outCause = rawOut && OUTCOME_CAUSES.has(rawOut.cause) ? rawOut.cause : null, stage = STAGES.has(value.stage) ? value.stage : null;
  const outClass = rawOut && OUTCOME_CLASSES.has(rawOut.class) ? rawOut.class : null, outRetry = rawOut && RETRIES.has(rawOut.retry) ? rawOut.retry : null;
  const status = STATUS_KEYS.has(value.status) ? value.status : null;
  const blockingPurchaseId = outCode === 'purchase_wallet_blocked' && isPid(value.blockingPurchaseId) ? value.blockingPurchaseId : null;
  const ending = ENDINGS.has(outCode) ? outCode : null, isPostCreate = POST_CREATE_STAGES.has(stage) || ending === 'order_recorded_never_paid' || ending === 'ended_record_unknown';
  const own = typeof ownTexts === 'function' ? ownTexts({ code: outCode, purchaseId, blockingPurchaseId, view: { cause: outCause, ending, stage, isPostCreate, status, outcomeClass: outClass, retry: outRetry }, source: value }) : [];
  const out = {};
  for (const k of Object.keys(value)) {
    if (!allowedKeys.has(k) || value[k] === undefined) continue;
    const v = value[k];
    if (k === 'purchaseId') out.purchaseId = keep(v, isPid);
    else if (k === 'status') out.status = keep(v, x => STATUS_KEYS.has(x));
    else if (k === 'stage') out.stage = keep(v, x => STAGES.has(x));
    else if (k === 'next') out.next = keep(v, x => NEXTS.has(x));
    else if (k === 'verified' || k === 'fundedPurchaseAvailable' || k === 'purchasable') out[k] = keep(v, x => typeof x === 'boolean');
    else if (k === 'blockingPurchaseId') { if (blockingPurchaseId) out.blockingPurchaseId = blockingPurchaseId; }
    else if (k === 'approvals') out.approvals = projectObj(v, APPR_KEYS, (_, av) => keep(av, x => APPROVALS.has(x)));
    else if (k === 'outcome') out.outcome = projectObj(v, OUTCOME_KEYS, (ok, ov) => ok === 'class' ? keep(ov, x => OUTCOME_CLASSES.has(x)) : ok === 'code' ? keep(ov, x => x === outCode) : ok === 'cause' ? keep(ov, x => OUTCOME_CAUSES.has(x)) : ok === 'reason' ? keep(ov, x => STOP_REASONS.has(x)) : ok === 'retry' ? keep(ov, x => RETRIES.has(x)) : keep(ov, x => x === true || x === false || x === null));
    else if (k === 'labels') out.labels = projectObj(v, LABEL_KEYS, (lk, lv) => lk === 'network' ? keep(lv, x => x === 'unbound' || (typeof x === 'string' && NET_RE.test(x))) : lk === 'status' ? keep(lv, x => STATUS_HELP.has(x) || own.includes(x)) : keep(lv, x => VER_LABELS.has(x)));
    else if (k === 'delivery') out.delivery = projectDelivery(v);
    else if (k === 'message') {
      const listText = hasOutward(outCode) ? OUTWARD_REFUSALS[outCode] : null;
      const allowedFixed = outCode === 'purchase_wallet_blocked' && blockingPurchaseId ? null : fixedRefusalText(outCode, value);
      out.message = v === null ? null : typeof v === 'string' && listText !== null && v === listText
        ? (allowedFixed !== null ? v : null)
        : typeof v === 'string' && own.includes(v) ? v : sellerData(v);
    }
  }
  return out;
}
function validFields(fields) {
  if (!Array.isArray(fields) || fields.length < 1 || fields.length > 5) return null;
  let prev = -1;
  const clean = [];
  for (const row of fields) {
    const idx = isPlain(row) && Object.keys(row).length === 2 && Object.hasOwn(row, 'field') && Object.hasOwn(row, 'problem') ? FIELD_ORDER.indexOf(row.field) : -1;
    if (idx <= prev || !(row.field === null ? row.problem === 'extra' : row.problem === 'missing' || row.problem === 'wrong')) return null;
    prev = idx; clean.push({ field: row.field, problem: row.problem });
  }
  return clean;
}
// The closed form of a code: short words, so that no key, address or path has it. And every step that an error of the buyer can name.
const CODE_WORDS = /^(?=.{1,64}$)[a-z][a-z0-9]{0,19}(?:_[a-z0-9]{1,20})*$/;
const STEPS = words('spend-ledger older-ledger run-incomplete orphan-settlement unmatched-reservation retry-exhausted payment-readback-unavailable anchor-readback-unavailable purchase-id-invalid');
/** Write the one line about a refusal to stderr: the tool, the error's code and its step, or `step` when it names none. An answer class or a
 * numeric status marks a seller's own answer: its code is the seller's word and is not printed. Never throws. */
export function noteRefusal(toolName, error, step) {
  let word, at = step;
  try {
    const given = Object(error), own = given.step;
    if (STEPS.has(own)) at = own;
    if (!isSellerAnswer(error)) word = given.code;
  } catch { word = undefined; }
  try { process.stderr.write(`dacs-buyer ${toolName}: ${typeof word === 'string' && CODE_WORDS.test(word) ? word : 'unrecognized'}${at ? ` at ${at}` : ''}\n`); } catch { /* the answer stays the same */ }
}
function projectRefusal(value, ownTexts) {
  if (isSellerAnswer(value)) return { code: REFUSED };
  const rawCode = isPlain(value) && Object.hasOwn(value, 'code') ? value.code : undefined;
  if (!hasOutward(rawCode)) return { code: REFUSED };
  const allowedFixed = fixedRefusalText(rawCode, value), msg = Object.hasOwn(value, 'message') ? value.message : undefined;
  if (rawCode === 'purchase_wallet_blocked') {
    const id = Object.hasOwn(value, 'blockingPurchaseId') && isPid(value.blockingPurchaseId) ? value.blockingPurchaseId : null;
    const own = id && typeof ownTexts === 'function' ? ownTexts({ code: rawCode, blockingPurchaseId: id }) : [];
    return id && typeof msg === 'string' && own.includes(msg) ? { code: rawCode, message: msg, blockingPurchaseId: id } : { code: rawCode, message: allowedFixed };
  }
  if (rawCode === 'buy_input_invalid') {
    const fields = Object.hasOwn(value, 'fields') ? validFields(value.fields) : null;
    if (!fields) return { code: rawCode };
    const own = typeof ownTexts === 'function' ? ownTexts({ code: rawCode, fields }) : [];
    return { code: rawCode, ...(typeof msg === 'string' && own.includes(msg) && { message: msg }), fields };
  }
  const own = typeof ownTexts === 'function' ? ownTexts({ code: rawCode }) : [];
  const chosen = typeof msg === 'string' && own.includes(msg) ? msg : allowedFixed !== null && (msg === undefined || msg === allowedFixed) ? allowedFixed : null;
  return chosen !== null ? { code: rawCode, message: chosen } : { code: rawCode };
}
const exceedsCap = text => { if (text.length <= MAX_TOOL_RESULT_CODE_POINTS) return false; for (let i = 0, c = 0; i < text.length; i++) { if (++c > MAX_TOOL_RESULT_CODE_POINTS) return true; if (text.codePointAt(i) > 0xffff) i++; } return false; };
const mcpResult = (structuredContent, isError) => { const text = JSON.stringify(structuredContent); return text === undefined || exceedsCap(text) ? refusedOutput() : { content: [{ type: 'text', text }], structuredContent, isError }; };
/** True when `value` carries a client answer class or a numeric HTTP status (a seller answer, never a local refusal). */
export function isSellerAnswer(value) {
  if (value === null || typeof value !== 'object') return false;
  try {
    return value.answerClass !== undefined || typeof value.status === 'number' || typeof value.details?.status === 'number';
  } catch { return true; }
}

function viewDisallowsWholeCall(value) {
  if (!isPlain(value)) return false;
  if (!Object.hasOwn(value, 'outcome') && !Object.hasOwn(value, 'stage') && !Object.hasOwn(value, 'approvals')) return false;
  const rawOut = isPlain(value.outcome) ? value.outcome : null;
  const outCode = rawOut && typeof rawOut.code === 'string' ? rawOut.code : null;
  const isPostCreate = POST_CREATE_STAGES.has(value.stage) || outCode === 'order_recorded_never_paid' || outCode === 'ended_record_unknown';
  if (isPostCreate) return true;
  if (rawOut && rawOut.transportInvoked !== false) return true;
  if (isPlain(value.approvals) && value.approvals[1] === 'approved') return true;
  return false;
}

/**
 * Mark a local error, refusal object or purchase view with the explicit whole-call proof established where the refusal was raised:
 * `'before-approval'` (before the first approval page and before any signing) or `'before-signing'` (before any signature or send).
 * Seller answers and post-Approval-1 / post-Start views can never be marked. Returns `value`.
 */
export function markRefusalProof(value, proof) {
  // Second guard: fixedRefusalText re-checks viewDisallowsWholeCall when reading.
  if (value !== null && typeof value === 'object' && PROOF_LEVELS.has(proof) && !isSellerAnswer(value) && !viewDisallowsWholeCall(value)) {
    PROOFS.set(value, proof);
  }
  return value;
}

/** Copy an existing local proof mark from `source` onto `target`, never from a seller answer. Returns `target`. */
export function carryRefusalProof(target, source) {
  if (source !== null && typeof source === 'object' && !isSellerAnswer(source)) {
    const proof = PROOFS.get(source);
    if (proof) markRefusalProof(target, proof);
  }
  return target;
}

/**
 * The single rule deciding whether `code`'s fixed outward sentence may leave for `provenance` (a thrown error, refusal object or view).
 * Seller answers never get a fixed sentence; `STEP_SAFE` needs no whole-call proof; whole-call sentences require our explicit local mark.
 */
export function fixedRefusalText(code, provenance) {
  if (!hasOutward(code)) return null;
  const text = OUTWARD_REFUSALS[code];
  if (text === null || isSellerAnswer(provenance)) return null;
  if (STEP_SAFE.has(code)) return text;
  // Second guard: markRefusalProof also checks viewDisallowsWholeCall before storing a proof.
  if (provenance === null || typeof provenance !== 'object' || viewDisallowsWholeCall(provenance)) return null;
  const proof = PROOFS.get(provenance);
  if (BEFORE_APPROVAL.has(code)) return proof === 'before-approval' ? text : null;
  return proof === 'before-approval' || proof === 'before-signing' ? text : null;
}

/** Closed outward error code for a thrown error, enforcing that `purchase_ledger_outdated` requires our own `older-ledger` step. */
function errorOutwardCode(error) {
  if (isSellerAnswer(error)) return undefined;
  let code, step;
  try {
    if (error !== null && typeof error === 'object') {
      if (Object.hasOwn(error, 'code')) code = error.code;
      if (Object.hasOwn(error, 'step')) step = error.step;
    }
  } catch { return undefined; }
  if (code === 'purchase_ledger_outdated') return undefined;
  if (code === 'purchase_budget_reconciliation_required' && step === 'older-ledger') return 'purchase_ledger_outdated';
  return code;
}

/** Project one tool value according to its closed field rules. Throws on getter/toJSON faults. */
export const projectSellerOutput = (toolName, value, options = {}) => toolName === 'dacs_search' ? projectSearch(value) : toolName === 'dacs_get_listing' ? projectListingResult(value) : toolName === 'dacs_buy' || toolName === 'dacs_purchase_status' ? projectView(toolName, value, options.ownTexts) : sellerData(value);
/** Project one tool result once into matching MCP text and structuredContent, enforcing the whole-result cap. */
export function toToolResult(toolName, value, { isError = false, ownTexts } = {}) {
  try {
    if (isError) return toolName === 'dacs_search' && validDirectoryDiagnostic(value) ? mcpResult({ code: value.code, causeCode: value.causeCode, ...(value.causeCode === 'directory_http_status' && { status: value.status }) }, true) : mcpResult(projectRefusal(value, ownTexts), true);
    return mcpResult(projectSellerOutput(toolName, value, { ownTexts }), false);
  } catch { return refusedOutput(); }
}
/** Turn a thrown error into a closed MCP refusal. Reads only own `code`; never emits message, cause or detail. A hidden code, and any with a `step`, is noted. */
export function toToolError(toolName, error, step) {
  if (isSellerAnswer(error)) {
    noteRefusal(toolName, error, step);
    return mcpResult({ code: REFUSED }, true);
  }
  const code = errorOutwardCode(error);
  if (step || !hasOutward(code)) noteRefusal(toolName, error, step);
  if (hasOutward(code)) {
    const message = fixedRefusalText(code, error);
    return mcpResult(message !== null ? { code, message } : { code }, true);
  }
  return mcpResult({ code: REFUSED }, true);
}
