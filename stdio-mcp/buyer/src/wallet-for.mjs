// Opens the wallet of one approved step. It checks the reserved stages and the approval, hands the opener the guard's own functions and
// returns the opener's result as it is. It keeps nothing, writes nothing and tries nothing again.

const UNREGISTERED = 'purchase_reservation_invalid';

/**
 * Build `walletFor(owner, {purchaseId, operationId, priceOs, stages, deadlineAt, approval, stillCovers})`, which resolves the very object that
 * `openStepSession` resolves. `stillCovers(stage)` is the step's own check of a reserved stage, and is required when `stages` is not empty. It
 * refuses purchase_reservation_invalid without it. Every other refusal is the one of the stage check, the guard or the opener, unchanged.
 */
export function createWalletFor({ lane, guard, openStepSession }) {
  return async function walletFor(owner, { purchaseId, operationId, priceOs, stages, deadlineAt, approval, stillCovers }) {
    // Nothing is awaited before the opener is called, so what is checked here still holds when it starts.
    const registered = Object.freeze([...stages]);
    if (registered.length && typeof stillCovers !== 'function') throw Object.assign(new Error(UNREGISTERED), { code: UNREGISTERED });
    for (const stage of registered) stillCovers(stage);
    guard.requireOpenApproval({ purchaseId, approval });

    /** Right before a request leaves: every stage is still registered, reserved for today and bound to its write. The guard checks a signature. */
    const registrationCheck = ({ phase }) => {
      if (phase === 'sign') return;
      for (const stage of registered) lane.egressAllowed({ operationId, stage });
    };
    return openStepSession(owner, {
      purchaseId, operationId, priceOs, stages: registered, deadlineAt, approval,
      approve: guard.approve, synchronousChecks: Object.freeze([guard.finalCheck, registrationCheck]),
    });
  };
}
