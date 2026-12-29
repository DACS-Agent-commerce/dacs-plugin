// The wallet's durable record of what it signed and sent, and the two readers that tell from it and from the chain what became of a write.
// Nothing here signs, sends or retries, and a lock that another process left is never released here.
import {lstatSync} from 'node:fs';
import {isAbsolute} from 'node:path';
import * as client from '@kynesyslabs/dacs-client';
import {openDurableWalletJournal, walletLaneKey} from '@kynesyslabs/dacs-client/wallet/durable-journal';
import {nativeWalletLaneKey} from '@kynesyslabs/dacs-client/wallet/effect-history';

const RECONCILE = 'purchase_wallet_journal_missing_reconciliation_required';
const refusal = (code, details, cause) => Object.assign(new Error(code, cause && {cause}), {code}, details && {details});
const isText = value => typeof value === 'string' && value.length > 0;
const isObject = value => value !== null && typeof value === 'object';
/** Throws purchase_composition_invalid with the first name whose check failed. */
function requireAll(checks) {
  for (const [field, isValid] of Object.entries(checks)) if (!isValid) throw refusal('purchase_composition_invalid', {field});
}

/** Whether anything is at `path`, a link to nothing too. A path that cannot be looked at is left to the client's own refusal. */
const isTaken = path => { try { return !!lstatSync(path, {throwIfNoEntry: false}); } catch { return false; } };

/**
 * Opens the wallet's one journal file at the absolute `path`. Call it under the wallet lock. `journalIdentity` is the identity the purchase
 * journal records, and `recordIdentity(id)` commits a new one there and resolves it. The file is created only when there is neither an
 * identity nor anything at `path`, and the new journal is answered only after its identity is committed. A file without an identity, an identity without
 * its file, another file and a failed commit refuse purchase_wallet_journal_missing_reconciliation_required. The file is then closed and
 * kept as it is. The client's other options and its other refusals pass unchanged.
 */
export async function openWalletJournal({path, journalIdentity, recordIdentity, ...options} = {}) {
  const isKnown = journalIdentity !== undefined;
  requireAll({path: isText(path) && isAbsolute(path), journalIdentity: !isKnown || /^[0-9a-f]{32}$/.test(journalIdentity),
    recordIdentity: isKnown || typeof recordIdentity === 'function'});
  if (isKnown) {
    try { return openDurableWalletJournal({...options, path, mode: 'open', expectedJournalId: journalIdentity}); } catch (cause) {
      throw ['journal-absent', 'journal-integrity'].includes(cause.code) ? refusal(RECONCILE, null, cause) : cause;
    }
  }
  if (isTaken(path)) throw refusal(RECONCILE);
  let journal;
  try { journal = openDurableWalletJournal({...options, path, mode: 'create', expectedJournalId: undefined}); } catch (cause) {
    // Another creator was faster, or is still writing.
    throw ['journal-exists', 'journal-busy', 'journal-integrity'].includes(cause.code) ? refusal(RECONCILE, null, cause) : cause;
  }
  try {
    if (await recordIdentity(journal.journalId) !== journal.journalId) throw refusal(RECONCILE);
    return journal;
  } catch (error) {
    try { journal.close(); } catch { /* the first error says why */ }
    throw error?.code === RECONCILE ? error : refusal(RECONCILE, null, error);
  }
}

const TRANSFER_CLAIMS = 'devnet/transfer-claims/';
/**
 * Builds `walletRows(work)`, which resolves what `work(rows)` returns, run with the wallet's lane held. `rows` is every record of the wallet's
 * journal, or null while a transfer is claimed for a signature. The empty list that a released claim leaves behind is no record. A lane or a
 * journal that cannot be read rejects.
 */
export function createWalletRows({durableJournal, walletIdentity: {network, chainIdentity, address}}) {
  const lane = nativeWalletLaneKey({network, chainIdentity}, address);
  return work => durableJournal.withOwnedOrAcquiredLane(lane, async () => {
    const rows = (await durableJournal.entries()).filter(([key, value]) => !(key.startsWith(TRANSFER_CLAIMS) && value?.claims?.length === 0));
    return work(rows.some(([key]) => key.startsWith(TRANSFER_CLAIMS)) ? null : rows);
  });
}

/**
 * A reader of every dispatch record of one wallet, whatever purchase or pass it is filed under: the client files an order record under the
 * pass that sends it, and not under its purchase. Call it while `withEffectHistory` holds the lane, after its `readChecked()` checked them all.
 */
export function createWalletRecords({durableJournal, walletIdentity: {network, chainIdentity, address}}) {
  const lane = nativeWalletLaneKey({network, chainIdentity}, address);
  return async () => (await durableJournal.entries()).map(([, record]) => record).filter(record => record?.lane === lane && isText(record.artifactHash));
}

const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

/** The pinned client's key call records the finalized transaction, including its reference block. */
export function calledKey(row) {
  return row?.stage === 'key-called' && Object.keys(row).length === 6 && digest(row.requestHash) && digest(row.hash)
    && isText(row.requestId) && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(row.requestId)
    && Number.isSafeInteger(row.nonce) && row.nonce > 0 && Number.isSafeInteger(row.referenceBlock) && row.referenceBlock >= 0;
}

/** The two client key rows that precede or exclude a call. Unknown fields or a partial row prove nothing. */
export function beforeKey(row) {
  if (!digest(row?.requestHash)) return false;
  if (row.stage === 'key-closed') return Object.keys(row).length === 2;
  return row.stage === 'request-taken' && Object.keys(row).length === 4 && Number.isSafeInteger(row.nonce) && row.nonce > 0
    && isText(row.requestId);
}

/** A stop can leave the key call as the only evidence of signing. Only a missing row or this very request before the key answers false. */
export function createKeyCalls({durableJournal, walletIdentity: {network, chainIdentity, address}}) {
  return Object.freeze({
    wallet: Object.freeze({wallet: address, walletJournalId: durableJournal.journalId, network, chainIdentity}),
    // The pinned client holds this lock across submitAgreement, including the host's claim and the wallet call.
    // inspectLocks checks the process lease in this journal's directory. Absence of the lock proves nothing.
    exited(purchaseId) {
      return durableJournal.inspectLocks().some(lock => lock.key === 'plugin/agreement/' + purchaseId && lock.holder === 'exited');
    },
    async called({nativeAddress, requestHash, nonce}, restart) {
      const row = await durableJournal.get(walletLaneKey(JSON.stringify([network, chainIdentity, address, nativeAddress])));
      if (row === undefined) return false;
      if (restart === 'untaken') return null;
      // A keyless restart cannot retire a taken request. Leave the exited holder's lock in place.
      if (restart && row?.stage === 'request-taken') return null;
      if (!requestHash || row?.requestHash !== requestHash || (row?.stage !== 'key-closed' && row?.nonce !== nonce)) return null;
      if (calledKey(row)) return true;
      return beforeKey(row) ? false : null;
    },
  });
}

/**
 * The four read-only ports of a recovery: `operation` and `history` of the saved purchase, `withEffectHistory(purchaseId, stage, work)`, which
 * runs `work` with the client's checked records of that purchase while the wallet's lane is held, and `passiveVerification(purchaseId, stage)`,
 * the client's own answer from the chain. Both use the ID of the saved operation, and refuse purchase_composition_invalid without one. The
 * same code refuses a missing input or an installed client without these functions. Everything the client answers or refuses passes unchanged.
 */
export function createRecoveryReaders({readers, durableJournal, walletIdentity, service, accountId, closeSignal} = {}) {
  const {network, chainIdentity, address} = walletIdentity ?? {}, {withCheckedOperationHistory, verifyDealPassive} = client;
  requireAll({readers: typeof readers?.operation === 'function' && typeof readers.history === 'function', durableJournal: isObject(durableJournal),
    walletIdentity: [network, chainIdentity, address].every(isText), service: isObject(service), accountId: isText(accountId),
    closeSignal: closeSignal instanceof AbortSignal, withCheckedOperationHistory: typeof withCheckedOperationHistory === 'function',
    verifyDealPassive: typeof verifyDealPassive === 'function'});
  const lane = nativeWalletLaneKey({network, chainIdentity}, address);
  function operationIdOf(purchaseId) {
    const id = readers.operation(purchaseId)?.id;
    requireAll({operation: isText(id)});
    return id;
  }
  return Object.freeze({
    operation: purchaseId => readers.operation(purchaseId),
    history: purchaseId => readers.history(purchaseId),
    withEffectHistory: async (purchaseId, stage, work) => withCheckedOperationHistory({journal: durableJournal, lane, operationId: operationIdOf(purchaseId)}, work),
    passiveVerification: async (purchaseId, stage, {signal, full, paymentMs} = {}) => verifyDealPassive({
      service, accountId, operationId: operationIdOf(purchaseId), stage,
      signal: signal ? AbortSignal.any([closeSignal, signal]) : closeSignal,
      ...(stage === 'anchor' || full ? {timeoutMs: 60_000} : paymentMs && {timeoutMs: paymentMs}),
    }),
  });
}
