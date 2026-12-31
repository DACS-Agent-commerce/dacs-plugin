// Read one complete saved display. No live checks, host state or clock enter this projection.
import { types } from 'node:util';
import { plain, SAVED_STRING_LIMIT } from './saved-purchase-fields.mjs';

export const DISPLAY_FORMAT = 'purchase-display/v1';
export const UNAVAILABLE_DISPLAY = Object.freeze({
  format: DISPLAY_FORMAT, reason: 'Verification unavailable', actions: Object.freeze([]), next: 'Check status.',
});

const HEX64 = /^[0-9a-f]{64}$/;
const CLOSED = ['agreement_rejected', 'expired', 'terms_changed', 'cancelled', 'superseded'];
const OPEN = ['agreement_pending', 'awaiting_approval', 'approved'];
const HANDED_OUT = ['payment_handoff', 'broadcast_reported', 'payment_uncertain', 'settled_verified', 'payment_failed', 'payment_mismatch'];

class Missing extends Error {}
function refuse(path) { throw new Missing(path); }

// Read each own data property once. Accessors cannot supply evidence.
function data(value, key, path) {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) refuse(path);
  return descriptor.value;
}

function record(fields, optional) {
  return (value, path) => {
    if (value === null || typeof value !== 'object' || types.isProxy(value) || Array.isArray(value)) refuse(path || 'display');
    const child = key => path ? path + '.' + key : key;
    const copy = {};
    for (const [key, read] of Object.entries(fields)) {
      if (key === optional && !Object.hasOwn(value, key)) continue;
      const name = child(key);
      copy[key] = read(data(value, key, name), name);
    }
    if (!plain(value)) refuse(path || 'display');
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== 'string' || !key) refuse(path || 'display');
      if (!Object.hasOwn(fields, key)) refuse(child(key));
    }
    return Object.freeze(copy);
  };
}

function list(read, unique = false) {
  return (value, path) => {
    if (types.isProxy(value) || !Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) refuse(path);
    const copy = [];
    for (let i = 0; i < value.length; i++) {
      const item = path + '.' + i;
      copy.push(read(data(value, i, item), item));
    }
    if (Reflect.ownKeys(value).length !== copy.length + 1 || (unique && new Set(copy).size !== copy.length)) refuse(path);
    return Object.freeze(copy);
  };
}

const nullable = read => (value, path) => value === null ? null : read(value, path);
const leaf = predicate => (value, path) => predicate(value) ? value : refuse(path);
const oneOf = (...values) => leaf(value => values.includes(value));
const isText = s => typeof s === 'string' && s.length > 0 && s.length <= SAVED_STRING_LIMIT && s.isWellFormed();
const text = leaf(isText);
const screen = leaf(s => isText(s) && /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]{1,600}$/u.test(s));
const amount = nullable(leaf(s => isText(s) && /^(?:0|[1-9][0-9]{0,77})$/.test(s)));
const time = leaf(s => isText(s) && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s)
  && Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s);

const version = record({
  state: oneOf('expected', 'matched', 'ended', 'unknown'), base: nullable(screen), revision: nullable(screen),
  admittedAt: nullable(time), why: nullable(text), words: text,
});
const credential = record({
  claim: screen, standing: oneOf('checked', 'claimed'), result: oneOf(null, 'pass', 'fail', 'indeterminate', 'error'),
  reason: nullable(text), note: oneOf(null, 'listed', 'not-listed', 'not-read'), provenAt: nullable(time),
  validUntil: nullable(time), checkedAt: nullable(time), words: screen, detail: nullable(screen),
});
const credentials = record({
  state: oneOf('read', 'not yet', 'unknown'), items: list(credential), notGiven: list(oneOf('domain', 'social', 'lei'), true),
});
const direction = record({
  evaluator: text, subject: text, requirementHash: nullable(text), signer: nullable(text), control: oneOf('proved', 'unknown'),
  checked: oneOf(null, 'nothing', 'requirement'),
  state: oneOf('recorded', 'failed-unsigned', 'absent', 'refused', 'undecided', 'unavailable'),
  result: oneOf('passed', 'passed-unproved', 'failed', 'indeterminate', 'error', 'absent', 'refused', 'unavailable', 'unsupported'),
  receipt: nullable(text), why: nullable(text),
});
const payment = record({
  state: oneOf('not started', 'unpaid', 'possible', 'unknown', 'paid'), payer: nullable(text), recipient: nullable(text),
  asset: oneOf(null, 'DEM'), principalOs: amount, feeCapOs: amount, maximumDebitOs: amount, txHash: nullable(text),
});
const problem = record({
  code: leaf(s => isText(s) && /^[A-Za-z][A-Za-z0-9._-]{0,41}$/.test(s)),
  cause: oneOf('invalid', 'conflict', 'missing', 'unavailable', 'unsupported', 'expired', 'denied'),
  effect: oneOf('none', 'possible', 'known'),
  next: oneOf('stop', 'read-only', 'wait', 'fresh-consent', 'new-unpaid-job', 'operator'),
  reason: leaf(s => isText(s) && /^(?!.*[^ ]{43})[ -~]{1,400}$/.test(s)),
}, 'reason');
const fullDisplay = record({
  format: oneOf(DISPLAY_FORMAT), operationId: text, jobId: text,
  revision: leaf(n => Number.isSafeInteger(n) && n >= 0),
  listingId: text, listingVersion: leaf(n => Number.isSafeInteger(n) && n > 0),
  buyer: text, seller: text, account: text, network: text, chain: text, profile: text, commitmentSigner: nullable(text),
  status: oneOf(...OPEN, ...CLOSED, ...HANDED_OUT),
  stage: oneOf(null, 'seller-committed', 'payment-observed', 'native-payment-evidence-held', 'suspended', 'identity',
    'agreement-signing', 'agreement-anchored', 'committed', 'awaiting-claim', 'payment-evidenced', 'delivery-ready',
    'delivered', 'awaiting-countersignature', 'completed', 'bootstrap-failed', 'agreement-rejected', 'claim-rejected',
    'evidence-rejected', 'delivery-rejected', 'bundle-rejected'),
  versionMatch: version, credentials, required: nullable(list(screen)), buyerAboutSeller: direction, sellerAboutBuyer: direction,
  payment, delivery: oneOf('not due', 'due', 'verified', 'unknown'), payloadHash: nullable(text),
  audit: oneOf('pending', 'verified', 'unknown'),
  review: nullable(record({ step: oneOf('Start', 'Pay'), hash: text, expiresAt: time })),
  actions: list(oneOf('review Start', 'review Pay', 'check status', 'fetch delivery', 'start again'), true),
  problem: nullable(problem), reason: nullable(text), next: text,
});

function checkVersion(m) {
  const known = m.state === 'expected' || m.state === 'matched';
  if (known && m.base === null) refuse('versionMatch.base');
  if (known && m.revision === null) refuse('versionMatch.revision');
  if ((known && m.why !== null) || (m.state === 'ended' && m.why === null)) refuse('versionMatch.why');
  if ((m.state === 'matched') !== (m.admittedAt !== null)) refuse('versionMatch.admittedAt');
}

function checkCredentials({ state, items, notGiven }) {
  if (state !== 'read' && items.length) refuse('credentials.items');
  if (state !== 'read' && notGiven.length) refuse('credentials.notGiven');
  for (const [index, item] of items.entries()) {
    const path = 'credentials.items.' + index + '.';
    const checked = item.standing === 'checked';
    if ((item.result !== null) !== checked) refuse(path + 'result');
    if ((item.reason !== null) !== checked) refuse(path + 'reason');
    if ((item.note === null) !== checked) refuse(path + 'note');
    const dated = item.result === 'pass' || ['proof-out-of-date', 'older-than-limit'].includes(item.reason);
    if ((dated && !item.provenAt) || (!checked && item.provenAt)) refuse(path + 'provenAt');
    if (!checked && item.validUntil) refuse(path + 'validUntil');
  }
}

function checkDirection(v, evaluator, subject, path) {
  if (v.evaluator !== evaluator) refuse(path + '.evaluator');
  if (v.subject !== subject) refuse(path + '.subject');
  const recorded = v.state === 'recorded';
  if (v.signer !== (recorded ? evaluator : null)) refuse(path + '.signer');
  if ((v.checked !== null) !== recorded) refuse(path + '.checked');
  if (recorded && v.why !== null) refuse(path + '.why');
  if (v.receipt !== null && (!recorded || !HEX64.test(v.receipt) || v.result === 'passed-unproved')) refuse(path + '.receipt');
  if (v.result === 'passed' && v.receipt === null) refuse(path + '.receipt');
  const allowed = {
    recorded: ['passed', 'passed-unproved', 'failed', 'indeterminate', 'error'],
    'failed-unsigned': ['failed'], absent: ['absent'], refused: ['refused', 'unsupported'],
    undecided: ['indeterminate'], unavailable: ['unavailable'],
  };
  if (!allowed[v.state].includes(v.result)) refuse(path + '.result');
}

const CLOSING_WORDS = /^(?:(?:closed|withdrawn) by us, reason: |the time is over$|the buyer cancelled$|another buyer was first$)|ended unpaid/i;
const NEW_PURCHASE_WORDS = /new purchase|prepare|buy again|nothing was paid|before any payment|on the local page/i;

function checkPayment(d) {
  const { state, txHash } = d.payment;
  const uncertain = state === 'possible' || state === 'unknown';
  const exposed = uncertain || state === 'paid';
  const settled = state === 'possible' && d.status === 'settled_verified';
  if (state === 'paid' && txHash === null) refuse('payment.txHash');
  if (exposed && txHash !== null && (state === 'unknown' || !HEX64.test(txHash))) refuse('payment.txHash');
  if (!exposed && txHash !== 'none yet') refuse('payment.txHash');
  if (!exposed && HANDED_OUT.includes(d.status)) refuse('status');
  if (state === 'unpaid' && !CLOSED.includes(d.status)) refuse('status');
  if (exposed && ['stop', 'new-unpaid-job'].includes(d.problem?.next)) refuse('problem.next');

  if (d.delivery === 'verified') {
    if ((state !== 'paid' && !settled) || !HEX64.test(d.payloadHash)) refuse('delivery');
  } else {
    if (!exposed && d.delivery !== 'not due') refuse('delivery');
    if (exposed && d.delivery === 'not due') refuse('delivery');
    if (uncertain && d.delivery !== 'unknown') refuse('delivery');
    if (d.payloadHash !== (exposed ? null : 'none yet')) refuse('payloadHash');
  }
  if (state !== 'paid') {
    if (!(settled && d.delivery === 'verified') && d.actions.includes('fetch delivery')) refuse('actions');
    if (d.audit === 'verified') refuse('audit');
  }
  if (d.actions.includes('start again') && (d.actions.length !== 1 || state !== 'unpaid'
    || d.status !== 'agreement_rejected' || d.stage !== 'bootstrap-failed' || d.reason !== "The seller's challenge expired.")) refuse('actions');

  for (const key of ['reason', 'next']) {
    const words = d[key] ?? '';
    if (state !== 'unpaid' && CLOSING_WORDS.test(words)) refuse(key);
    if (exposed && NEW_PURCHASE_WORDS.test(words)) refuse(key);
    if (!uncertain && /Payment status: unknown/i.test(words)) refuse('next');
  }
  if (uncertain && !d.next.includes('Keep your order number: ' + d.operationId + '.')) refuse('next');
}

function checkReview(d) {
  const { review, actions, payment, versionMatch, buyerAboutSeller: buyer, sellerAboutBuyer: seller } = d;
  if (!review) {
    if (actions.includes('review Start') || actions.includes('review Pay')) refuse('review');
    return;
  }
  if (actions.length !== 1 || actions[0] !== 'review ' + review.step) refuse('actions');
  if (payment.state !== 'not started') refuse('payment.state');
  if (!['agreement_pending', 'awaiting_approval'].includes(d.status)) refuse('status');
  if (d.reason !== null) refuse('reason');
  const start = review.step === 'Start';
  if (versionMatch.state !== 'matched' && !(start && versionMatch.state === 'expected')) refuse('versionMatch.state');
  if (start) {
    const pending = ['absent', 'passed-unproved', 'passed'];
    if (buyer.state !== 'failed-unsigned' && !pending.includes(buyer.result)) refuse('buyerAboutSeller.result');
    if (!pending.includes(seller.result)) refuse('sellerAboutBuyer.result');
    return;
  }
  if (buyer.result !== 'passed' || seller.result !== 'passed') refuse('review');
  if (!d.commitmentSigner) refuse('commitmentSigner');
  for (const field of ['payer', 'recipient', 'asset', 'principalOs', 'feeCapOs', 'maximumDebitOs']) {
    if (payment[field] === null) refuse('payment.' + field);
  }
  if (BigInt(payment.principalOs) + BigInt(payment.feeCapOs) !== BigInt(payment.maximumDebitOs)) refuse('payment.maximumDebitOs');
}

function checkBinding(d, expected) {
  if (expected === null) return;
  if (!plain(expected)) refuse('binding');
  for (const key of ['operationId', 'jobId', 'revision']) {
    if (!Object.hasOwn(expected, key)) continue;
    const value = data(expected, key, 'binding.' + key);
    if (value !== undefined && d[key] !== value) refuse('binding.' + key);
  }
}

const shortDisplay = record({
  format: oneOf(DISPLAY_FORMAT), reason: oneOf(UNAVAILABLE_DISPLAY.reason),
  actions: list(leaf(() => false)), next: oneOf(UNAVAILABLE_DISPLAY.next),
});

/** The diagnostic path is for the host. A refusal always has the same public display. */
export function savedDisplayView(value, expected = null) {
  let missing = 'display';
  try {
    if (!plain(value)) refuse('display');
    if (data(value, 'format', 'format') !== DISPLAY_FORMAT) refuse('format');
    if (Reflect.ownKeys(value).length === 4) {
      try { shortDisplay(value, ''); } catch { refuse('short'); }
      refuse('unavailable');
    }
    const display = fullDisplay(value, '');
    if (display.buyer === display.seller) refuse('seller');
    checkVersion(display.versionMatch);
    checkCredentials(display.credentials);
    checkDirection(display.buyerAboutSeller, display.buyer, display.seller, 'buyerAboutSeller');
    checkDirection(display.sellerAboutBuyer, display.seller, display.buyer, 'sellerAboutBuyer');
    checkPayment(display);
    checkReview(display);
    checkBinding(display, expected);
    return Object.freeze({ ok: true, display, missing: null });
  } catch (error) {
    if (error instanceof Missing) missing = error.message;
    return Object.freeze({ ok: false, display: UNAVAILABLE_DISPLAY, missing });
  }
}
