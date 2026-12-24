// Recovery-only Agreement creation stage hand-off.
import { IntentMismatch } from './intent.mjs';

const READBACK_ONLY_ANSWER = Object.freeze({ kind: 'recovery', answer: 'readback_only', code: 'not_read', scope: null, recheck: false });
const GATE_METHODS = ['checkedClaimContext', 'signCreateClaim', 'expectAgreementCreate', 'coverCreate', 'openReadbackOnly'];
const nonEmpty = (v) => typeof v === 'string' && v.length > 0;

/** Builds the stage 5 handler; recovery opens one read-only dialog with no network or signing calls. */
export function createStage5({ boundedJson, now } = {}) {
  if (typeof now !== 'function') throw new TypeError('createStage5 needs a now function');
  return async function stage5({ id, token, address, gate, api, origin, start, recovery } = {}) {
    if (!nonEmpty(id)) throw new TypeError('stage5 needs a non-empty id');
    if (!nonEmpty(token)) throw new TypeError('stage5 needs a non-empty token');
    if (!nonEmpty(address)) throw new TypeError('stage5 needs a non-empty address');
    if (!nonEmpty(origin)) throw new TypeError('stage5 needs a non-empty origin');
    if (typeof api !== 'function') throw new TypeError('stage5 needs an api function');
    if (typeof boundedJson !== 'function') throw new TypeError('stage5 needs a boundedJson function');
    if (!gate || typeof gate !== 'object' || GATE_METHODS.some((m) => typeof gate[m] !== 'function')) {
      throw new TypeError('stage5 needs a gate with claim and recovery methods');
    }
    if (recovery !== undefined && recovery !== true) throw new TypeError('stage5 recovery must be true or absent');
    if (recovery !== true) throw new Error('The Agreement creation stage is not available; nothing was requested.');
    const delivery = start?.resume?.kind === 'create-recovery' ? start.resume.delivery : null;
    const wire = start?.intent?.expiresAt;
    const expiryMs = typeof wire === 'string' ? Date.parse(wire) : Number.NaN;
    if (!delivery || typeof delivery !== 'object' || Array.isArray(delivery) || !nonEmpty(delivery.id) || delivery.state !== 'claimed'
      || !Number.isFinite(expiryMs) || new Date(expiryMs).toISOString() !== wire) {
      throw new IntentMismatch('recovery', 'this purchase has no claimed Agreement delivery to show', { prefix: 'Nothing was signed now: ' });
    }
    const next = Object.freeze({ wallet: address, expiresAt: expiryMs, answer: READBACK_ONLY_ANSWER });
    await gate.openReadbackOnly(next);
    return READBACK_ONLY_ANSWER;
  };
}
