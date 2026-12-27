// A wallet that got a signature lease and did not use it gives the lease back in two saved steps:
//
// - `giveBack` saves the time and ends the grant in one transaction. From then on the database refuses every later admission, lease
//   and confirmation of this grant, so no request for it leaves the server.
// - `endLease` asks the client to end the lease and saves the second time after the client's answer that it has ended.
//
// The first time alone proves nothing: the client may still hold the lease. Only a grant that never had a lease, or one with both
// times, counts as never used.
import { transaction } from '../store/database.mjs';

const CLIENT_REASONS = ['in-use', 'signed', 'lane-busy', 'unreadable'];
const isHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const text = value => typeof value === 'string' && value.length > 0;
const hasOnly = (value, keys) => value !== null && typeof value === 'object' && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

// The lane's one grant, and whether a confirmation or a send of it is saved. Null for no grant and for more than one.
function laneGrant(db, { operationId, kind }) {
  const grants = db.prepare('SELECT * FROM signed_relay_grants WHERE operation_id=? AND kind=?').all(operationId, kind);
  if (grants.length !== 1) return null;
  const [grant] = grants;
  const used = grant.confirmed_hash !== null || grant.confirmed_canonical_hash !== null
    || Boolean(db.prepare("SELECT 1 FROM signed_relay_auth WHERE capability_hash=? AND phase NOT IN ('bind','signature') LIMIT 1").get(grant.capability_hash));
  return { ...grant, used };
}

/**
 * Whether the saved record of one lane (`{ operationId, kind }`, kind 'pay' or 'create') shows that its wallet never used a lease: the
 * grant never had one, or it has both times of a returned lease. It says nothing about a lease that an open grant may still get, so
 * whoever frees something on it closes the grant first. False for no grant and for a record that cannot be read.
 */
export function leaseNeverUsed(db, lane) {
  try {
    const grant = laneGrant(db, lane);
    if (!grant || grant.used) return false;
    const { lease_hash: lease, given_back_at: givenBack, lease_ended_at: ended } = grant;
    if (lease === null) return ended === null;
    return grant.lane_stage === 'signed' && isHash(lease) && [grant.signed_at, givenBack, ended].every(Number.isSafeInteger)
      && grant.signed_at >= 1 && grant.signed_at <= givenBack && givenBack <= ended;
  } catch { return false; }
}

/**
 * Creates the two steps over the database. `giveBackLease({ address, leaseHash })` is the client's own: it resolves `{ ended: true }`,
 * also when it is asked again, or `{ ended: false, reason }`. Both steps take `{ accountId, operationId, kind }` and answer the same
 * when they are repeated. Invalid dependencies and invalid input throw TypeError, database errors throw, and nothing is saved then.
 */
export function createLeaseReturn({ db, giveBackLease, checkGrant = () => {}, now = Date.now } = {}) {
  if (![db?.prepare, giveBackLease, checkGrant, now].every(fn => typeof fn === 'function')) throw new TypeError('lease_return_input_invalid');
  const giveBackGrant = db.prepare(`UPDATE signed_relay_grants SET given_back_at=?, expires_at=min(expires_at, ?)
    WHERE capability_hash=? AND given_back_at IS NULL AND expires_at>0`);
  const signatureAdmitted = db.prepare("SELECT 1 FROM signed_relay_auth WHERE capability_hash=? AND phase='signature' LIMIT 1");
  const endGrant = db.prepare(`UPDATE signed_relay_grants SET lease_ended_at=max(?, given_back_at)
    WHERE capability_hash=? AND lease_hash=? AND given_back_at=? AND lease_ended_at IS NULL`);

  function read(input) {
    if (![input?.accountId, input?.operationId].every(text) || !['pay', 'create'].includes(input.kind)) throw new TypeError('lease_return_input_invalid');
    // Each answer says what is saved, so it is not given inside a transaction that may still be taken back.
    if (db.isTransaction) throw new Error('lease_return_misplaced');
    return () => {
      const grant = laneGrant(db, input);
      if (grant?.account_id !== input.accountId) return null;
      // The signed relay checks its holder and the saved evidence inside each transaction.
      checkGrant(grant, input);
      return grant;
    };
  }

  /**
   * Saves that the wallet gave its grant back, when no confirmation and no send of it is saved. Call it only for the page's own
   * statement that the key was not called. Returns `{ givenBack: true }` once that is saved, else `{ givenBack: false, reason }`.
   * The client ends a lease by its hash. An admitted signature request can still bring one, so until its hash is saved the reason is
   * 'lease-pending' and the grant stays as it is, however long that takes.
   */
  function giveBack(input) {
    const current = read(input);
    return transaction(db, () => {
      const grant = current();
      if (!grant) return { givenBack: false, reason: 'grant-unreadable' };
      if (grant.given_back_at !== null) return { givenBack: true };
      if (grant.used) return { givenBack: false, reason: 'confirmed' };
      if (grant.expires_at === 0) return { givenBack: false, reason: 'closed' };
      if (grant.lease_hash === null && signatureAdmitted.get(grant.capability_hash)) return { givenBack: false, reason: 'lease-pending' };
      const at = Math.max(now(), grant.signed_at ?? 1);
      if (giveBackGrant.run(at, at, grant.capability_hash).changes !== 1) throw new Error('lease_return_lost');
      return { givenBack: true };
    });
  }

  /**
   * Asks the client to end a lease that was given back, and saves its answer that it has ended. Returns `{ ended: true }` once that is
   * saved, else `{ ended: false, reason }`: the client's reason, or 'unknown' for any other answer. The wallet stays held then.
   */
  async function endLease(input) {
    const current = read(input), grant = transaction(db, current);
    if (!grant) return { ended: false, reason: 'grant-unreadable' };
    if (grant.lease_ended_at !== null) return { ended: true };
    if (grant.given_back_at === null) return { ended: false, reason: 'not-given-back' };
    if (grant.lease_hash === null) return { ended: false, reason: 'never-leased' };
    let answer = null;
    try { answer = await giveBackLease({ address: grant.wallet, leaseHash: grant.lease_hash }); } catch {}
    return transaction(db, () => {
      // A concurrent return may have ended this same lease while the client was answering.
      const saved = current();
      if (saved?.capability_hash !== grant.capability_hash || saved.lease_hash !== grant.lease_hash
        || saved.given_back_at !== grant.given_back_at || saved.wallet !== grant.wallet) return { ended: false, reason: 'grant-unreadable' };
      if (saved.lease_ended_at !== null) return { ended: true };
      if (!hasOnly(answer, ['ended']) || answer.ended !== true) {
        return { ended: false, reason: hasOnly(answer, ['ended', 'reason']) && answer.ended === false && CLIENT_REASONS.includes(answer.reason) ? answer.reason : 'unknown' };
      }
      return endGrant.run(now(), grant.capability_hash, grant.lease_hash, grant.given_back_at).changes === 1
        ? { ended: true } : { ended: false, reason: 'grant-unreadable' };
    });
  }

  return Object.freeze({ giveBack, endLease });
}
