// Opens the wallet of one approved step. It checks the reserved stages and the approval, hands the opener the guard's own functions and
// returns the opener's result as it is. It keeps nothing, writes nothing and tries nothing again.

const UNREGISTERED = 'purchase_reservation_invalid';
const UNKNOWN_PHASE = 'approval_write_unknown';
const SEND_PHASES = ['confirmTx', 'broadcastTx'];
const refuse = code => Object.assign(new Error(code), { code });
const requireVoid = result => {
  if (result === undefined) return;
  if (typeof result?.then === 'function') {
    try { result.then(undefined, () => {}); } catch {}
  }
  throw refuse(UNREGISTERED);
};

/**
 * Build `walletFor(owner, {purchaseId, operationId, priceOs, stages, deadlineAt, approval, stillCovers})`, which resolves the very object that
 * `openStepSession` resolves. Only approval `'R'` may omit stages; otherwise an empty stage list, a missing `stillCovers` or a non-void check
 * return refuses purchase_reservation_invalid. Every other refusal is the one of the stage check, the guard or the opener, unchanged.
 */
export function createWalletFor({ lane, guard, openStepSession }) {
  return async function walletFor(owner, { purchaseId, operationId, priceOs, stages, deadlineAt, approval, stillCovers }) {
    // Nothing is awaited before the opener is called, so what is checked here still holds when it starts.
    const registered = Object.freeze([...stages]);
    if (!registered.length && approval !== 'R') throw refuse(UNREGISTERED);
    if (registered.length && typeof stillCovers !== 'function') throw refuse(UNREGISTERED);
    for (const stage of registered) requireVoid(stillCovers(stage));
    guard.requireOpenApproval({ purchaseId, approval });

    /** Right before a request leaves: every stage is still registered, reserved for today and bound to its write. The guard checks a signature. */
    const registrationCheck = ({ phase } = {}) => {
      if (phase === 'sign') return;
      if (!SEND_PHASES.includes(phase)) throw refuse(UNKNOWN_PHASE);
      for (const stage of registered) requireVoid(lane.egressAllowed({ operationId, stage }));
    };
    return openStepSession(owner, {
      purchaseId, operationId, priceOs, stages: registered, deadlineAt, approval,
      approve: guard.approve, startSending: guard.startSending, synchronousChecks: Object.freeze([guard.finalCheck, registrationCheck]),
    });
  };
}
