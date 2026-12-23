// The verified inputs of a buyer session's seller transport: how long a seller session may run, and the refusal of any
// endpoint proof. The seller holds its session key, so nothing here signs, sends or keeps a key.
import { isDeepStrictEqual } from 'node:util';
import { canonicalize, contentHash } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_LIMITS } from '@kynesyslabs/dacs/wire';
import { OperationError } from '@kynesyslabs/dacs-client';
import { sha256Hex } from '../util/ids.mjs';

const { maxClockSkewMs, maxDelegationLifetimeMs } = DACS_SELLER_HTTP_LIMITS;

export const bindingChanged = (cause) => new OperationError('tp1_local_binding_changed', 'the buyer session or its node connection changed, so this purchase action is refused',
  undefined, { cause });
const policyInvalid = (why, cause) => new OperationError('seller_session_policy_invalid', `${why}, so no seller session may run`, undefined, { cause });

/** Throws tp1_local_binding_changed unless the session's node connection is still the one its binding was made over. */
export function assertCurrentLocal({ binding, currentLocal }) {
  let digest;
  try {
    digest = sha256Hex(canonicalize(currentLocal()));
  } catch (error) {
    throw bindingChanged(error);
  }
  if (digest !== binding.localDigest) throw bindingChanged();
}

// The milliseconds of a saved time, exactly as Date.toISOString() writes one.
function savedTime(value, name) {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isSafeInteger(time) || new Date(time).toISOString() !== value) throw policyInvalid(`the saved ${name} is no time`);
  return time;
}

/**
 * Returns the seller session policy of one buyer session. `sessionPolicyFor(operation)` answers a new frozen
 * `{ expiresAt }`: the earliest of the approval deadline in the purchase's saved terms, its saved current deadline and the
 * longest delegation the client may ask for from now. Each call checks the Listing this action verified, the session's node
 * connection, the saved purchase and the clock again, and keeps nothing. It throws the error of `readVerifiedSeller`,
 * tp1_local_binding_changed, session_key_expired once the deadline is reached, and OperationError
 * seller_session_policy_invalid for a purchase that is not this buyer's or not the saved one, or that cannot be read.
 * Throws TypeError for a missing input.
 */
export function createSessionPolicyFor({ db, accountId, wallet, binding, currentLocal, now, readVerifiedSeller }) {
  if (typeof db?.prepare !== 'function' || !accountId || !wallet || !binding || [currentLocal, now, readVerifiedSeller].some((read) => typeof read !== 'function')) {
    throw new TypeError('a seller session policy needs the database, buyer, binding, node connection, clock and verified Listing of its session');
  }
  function savedDeadline(operation) {
    let row, terms, hash;
    try {
      row = db.prepare("SELECT terms, terms_hash, expires_at FROM operations WHERE id = ? AND account_id = ? AND kind = 'purchase'").get(operation.id, accountId);
      terms = JSON.parse(row.terms);
      hash = contentHash(terms);
    } catch (cause) {
      throw policyInvalid('the saved purchase cannot be read', cause);
    }
    if (operation.accountId !== accountId || terms?.buyer?.accountId !== accountId || terms.buyer.wallet !== wallet) throw policyInvalid('the purchase is not this buyer\'s');
    if (hash !== row.terms_hash || hash !== operation.termsHash || row.expires_at !== operation.expiresAt || !isDeepStrictEqual(terms, operation.terms)) {
      throw policyInvalid('the purchase is not the saved one');
    }
    const approval = savedTime(terms.approvalExpiresAt, 'approval deadline'), current = savedTime(row.expires_at, 'deadline');
    if (current > approval) throw policyInvalid('the saved deadline is after the approval deadline');
    return current;
  }
  return function sessionPolicyFor(operation) {
    if (readVerifiedSeller({ operation, binding })?.transactable !== true) throw policyInvalid('the Listing of the purchase is not verified');
    assertCurrentLocal({ binding, currentLocal });
    const deadline = savedDeadline(operation), time = now(), expiresAt = Math.min(deadline, time - maxClockSkewMs + maxDelegationLifetimeMs);
    if (!Number.isSafeInteger(time) || !Number.isSafeInteger(expiresAt) || !Number.isSafeInteger(time - maxClockSkewMs)) throw policyInvalid('the clock reads no time');
    if (expiresAt <= time) throw new OperationError('session_key_expired', 'the approval window has ended, so no seller session may run');
    return Object.freeze({ expiresAt });
  };
}

/**
 * The seller transport's endpoint proof: always refused, with OperationError seller_endpoint_proof_unsupported. A delegated
 * request goes to the origin the purchase saved from its verified Listing, and never to one a proof names.
 */
export function endpointProofFor() {
  throw new OperationError('seller_endpoint_proof_unsupported', 'a delegated seller request takes no endpoint proof');
}
