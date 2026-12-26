// Browser approval driver for staged purchase Start dialogs (begin proof and Start approval).
// Inspects the single open embedded-wallet approval dialog, verifies every expected field,
// clicks the requested trusted button and resolves { kind, decision } only after dismissal.

import { canonicalize } from '@kynesyslabs/dacs';

const DECISIONS = new Set(['approve', 'reject']);
const KINDS = new Set(['proof', 'delegation']);

function requireString(value, name) {
  if (typeof value !== 'string' || !value) throw new TypeError(`driveStartApproval requires non-empty string ${name}`);
}

function validateExpected(expected) {
  if (!expected || typeof expected !== 'object') throw new TypeError('driveStartApproval requires expected object');
  if (!KINDS.has(expected.kind)) throw new TypeError(`unexpected approval kind: ${String(expected.kind)}`);
  for (const field of ['purchase', 'wallet', 'seller', 'jobId']) requireString(expected[field], `expected.${field}`);
  const pin = expected.listingPin;
  if (!pin || typeof pin !== 'object' || typeof pin.listingId !== 'string' || !Number.isSafeInteger(pin.version) || typeof pin.contentHash !== 'string') {
    throw new TypeError('driveStartApproval requires expected.listingPin { listingId, version, contentHash }');
  }
  if (expected.kind === 'proof') {
    for (const field of ['buyer', 'requestId', 'message']) requireString(expected[field], `expected.${field}`);
    if (!expected.scope || typeof expected.scope !== 'object') throw new TypeError('proof approval requires expected.scope');
    if (expected.expiresAt === undefined || expected.expiresAt === null) throw new TypeError('proof approval requires expected.expiresAt');
  } else {
    requireString(expected.sessionPublicKey, 'expected.sessionPublicKey');
    if (expected.notBefore === undefined || expected.expiresAt === undefined) throw new TypeError('delegation approval requires notBefore and expiresAt');
  }
}

function isoString(value) {
  if (typeof value === 'string') return value;
  if (Number.isSafeInteger(value)) return new Date(value).toISOString();
  throw new TypeError('expected timestamp must be an ISO string or safe integer');
}

function detectKind(content) {
  const isProof = content.includes('Step 1 of 2:') && content.includes('Exact proof:') && content.includes('Request ID:');
  const isDelegation = content.includes('Step 2 of 2:') && content.includes('App session key:');
  if (isProof && !isDelegation) return 'proof';
  if (isDelegation && !isProof) return 'delegation';
  throw new Error('could not unambiguously identify approval dialog kind from displayed content');
}

function requiredLines(expected) {
  const { listingPin: pin, purchase, seller } = expected;
  const common = [
    `Your wallet: ${expected.wallet}`,
    `Listing: ${pin.listingId}, version ${pin.version}`,
    `Listing hash: ${pin.contentHash}`,
    `Job: ${expected.jobId}`,
  ];
  if (expected.kind === 'proof') {
    return [
      ...common,
      `Step 1 of 2: Approve this session request proof (purchase ${purchase}).`,
      `Buyer: ${expected.buyer}`,
      `Seller: ${seller}`,
      `Request ID: ${expected.requestId}`,
      `Route: ${expected.scope.route}`,
      `Context scope hash: ${expected.scope.contextScopeHash}`,
      `Valid until: ${isoString(expected.expiresAt)}`,
      `Scope: ${canonicalize(expected.scope)}`,
      `Exact proof: ${expected.message}`,
    ];
  }
  return [
    ...common,
    `Step 2 of 2: Confirm this purchase start (purchase ${purchase}). Once the session request proof (step 1 of 2) is in place, this allows the wallet to sign the session delegation, identity presentation, DACS Agreement and Agreement record claim below; it does not send payment.`,
    `Seller DID: ${seller}`,
    `App session key: ${expected.sessionPublicKey}, for this seller, Listing and job only, from ${isoString(expected.notBefore)} until ${isoString(expected.expiresAt)}`,
  ];
}

/**
 * Drives one real embedded-wallet approval dialog on a Playwright page.
 * Verifies exactly one matching dialog is open and every expected value is displayed before clicking.
 * Never clicks Approve on a missing, extra, stale or mismatched dialog.
 */
export async function driveStartApproval({ page, expected, decision }) {
  if (!page || typeof page.locator !== 'function') throw new TypeError('driveStartApproval requires a Playwright page');
  if (!DECISIONS.has(decision)) throw new TypeError(`decision must be 'approve' or 'reject', got ${String(decision)}`);
  validateExpected(expected);

  const dialogs = page.locator('dialog.ew-approval[open]');
  const count = await dialogs.count();
  if (count !== 1) throw new Error(`expected exactly 1 open approval dialog, found ${count}`);

  const dialog = dialogs.first();
  const content = (await dialog.locator('.ew-approval-content').textContent()) ?? '';
  const observedKind = detectKind(content);
  if (observedKind !== expected.kind) {
    throw new Error(`dialog kind mismatch: expected ${expected.kind}, observed ${observedKind}`);
  }

  const lines = content.split('\n');
  for (const line of requiredLines(expected)) {
    const label = line.slice(0, line.indexOf(':') + 1);
    const matches = lines.filter((value) => value.startsWith(label));
    if (matches.length !== 1 || matches[0] !== line) {
      throw new Error(`approval dialog missing expected ${expected.kind} field ${label}`);
    }
  }

  const button = dialog.locator(`[data-approval="${decision}"]`);
  if ((await button.count()) !== 1) throw new Error(`approval dialog missing ${decision} button`);
  await button.click();
  await dialog.waitFor({ state: 'detached' });

  return { kind: observedKind, decision };
}
