// What the installed SDK packages do for a purchase, on one installed copy. The digest test compares that copy's archives with the
// other locks, so what holds here holds for every package that installs them. The cases are in helpers/installed-cases.mjs. A
// `control` runs a case again with one change to the client and expects it to fail.
import test from 'node:test';
import * as cases from './helpers/installed-cases.mjs';
import { assertCutFails } from './helpers/client-cut.mjs';

// Regression coverage: the client already refused a changed Demos SDK before this SDK commit.
test('the installed client loads the installed Demos SDK as reviewed and refuses a changed copy', cases.reviewedDemosSdk);

test('a purchase whose fees, gas and storage reach exactly 18 DEM goes on, one OS more is refused write-fee-cap, and a fee that rises before the CREATE is signed refuses with nothing signed', async t => {
  await t.test('the client names what is left for the payment', cases.namesPaymentCeiling);
  await t.test('exactly 18 DEM goes on and one OS more for each write is refused with nothing saved', cases.purchaseTotal);
  await t.test('a fee that rises before the CREATE is signed', cases.risingFee);
  await t.test('a node that reports an additional fee of 1 is refused at the start with nothing saved', cases.additionalFee);
});

test('a DEM Listing is payable on the approved testnet only: another pinned identity, no pinned identity and another live identity each keep it closed', async t => {
  await t.test('on the approved testnet it is payable', cases.payableOnTestnet);
  await t.test('with any other identity it is not', cases.closedElsewhere);
});

test("the installed client frees a wallet after an unsent Agreement and after a request that the host's record proves was never fetched, keeps one that was handed over, reads a withheld payment as not sent, saves a stop after superseded or payment_failed, and lets a declined payment be cancelled and the same wallet buy again", async t => {
  await t.test('an Agreement that never reached the wallet is released', cases.releasesUnsent);
  await t.test('an Agreement that was handed over is kept', cases.keepsHandedOver);
  await t.test('control: a client that releases a handed-over Agreement', () => assertCutFails({ name: 'keepsHandedOver', file: 'dacs/demos-sr2-adapter.mjs',
    from: "reject('agreement_handoff_issued', 'the Agreement handoff has already been issued');", to: ';', message: 'an Agreement that reached the wallet is not released' }));
  await t.test('a payment withheld before its send is read as not sent', cases.readsWithheld);
  await t.test('control: a client that never reads the withheld record', () => assertCutFails({ name: 'readsWithheld', file: 'devnet-demo/issued-readback.mjs',
    from: 'if (withheldBroadcast(intent) && await neverSent(', to: 'if (false && await neverSent(', message: 'the withheld payment is read as not sent' }));
  await t.test('a signed payment without that record stays uncertain', cases.keepsUnrecorded);
  await t.test("a request that the host's record proves was never fetched is released", cases.releasesUnfetched);
  await t.test('a stop after superseded or payment_failed is saved', cases.savesStop);
  await t.test('a declined payment can be cancelled', cases.cancelsDeclined);
  await t.test('a payment the wallet has claimed is not cancelled', cases.keepsClaimed);
});

test('a chat server CREATE is refused paid-write-limit-unsupported with nothing handed out, and the wallet double that keeps the limit signs once at the limit and never above it', async t => {
  await t.test('the wallet double keeps the limit', cases.doubleKeepsLimit);
  await t.test("the server's own wallet object is refused", cases.refusesUnlimitedWallet);
  await t.test('the client names the limit and the wallet double keeps it', cases.limitThroughClient);
});

test('the installed purchase service refuses a purchase without the Agreement mode before it prepares anything', async t => {
  await cases.needsAgreementMode(t);
  await t.test('control: a client that takes any purchase', () => assertCutFails({ name: 'needsAgreementMode', file: 'purchases.mjs',
    from: "if (mode === undefined) throw new OperationError('agreement_required'", to: "if (false) throw new OperationError('agreement_required'", message: 'a purchase without the Agreement mode is refused' }));
});
