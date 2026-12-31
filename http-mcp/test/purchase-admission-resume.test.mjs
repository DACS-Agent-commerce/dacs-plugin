import test from 'node:test';
import assert from 'node:assert/strict';
import { savedDisplayView, UNAVAILABLE_DISPLAY } from '../src/portal/saved-purchase-display.mjs';
import { strictSavedStateView } from '../src/portal/saved-purchase-fields.mjs';
import {
  nextForModel, paymentUnknownText, purchaseModelFacts, purchaseRefusalText, selectPurchaseRead,
} from '../src/portal/purchase-resume.mjs';

function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

// Frozen projector outputs from the DACS SDK, packages/dacs-client/test/
// purchase-display.test.mjs:9–123 (examples), 376–428 (expiry, stops and modes),
// 637–646 (unpaid), and purchase-display-facts.test.mjs:640–652 (expired challenge
// applied to the same test job). Each spread below changes only the differing fields.
const tx = 'a'.repeat(64);
const payload = 'b'.repeat(64);
const now = '2026-03-15T12:00:00.000Z';
const pay = freeze({
  format: 'purchase-display/v1', operationId: 'pur_0123456789abcdef', jobId: 'job_display', revision: 7,
  listingId: 'listing_display', listingVersion: 1, buyer: 'buyer.example', seller: 'seller.example',
  account: 'account_display', network: 'testnet', chain: '1'.repeat(64), profile: 'dacs-tp-1',
  commitmentSigner: 'seller.example', status: 'awaiting_approval', stage: 'seller-committed',
  versionMatch: {
    state: 'matched', base: 'seller.example', revision: '1', admittedAt: now, why: null,
    words: 'You added this seller for this version, and it has proven who it is.',
  },
  credentials: {
    state: 'read',
    items: [
      {
        claim: 'store.example', standing: 'checked', result: 'pass', reason: 'authenticated', note: null,
        provenAt: '2026-03-01T10:00:00.000Z', validUntil: '2026-03-31T10:00:00.000Z', checkedAt: now,
        words: 'Proven. store.example was linked to this Demos account on 1 March 2026. The Demos network checked it then.',
        detail: 'You accept checks up to 30 days old. This one counts until 31 March 2026.',
      },
      {
        claim: 'other.example', standing: 'checked', result: 'fail', reason: 'record-differs', note: null,
        provenAt: null, validUntil: null, checkedAt: now,
        words: "Checked, and not right. The proven record doesn't match what the seller says.", detail: null,
      },
      {
        claim: 'books.example', standing: 'checked', result: 'error', reason: 'check-failed', note: null,
        provenAt: null, validUntil: null, checkedAt: now, words: "Couldn't be checked now.", detail: null,
      },
      {
        claim: 'music.example', standing: 'checked', result: 'indeterminate', reason: 'record-not-provable',
        note: null, provenAt: null, validUntil: null, checkedAt: now, words: "Couldn't be checked now.",
        detail: null,
      },
      {
        claim: '@shop', standing: 'claimed', result: null, reason: null, note: 'listed', provenAt: null,
        validUntil: null, checkedAt: now,
        words: 'Claimed only. The seller says this is its account. There is no check for it yet. One Demos node lists this account for the seller.',
        detail: null,
      },
    ],
    notGiven: [ 'lei' ],
  },
  required: [],
  buyerAboutSeller: {
    evaluator: 'buyer.example', subject: 'seller.example', requirementHash: null, signer: 'buyer.example',
    control: 'proved', checked: 'nothing', state: 'recorded', result: 'passed', receipt: 'c'.repeat(64),
    why: null,
  },
  sellerAboutBuyer: {
    evaluator: 'seller.example', subject: 'buyer.example', requirementHash: null, signer: 'seller.example',
    control: 'proved', checked: 'nothing', state: 'recorded', result: 'passed', receipt: 'd'.repeat(64),
    why: null,
  },
  payment: {
    state: 'not started', payer: 'buyer.example', recipient: 'payee.example', asset: 'DEM', principalOs: '100',
    feeCapOs: '3', maximumDebitOs: '103', txHash: 'none yet',
  },
  delivery: 'not due', payloadHash: 'none yet', audit: 'pending',
  review: { step: 'Pay', hash: '3'.repeat(64), expiresAt: '2026-03-15T12:05:00.000Z' }, actions: [ 'review Pay' ],
  problem: null, reason: null, next: 'Review Pay on the local page.',
});
const start = freeze({
  ...pay, revision: 1, commitmentSigner: null, status: 'agreement_pending', stage: 'identity',
  versionMatch: {
    state: 'expected', base: 'seller.example', revision: '1', admittedAt: null, why: null,
    words: 'You added this seller for this version. It has not proven yet who it is.',
  },
  credentials: { state: 'not yet', items: [], notGiven: [] },
  buyerAboutSeller: {
    evaluator: 'buyer.example', subject: 'seller.example', requirementHash: null, signer: null,
    control: 'unknown', checked: null, state: 'absent', result: 'absent', receipt: null, why: null,
  },
  sellerAboutBuyer: {
    evaluator: 'seller.example', subject: 'buyer.example', requirementHash: null, signer: null,
    control: 'unknown', checked: null, state: 'absent', result: 'absent', receipt: null, why: null,
  },
  review: { step: 'Start', hash: '2'.repeat(64), expiresAt: '2026-03-15T12:05:00.000Z' },
  actions: [ 'review Start' ], next: 'Review Start on the local page.',
});
const paid = freeze({
  ...pay, status: 'settled_verified', stage: 'payment-observed',
  versionMatch: {
    state: 'ended', base: null, revision: null, admittedAt: null, why: 'ADMISSION-NOT-LISTED',
    words: 'This seller is no longer on your own list.',
  },
  payment: {
    state: 'paid', payer: 'buyer.example', recipient: 'payee.example', asset: 'DEM', principalOs: '100',
    feeCapOs: '3', maximumDebitOs: '103', txHash: tx,
  },
  delivery: 'verified', payloadHash: payload, review: null, actions: [ 'check status', 'fetch delivery' ],
  problem: {
    code: 'delivery_pending', cause: 'unavailable', effect: 'possible', next: 'wait', reason: 'Audit pending.',
  },
  next: 'Read delivery.',
});
const waiting = freeze({
  ...start, revision: 2, review: null, actions: [ 'check status' ],
  problem: { code: 'seller_effect_pending', cause: 'unavailable', effect: 'possible', next: 'wait' },
  reason: 'The seller is still waiting for your check to finish. Nothing failed and nothing was paid; your purchase stays open while we try again.',
  next: 'Check status.',
});
const undecided = freeze({
  ...pay,
  sellerAboutBuyer: {
    evaluator: 'seller.example', subject: 'buyer.example', requirementHash: null, signer: null,
    control: 'unknown', checked: null, state: 'undecided', result: 'indeterminate', receipt: null, why: null,
  },
  review: null, actions: [ 'check status' ], reason: 'The evaluator signed two different results.',
  next: 'Check status.',
});
const handoff = freeze({
  ...pay, status: 'payment_handoff',
  payment: {
    state: 'possible', payer: 'buyer.example', recipient: 'payee.example', asset: 'DEM', principalOs: '100',
    feeCapOs: '3', maximumDebitOs: '103', txHash: null,
  },
  delivery: 'unknown', payloadHash: null, review: null, actions: [ 'check status' ],
  reason: "We can't tell yet whether a payment was sent, so this purchase stays open while we look it up. Don't pay again.",
  next: 'Check payment status and your wallet. Do not pay again. Keep your order number: pur_0123456789abcdef.',
});
const unpaid = freeze({
  ...pay, status: 'cancelled',
  payment: {
    state: 'unpaid', payer: 'buyer.example', recipient: 'payee.example', asset: 'DEM', principalOs: '100',
    feeCapOs: '3', maximumDebitOs: '103', txHash: 'none yet',
  },
  review: null, actions: [ 'check status' ],
  problem: { code: 'seller_effect_pending', cause: 'unavailable', effect: 'possible', next: 'stop' },
  reason: 'the buyer cancelled', next: 'Check status.',
});
const restart = freeze({
  ...unpaid, status: 'agreement_rejected', stage: 'bootstrap-failed', actions: [ 'start again' ], problem: null,
  reason: "The seller's challenge expired.",
  next: "The seller's challenge expired. Nothing was paid. Start a new purchase when you are ready.",
});
const expired = freeze({
  ...pay, review: null, actions: [ 'check status' ], reason: 'Approval expired',
  next: "The time for this purchase is over. First check its payment status and your wallet's history. Prepare a new purchase only if neither shows a payment for this one.",
});
const unknown = freeze({
  ...handoff, status: 'awaiting_approval',
  payment: {
    state: 'unknown', payer: 'buyer.example', recipient: 'payee.example', asset: 'DEM', principalOs: '100',
    feeCapOs: '3', maximumDebitOs: '103', txHash: null,
  },
  audit: 'unknown', reason: 'Historical purchase',
  next: 'Payment status: unknown. Do not pay again. Keep your order number: pur_0123456789abcdef.',
});
const stopped = freeze({
  ...pay, review: null, actions: [ 'check status' ], reason: 'Purchase stopped', next: 'Check status.',
});
const earlier = freeze({
  ...paid,
  versionMatch: {
    state: 'matched', base: 'seller.example', revision: '1', admittedAt: now, why: null,
    words: 'You added this seller for this version, and it has proven who it is.',
  },
  problem: null, reason: 'PROFILE-JOB-HELD',
});
const unavailable = freeze({
  format: 'purchase-display/v1', reason: 'Verification unavailable', actions: [], next: 'Check status.',
});

const { operationId, jobId } = pay;
const expected = freeze({ operationId, jobId });
const shown = freeze({ available: true, hash: payload });
const order = 'Keep your order number: ' + operationId + '.';
const unknownText = 'Payment status: unknown. Do not pay again. ' + order;
const examples = { start, pay, paid, waiting, undecided, handoff, unpaid, restart, expired, unknown, stopped, earlier };

function change(display, changes) {
  const result = structuredClone(display);
  for (const [path, value] of Object.entries(changes)) {
    const keys = path.split('.');
    const key = keys.pop();
    const parent = keys.reduce((object, part) => object[part], result);
    if (value === undefined) delete parent[key];
    else parent[key] = value;
  }
  return freeze(result);
}

function frozenTree(value) {
  if (value && typeof value === 'object') {
    assert.ok(Object.isFrozen(value));
    Object.values(value).forEach(frozenTree);
  }
}

function accepts(display) {
  const binding = { ...expected, revision: display.revision };
  const saved = savedDisplayView(display, binding);
  assert.deepEqual(saved, { ok: true, display, missing: null });
  assert.notEqual(saved.display, display);
  assert.notEqual(saved.display.credentials, display.credentials);
  frozenTree(saved);
  const reopened = selectPurchaseRead(undefined, display, binding);
  assert.deepEqual(reopened, { source: 'current', checked: saved, staleSuppressed: false });
  const duplicate = selectPurchaseRead(saved.display, display, binding);
  assert.deepEqual(duplicate, { source: 'retained', checked: saved, staleSuppressed: false });
  const model = purchaseModelFacts(display, binding);
  assert.deepEqual(model.display, display);
  assert.equal(model.next, display.next);
  assert.equal(model.protocolNext, model.next);
  assert.equal(model.canApprove, display.review !== null);
}

function refuses(display, path, binding = expected) {
  const saved = savedDisplayView(display, binding);
  assert.equal(saved.missing, path);
  assert.equal(saved.ok, false);
  assert.equal(saved.display, UNAVAILABLE_DISPLAY);
  assert.deepEqual(saved.display.actions, []);
  const selected = selectPurchaseRead(pay, display, binding);
  assert.deepEqual(selected, { source: 'current', checked: saved, staleSuppressed: true });
  const model = purchaseModelFacts(display, binding);
  assert.equal(model.display, UNAVAILABLE_DISPLAY);
  assert.equal(model.canApprove, false);
  assert.equal(model.next, paymentUnknownText(binding?.operationId));
  assert.equal(model.protocolNext, model.next);
}

test('reopening and duplicating each saved purchase preserves all its facts', async t => {
  for (const [name, display] of Object.entries(examples)) await t.test(name, () => accepts(display));
  assert.equal(pay.buyerAboutSeller.checked, 'nothing');
  accepts(change(start, { buyerAboutSeller: pay.buyerAboutSeller }));
  accepts(change(paid, { 'problem.reason': undefined }));
  const afterRestart = JSON.parse(JSON.stringify(paid));
  const result = savedDisplayView(afterRestart);
  afterRestart.credentials.items[0].words = 'changed';
  assert.deepEqual(result.display, paid);
  assert.deepEqual(result, savedDisplayView(paid));
});

test('saved status and stage values survive a restart without creating a review', () => {
  // The status and stage sets of src/dacs/purchase-display.mjs at the same SDK revision.
  for (const status of ['agreement_pending', 'awaiting_approval', 'approved']) accepts(change(stopped, { status }));
  for (const status of ['agreement_rejected', 'expired', 'terms_changed', 'cancelled', 'superseded']) {
    accepts(change(unpaid, { status, reason: 'the time is over' }));
  }
  for (const status of ['payment_handoff', 'broadcast_reported', 'payment_uncertain', 'settled_verified', 'payment_failed', 'payment_mismatch']) {
    accepts(change(handoff, { status }));
  }
  for (const stage of [null, 'seller-committed', 'payment-observed', 'native-payment-evidence-held', 'suspended', 'identity',
    'agreement-signing', 'agreement-anchored', 'committed', 'awaiting-claim', 'payment-evidenced', 'delivery-ready',
    'delivered', 'awaiting-countersignature', 'completed', 'bootstrap-failed', 'agreement-rejected', 'claim-rejected',
    'evidence-rejected', 'delivery-rejected', 'bundle-rejected']) accepts(change(unknown, { stage }));
});

test('each required field has a diagnostic and no partial display', async t => {
  const paths = new Set();
  function visit(value, prefix = '') {
    for (const [key, member] of Object.entries(value)) {
      const path = prefix + key;
      if (path === 'problem.reason') continue;
      if (!Array.isArray(value)) paths.add(path);
      if (member && typeof member === 'object') visit(member, path + '.');
    }
  }
  const whole = change(pay, { problem: paid.problem });
  assert.equal(Object.keys(whole).length, 29);
  visit(whole);
  for (const path of paths) await t.test(path, () => refuses(change(whole, { [path]: undefined }), path));
});

test('missing, short, unreadable and inherited facts cannot enable a review', () => {
  frozenTree(UNAVAILABLE_DISPLAY);
  assert.deepEqual(UNAVAILABLE_DISPLAY, unavailable);
  for (const value of [null, undefined, [], 0, 'display']) refuses(value, 'display');
  refuses(unavailable, 'unavailable');
  refuses(change(unavailable, { next: 'Review Pay.' }), 'short');
  refuses(change(unavailable, { actions: ['review Pay'] }), 'short');
  refuses(change(unavailable, { reason: undefined, extra: true }), 'short');
  refuses(change(pay, { format: 'purchase-display/v2' }), 'format');
  const inherited = structuredClone(pay);
  Object.setPrototypeOf(inherited.versionMatch, { base: inherited.versionMatch.base });
  delete inherited.versionMatch.base;
  refuses(freeze(inherited), 'versionMatch.base');
  const getter = structuredClone(pay);
  let reads = 0;
  Object.defineProperty(getter.payment, 'txHash', { get() { reads++; throw new Error('unreadable'); } });
  refuses(getter, 'payment.txHash');
  assert.equal(reads, 0);
  const hidden = structuredClone(pay);
  Object.defineProperty(hidden.review, 'token', { value: 'extra' });
  refuses(hidden, 'review.token');
  const sparse = structuredClone(pay);
  delete sparse.credentials.items[1];
  refuses(freeze(sparse), 'credentials.items.1');
  refuses(new Proxy(pay, { ownKeys() { throw new Error('unreadable'); } }), 'display');
});

test('operation, job and display revision bind separately from the protocol save count', () => {
  for (const [name, value] of Object.entries({ operationId: 'other', jobId: 'other', revision: 3 })) {
    refuses(pay, 'binding.' + name, { ...expected, [name]: value });
  }
  refuses(pay, 'binding.revision', { ...expected, revision: 8 });
  assert.equal(savedDisplayView(pay, false).missing, 'binding');
  assert.equal(purchaseModelFacts(pay, { ...expected, protocol: { revision: 3 } }).canApprove, true);
  assert.deepEqual(savedDisplayView(pay, expected).display, pay);
  assert.equal(savedDisplayView(change(pay, { revision: 0 }), { revision: 0 }).ok, true);
});

test('closed records and typed leaves identify the damaged fact', async t => {
  const cases = [
    ['signature', 'extra'], ['versionMatch.token', 'extra'], ['credentials.capability', 'extra'],
    ['credentials.items.0.replay', 'extra'], ['sellerAboutBuyer.challenge', 'extra'], ['payment.nonce', 'extra'],
    ['review.unknown', true], ['buyerAboutSeller.checked', 'all'], ['status', 'complete'], ['stage', 'complete'],
    ['revision', -1], ['revision', Number.MAX_SAFE_INTEGER + 1], ['listingVersion', 0], ['account', ''],
    ['reason', 'x'.repeat(4097)], ['network', '\ud800'], ['versionMatch.admittedAt', '2027-02-30T00:00:00.000Z'],
    ['review.expiresAt', '2027-03-01T00:00:00Z'], ['payment.feeCapOs', '03'], ['payment.principalOs', '1'.repeat(79)],
    ['credentials.items.0.result', 'verified'], ['credentials.items.0.provenAt', null],
    ['credentials.items.0.reason', null], ['credentials.items.0.note', 'listed'], ['credentials.items.4.result', 'fail'],
    ['credentials.items.4.note', null], ['credentials.items.4.provenAt', now], ['credentials.items.4.validUntil', now],
    ['credentials.items.0.words', 'a\nb'], ['credentials.notGiven.0', 'other'], ['credentials.notGiven', ['lei', 'lei']],
    ['required.0', 5], ['actions', ['review Pay', 'review Pay']], ['actions.0', 'pay'],
  ];
  for (const [index, [path, value]] of cases.entries()) {
    await t.test(index + ' ' + path, () => refuses(change(pay, { [path]: value }), path));
  }
  for (const path of ['problem.code', 'problem.reason']) refuses(change(paid, { [path]: 'a'.repeat(64) }), path);
  for (const reason of ['older-than-limit', 'proof-out-of-date']) {
    refuses(change(pay, { 'credentials.items.1.reason': reason, 'credentials.items.1.provenAt': null }), 'credentials.items.1.provenAt');
  }
  refuses(change(pay, { 'credentials.state': 'not yet' }), 'credentials.items');
  refuses(change(start, { 'credentials.notGiven': ['lei'] }), 'credentials.notGiven');
  accepts(change(paid, { reason: 'x'.repeat(4096) }));
});

test('each credential keeps its own result, words and order under all requirement states', () => {
  const literal = '<b>seller & buyer</b>';
  const items = [...pay.credentials.items.slice(0, 4), ...['listed', 'not-listed', 'not-read'].map(note => ({
    ...pay.credentials.items[4], note, detail: literal, words: 'Claimed ' + note,
  }))];
  for (const base of [unpaid, paid]) {
    for (const required of [[], null, ['One requirement.', 'Another requirement.']]) {
      const row = change(base, { 'credentials.items': items, required });
      accepts(row);
      assert.deepEqual(row.credentials.items.slice(0, 4).map(item => item.result), ['pass', 'fail', 'error', 'indeterminate']);
      assert.equal(purchaseModelFacts(row, expected).display.credentials.items[6].detail, literal);
    }
    accepts(change(base, { credentials: { state: 'unknown', items: [], notGiven: [] }, required: null }));
  }
});

test('version, parties, receipt and review must agree with the requested step', async t => {
  const cases = [
    [pay, { buyer: pay.seller }, 'seller'],
    [pay, { buyerAboutSeller: pay.sellerAboutBuyer }, 'buyerAboutSeller.evaluator'],
    [pay, { 'sellerAboutBuyer.subject': pay.seller }, 'sellerAboutBuyer.subject'],
    [pay, { 'sellerAboutBuyer.signer': pay.buyer }, 'sellerAboutBuyer.signer'],
    [pay, { 'buyerAboutSeller.checked': null }, 'buyerAboutSeller.checked'],
    [pay, { 'sellerAboutBuyer.receipt': null }, 'sellerAboutBuyer.receipt'],
    [start, { 'buyerAboutSeller.result': 'passed' }, 'buyerAboutSeller.receipt'],
    [start, { 'sellerAboutBuyer.signer': pay.seller }, 'sellerAboutBuyer.signer'],
    [start, { 'sellerAboutBuyer.state': 'failed-unsigned' }, 'sellerAboutBuyer.result'],
    [undecided, { 'sellerAboutBuyer.result': 'failed' }, 'sellerAboutBuyer.result'],
    [pay, { 'versionMatch.base': null }, 'versionMatch.base'],
    [pay, { 'versionMatch.revision': null }, 'versionMatch.revision'],
    [pay, { 'versionMatch.admittedAt': null }, 'versionMatch.admittedAt'],
    [start, { 'versionMatch.admittedAt': now }, 'versionMatch.admittedAt'],
    [paid, { 'versionMatch.why': null }, 'versionMatch.why'],
    [start, { versionMatch: paid.versionMatch }, 'versionMatch.state'],
    [pay, { versionMatch: start.versionMatch }, 'versionMatch.state'],
    [pay, { review: null }, 'review'],
    [start, { actions: ['review Pay'] }, 'actions'],
    [start, { actions: ['review Start', 'check status'] }, 'actions'],
    [handoff, { review: pay.review, actions: pay.actions }, 'payment.state'],
    [pay, { status: 'approved' }, 'status'],
    [pay, { status: 'cancelled' }, 'status'],
    [pay, { 'buyerAboutSeller.result': 'failed' }, 'review'],
    [pay, { commitmentSigner: null }, 'commitmentSigner'],
    [pay, { 'payment.payer': null }, 'payment.payer'],
    [pay, { 'payment.asset': null }, 'payment.asset'],
    [pay, { 'payment.maximumDebitOs': '104' }, 'payment.maximumDebitOs'],
  ];
  for (const [index, [base, changes, path]] of cases.entries()) {
    await t.test(index + ' ' + path, () => refuses(change(base, changes), path));
  }
  accepts(change(pay, { 'payment.principalOs': '9007199254740993', 'payment.maximumDebitOs': '9007199254740996' }));
});

// A verified delivery alongside a possible payment is an extension of the handoff example.
const settled = change(handoff, { status: 'settled_verified', delivery: 'verified', payloadHash: payload });

test('transaction evidence, delivery and closed purchase guidance cannot contradict payment', () => {
  for (const base of [start, unpaid]) {
    refuses(change(base, { 'payment.txHash': tx }), 'payment.txHash');
    for (const path of ['next', 'reason']) refuses(change(base, { [path]: unknownText }), 'next');
  }
  for (const status of ['payment_handoff', 'broadcast_reported', 'payment_uncertain', 'settled_verified', 'payment_failed', 'payment_mismatch']) {
    refuses(change(pay, { status }), 'status');
  }
  refuses(change(unpaid, { status: 'awaiting_approval' }), 'status');
  refuses(change(paid, { 'payment.txHash': null }), 'payment.txHash');
  refuses(change(paid, { next: unknownText }), 'next');
  refuses(change(handoff, { 'payment.txHash': 'none yet' }), 'payment.txHash');
  refuses(change(paid, { delivery: 'not due' }), 'delivery');
  refuses(change(settled, { payloadHash: null }), 'delivery');
  refuses(change(settled, { audit: 'verified' }), 'audit');
  for (const base of [pay, unpaid, unknown, handoff]) {
    refuses(change(base, { delivery: 'verified', payloadHash: payload }), 'delivery');
  }
  accepts(settled);
  for (const status of ['payment_uncertain', 'payment_failed', 'payment_mismatch']) {
    refuses(change(settled, { status }), 'delivery');
  }
  for (const base of [paid, handoff, unknown]) {
    for (const next of ['new-unpaid-job', 'stop']) refuses(change(base, { problem: { ...paid.problem, next } }), 'problem.next');
    for (const reason of ['the buyer cancelled', 'The terms changed before any payment was handed out, so this purchase has ended.']) {
      refuses(change(base, { reason }), 'reason');
    }
    for (const next of ['Prepare a new purchase.', 'Review Pay on the local page.', 'Nothing was paid.']) {
      refuses(change(base, { next: next + ' ' + order }), 'next');
    }
  }
  for (const base of [handoff, unknown]) refuses(change(base, { next: 'Do not pay again.' }), 'next');
  refuses(change(start, { reason: 'the buyer cancelled' }), 'reason');
  for (const reason of [
    'Another confirmed transaction from this wallet used the same sequence number, so this payment cannot execute. This purchase ended unpaid and your wallet is free for a new purchase.',
    'This signed payment expired without executing, so this purchase ended unpaid. Your wallet is free for a new purchase.',
  ]) {
    accepts(change(unpaid, { reason }));
    refuses(change(handoff, { reason }), 'reason');
  }
  for (const [path, value] of Object.entries({ status: 'cancelled', stage: 'identity', reason: null, actions: ['start again', 'check status'] })) {
    refuses(change(restart, { [path]: value }), 'actions');
  }
});

test('a concurrent change selects the whole current read even at equal revision', () => {
  const reversed = object => Object.fromEntries(Object.entries(object).reverse());
  const reordered = change(pay, { versionMatch: reversed(pay.versionMatch), payment: reversed(pay.payment) });
  assert.equal(selectPurchaseRead(pay, reordered, expected).source, 'retained');
  const due = change(paid, { delivery: 'due', payloadHash: null, next: 'Fetch delivery.' });
  const changed = [
    [start, paid],
    [pay, change(pay, { 'review.hash': '4'.repeat(64) })],
    [pay, change(pay, { 'credentials.items.0.detail': 'Changed' })],
    [pay, change(pay, { required: null })],
    [pay, stopped], [pay, expired], [pay, handoff], [due, paid],
    [change(paid, { audit: 'unknown' }), paid],
    [change(handoff, { 'payment.state': 'unknown' }), handoff],
    [paid, change(paid, { audit: 'verified' })], [paid, change(paid, { 'problem.reason': undefined })],
    [unavailable, pay], [change(paid, { jobId: 'other' }), pay],
    [change(paid, { revision: 8, operationId: 'other' }), pay],
    [change(paid, { revision: 8, account: 'other' }), pay],
  ];
  for (const [retained, current] of changed) {
    for (const binding of [expected, null]) {
      const result = selectPurchaseRead(retained, current, binding);
      assert.equal(result.staleSuppressed, true);
      assert.equal(result.source, 'current');
      assert.deepEqual(result.checked.display, current);
    }
  }
  assert.equal(selectPurchaseRead(paid, start, expected).source, 'retained');
  assert.deepEqual(selectPurchaseRead(paid, start, expected, { invalidated: true }), {
    source: 'current', checked: savedDisplayView(start), staleSuppressed: true,
  });
  assert.equal(selectPurchaseRead(pay, null, expected).checked.display, UNAVAILABLE_DISPLAY);
  assert.equal(selectPurchaseRead(paid, unavailable, expected).checked.display, UNAVAILABLE_DISPLAY);
  assert.equal(selectPurchaseRead(undefined, pay, expected).staleSuppressed, false);
});

test('missing reads use the host order number and warnings suppress links', () => {
  const warning = 'The host has stopped.';
  for (const row of [undefined, unavailable, change(pay, { review: null }), change(pay, { jobId: 'other' })]) {
    const model = purchaseModelFacts(row, expected);
    assert.equal(model.next, unknownText);
    assert.equal(model.protocolNext, unknownText);
    assert.equal(model.canApprove, false);
    assert.equal(model.display, UNAVAILABLE_DISPLAY);
  }
  for (const row of [undefined, unavailable, pay, start, handoff, paid, settled]) {
    const model = purchaseModelFacts(row, { ...expected, warning });
    assert.equal(model.next, [paid, settled].includes(row) ? row.next : warning);
    assert.equal(model.protocolNext, model.next);
    assert.equal(model.canApprove, false);
  }
  const ended = change(unpaid, { status: 'expired', reason: 'the time is over' });
  const noList = change(stopped, { versionMatch: { ...paid.versionMatch, state: 'unknown', why: null, words: 'Not known.' } });
  for (const row of [ended, noList, expired, handoff, paid]) {
    accepts(row);
    assert.equal(purchaseModelFacts(row, expected).canApprove, false);
  }
});

test('the seller wait is local to an open Start call with no payment or review', () => {
  const code = 'seller_start_waiting';
  const sentence = 'The seller is busy and has not started yet. Your wallet has signed only the request to start. Nothing was paid. Ask again with this purchase ID in a few minutes.';
  assert.equal(purchaseRefusalText(code, 'Start'), sentence);
  for (const step of [undefined, 'Pay']) assert.equal(purchaseRefusalText(code, step), 'Payment status: unknown. Do not pay again.');
  const options = { ...expected, waiting: code };
  assert.equal(purchaseModelFacts(waiting, options).next, sentence);
  assert.equal(purchaseModelFacts(waiting, expected).next, waiting.next);
  for (const row of [start, change(waiting, { status: 'approved' }), change(waiting, { status: 'expired' }),
    change(unknown, { status: 'agreement_pending' }), handoff, paid]) {
    assert.equal(nextForModel(savedDisplayView(row), options), row.next);
  }
  assert.equal(purchaseModelFacts(unavailable, options).next, unknownText);
  assert.equal(purchaseRefusalText('seller prose'), null);
  for (const refusal of ['admission_unknown', 'credential_state_unknown', 'proof_start_unknown', 'unresolved_payment']) {
    const text = purchaseRefusalText(refusal);
    assert.equal(typeof text, 'string');
    assert.doesNotMatch(text, /Nothing was paid/);
    assert.equal(purchaseRefusalText(refusal, 'Pay'), text);
  }
});

test('a verified report survives lost list access, missing reads and restarts unless a complete display contradicts it', () => {
  const noList = change(paid, { versionMatch: { ...paid.versionMatch, state: 'unknown', why: null, words: 'Not known.' } });
  const afterRestart = change(paid, { delivery: 'unknown', payloadHash: null, next: 'Check delivery status.' });
  for (const row of [paid, noList, afterRestart, settled, unavailable, undefined]) {
    if (row?.operationId) accepts(row);
    for (const proof of [shown, { ...shown, truncated: true }]) {
      const result = purchaseModelFacts(row, { ...expected, shown: proof });
      assert.equal(result.keepReport, true);
      assert.equal(result.canApprove, false);
    }
  }
  for (const row of [pay, change(paid, { payloadHash: tx }), change(paid, { delivery: 'due', payloadHash: null })]) {
    assert.equal(purchaseModelFacts(row, { ...expected, shown }).keepReport, false);
  }
  for (const proof of [null, { available: false, hash: payload }, { available: true }]) {
    assert.equal(purchaseModelFacts(paid, { ...expected, shown: proof }).keepReport, false);
  }
});

test('listed saved fields either survive whole or report their first missing or lossy path', () => {
  const strict = (value, members = ['a']) => strictSavedStateView(freeze(value), members);
  const a = { a: { text: 'a'.repeat(4096), items: [1, false, null] } };
  assert.deepEqual(strict(a), a);
  assert.deepEqual(strict(a, ['a.items']), { a: { items: a.a.items } });
  assert.equal(strict({ a: Array(4096).fill(null) }).a.length, 4096);
  assert.throws(() => strict(a, ['a', 'b']), /missing required saved field: b$/);
  assert.throws(() => strict(Object.create({ a: 1 })), /missing required saved field: a$/);
  assert.throws(() => strict({ token: 'value' }, ['token']), /missing required saved field: token$/);
  assert.throws(() => strict({ a: { token: null } }, ['a.token']), /missing required saved field: a\.token$/);
  const nested = { a: Array.from({ length: 8 }).reduce(value => ({ b: value }), {}) };
  for (const [value, path] of [
    [{ a: { b: [{ token: null }] } }, 'a.b.0.token'], [{ a: 'x'.repeat(4097) }, 'a'],
    [{ a: { b: undefined } }, 'a.b'], [{ a: Array(1) }, 'a.0'], [nested, 'a.b.b.b.b.b.b.b'],
    [{ a: Array(4097).fill(null) }, 'a'], [{ a: Object.fromEntries(Array.from({ length: 4097 }, (_, i) => [i, null])) }, 'a'],
  ]) assert.throws(() => strict(value), { message: 'saved field would be left out or cut: ' + path });
  const getter = { a: { get b() { throw new Error('unreadable'); } } };
  assert.throws(() => strictSavedStateView(getter, ['a']), /left out or cut: a\.b$/);
});
