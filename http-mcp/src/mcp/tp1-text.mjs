/** Interpretation labels for open rows of the installed TP-1 register. */
export const REGISTER_LABELS = Object.freeze({
  L1: 'Testnet profile TP-1 · not a DACS live profile',
  L2: 'Payment executed on Demos testnet; BFT finality not independently proven',
  L3: 'Listing currency not proven',
  L4: 'declaration only; seller cards say "Seller key: self-certified Demos agent key"',
  G1: 'Agreement terms are publicly readable on testnet',
  G2: 'declaration only',
  G3: 'The seller writes and signs both Vet records as orchestrator (known testnet gap G3); the buyer-written Vet arrives in N1.',
  G4: 'declaration only',
  G5: 'Delivered · audit record not produced in TP-1',
  G6: 'declaration only',
  G7: 'Refunds are not supported in TP-1',
  G8: 'Testnet only · not security-reviewed · no real value',
  G9: 'Delivery evidence not produced in TP-1 (until a composition review shows it is produced and verified)',
  G10: 'Payment failed on Demos testnet · the payment is not sent again; an undecided payment is held as unresolved',
  G12: 'declaration only',
});

/** The register's qualification for seller-written Vet records. */
export const G3_VET_LABEL = REGISTER_LABELS.G3;

/** What the server can say about purchases without an enabled purchase service. */
export const PURCHASES_OFF_TEXT = 'Purchases are not enabled on this server.';

/** Who decides a payment, and what a readback does not prove. */
export const PAYMENT_TEXT =
  'The user approves each payment on the purchase page and signs it in their own wallet. The seller commitment and the transfer are read from one Demos RPC node; neither is proven final.';

export const START_TEXT =
  'When prompted, approve the session request proof in your wallet. Approving Start allows the wallet to sign matching requests and record the Agreement, which can cost testnet DEM for storage and network fees. Confirm the price and payment fees separately in your wallet.';

const labels = Object.entries(REGISTER_LABELS).map(([id, label]) => `${id}: ${label}`).join('\n');

/** The first line is also the guidance for interpreting get_purchase_status. */
export const TP1_INSTRUCTION_LINES = Object.freeze([
  `TP-1 testnet only. G3: ${G3_VET_LABEL} ` +
    `Use these register labels to interpret results. They do not say which stages a purchase has reached.\n${labels}`,
  'search_agents and get_listing are public discovery tools and directory results are hints. Only get_listing verifies a listing through chain readback and the DACS reader.',
  `When purchases are enabled, prepare_purchase binds fixed-price DEM terms on Demos testnet. Tell the user to open the approval link. ${START_TEXT} Never approve on their behalf.`,
  `When purchases are enabled: ${PAYMENT_TEXT}`,
  'The portal never asks an installed wallet extension to pay. Never approve or pay for the user, and never ask them to pay outside the purchase page. Check get_purchase_status before reporting approval, payment or delivery.',
  'After a timeout or lost response, keep the order number and any transaction hash. If the original purchase page still opens, use “Re-check DACS steps” when offered. Sign in if needed and check get_purchase_status if available. Otherwise treat the outcome as unknown. Never request a second payment. When purchases are enabled, cancel_wallet_handoff can end a purchase after a proven decline before signing or a verified failure of its own payment on the chain. Never use it because of a timeout or a lost response.',
  'settled_verified means the one configured Demos RPC node observed an included transfer matching the approved payer, payee, amount and reserved nonce slot. This is a tuple-only observation, not finality, not a purchase-specific receipt and not service fulfillment.',
  'Report transfer, purchase evidence, service, completed copies and human acceptance separately. Show protocol.delivery.report only at delivery-ready or delivered, with its hash unless it is a truncated preview. Check protocol.delivery.evidenceHold for pending evidence.',
  'Listing publication is unavailable. The owner can cancel an unsent v1 publication with cancel_wallet_handoff. Other v1 recovery requires the operator. Never resend or re-publish.',
  'get_identities shows links reported by one node for the user’s wallets. Failed reads are unavailable. These links establish neither finality nor identity. start_identity_action only prepares a link change for wallet approval and may be held.',
  'Never ask users for seed phrases, private keys or tokens.',
]);
