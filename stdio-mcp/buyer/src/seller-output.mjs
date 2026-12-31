// Mandatory output projection for every buyer stdio tool. Keeps only reviewed local codes and
// identifiers raw; every other field and unknown subtree becomes a bounded seller-data envelope.
import { SELLER_DATA_BEGIN, SELLER_DATA_END, SELLER_DATA_LABEL, SELLER_DATA_MAX, sellerData } from './seller-data.mjs';

export { SELLER_DATA_BEGIN, SELLER_DATA_END, SELLER_DATA_LABEL, SELLER_DATA_MAX, sellerData };
// Lowered from 33,554,432 to fit @modelcontextprotocol/sdk's 10 MiB stdio ReadBuffer even at 8 bytes/code-point.
export const MAX_TOOL_RESULT_CODE_POINTS = 1_048_576, SELLER_OUTPUT_REFUSED = 'seller_output_refused';
// Report limit from @kynesyslabs/dacs-client isDevnetPurchasedReport: fixed fields (642) + title (512 * 6)
// + content.text (16,384 * 6) + settlementId margin (4,408).
export const REPORT_DATA_MAX = 106_496;
const MAX_ENVELOPE_CODE_POINTS = 264 + 14 * SELLER_DATA_MAX;
const MAX_REPORT_ENVELOPE_CODE_POINTS = 264 + 2 * (REPORT_DATA_MAX + 2);
// Nine default envelopes (status, fulfilmentId, payloadHash, extra, deliverableRef.{contentHash,extra},
// anchor.{kind,locator,extra}), the report envelope, and outer JSON syntax.
export const MAX_DELIVERY_CODE_POINTS = 9 * MAX_ENVELOPE_CODE_POINTS + MAX_REPORT_ENVELOPE_CODE_POINTS + 256;

const NOTHING = 'Nothing was signed or paid.', REFUSED = 'buyer_operation_refused';
const LISTING_ID_RE = /^(?!\.+$)[A-Za-z0-9._~-]{1,128}$/, CLAIM_RE = /^did:demos:agent:[0-9a-f]{64}$/;
const HASH_RE = /^[0-9a-f]{64}$/, PID_RE = /^pur_[A-Za-z0-9_-]{16}$/, DEC_RE = /^(0|[1-9][0-9]{0,15})$/, NET_RE = /^genesis [0-9a-f]{64}$/;
const DELIVERABLE_LOCATOR_RE = /^dacs4:deliverable:[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const words = text => new Set(text.split(' ')), nulled = text => Object.fromEntries(text.split(' ').map(c => [c, null]));
const DELIVERY_STATUSES = words('delivery-ready delivered'), DELIVERY_KEYS = words('status fulfilmentId deliverableRef payloadHash report');
const DELIVERY_REF_KEYS = words('anchor contentHash'), ANCHOR_KEYS = words('kind locator');

/** The one fixed list of refusal codes a buyer may see, with their fixed local texts or null. */
export const OUTWARD_REFUSALS = Object.freeze({
  runtime_unsupported: `This server runs on Node ${process.version}. Purchases need a supported Node version, listed in BUYER.md. This call sent nothing.`,
  rpc_endpoint_mismatch: 'The node address is missing or is not a plain node origin. Set DACS_CHAIN_RPC_URL in the plugin (setting: Buyer chain RPC origin), or DEMOS_RPC_URL in the separate buyer server, to an HTTPS origin with no path, query or login, and restart the server. This call sent nothing.',
  purchase_https_required: 'Purchases need an HTTPS node. DACS_CHAIN_RPC_URL in the plugin (setting: Buyer chain RPC origin), or DEMOS_RPC_URL in the separate buyer server, uses plain HTTP, which is for reading only. This call sent nothing.',
  purchase_settings_missing: 'A setting that purchases need is missing or wrong. Set DACS_TRUSTED_NODE_PUBLIC_KEY (in the plugin settings: Enrollment node public key) to the public key of your node, which its operator gives you, and DEMOS_MCP_ENABLE_WRITES to 1 (Enable wallet writes). Then restart the server. The refused step opened no wallet and sent nothing.',
  purchase_limit_invalid: "The daily purchase limit is missing, unreadable or malformed, so no purchase can start. Set DEMOS_DAILY_CAP_DEM (in the plugin settings: Daily spend cap) to a whole amount in DEM, for example 100, and restart the server. If it is set, check that DEMOS_STATE_DIR is an absolute path and that the plugin's and the buyer's spend files can be read. This call sent nothing.",
  purchase_limit_missing: `No daily limit is set on this computer, so no purchase can start. In the plugin, demos_onboard_set_limit opens a page where you set it. With the separate buyer server, save your daily amount in the file limits.json in the state folder (DEMOS_STATE_DIR), as the buyer guide shows under "Set the daily limit". A limit approves no payment. You were not asked to approve anything. ${NOTHING}`,
  purchase_limit_damaged: `The saved daily limit on this computer is damaged or cannot be read, so no purchase can start. Move the file limits.json out of the state folder (DEMOS_STATE_DIR) and set the limit again: in the plugin on the page that demos_onboard_set_limit opens, with the separate buyer server as the buyer guide shows under "Set the daily limit". You were not asked to approve anything. ${NOTHING}`,
  purchase_budget_cap_exceeded: `Your daily limit does not allow this purchase now. A purchase first holds its price and up to about 39 DEM more. Try again on the next UTC day, or raise the limit that is too low: DEMOS_DAILY_CAP_DEM, which needs a restart, or the saved amount. In the plugin, demos_onboard_set_limit opens a page for the saved amount. With the separate buyer server, change it in limits.json. Raising a limit approves no payment. You were not asked to approve anything. ${NOTHING}`,
  keystore_passphrase_unavailable: 'The password of your keystore could not be read. Name a file that only you can read (chmod 600) in DEMOS_KEYSTORE_PASSPHRASE_FILE, or set DEMOS_KEYSTORE_PASSPHRASE, and restart the server. The refused step opened no wallet and sent nothing.',
  keystore_address_unavailable: 'Your keystore could not be found or read, or it shows no public address. Check the path in DEMOS_KEYSTORE, or make a wallet first if you have not set it, and restart the server. The refused step opened no wallet and sent nothing.',
  keystore_hard_linked: 'Your keystore file has more than one name (hard link), or the number of its names cannot be read. Stop both servers, keep the name that has the purchase files beside it, remove the other names, and check DEMOS_KEYSTORE. A set-up that was stopped can leave a second name that ends in .tmp. The refused step signed and sent nothing.',
  journal_locked: 'This wallet is in use, or a server stopped while using it. Try again when that server has finished. If this answer stays, stop both servers, check on the chain whether the last payment went out, then remove the file beside your keystore whose name ends in .purchase-lock. The refused step signed and sent nothing.',
  purchase_payee_not_allowed: "The seller's payment address is not on your allowed list (DEMOS_RECIPIENT_ALLOWLIST). The refused step sent nothing.",
  agreement_mode_required: 'This saved purchase has no Agreement, so it cannot continue. This call sent nothing.',
  purchase_wallet_blocked: 'Another purchase on this wallet has an unresolved payment. The refused step sent nothing.',
  purchase_files_older: 'These purchase files are older than the last ones used here or cannot be verified. The payment outcome is unknown. The wallet and amounts stay held. Put back the latest copy of the purchase files and their matching state.',
  purchase_claim_mark_failed: 'The purchase claim could not be saved and checked. This write was not signed or sent.',
  approval_record_full: 'The approval record on this computer is full, so no new purchase can start. Nothing was prepared, approved or paid. Nothing was lost. Finish your open purchases, then try again. A purchase that ended before its order record was sent makes room once the day of its reservation is over (UTC). If none is open, keep the record file and ask for help. Do not delete it.',
  approval_archive_full: 'The file with the finished purchases of this wallet is full, so no new purchase can start. Nothing was prepared, approved or paid. Nothing was lost, and running purchases go on. Keep all purchase files and use another wallet for new purchases. Do not delete the file.',
  purchase_charge_cap: `The fees and storage for this purchase would cost more than this buyer's limit. You were not asked to approve anything. ${NOTHING}`,
  seller_not_admitted: `This seller is not admitted on the test network yet, so no purchase can start. You were not asked to approve anything. ${NOTHING}`,
  seller_check_unavailable: `The seller could not be checked, so no purchase was started. You can try again. You were not asked to approve anything. ${NOTHING}`,
  payment_clock_unavailable: 'The payment clock is unavailable, so no purchase can start. Nothing was prepared, reserved, asked or signed.',
  approval_expired: `The time to answer ran out. That is not an approval. ${NOTHING}`,
  approval_declined: `You declined. ${NOTHING}`,
  approval_not_given: 'This purchase ended before anything was sent, and nothing was paid.',
  approval_card_invalid: `The text to sign could not be shown in full, so you were not asked. ${NOTHING}`,
  approval_prompt_mismatch: `The text to sign is not the text you were shown. ${NOTHING}`,
  purchase_ledger_outdated: 'The spend ledger of this wallet is missing or older than its purchase journal, so nothing new can be reserved. Keep every file and put the current ledger file back. The buyer guide says how, under "Limits and cost".',
  purchase_held_unmatched: 'This purchase is held, because the records about it on this computer do not match. Nothing more is signed or sent for it, and any amount still reserved for it stays reserved. Keep the records and see "Limits and cost" in the buyer guide. Do not buy it again.',
  purchase_store_busy: 'The purchase records are in use. Try again.',
  approval_terminal_unavailable: 'The approval link could not be shown, because this server has no terminal. Start the app that runs it from a terminal window and try again. Without your approval nothing is paid.',
  listing_mismatch: 'The listing could not be confirmed. Try again later, ask the seller, or choose another offer. Nothing was signed or paid.',
  open_paid_order: 'Open orders changed too many times to continue this purchase.',
  open_paid_order_unknown: 'Open orders could not be read. The purchase cannot continue.',
  ...nulled('buy_input_invalid purchase_id_invalid listing_not_transactable profile_not_admitted terms_changed self_purchase idempotency_conflict funded_purchase_unavailable testnet_admission_refused writes_stopped directory_origin_required purchase_allowlist_invalid purchase_in_progress purchase_reconciliation_incomplete purchase_budget_reconciliation_required purchase_wallet_locked_reconcile_before_retry purchase_budget_clock_behind_retry_later seller_agent_unavailable seller_not_ready approval_expiry_invalid approval_deadline_passed approval_binding_invalid approval_material_invalid purchase_not_found purchase_store_unavailable purchase_store_missing_reconciliation_required purchase_journal_missing_reconciliation_required purchase_journal_unreadable purchase_reservation_invalid seller_delegation_expiring seller_delegation_invalid'),
});

// The texts that claim nothing about the whole call. Every other fixed text needs our own explicit local proof mark.
const STEP_SAFE = words('approval_terminal_unavailable journal_locked keystore_address_unavailable keystore_hard_linked keystore_passphrase_unavailable purchase_held_unmatched purchase_ledger_outdated purchase_payee_not_allowed purchase_settings_missing purchase_store_busy purchase_wallet_blocked open_paid_order open_paid_order_unknown');
const CLAIM_REFUSALS = words('purchase_files_older purchase_claim_mark_failed');
// The fixed texts that claim the buyer was not asked to approve anything (or nothing was prepared/approved).
const BEFORE_APPROVAL = words('approval_record_full approval_archive_full payment_clock_unavailable purchase_limit_missing purchase_limit_damaged purchase_budget_cap_exceeded purchase_charge_cap approval_card_invalid seller_not_admitted seller_check_unavailable');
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
const WALLET_CODES = words('invalid_mnemonic keystore_unlock_failed keystore_unreadable keystore_address_mismatch');
// The same frozen outcome accompanies the view when a reservation sentence is appended.
const paymentHolds = new WeakMap();
export const markPaymentHold = (outcome, message, kept) => { paymentHolds.set(outcome, [message, kept]); };
const paymentRetries = new WeakSet();
export const markPaymentRetry = outcome => { paymentRetries.add(outcome); };
export const isPaymentRetry = outcome => paymentRetries.has(outcome);
// Keep the output list independent of the payment driver, which loads only for purchases.
export const WIRE_CHECK_CODES = Object.freeze([...words('peer_signature_invalid '
  + 'discovery_status_invalid discovery_content_type_invalid discovery_json_rejected discovery_invalid discovery_signer_wrong discovery_signature_invalid '
  + 'discovery_endpoint_mismatch discovery_listing_missing discovery_capabilities_unsupported discovery_expired')]);
const PAY_LOCAL_CODES = new Set([...WIRE_CHECK_CODES, ...words('agreement_unverified commitment_unverified '
  + 'approval_binding_missing approval_intent_invalid approval_step_active approval_write_issued approval_write_unclaimed bad_signature paid_approval_height paid_approval_mismatch paid_approval_stale payment_terms_cancelled purchase_authority_refused purchase_composition_invalid purchase_journal_commit_uncertain purchase_journal_conflict purchase_journal_write_refused purchase_lane_owner_required purchase_release_unproven purchase_reservation_day_changed purchase_reservation_unbound rpc_unavailable seller_delegation_expiring_payment_unresolved seller_receipt_reservation_insufficient wallet_fenced wallet_lane_mismatch wallet_unavailable')]);
const isOwnCode = outcome => {
  const { code, transportInvoked } = outcome;
  if (isPaymentRetry(outcome) && ['rpc_unavailable', 'wallet_unavailable', 'purchase_journal_conflict', 'purchase_journal_unreadable',
    'purchase_history_full', 'purchase_reservation_invalid', 'approval_material_invalid'].includes(code)) return true;
  return hasOutward(code) || OUTCOME_CODES.has(code) || ((WALLET_CODES.has(code) || PAY_LOCAL_CODES.has(code)) && [false, null].includes(transportInvoked));
};
const OUTCOME_CAUSES = new Set([
  ...words('writes_stopped stop_check_failed stop_check_invalid stop_check_timeout seller_stopped explicit_resume_required operation_suspended profile_not_admitted tls network response-auth status-4xx status-5xx client-sign timeout address redirect oversized other purchase_charge_cap paid_approval_stale paid_approval_height approval_declined'),
  ...words('approval_binding_invalid approval_binding_missing approval_card_invalid approval_expired approval_intent_invalid approval_material_invalid approval_prompt_mismatch approval_step_active approval_write_issued approval_write_spent approval_write_unclaimed bad_signature buyer_operation_refused funded_purchase_unavailable paid_approval_mismatch payment_terms_cancelled purchase_authority_refused purchase_budget_cap_exceeded purchase_composition_invalid purchase_journal_commit_uncertain purchase_journal_conflict purchase_journal_write_refused purchase_lane_owner_required purchase_payee_not_allowed purchase_reconciliation_incomplete purchase_reservation_day_changed purchase_reservation_invalid purchase_reservation_unbound rpc_unavailable seller_delegation_expired seller_delegation_expiring seller_receipt_reservation_insufficient terms_changed unavailable wallet_fenced wallet_lane_mismatch wallet_unavailable'),
]);
const POST_CREATE_STAGES = words('agreement-anchored seller-committed payment-observed payment-evidenced native-payment-evidence-held delivery-ready delivered delivery-rejected completed');
const STAGES = new Set([...words('identity agreement-signing agreement-rejected'), ...POST_CREATE_STAGES]);
const VER_LABELS = new Set(['Saved record only. Not verified.', 'Saved record only. Not verified, because the node address is not HTTPS.']);
// Translate only the exact client labels whose instructions differ on this server, or that do not say what to do next here.
const LOCAL_HELP = new Map([
  ['Open the approval link and approve the exact terms with your wallet. A purchase prepared without the Agreement mode is refused with agreement_required: cancel it and prepare a new one with that mode.',
    'Open the approval link to review the exact terms before you approve the payment.'],
  ["Open the approval link to review and sign the DACS Agreement with your wallet. Nothing is paid until the seller's finalized commitment is read back and you approve the payment.",
    "Open the approval link to review and sign the DACS Agreement with your wallet. The seller is not paid until the seller's finalized commitment is read back and you approve the payment; recording the order has its own DEM fee."],
  ['The configured Demos RPC node reports an included transfer matching the approved payer, payee, amount and reserved nonce slot. One node’s view only: not finality, not a purchase-specific receipt (a native DEM transfer carries no purchase commitment), and it does not trigger service fulfillment.',
    'One node reports that your payment is on the network. That is not finality and no proof of delivery. Do not pay again. If nothing was delivered yet, call dacs_buy with this purchase ID to check again. If it stays that way, ask the seller and give them this purchase ID.'],
  ['Approved; the portal is preparing the wallet transaction (re-open the link to continue). A purchase prepared without the Agreement mode is refused with agreement_required: cancel it and prepare a new one with that mode.',
    'You approved the payment. Check the saved purchase status before taking any further action.'],
  ['The exact transfer was handed to your wallet once. Confirm it there; the portal reports the result. It is only read back from now on and never handed out again.',
    'The payment was handed to your wallet once. Do not pay again. To check it, call dacs_buy with this purchase ID.'],
  ['Your wallet reported a transaction. Waiting for the configured Demos RPC node to report it included (call verify_deal).',
    'Your wallet reported a transaction. The saved purchase does not yet show whether the node included it. Do not pay again.'],
  ['The payment is unresolved. Retry is blocked; provide the transaction hash from your wallet history to verify_deal.',
    'The payment is unresolved. Keep the transaction details from your wallet history. Do not pay again.'],
]);
// These two name a link, which a restart or its five minutes end. Only a view that proves nothing was handed to the wallet gets the
// instruction to buy again; an overdue agreement_pending purchase with no first approval and nothing issued says to call dacs_buy
// for the same Listing to end it. Every other held or unknown outcome says to look the purchase up with its purchase ID and not to buy again.
const LINK_HELP = new Set([...LOCAL_HELP.keys()].filter(label => label.startsWith('Open the approval link')));
const UNSENT_LINK_STATUSES = words('agreement_pending awaiting_approval');
const LINK_GONE = ' If the link is gone, call dacs_buy with this purchase ID to check it again. A purchase that cannot go on can end 30 minutes after its start. Then buy the Listing again with new_purchase set to true.';
const LINK_OVERDUE_FIRST = ' If the link is gone and its 30 minutes are over, call dacs_buy for the same Listing; that ends it when the records prove nothing was sent. Then buy the Listing again with new_purchase set to true.';
const LINK_CHECK_ONLY = ' If the link is gone, call dacs_buy with this purchase ID to look it up. Do not buy again.';
const isUnsentLink = (outClass, status, rawOut, value) => outClass === 'progress' && rawOut?.transportInvoked === false
  && UNSENT_LINK_STATUSES.has(status) && !viewDisallowsWholeCall(value) && !(isPlain(value?.approvals) && value.approvals[2] === 'approved');
/** `retry` proves nothing here: it is 'none' for every open purchase while the buyer offers no continuing (`CAN_CONTINUE`). */
const isExpiredUnsentFirst = (outClass, status, rawOut, value) => outClass === 'unknown'
  && status === 'agreement_pending'
  && rawOut?.code === 'purchase_in_progress'
  && rawOut?.transportInvoked === false
  && (value?.stage === undefined || value?.stage === null || value?.stage === 'identity')
  && !viewDisallowsWholeCall(value)
  && isPlain(value?.approvals) && value.approvals[1] === 'open' && value.approvals[2] === 'none';
const localHelp = (label, outClass, status, rawOut, value) => !LOCAL_HELP.has(label) ? undefined
  : LOCAL_HELP.get(label) + (!LINK_HELP.has(label) ? ''
    : isUnsentLink(outClass, status, rawOut, value) ? LINK_GONE
    : isExpiredUnsentFirst(outClass, status, rawOut, value) ? LINK_OVERDUE_FIRST
    : outClass === 'held' || outClass === 'unknown' ? LINK_CHECK_ONLY : '');
const STATUS_HELP = new Set([
  'This purchase was cancelled because no payment was sent or because its payment transaction can no longer execute.',
  'The DACS Agreement was refused, could not be bound to these terms, or its commitment did not verify. Nothing was paid. Prepare a new purchase if you still want it.',
  'The chain reports the transfer failed. Prepare a new purchase if you still want it.',
  'A transaction was found but it does not match the approved terms. Nothing was accepted as settlement.',
  'The approval window expired before approval. Prepare a new purchase.',
  'The listing changed or failed re-verification. Prepare a new purchase to see the current terms.',
  'This purchase has ended. See supersededBy in the payment observation for the settled operation. Do not send this payment.',
  'This purchase was cancelled because no payment was sent or because its payment transaction can no longer execute.',
  'Cancelled after a payment handoff. The saved records do not show whether it was paid. The amount stays reserved for that day.',
  'Cancelled after a payment handoff. The saved records cannot be read right now, so it is unknown whether it was paid or whether the amount stays reserved.',
]);
const SEARCH_KEYS = words('evidenceMode discoveryOnly verified listings rejected cursor total');
const ROW_KEYS = words('listingId version contentHash status anchor seller title description category tags rails publicEndpoint artifactProfile contractProblem pricingHint revocationBinding transactionReadiness catalogObservedAt');
const LISTING_KEYS = words('evidenceMode verified reason purchaseReason purchasable purchaseProfileSupported fundedPurchaseAvailable coordinates anchor contentHash listing payee railResolution revocation catalog price checks directoryCause directoryStatus');
const DISPLAY_KEYS = words('title description category tags deliverable seller pricing pipeline acceptedRails terms validity requiredCapabilities');
/** The transaction identifier shown with a paid purchase. */
export const isPaymentHash = value => typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value);
const BUY_KEYS = words('purchaseId transactionHash outcome status stage approvals labels next message blockingPurchaseId fundedPurchaseAvailable purchasable delivery');
const STATUS_ROOT = new Set([...BUY_KEYS, 'verified']), FIELD_ORDER = ['listingId', 'version', 'seller', 'new_purchase', null];
const SELLER_KEYS = words('primaryClaim displayName'), READY_KEYS = words('disposition reason'), CHECK_KEYS = words('check decision detail');
const OUTCOME_KEYS = words('class code cause reason retry transportInvoked'), LABEL_KEYS = words('network status verification'), APPR_KEYS = words('1 2');
const DELIVERY_FIELDS = ['delivery.status', 'delivery.fulfilmentId', 'delivery.deliverableRef.anchor.kind', 'delivery.deliverableRef.anchor.locator', 'delivery.deliverableRef.contentHash', 'delivery.deliverableRefOmitted', 'delivery.payloadHash', 'delivery.report'];

export const OUTPUT_FIELDS = Object.freeze({
  dacs_search: Object.freeze(['evidenceMode', 'discoveryOnly', 'verified', 'rejected', 'total', 'cursor', 'listings[].listingId', 'listings[].version', 'listings[].contentHash', 'listings[].status', 'listings[].catalogObservedAt', 'listings[].contractProblem', 'listings[].seller.primaryClaim', 'listings[].transactionReadiness.disposition']),
  dacs_get_listing: Object.freeze(['reason', 'purchaseReason', 'purchasable', 'fundedPurchaseAvailable', 'checks[].check', 'checks[].decision', 'directoryCause', 'directoryStatus', 'listing.*']),
  dacs_buy: Object.freeze(['purchaseId', 'transactionHash', 'outcome.class', 'outcome.code', 'outcome.cause', 'outcome.reason', 'outcome.retry', 'outcome.transportInvoked', 'status', 'stage', 'approvals.1', 'approvals.2', 'labels.network', 'labels.status', 'labels.verification', 'next', 'message', 'blockingPurchaseId', 'fundedPurchaseAvailable', 'purchasable', ...DELIVERY_FIELDS]),
  dacs_purchase_status: Object.freeze(['purchaseId', 'transactionHash', 'outcome.class', 'outcome.code', 'outcome.cause', 'outcome.reason', 'outcome.retry', 'outcome.transportInvoked', 'status', 'stage', 'approvals.1', 'approvals.2', 'labels.network', 'labels.status', 'labels.verification', 'next', 'message', 'blockingPurchaseId', 'verified', 'fundedPurchaseAvailable', 'purchasable', ...DELIVERY_FIELDS]),
});

const isPlain = v => v !== null && typeof v === 'object' && !Array.isArray(v), isNonNeg = v => Number.isSafeInteger(v) && v >= 0;
const isHttp = v => Number.isInteger(v) && v >= 100 && v <= 599, isPid = v => typeof v === 'string' && PID_RE.test(v);
const isCursor = v => typeof v === 'string' && DEC_RE.test(v) && Number.isSafeInteger(Number(v));
const keep = (v, ok) => v === undefined || v === null ? v : ok(v) ? v : sellerData(v), hasOutward = c => typeof c === 'string' && Object.hasOwn(OUTWARD_REFUSALS, c);
const refusedOutput = () => ({ content: [{ type: 'text', text: JSON.stringify({ code: SELLER_OUTPUT_REFUSED }) }], structuredContent: { code: SELLER_OUTPUT_REFUSED }, isError: true });
const projectObj = (input, fixed, fn) => {
  if (input === undefined || input === null) return input;
  if (!isPlain(input)) return sellerData(input);
  const out = {}, extra = Object.create(null);
  let hasExtra = false;
  for (const k of Object.keys(input)) { const v = input[k]; if (v === undefined) continue; if (fixed.has(k)) { const p = fn(k, v, input); if (p !== undefined) out[k] = p; } else { extra[k] = v; hasExtra = true; } }
  if (hasExtra) out.extra = sellerData(extra);
  return out;
};
export function ownData(obj, key) {
  const descriptor = isPlain(obj) && Object.getOwnPropertyDescriptor(obj, key);
  return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
}

/** Copy exactly the members checked for this Directory answer. */
function directoryDiagnostic(value) {
  try {
    if (!isPlain(value)) return null;
    const keys = Reflect.ownKeys(value), code = ownData(value, 'code'), causeCode = ownData(value, 'causeCode');
    if (!DIR_CODES.has(code) || !DIR_CAUSES.has(causeCode)) return null;
    if ((code.startsWith('directory_origin_') || causeCode.startsWith('directory_origin_')) && !ORIGIN_PAIRS.has(`${code} ${causeCode}`)) return null;
    if (causeCode !== 'directory_http_status') return keys.length === 2 ? { code, causeCode } : null;
    const status = ownData(value, 'status');
    return keys.length === 3 && isHttp(status) ? { code, causeCode, status } : null;
  } catch { return null; }
}

export const validDirectoryDiagnostic = value => directoryDiagnostic(value) !== null;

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

const keepUncut = (v, ok, onOmit) => {
  if (v === undefined || v === null || ok(v)) return v;
  const env = sellerData(v);
  if (env.truncated) { onOmit(); return undefined; }
  return env;
};

function projectDelivery(value) {
  let omitted = false;
  const markOmitted = () => { omitted = true; };
  const out = projectObj(value, DELIVERY_KEYS, (k, v) =>
    k === 'status' ? keep(v, x => DELIVERY_STATUSES.has(x))
    : k === 'fulfilmentId' ? keep(v, x => typeof x === 'string' && HASH_RE.test(x))
    : k === 'payloadHash' ? keepUncut(v, x => typeof x === 'string' && HASH_RE.test(x), markOmitted)
    : k === 'report' ? sellerData(v, REPORT_DATA_MAX, REPORT_DATA_MAX + 2)
    : v === null || isPlain(v) ? projectObj(v, DELIVERY_REF_KEYS, (rk, rv) =>
        rk === 'contentHash' ? keepUncut(rv, x => typeof x === 'string' && HASH_RE.test(x), markOmitted)
        : rv === null || isPlain(rv) ? projectObj(rv, ANCHOR_KEYS, (ak, av) =>
            ak === 'kind' ? keep(av, x => x === 'storage-program')
            : keepUncut(av, x => typeof x === 'string' && DELIVERABLE_LOCATOR_RE.test(x), markOmitted))
        : keepUncut(rv, () => false, markOmitted))
    : keepUncut(v, () => false, markOmitted));
  if (omitted) out.deliverableRefOmitted = true;
  return out;
}

function projectView(toolName, value, ownTexts) {
  if (value === undefined || value === null) return value;
  if (!isPlain(value)) return sellerData(value);
  const allowedKeys = toolName === 'dacs_purchase_status' ? STATUS_ROOT : BUY_KEYS, purchaseId = isPid(value.purchaseId) ? value.purchaseId : null;
  const rawOut = isPlain(value.outcome) ? value.outcome : null;
  const refusedStatus = (['refused', 'unknown'].includes(rawOut?.class) && rawOut.transportInvoked === true && (ENDINGS.has(rawOut.code) || STATUS_KEYS.has(rawOut.code)))
    || (rawOut?.class === 'unknown' && rawOut.transportInvoked === null && rawOut.code === 'tp1_participant_profile_mismatch');
  const outCode = refusedStatus ? REFUSED : rawOut && isOwnCode(rawOut) ? rawOut.code : null;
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
    else if (k === 'transactionHash') { if (status === 'settled_verified' && isPaymentHash(v)) out.transactionHash = v; }
    else if (k === 'status') out.status = keep(v, x => STATUS_KEYS.has(x));
    else if (k === 'stage') out.stage = keep(v, x => STAGES.has(x));
    else if (k === 'next') out.next = keep(v, x => NEXTS.has(x));
    else if (k === 'verified' || k === 'fundedPurchaseAvailable' || k === 'purchasable') out[k] = keep(v, x => typeof x === 'boolean');
    else if (k === 'blockingPurchaseId') { if (blockingPurchaseId) out.blockingPurchaseId = blockingPurchaseId; }
    else if (k === 'approvals') out.approvals = projectObj(v, APPR_KEYS, (_, av) => keep(av, x => APPROVALS.has(x)));
    else if (k === 'outcome') out.outcome = projectObj(v, OUTCOME_KEYS, (ok, ov) => ok === 'class' ? keep(ov, x => OUTCOME_CLASSES.has(x)) : ok === 'code' ? (refusedStatus ? REFUSED : keep(ov, x => x === outCode)) : ok === 'cause' ? keep(ov, x => OUTCOME_CAUSES.has(x)) : ok === 'reason' ? keep(ov, x => STOP_REASONS.has(x)) : ok === 'retry' ? keep(ov, x => RETRIES.has(x)) : keep(ov, x => x === true || x === false || x === null));
    else if (k === 'labels') out.labels = projectObj(v, LABEL_KEYS, (lk, lv) => lk === 'network' ? keep(lv, x => x === 'unbound' || (typeof x === 'string' && NET_RE.test(x))) : lk === 'status' ? isPaymentRetry(rawOut) ? 'The payment approval is still open.' : localHelp(lv, outClass, status, rawOut, value) ?? keep(lv, x => STATUS_HELP.has(x) || (purchaseId && typeof ownTexts === 'function' && ownTexts({ purchaseId, statusLabel: true }).includes(x))) : keep(lv, x => VER_LABELS.has(x)));
    else if (k === 'delivery') out.delivery = projectDelivery(v);
    else if (k === 'message') {
      const listText = hasOutward(outCode) ? OUTWARD_REFUSALS[outCode] : null;
      const allowedFixed = outCode === 'purchase_wallet_blocked' && blockingPurchaseId ? null : fixedRefusalText(outCode, value);
      out.message = v === null ? null : typeof v === 'string' && listText !== null && v === listText
        ? (allowedFixed !== null ? v : null)
        : typeof v === 'string' && (own.includes(v) || paymentHolds.get(rawOut)?.includes(v)) ? v : sellerData(v);
    }
  }
  return out;
}
/** Only a closed set of data members is needed to describe the purchase holding this wallet. */
export function blockedWalletDetails(error) {
  try {
    if (ownData(error, 'code') !== 'purchase_wallet_blocked') return null;
    const details = ownData(error, 'details'), blockingPurchaseId = ownData(details, 'blockingPurchaseId'), stage = ownData(details, 'stage'), paying = ownData(details, 'paying');
    if (isPid(blockingPurchaseId) && (stage === 'anchor' || stage === 'payment') && typeof paying === 'boolean') return { blockingPurchaseId, stage, paying, ...(ownData(details, 'final') === true && { final: true }) };
  } catch { /* use the sentence without an ID */ }
  return null;
}

function validFields(fields) {
  if (!Array.isArray(fields) || fields.length < 1 || fields.length > 5) return null;
  let prev = -1;
  const clean = [];
  for (const row of fields) {
    if (!isPlain(row) || Reflect.ownKeys(row).length !== 2) return null;
    const field = ownData(row, 'field'), problem = ownData(row, 'problem'), idx = FIELD_ORDER.indexOf(field);
    if (idx <= prev || !(field === null ? problem === 'extra' : problem === 'missing' || problem === 'wrong')) return null;
    prev = idx; clean.push({ field, problem });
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
  const rawCode = ownData(value, 'code');
  if (!hasOutward(rawCode)) return { code: REFUSED };
  const allowedFixed = fixedRefusalText(rawCode, value), msg = Object.hasOwn(value, 'message') ? value.message : undefined;
  if (rawCode === 'purchase_wallet_blocked') {
    const id = Object.hasOwn(value, 'blockingPurchaseId') && isPid(value.blockingPurchaseId) ? value.blockingPurchaseId : null;
    const own = id && typeof ownTexts === 'function' ? ownTexts({ code: rawCode, blockingPurchaseId: id }) : [];
    return id && typeof msg === 'string' && own.includes(msg) ? { code: rawCode, message: msg, blockingPurchaseId: id } : { code: rawCode, message: allowedFixed };
  }
  if (rawCode === 'purchase_in_progress' && Object.hasOwn(value, 'blockingPurchaseId') && isPid(value.blockingPurchaseId) && typeof ownTexts === 'function') {
    // Which purchase is open leaves only together with the own text about it.
    if (typeof msg === 'string' && ownTexts({ code: rawCode, source: value }).includes(msg)) return { code: rawCode, message: msg, blockingPurchaseId: value.blockingPurchaseId };
  }
  if (rawCode === 'buy_input_invalid') {
    const fields = Object.hasOwn(value, 'fields') ? validFields(value.fields) : null;
    if (!fields) return { code: rawCode };
    const own = typeof ownTexts === 'function' ? ownTexts({ code: rawCode, fields }) : [];
    return { code: rawCode, ...(typeof msg === 'string' && own.includes(msg) && { message: msg }), fields };
  }
  const own = typeof ownTexts === 'function' ? ownTexts({ code: rawCode, source: value }) : [];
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
  // Only a local refusal carries these instructions. A purchase view describes an outcome.
  if (CLAIM_REFUSALS.has(code)) return provenance?.outcome === undefined ? text : null;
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
    if (isError) {
      const diagnostic = toolName === 'dacs_search' ? directoryDiagnostic(value) : null;
      return mcpResult(diagnostic ?? projectRefusal(value, ownTexts), true);
    }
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
