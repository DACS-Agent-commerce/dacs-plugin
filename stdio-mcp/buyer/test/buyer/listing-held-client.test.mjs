// The four tools with a client whose purchases are held. A copy of the installed client, with nothing but its purchase switch changed, checks
// the Listing. It runs in a child with the test activation and the client hold hook, which leaves the copy alone: the store, the journal and
// the purchase service come from the installed client.
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { OUTWARD_REFUSALS, sellerData } from '../../src/seller-output.mjs';
import { LISTING } from '../helpers/admitted-inputs.mjs';
import { refusal, runRole } from '../helpers/server-runs.mjs';

const installed = dirname(dirname(fileURLToPath(import.meta.resolve('@kynesyslabs/dacs-client')))), SWITCH = 'src/dacs/purchase-admission-state.mjs';
/** The address of a copy of the installed client that reads its packages from the same place, with the given purchase switch. */
function clientCopy(t, admission) {
  const dir = mkdtempSync(join(tmpdir(), 'client-copy-')), copy = join(dir, 'client');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(installed, copy, { recursive: true });
  symlinkSync(dirname(dirname(installed)), join(dir, 'node_modules'));
  const before = readFileSync(join(copy, SWITCH), 'utf8'), after = before.replace(/PURCHASE_ADMISSION = '[^']*'/, `PURCHASE_ADMISSION = '${admission}'`);
  assert.ok(after.includes(`export const PURCHASE_ADMISSION = '${admission}';`));
  writeFileSync(join(copy, SWITCH), after);
  return pathToFileURL(join(copy, 'src/index.mjs')).href;
}
// The reader's own result, with a reason that is not the client's and the Directory fields that may be shown.
const shown = { evidenceMode: 'public-directory-read', verified: true, purchasable: true, fundedPurchaseAvailable: false, reason: 'shown_by_the_reader', directoryCause: 'directory_http_status', directoryStatus: 503 };
const message = 'Purchase actions are held: no coordinated Standard release and authenticated session/participant profile tuple is admitted.';
const NOTHING = { operations: 0, cards: 0, events: [], effects: 0 }, CHECKED = [['read', LISTING], ['verify', { ...LISTING, fresh: true }]];
const projected = {
  answer: {
    evidenceMode: sellerData(shown.evidenceMode), verified: sellerData(shown.verified), purchasable: false, fundedPurchaseAvailable: false,
    reason: sellerData(message), purchaseReason: sellerData(message), directoryCause: shown.directoryCause, directoryStatus: shown.directoryStatus,
    coordinates: sellerData(LISTING), isError: false,
  },
  touched: { listing: 1 }, reads: 0,
};

test('the installed held client projects profile_not_admitted as a non-purchasable Listing and refuses buy before approval.', async t => {
  assert.deepEqual(await runRole(t, 'otherClient', { shown, client: clientCopy(t, 'held') }), {
    seen: projected, shownBy: CHECKED,
    bought: { answer: refusal('profile_not_admitted'), touched: { listing: 1, byKey: 1 }, reads: 0 }, boughtBy: CHECKED, ...NOTHING,
  });
  // The same copy with its switch open passes that point: it goes on to read the Directory, which has no such Listing.
  const open = await runRole(t, 'otherClient', { shown, client: clientCopy(t, 'testnet-tp1') });
  for (const order of [open.shownBy, open.boughtBy]) assert.deepEqual(order, [...CHECKED, ['directory']]);
  assert.deepEqual([open.seen.answer, open.bought.answer], [{ code: 'listing_mismatch', isError: true }, refusal('listing_mismatch', { message: OUTWARD_REFUSALS.listing_mismatch })]);
});

test('with the default held activation buy refuses funded_purchase_unavailable before the client verifier or any approval', async t => {
  assert.deepEqual(await runRole(t, 'otherClient', { shown, client: clientCopy(t, 'held'), activation: 'held' }), {
    seen: projected, shownBy: CHECKED,
    bought: { answer: refusal('funded_purchase_unavailable'), touched: {}, reads: 0 }, boughtBy: [], ...NOTHING,
  });
});
