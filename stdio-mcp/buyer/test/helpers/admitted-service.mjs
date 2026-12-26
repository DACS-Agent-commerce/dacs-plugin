// The real purchase service on the real journal and store of one fixture, for use inside a child process. The lock that opens the store
// is released before anything else runs.
import assert from 'node:assert/strict';
import { createPurchaseOperations } from '@kynesyslabs/dacs-client';
import { createPurchaseJournal } from '../../src/journal.mjs';
import { buildPurchaseService, openPurchaseStore, PURCHASE_HANDOFF_TTL_MS } from '../../src/purchase-store.mjs';
import { createAdmittedPurchaseInputs, zeroCounts } from './admitted-inputs.mjs';

const { PURCHASE_ADMISSION } = await import(new URL('./dacs/purchase-admission-state.mjs', import.meta.resolve('@kynesyslabs/dacs-client')).href);
export const refusal = code => Object.assign(new Error(code), { code });

/** Refuse a Node version without the client's purchase support, and a client whose purchases are held. */
export function requirePurchaseClient({ version = process.versions.node, admission = PURCHASE_ADMISSION } = {}) {
  const [major, minor, patch] = version.split('.').map(Number);
  if (!((major === 22 && (minor > 22 || (minor === 22 && patch >= 2))) || (major === 24 && minor >= 15))) throw refusal('runtime_unsupported');
  if (admission !== 'testnet-tp1') throw refusal('purchase_admission_held');
}

/** Only what another process can read: a value that JSON gives back unchanged. */
export function requirePlainData(value) {
  try { assert.deepStrictEqual(JSON.parse(JSON.stringify(value)), value); } catch { throw refusal('scenario_result_not_data'); }
  return value;
}

/** Open the journal, then the store under the wallet lock, and check that both name the same store. The lock is free on return and on a throw. */
async function openFixtureStore({ keystoreRealPath, databasePath, expectedIdentity, storeSetupFault }, clock, keep) {
  if (storeSetupFault !== undefined && storeSetupFault !== 'after-open') throw refusal('fixture_store_setup_failed');
  const journal = createPurchaseJournal({ keystorePath: keystoreRealPath });
  await journal.open();
  let opened, held;
  try {
    await journal.withLock(async owner => {
      held = owner;
      opened = keep(await openPurchaseStore({ owner, journal, keystoreRealPath, clock }));
      assert.equal(journal.isLive(owner), true);
      if (storeSetupFault) throw refusal('fixture_store_setup_failed');
    });
  } finally { if (held) assert.equal(journal.isLive(held), false, 'the opening lock is still held'); }
  const { store: named } = await journal.read(), { identity, path } = opened;
  if (named?.identity !== identity || !/^[0-9a-f]{32}$/.test(identity) || path !== databasePath || (expectedIdentity !== undefined && expectedIdentity !== identity)) {
    throw refusal('fixture_store_mismatch');
  }
  return { journal, storeProof: { keystoreRealPath, path, identity, journalIdentity: named.identity, ownerReleased: true } };
}

/**
 * Open everything for one scenario. `close()` ends the native source and then the store, each once and also when the other fails.
 * `ops` is a second handle on the same tables, for entries that a test writes itself. A failure carries `counts` and, once the store was
 * checked, `storeProof`.
 */
export async function openAdmittedService(job) {
  requirePurchaseClient();
  let now = job.clockStartMs ?? 1_900_000_000_000, opened, inputs, storeProof, isClosed = false;
  const clock = { now: () => now, advance(ms) { now += ms; } }, counts = { ...zeroCounts(), storeClose: 0 };
  async function close() {
    if (isClosed) return;
    isClosed = true;
    try {
      await inputs?.close();
      if (job.closeFault === 'source') throw refusal('fixture_source_close_failed');
    } finally { if (opened) { counts.storeClose++; opened.close(); } }
  }
  try {
    const found = await openFixtureStore(job, clock, store => { opened = store; return store; }), { journal } = found;
    storeProof = found.storeProof;
    const { listingId, version, seller, fixtureFaults, listingText, purchaseLimits } = job, { db, store, coordinates, savedPurchases } = opened;
    inputs = await createAdmittedPurchaseInputs({ clock, listingId, version, seller, counts, faults: fixtureFaults, listingText, purchaseLimits });
    const built = buildPurchaseService({ db, store, coordinates, ...inputs.options });
    const ops = createPurchaseOperations({ db, store, handoffSecret: 'test handle '.repeat(6), handoffTtlMs: PURCHASE_HANDOFF_TTL_MS, now: () => clock.now() });
    const fixture = { listing: inputs.listing, options: inputs.options, chainState: inputs.chainState, counts, storeProof, journal, clock, savedPurchases };
    return { scenario: { ...built, ops, db, store, job, fixture }, storeProof, counts, close };
  } catch (error) {
    await close().catch(() => {});
    throw Object.assign(error, { storeProof, counts });
  }
}
