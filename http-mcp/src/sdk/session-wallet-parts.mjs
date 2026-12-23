// The wallet parts of each buyer session: the process wallet journal and one keyless source capability built over it.
//
// A buyer session's protocol and its wallet bridges take the same two references. The source holds no key and signs
// nothing; it reads the node at its own pinned endpoint, and that endpoint and network are the session's rpcUrl and
// network. Removing a session detaches its parts at once and closes its source once it exists. Closing the factory
// waits for every source it built to close; the journal and the node connection stay the caller's.
import { OperationError } from '@kynesyslabs/dacs-client';

const KEYLESS_SOURCE = Object.freeze({ part: 'keyless-purchase-source', name: 'createKeylessPurchaseSource' });

/**
 * Builds the session wallet parts over the process's `owner`, `stopped` stop check and `feeCeilingOs`.
 * `keylessPurchaseSource` and `missing` are the members readActivationSeams returned; `journalOf()` answers the bound
 * process journal or null. Returns a frozen `{ partsFor, closeSession, close }`:
 *
 * - `partsFor({ session, admission })` resolves the session's frozen `{ journal, sourceCapability, rpcUrl, network }`,
 *   building the source once per session key and sharing it with a later call. `rpcUrl` and `network` are the source's own
 *   pins. Rejects OperationError session_wallet_parts_closed after `close()`, sdk_part_missing when the keyless source part
 *   is missing, wallet_journal_unavailable before a journal is bound, and otherwise the source constructor's own error, in
 *   which case the session's parts are dropped so a later call builds again.
 * - `closeSession(session, before)` detaches the session's parts and resolves once its source has closed (or its build failed).
 * - `close(before)` refuses later sessions and resolves once every source built here has closed.
 *
 * `before` is what the caller closes first, such as a session's other source: detaching and refusing happen at once, and a
 * source closes only after `before` has settled.
 * Neither close rejects: a source close error is logged once as session_source_close_failed with its code as `cause`.
 */
export function createSessionWalletParts({ journalOf, owner, stopped, feeCeilingOs, keylessPurchaseSource, missing, logger }) {
  const absent = missing.find(({ part }) => part === KEYLESS_SOURCE.part) ?? (typeof keylessPurchaseSource === 'function' ? null : KEYLESS_SOURCE);
  const entries = new Map();
  const disposals = new Set();
  let closed = false;

  function warn(error) {
    try {
      // The logger drops a field named code, so the error's code is logged as its cause.
      logger.warn('session_source_close_failed', { cause: error?.code ?? 'unknown' });
    } catch { /* A failed log line must not fail the close. */ }
  }

  function dispose(entry, before) {
    if (!entry.disposal) {
      entry.disposal = Promise.allSettled([before]).then(() => entry.source).then((source) => source.close(), () => {}).catch(warn).finally(() => disposals.delete(entry.disposal));
      disposals.add(entry.disposal);
    }
    return entry.disposal;
  }

  async function partsFor({ session, admission }) {
    if (closed) throw new OperationError('session_wallet_parts_closed', 'the purchase sessions are closed');
    const existing = entries.get(session);
    if (existing) return existing.parts;
    if (absent) throw new OperationError('sdk_part_missing', `sdk_part_missing: ${absent.part} ${absent.name}`, { part: absent.part, name: absent.name });
    const journal = journalOf();
    if (!journal) throw new OperationError('wallet_journal_unavailable', 'no wallet journal is bound yet, so no purchase session can be built');
    const entry = {};
    entry.source = new Promise((resolve) => resolve(keylessPurchaseSource({ admission, owner, journal, stopped, feeCeilingOs })))
      .then(({ sourceCapability }) => sourceCapability);
    entry.parts = entry.source.then((sourceCapability) => Object.freeze({ journal, sourceCapability,
      rpcUrl: sourceCapability.pins.endpoint, network: sourceCapability.pins.network }));
    entries.set(session, entry);
    entry.parts.catch(() => {
      if (entries.get(session) === entry) entries.delete(session);
    });
    return entry.parts;
  }

  function closeSession(session, before) {
    const entry = entries.get(session);
    if (!entry) return Promise.resolve();
    entries.delete(session);
    return dispose(entry, before);
  }

  async function close(before) {
    closed = true;
    for (const session of [...entries.keys()]) closeSession(session, before);
    await Promise.all([...disposals]);
  }

  return Object.freeze({ partsFor, closeSession, close });
}
