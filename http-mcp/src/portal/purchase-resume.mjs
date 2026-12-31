import { savedDisplayView } from './saved-purchase-display.mjs';

// Compare only checked snapshots. Lists keep their order and records have schema order.
export function isRetainedStale(retained, fresh) {
  if (!fresh.ok || !retained.ok) return true;
  const r = retained.display, f = fresh.display;
  if (r.operationId !== f.operationId || r.jobId !== f.jobId || r.account !== f.account) return true;
  if (r.revision !== f.revision) return r.revision < f.revision;
  return JSON.stringify(r) !== JSON.stringify(f);
}

// Each argument is one complete display. The caller uses source to select the entire
// corresponding envelope. A missing retained read also describes a clean restart.
export function selectPurchaseRead(retained, current, expected, { invalidated = false } = {}) {
  const fresh = savedDisplayView(current, expected);
  const useCurrent = staleSuppressed => Object.freeze({ source: 'current', checked: fresh, staleSuppressed });
  if (invalidated) return useCurrent(true);
  if (retained === undefined) return useCurrent(false);
  const previous = savedDisplayView(retained, expected);
  if (isRetainedStale(previous, fresh)) return useCurrent(true);
  return Object.freeze({ source: 'retained', checked: previous, staleSuppressed: false });
}

export function paymentUnknownText(id) {
  return 'Payment status: unknown. Do not pay again.' + (id ? ' Keep your order number: ' + id + '.' : '');
}

const REFUSALS = Object.freeze({
  admission_unknown: "Your own list of sellers can't be read right now, so nothing can be approved. This purchase stays open until its deadline.",
  credential_state_unknown: "The time limit of a check that you require can't be read right now, so nothing can be handed out. This purchase stays open until its deadline.",
  proof_start_unknown: 'This program has no checked block of the network yet, so nothing can be handed out. This purchase stays open until its deadline.',
  unresolved_payment: "An earlier payment of this wallet is still being checked, so it can't start or pay another purchase yet. This call sent no payment. Don't pay the earlier purchase again. You can ask again in a few minutes.",
});

// Only the host can supply a refusal code and identify the step of the call.
export function purchaseRefusalText(code, step = null) {
  if (code === 'seller_start_waiting') {
    return step === 'Start'
      ? 'The seller is busy and has not started yet. Your wallet has signed only the request to start. Nothing was paid. Ask again with this purchase ID in a few minutes.'
      : paymentUnknownText(null);
  }
  return typeof code === 'string' && Object.hasOwn(REFUSALS, code) ? REFUSALS[code] : null;
}

/** The same for an answer of the ordinary routes and tools. There the client's own message of an unresolved payment stays. */
export const ordinaryRefusalText = (code, step = null) => (code === 'unresolved_payment' ? null : purchaseRefusalText(code, step));

export function nextForModel(checked, { operationId, warning = null, waiting = null } = {}) {
  if (!checked.ok) return warning ?? paymentUnknownText(operationId);
  const { status, payment, next, review } = checked.display;
  if (payment.state === 'paid' || (payment.state === 'possible' && status === 'settled_verified')) return next;
  if (warning !== null) return warning;
  if (status === 'agreement_pending' && review === null && payment.state === 'not started') {
    return purchaseRefusalText(waiting, 'Start') ?? next;
  }
  return next;
}

// The existing report verifier supplies shown. Only a complete, contradictory display
// can withdraw an independently verified report, including a truncated preview.
function keepReport(checked, shown) {
  if (shown?.available !== true || typeof shown.hash !== 'string' || !/^[0-9a-f]{64}$/.test(shown.hash)) return false;
  if (!checked.ok) return true;
  const { delivery, payloadHash } = checked.display;
  return !['not due', 'due'].includes(delivery) && (payloadHash === null || payloadHash === shown.hash);
}

/** Return only display decisions. The host owns the protocol, report wrapper and review link. */
export function purchaseModelFacts(display, { operationId, jobId, revision, warning = null, waiting = null, shown = null }) {
  const checked = savedDisplayView(display, { operationId, jobId, revision });
  const next = nextForModel(checked, { operationId, warning, waiting });
  const canApprove = checked.ok && warning === null && checked.display.review !== null;
  return Object.freeze({
    display: checked.display, next, protocolNext: next, canApprove, keepReport: keepReport(checked, shown),
  });
}
