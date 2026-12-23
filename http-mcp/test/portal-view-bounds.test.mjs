// Portal answers built from the client's saved state go through one projection: listed members only, signing
// and replay material omitted at any depth, and every saved string bounded.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/store/database.mjs';
import { SAVED_STRING_LIMIT } from '../src/portal/saved-state-view.mjs';
import { escapeJson, SELLER_REPORT_MAX } from '../src/mcp/seller-content.mjs';
import { modelPurchaseView } from '../src/mcp/purchase-model-view.mjs';
import { purchasedReportView } from '../public/portal/purchased-report.mjs';
import { reportProjection, rehash } from './helpers/purchased-report-dom.mjs';
import { purchaseOperation, purchaseService, startPortal } from './helpers/portal-world.mjs';

const SECRET_NAMES = ['signature', 'signedTransaction', 'signedBytes', 'privateKey', 'seed', 'mnemonic', 'capability', 'token', 'replay'];

function memberNames(value, names = new Set()) {
  if (value && typeof value === 'object') for (const [name, member] of Object.entries(value)) { names.add(name); memberNames(member, names); }
  return names;
}
function strings(value, found = []) {
  if (typeof value === 'string') found.push(value);
  else if (value && typeof value === 'object') for (const member of Object.values(value)) strings(member, found);
  return found;
}

test('a purchase view, status and readback answer built from saved state holding nested replay or signing material and a 70,000-character string omit the first and truncate the second, with a fixed member list', async (t) => {
  const long = 'L'.repeat(70_000);
  const base = purchaseOperation('op-relay', 'payment_handoff');
  const operation = {
    ...base,
    terms: { ...base.terms, listing: { listingId: 'listing-1', title: long, anchor: { signature: 'sig-in-terms' } }, unlistedMember: 'dropped',
      protocol: { jobId: 'job-1', replay: { body: 'replayable request' }, agreement: { signedBytes: 'aa', parts: [{ signedTransaction: { content: 'tx' }, note: long }] } } },
  };
  const evidence = { listingMode: 'simulated-fixture', next: long, protocol: { stage: 'paid', bundle: { buyerSignature: 'kept-name', signature: 'sig-in-evidence', token: 'tok' } }, unlistedEvidence: 'dropped' };
  const { service } = purchaseService({ operation, answers: { protocolRecheck: { operation }, reportWalletResult: { operation, verification: { outcome: 'pending' } } } });
  service.portalEvidence = () => evidence;
  const db = openDatabase(':memory:');
  const portal = await startPortal({ db, purchases: service });
  t.after(async () => { await portal.close(); db.close(); });

  for (const path of ['view', 'report', 'protocol/recheck']) {
    const answer = await portal.post(path, { txHash: 'a'.repeat(64) });
    assert.equal(answer.status, 200, path);
    const { terms, evidence: shown } = answer.body;
    for (const name of SECRET_NAMES) assert.equal(memberNames({ terms, shown }).has(name), false, `${path}: ${name}`);
    assert.equal(Object.hasOwn(terms, 'unlistedMember'), false);
    assert.equal(Object.hasOwn(shown, 'unlistedEvidence'), false);
    assert.equal(terms.buyer.wallet, base.terms.buyer.wallet);
    assert.equal(terms.protocol.jobId, 'job-1');
    assert.equal(shown.protocol.bundle.buyerSignature, 'kept-name');
    for (const value of strings({ terms, shown })) assert.ok(value.length <= SAVED_STRING_LIMIT + 32, `${path}: a ${value.length}-character string`);
    assert.ok(terms.listing.title.startsWith('LLLL') && terms.listing.title.length < long.length);
    assert.ok(shown.next.length < long.length);
    assert.doesNotMatch(JSON.stringify(answer.body), /sig-in-terms|sig-in-evidence|replayable request/);
  }
});

test('from the view route to the page, a delivered report is shown whole up to the report limit, named too long above it and refused when its bytes changed, while other long strings are still cut', async (t) => {
  const long = 'N'.repeat(5_000), cut = `${long.slice(0, SAVED_STRING_LIMIT)}…[truncated]`;
  let protocol;
  const { service } = purchaseService();
  service.portalEvidence = () => ({ next: long, protocol });
  const db = openDatabase(':memory:');
  const portal = await startPortal({ db, purchases: service, config: { showcaseReportView: true } });
  const switchedOff = await startPortal({ db, purchases: service });
  t.after(async () => { await portal.close(); await switchedOff.close(); db.close(); });
  const read = async (from = portal) => {
    const { status, body: { evidence } } = await from.post('view');
    assert.equal(status, 200);
    assert.equal(evidence.next, cut);
    assert.equal(evidence.protocol.delivery.evidenceHold.reason, cut);
    return { delivery: evidence.protocol.delivery, page: purchasedReportView(evidence.protocol) };
  };
  const reasonOf = (page) => page.rows.find(([label]) => label === 'Reason')?.[1];
  const deliver = (text, members = {}) => {
    protocol = reportProjection();
    protocol.delivery.evidenceHold.reason = long;
    Object.assign(protocol.delivery.report, members).content.text = text;
    return rehash(protocol).delivery;
  };

  const text = 'A long report. '.repeat(334).slice(0, 5_000);
  const { report, deliverableRef } = deliver(text);
  const { delivery, page } = await read();
  assert.equal(reasonOf(page), undefined);
  assert.equal(page.available, true);
  assert.equal(page.text, text);
  assert.equal(page.hash, deliverableRef.contentHash);
  assert.deepEqual(delivery.report, report);
  // The page shows a report only with the switch on; without it the answer is as before.
  assert.equal((await read(switchedOff)).delivery.report.content.text, `${text.slice(0, SAVED_STRING_LIMIT)}…[truncated]`);

  // Changed bytes arrive whole too, and the page refuses them.
  report.content.text = text.replace('long', 'lone');
  const changed = await read();
  assert.deepEqual(changed.delivery.report, report);
  assert.equal(changed.page.available, false);
  assert.match(reasonOf(changed.page), /The report bytes do not match the verified SHA-256/);

  // Of the signing members the hash leaves out only a top-level `signature`; without one of the others the report would not match.
  deliver(text, { signature: 'top-level', seed: 'hashed', extra: { signature: 'hashed' } });
  const members = await read();
  assert.equal(members.page.available, true);
  assert.equal(Object.hasOwn(members.delivery.report, 'signature'), false);
  assert.equal(protocol.delivery.report.signature, 'top-level');
  assert.deepEqual([members.delivery.report.seed, members.delivery.report.extra], ['hashed', { signature: 'hashed' }]);

  // Measured as the assistant's copy is: the escaped JSON, where `<` takes six units.
  deliver('');
  const room = SELLER_REPORT_MAX - escapeJson(protocol.delivery.report).length;
  const fitting = '<'.repeat(Math.floor(room / 6)) + 'x'.repeat(room % 6);
  deliver(fitting);
  assert.equal((await read()).page.text, fitting);
  deliver(`${fitting}x`);
  for (const status of ['delivery-ready', 'delivered', 'verified']) {
    protocol.delivery.status = status;
    const over = await read();
    assert.equal(Object.hasOwn(over.delivery, 'report'), false, status);
    assert.equal(over.page.available, false, status);
    assert.equal(reasonOf(over.page), JSON.stringify('The report is too long to show here. The assistant can read the beginning of it with the purchase status.'), status);
    // That sentence is true: the purchase status carries a verified preview, not the whole report.
    const preview = modelPurchaseView({ protocol }).protocol.delivery.report;
    assert.equal(preview.truncated, true, status);
    assert.ok(escapeJson(protocol.delivery.report).startsWith(JSON.parse(preview.text.split('\n')[1])), status);
  }
  // When the assistant's copy gives no preview, the page says only that the report is too long and promises nothing.
  for (const status of ['held', 'pending', undefined]) {
    protocol.delivery.status = status;
    assert.equal(modelPurchaseView({ protocol }).protocol.delivery.report, null, String(status));
    const held = await read();
    assert.equal(Object.hasOwn(held.delivery, 'report'), false, String(status));
    assert.equal(held.page.available, false, String(status));
    assert.equal(reasonOf(held.page), JSON.stringify('The report is too long to show here.'), String(status));
    assert.doesNotMatch(reasonOf(held.page), /assistant/, String(status));
  }
  protocol.delivery.status = 'delivery-ready';
  const savedAddress = protocol.delivery.anchorReceipt.nativeAddress;
  protocol.delivery.anchorReceipt.nativeAddress = '';
  assert.equal(modelPurchaseView({ protocol }).protocol.delivery.report, null);
  const noAddress = await read();
  assert.equal(Object.hasOwn(noAddress.delivery, 'report'), false);
  assert.equal(noAddress.page.available, false);
  assert.equal(reasonOf(noAddress.page), JSON.stringify('The report is too long to show here.'));
  assert.doesNotMatch(reasonOf(noAddress.page), /assistant/);
  protocol.delivery.anchorReceipt.nativeAddress = savedAddress;

  // A report above the limit whose bytes do not match its verified SHA-256 says so, and promises no preview.
  protocol.delivery.report.content.text += 'x';
  const unverified = await read();
  assert.equal(modelPurchaseView({ protocol }).protocol.delivery.report, null);
  assert.equal(Object.hasOwn(unverified.delivery, 'report'), false);
  assert.equal(unverified.page.available, false);
  assert.equal(reasonOf(unverified.page), JSON.stringify('The report bytes do not match the verified SHA-256, so they are not shown.'));
  assert.doesNotMatch(reasonOf(unverified.page), /assistant/);

  // An unshaped report above the limit gets neither a preview promise nor a hash-mismatch reason; spoofed flags are stripped.
  protocol.delivery.report.kind = 'other';
  // The shorter kind must not bring the report back under the limit.
  protocol.delivery.report.content.text += 'x'.repeat(100);
  assert.ok(escapeJson(protocol.delivery.report).length > SELLER_REPORT_MAX);
  protocol.delivery.reportOmitted = 'preview';
  const unshaped = await read();
  assert.equal(Object.hasOwn(unshaped.delivery, 'report'), false);
  assert.equal(Object.hasOwn(unshaped.delivery, 'reportOmitted'), false);
  assert.equal(reasonOf(unshaped.page), 'The current status has no verified report projection.');
});

test('a delivered report holding a BigInt is left out without failing the portal view route', async (t) => {
  const protocol = reportProjection();
  protocol.delivery.report.extra = 1n;
  const { service } = purchaseService();
  service.portalEvidence = () => ({ protocol });
  const db = openDatabase(':memory:');
  const portal = await startPortal({ db, purchases: service, config: { showcaseReportView: true } });
  t.after(async () => { await portal.close(); db.close(); });

  const answer = await portal.post('view');
  assert.equal(answer.status, 200);
  assert.equal(Object.hasOwn(answer.body.evidence.protocol.delivery, 'report'), false);
  assert.equal(purchasedReportView(answer.body.evidence.protocol).available, false);
});

test('removing top-level signature from the portal copy leaves the client saved report unchanged', async (t) => {
  const protocol = reportProjection();
  protocol.delivery.report.signature = 'top-level-signature';
  rehash(protocol);
  const saved = protocol.delivery.report;
  const { service } = purchaseService();
  service.portalEvidence = () => ({ protocol });
  const db = openDatabase(':memory:');
  const portal = await startPortal({ db, purchases: service, config: { showcaseReportView: true } });
  t.after(async () => { await portal.close(); db.close(); });

  const answer = await portal.post('view');
  assert.equal(answer.status, 200);
  assert.equal(Object.hasOwn(answer.body.evidence.protocol.delivery.report, 'signature'), false);
  assert.equal(saved.signature, 'top-level-signature');
  assert.equal(purchasedReportView(answer.body.evidence.protocol).available, true);
});

test('a saved report that is a plain string is cut to the saved string limit, not sent uncut', async (t) => {
  const plain = 'S'.repeat(SAVED_STRING_LIMIT + 500);
  const protocol = reportProjection();
  protocol.delivery.report = plain;
  const { service } = purchaseService();
  service.portalEvidence = () => ({ protocol });
  const db = openDatabase(':memory:');
  const portal = await startPortal({ db, purchases: service, config: { showcaseReportView: true } });
  t.after(async () => { await portal.close(); db.close(); });

  const answer = await portal.post('view');
  assert.equal(answer.status, 200);
  assert.equal(answer.body.evidence.protocol.delivery.report, `${plain.slice(0, SAVED_STRING_LIMIT)}…[truncated]`);
  assert.equal(purchasedReportView(answer.body.evidence.protocol).available, false);
});
