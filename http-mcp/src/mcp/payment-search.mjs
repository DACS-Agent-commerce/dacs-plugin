// Phase 1: owner-only ChatGPT payment search after the 7-day
// purchase link has ended. Takes the purchase ID only (never a txHash), gives
// fixed answers, never opens a wallet, never sends a seller claim, and never
// reopens a purchase. Believes a found payment only on the client's own proof.
import * as z from 'zod/v4';
import * as client from '@kynesyslabs/dacs-client';
import { SCOPES } from '../auth/scopes.mjs';
import { purchasePathHeld } from '../sdk/purchase-hold.mjs';

export const PAYMENT_SEARCH_TOOL = 'look_for_payment';
// The client's own switch. The ordinary server loads this file, so a client without the name must still load: no claim is sent.
export const SEND_FOUND_PAYMENT_CLAIM = client.SEND_FOUND_PAYMENT_CLAIM ?? false;

const PURCHASE_ID = z.string().regex(/^pur_[A-Za-z0-9_-]{16}$/);
const SEARCHABLE_STATUSES = new Set([
  'payment_handoff',
  'broadcast_reported',
  'payment_uncertain',
  'settled_verified',
]);

export const PAYMENT_SEARCH_ANSWERS = Object.freeze({
  found_paid: 'A matching payment for this purchase was found on the chain and verified by the client. It is saved on this purchase. Do not pay again.',
  found_delivery_open: 'A matching payment for this purchase was found on the chain and verified by the client. Do not pay again. Delivery is still open, and no seller claim was sent.',
  not_found: 'No matching payment was found for this purchase yet. Not finding it does not prove that nothing was paid. Do not pay again.',
  not_matched_yet: 'The chain did not confirm a matching payment for this purchase yet. This does not prove that nothing was paid. Do not pay again.',
  payment_unconfirmed: 'A possible payment was seen, but it is not proven to be this purchase’s payment. Nothing was accepted as paid. Do not pay again.',
  readback_only: 'This purchase was read back only. No wallet was asked and the purchase was not reopened.',
  not_owner: 'This purchase was not found for your account.',
  not_applicable: 'This purchase cannot be searched for a payment in this state. No wallet was asked and the purchase was not reopened.',
  search_unavailable: 'The payment search could not be completed right now. This proves nothing about whether a payment was sent. Do not pay again.',
  held: 'Payment search is switched off while Phase 1 purchases are held. Nothing was checked, signed, or sent.',
});

export const paymentSearchInputSchema = z.object({ operationId: PURCHASE_ID }).strict();
export const paymentSearchOutputSchema = z.object({
  operationId: z.string(),
  outcome: z.enum(Object.keys(PAYMENT_SEARCH_ANSWERS)),
  answer: z.string(),
  paid: z.boolean(),
  found: z.boolean(),
  sendFoundPaymentClaim: z.literal(false),
});

export function isPaymentSearchEnabled(config, { held = purchasePathHeld() } = {}) {
  return held === false && config?.twoSidedPaymentSearch === true && config?.sdkPurchases === 'on';
}

export function paymentSearchAnswer(outcome) {
  return Object.hasOwn(PAYMENT_SEARCH_ANSWERS, outcome)
    ? PAYMENT_SEARCH_ANSWERS[outcome]
    : PAYMENT_SEARCH_ANSWERS.search_unavailable;
}

// Accepts a found payment only on the client's own verified proof.
export function classifyPaymentSearchResult(result) {
  if (!result || typeof result !== 'object') return 'search_unavailable';
  const status = result.operation?.status;
  const verification = result.verification;
  const outcome = verification && typeof verification === 'object' ? verification.outcome : null;

  if (status === 'settled_verified' && outcome === 'verified') {
    const stage = result.operation?.state?.protocol?.stage;
    if (typeof stage === 'string' && stage !== 'completed') return 'found_delivery_open';
    return 'found_paid';
  }
  if (outcome === 'readback_only') return 'readback_only';
  if (outcome === 'not_matched_yet') return 'not_matched_yet';
  if (outcome === 'no_transaction_reported' || outcome === 'not_found') return 'not_found';
  if (outcome === 'transaction_unconfirmed' || outcome === 'mismatch_unproven' || outcome === 'hash_required') {
    return 'payment_unconfirmed';
  }
  if (status === 'settled_verified') return 'payment_unconfirmed';
  if (typeof status === 'string' && !SEARCHABLE_STATUSES.has(status)) return 'not_applicable';
  return 'search_unavailable';
}

function fixedResult(operationId, outcome) {
  const answer = paymentSearchAnswer(outcome);
  const paid = outcome === 'found_paid' || outcome === 'found_delivery_open';
  const structuredContent = {
    operationId,
    outcome,
    answer,
    paid,
    found: paid,
    sendFoundPaymentClaim: SEND_FOUND_PAYMENT_CLAIM,
  };
  return { structuredContent, content: [{ type: 'text', text: answer }] };
}

function lookupOwned(services, accountId, operationId) {
  if (typeof services?.ops?.get === 'function') return services.ops.get(accountId, operationId);
  if (typeof services?.purchases?.status === 'function') {
    const res = services.purchases.status(accountId, operationId);
    return res?.operation ?? null;
  }
  return null;
}

export function createPaymentSearchHandler({ config, services, principal, enabled }) {
  return async (args, ctx) => {
    const { account, denied } = principal(ctx, SCOPES.PURCHASES_WRITE);
    if (denied) return denied;
    const isEnabled = enabled === undefined ? isPaymentSearchEnabled(config) : enabled === true;
    const operationId = typeof args?.operationId === 'string' ? args.operationId : '';
    if (!isEnabled) return fixedResult(operationId, 'held');
    if (!args || typeof args !== 'object' || Object.keys(args).length !== 1 || !PURCHASE_ID.safeParse(operationId).success) {
      return fixedResult(operationId, 'not_applicable');
    }
    let operation;
    try {
      operation = lookupOwned(services, account.id, operationId);
    } catch {
      return fixedResult(operationId, 'not_owner');
    }
    if (!operation || operation.accountId !== account.id || operation.id !== operationId) {
      return fixedResult(operationId, 'not_owner');
    }
    if (!SEARCHABLE_STATUSES.has(operation.status)) {
      return fixedResult(operationId, 'not_applicable');
    }
    if (typeof services?.purchases?.protocolRecheck !== 'function') {
      return fixedResult(operationId, 'search_unavailable');
    }
    try {
      // No `token`, no `txHash`, no `resume`, no `resumeSuspensionId`:
      // owner-authenticated lookup that works after the 7-day link expires
      // and never opens a wallet or reopens a purchase.
      const result = await services.purchases.protocolRecheck({ accountId: account.id, operationId });
      const returned = result?.operation;
      if (!returned || returned.accountId !== account.id || returned.id !== operationId) {
        return fixedResult(operationId, 'search_unavailable');
      }
      return fixedResult(operationId, classifyPaymentSearchResult(result));
    } catch (error) {
      if (error?.code === 'not_found') return fixedResult(operationId, 'not_owner');
      return fixedResult(operationId, 'search_unavailable');
    }
  };
}

export function registerPaymentSearchTool(server, { config, services, principal, guard, oauth, enabled }) {
  const active = enabled === undefined ? isPaymentSearchEnabled(config) : enabled === true;
  if (!active) return false;
  server.registerTool(PAYMENT_SEARCH_TOOL, {
    title: 'Look for my payment',
    description: 'Search the chain for this purchase’s payment after the purchase link has ended. Takes the purchase ID only, never asks a wallet, never reopens the purchase, and returns fixed answers.',
    inputSchema: paymentSearchInputSchema,
    outputSchema: paymentSearchOutputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    _meta: { securitySchemes: oauth(SCOPES.PURCHASES_WRITE) },
  }, guard(PAYMENT_SEARCH_TOOL, createPaymentSearchHandler({ config, services, principal, enabled: active })));
  return true;
}
