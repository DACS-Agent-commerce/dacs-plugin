import { savedAgreement } from './helpers/saved-agreement.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import * as client from '@kynesyslabs/dacs-client';
import http from 'node:http';
import express from 'express';
import { createPortalRouter } from '../src/portal/routes.mjs';
import { createRecoveryRows } from '../src/sdk/purchase-recovery.mjs';
import { openDatabase } from '../src/store/database.mjs';
import { SCOPES } from '../src/auth/scopes.mjs';
import { createMcpServerFactory } from '../src/mcp/server.mjs';
import { walletReleaseText } from '../src/sdk/purchase-refusals.mjs';
import { feeAdvice, numberUsed, supportsRetired } from './helpers/fetched-guidance.mjs';
import { createSignedRelayAdmission, paymentWindowEnd, PAYMENT_REPORT_MARGIN_MS, PAYMENT_WINDOW_ENDED } from '../src/wallet/signed-relay-admission.mjs';
import { Node, fakeDocument, flush } from './helpers/portal-auto-dom.mjs';
import { purchaseOperation, purchaseService, startPortal } from './helpers/portal-world.mjs';
import { BUYER, PUBLIC_ORIGIN, recordingLogger, seedPurchase, START } from './helpers/relay-world.mjs';

const iso = ms => new Date(ms).toISOString();
const minute = 60_000;

async function portal(t, status = 'awaiting_approval', { unsigned = false } = {}) {
  const operation = purchaseOperation('op-relay', status);
  const end = START + 6 * minute;
  operation.handoffExpiresAt = operation.expiresAt = iso(end);
  Object.assign(operation.terms, { approvalExpiresAt: iso(end), listing: { listingId: 'item', version: 1 } });
  operation.state = { protocol: { sessionCommandCapability: { expiresAt: end } } };
  const db = openDatabase(':memory:');
  const { service } = purchaseService({ operation });
  if (status === 'agreement_pending') {
    const planned = savedAgreement({ generatedAt: START });
    operation.terms.protocol = { jobId: planned.draft.jobId };
    Object.assign(operation.state.protocol, { stage: 'agreement-signing', revision: 7, planned,
      ...(!unsigned && { signatures: { agreement: 'TEST-signed' }, walletAnchorClaimed: true }) });
    service.portalEvidence = () => ({ protocol: { stage: 'agreement-signing', revision: 7, layers: {} } });
  }
  const createDelivery = status === 'agreement_pending' && !unsigned ? {
    forOperation: () => ({ id: 'TEST-delivery', state: 'claimed', retirement: null }),
    unsignedRequest: () => ({}),
  } : null;
  const server = await startPortal({ db, purchases: service, createDelivery });
  t.after(async () => { await server.close(); db.close(); });
  const read = async () => {
    const { status, body } = await server.post('view');
    assert.equal(status, 200);
    return body;
  };
  return { operation, db, read, end, createDelivery };
}

let renderSeq = 0;
async function render(t, view, paymentNote = null) {
  const document = fakeDocument();
  const storage = { getItem: key => key === 'dacs:payment:op-relay' ? paymentNote : null, setItem() {}, removeItem() {} };
  const globals = {
    document, Node, sessionStorage: storage, localStorage: storage,
    location: new URL('https://portal.example/portal/purchase/op-relay#t=example'),
    history: { replaceState() {} },
    window: { demos: { request: assert.fail }, addEventListener() {} },
    fetch: async path => Response.json(path.endsWith('/profile') ? { writes: 'off' } : view),
  };
  const saved = [];
  for (const [name, value] of Object.entries(globals)) {
    saved.push([name, Object.getOwnPropertyDescriptor(globalThis, name)]);
    Object.defineProperty(globalThis, name, { value, configurable: true });
  }
  try {
    await import(new URL(`../public/portal/portal.js?case=${encodeURIComponent(t.name)}&n=${++renderSeq}`, import.meta.url));
    await flush();
    const flow = document.getElementById('flow');
    assert.match(flow.text, /Listing hash/);
    return flow.text;
  } finally {
    for (const [name, original] of saved.reverse()) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
}

test('with six minutes left on the approval the payment time is over', async t => {
  const { operation, read, end } = await portal(t);
  t.mock.method(Date, 'now', () => START);
  const view = await read();
  const expected = end - 7 * minute;
  assert.equal(expected, START - minute);
  operation.terms.approvalExpiresAt = iso(end - 1);
  assert.equal((await read()).terms.paymentPossibleUntil, expected - 1);
  const text = await render(t, view);
  assert.match(text, /The payment time is over\. Cancel this purchase in ChatGPT and prepare a new one if you still want to buy\./);
  assert.doesNotMatch(text, /Approve before|Payment possible until|Approve exact terms/);
  assert.equal(view.terms.paymentPossibleUntil, expected);
  assert.equal(view.terms.approvalExpiresAt, iso(end));
  assert.equal(Object.hasOwn(operation.terms, 'paymentPossibleUntil'), false);
});

test('the approved payment time matches the relay cutoff to the millisecond', async t => {
  const { operation, db, read, end } = await portal(t, 'approved');
  const cutoff = end - PAYMENT_REPORT_MARGIN_MS - 2 * minute - 17_000;
  operation.state.protocol.sessionCommandCapability.expiresAt = cutoff + PAYMENT_REPORT_MARGIN_MS;
  db.prepare('UPDATE operations SET status=?, state=?, handoff_expires_at=?, expires_at=? WHERE id=?')
    .run(operation.status, JSON.stringify(operation.state), operation.handoffExpiresAt, operation.expiresAt, operation.id);
  let at = cutoff, reachedJournal = false;
  const unused = () => assert.fail('unexpected relay action');
  const relay = createSignedRelayAdmission({
    db, clientNamespace: client, feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS, now: () => at,
    relayAccess: { mint: unused, admit: unused }, accounts: { walletOwner: unused },
    delivery: { effectAuthority: unused, events: unused }, registeredNativeTransport: {},
    currentBinding: unused, stopped: () => false, signedLane: () => 'unsigned',
    journalOf() { reachedJournal = true; throw new Error('stop before grant'); },
  });
  const check = () => relay.preparePaymentGrant({ operationId: operation.id });
  assert.throws(check, { causeCode: PAYMENT_WINDOW_ENDED });
  assert.equal(reachedJournal, false);
  at -= 1;
  assert.throws(check);
  assert.equal(reachedJournal, true);
  t.mock.method(Date, 'now', () => cutoff - 1);
  const view = await read();
  const text = await render(t, view);
  assert.ok(text.includes('Payment possible until' + new Date(cutoff).toLocaleString()), text);
  assert.match(text, /at the latest\. The Agreement may set an earlier deadline\./);
  assert.equal(view.terms.paymentPossibleUntil, cutoff);
});

for (const status of ['awaiting_approval', 'approved']) {
  for (const offset of [-1, 0, 1]) {
    test(`the page compares the ${status} payment time with the clock at offset ${offset} ms`, async t => {
      const { operation, read, end } = await portal(t, status);
      const deadline = end - 8 * minute;
      operation.state.protocol.agreement = { artifact: { terms: { deadline } }, terms: { deadline } };
      t.mock.method(Date, 'now', () => deadline + offset);
      const view = await read();
      view.evidence.protocol = { agreement: { deadline, price: operation.terms.price }, layers: {} };
      const text = await render(t, view);
      if (offset < 0) {
        assert.ok(text.includes('Payment possible until' + new Date(deadline).toLocaleString()), text);
        assert.match(text, status === 'approved' ? /Send payment from wallet/ : /Approve exact terms/);
        assert.doesNotMatch(text, /earlier deadline|payment time is over/);
      } else {
        assert.match(text, /The payment time is over\. Cancel this purchase in ChatGPT and prepare a new one if you still want to buy\./);
        assert.doesNotMatch(text, /Payment possible until|Approve exact terms|Send payment from wallet/);
      }
    });
  }
}

test('the saved Agreement deadline meets the approval and relay cutoffs to the millisecond', async t => {
  const { operation, read, end } = await portal(t);
  const cutoff = end - 7 * minute;
  operation.handoffExpiresAt = iso(cutoff + PAYMENT_REPORT_MARGIN_MS);
  assert.equal((await read()).terms.paymentPossibleUntil, cutoff);
  for (const offset of [-1, 0, 1]) {
    const deadline = cutoff + offset;
    operation.state.protocol.agreement = { artifact: { terms: { deadline } }, terms: { deadline } };
    assert.equal((await read()).terms.paymentPossibleUntil, Math.min(cutoff, deadline));
  }
  assert.equal(Object.hasOwn(operation.terms, 'paymentPossibleUntil'), false);
});

test('an Agreement needs a readable saved deadline for a payment time', async t => {
  const { operation, read } = await portal(t, 'approved');
  for (const deadline of [undefined, null, String(START), 0, -1, START + 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    operation.state.protocol.agreement = { artifact: { terms: { deadline } } };
    assert.equal(Object.hasOwn((await read()).terms, 'paymentPossibleUntil'), false, String(deadline));
  }
  operation.state.protocol.agreement = {};
  assert.equal(Object.hasOwn((await read()).terms, 'paymentPossibleUntil'), false);
});

test('purchase status and the page give the same payment time beside the approval expiry', async t => {
  const { operation, read, end } = await portal(t);
  Object.assign(operation.terms, { network: 'testnet', rail: 'demos-native:DEM' });
  operation.terms.price.amount = '1';
  operation.terms.listing.contentHash = 'a'.repeat(64);
  const accounts = { resolveFromToken: () => ({ id: operation.accountId }) };
  const saved = { operation, approval: null, history: [] };
  const purchases = { status: () => saved };
  const shown = {};
  const server = createMcpServerFactory({ config: { publicOrigin: PUBLIC_ORIGIN, authMode: 'fixture' },
    logger: recordingLogger(), services: { accounts, purchases, shownPurchase: () => shown } })();
  t.after(() => server.close());
  const tool = server._registeredTools.get_purchase_status;
  const authInfo = { scopes: [SCOPES.ACCOUNT_READ], extra: { issuer: 'wallet', subject: operation.accountId } };
  const check = async expected => {
    const result = await tool.handler({ operationId: operation.id }, { http: { authInfo } });
    assert.ok(!result.isError, JSON.stringify(result.content));
    const { terms } = result.structuredContent;
    assert.equal(terms.approvalExpiresAt, iso(end));
    assert.equal(terms.paymentPossibleUntil, expected);
    assert.equal(Object.hasOwn(terms, 'paymentPossibleUntil'), expected !== undefined);
    assert.equal(tool.outputSchema.parse(result.structuredContent).terms.paymentPossibleUntil, expected);
  };
  await check((await read()).terms.paymentPossibleUntil);
  operation.status = 'approved';
  const deadline = end - 8 * minute;
  operation.state.protocol.agreement = { artifact: { terms: { deadline } }, terms: { deadline } };
  await check((await read()).terms.paymentPossibleUntil);
  operation.state.protocol.sessionCommandCapability.expiresAt = deadline + PAYMENT_REPORT_MARGIN_MS - 1;
  await check((await read()).terms.paymentPossibleUntil);
  shown.outcomeUnknown = true;
  await check(undefined);
  delete shown.outcomeUnknown;
  shown.status = 'payment_handoff';
  await check(undefined);
  delete shown.status;
  saved.recoveryHeld = true;
  await check(undefined);
  delete saved.recoveryHeld;
  saved.coordinates = { reportedTxHash: 'b'.repeat(64) };
  await check(undefined);
  delete saved.coordinates;
  delete operation.state.protocol.agreement.artifact.terms.deadline;
  await check(undefined);
});

test('the payment time respects the handoff, saved expiry and each seller session end', async t => {
  const { operation, read, end } = await portal(t);
  const earlier = end - 3 * minute;
  const session = operation.state.protocol;
  operation.handoffExpiresAt = iso(earlier);
  assert.equal((await read()).terms.paymentPossibleUntil, earlier - PAYMENT_REPORT_MARGIN_MS);
  operation.handoffExpiresAt = iso(end);
  operation.expiresAt = iso(earlier);
  assert.equal((await read()).terms.paymentPossibleUntil, earlier - 7 * minute);
  operation.expiresAt = iso(end);
  for (const [key, field] of [['sessionBegin', 'scope'], ['sessionDelegation', 'payload']]) {
    session[key] = { [field]: { expiresAt: earlier } };
    assert.equal((await read()).terms.paymentPossibleUntil, earlier - PAYMENT_REPORT_MARGIN_MS);
    delete session[key];
  }
});

test('the first approval end leaves seven minutes including both delegated ends', async t => {
  const { operation, read, end } = await portal(t);
  const session = operation.state.protocol;
  operation.terms.protocol = { sellerTransport: { delegation: 'seller-session-delegation/v1' } };
  session.sessionBegin = { scope: { expiresAt: end } };
  session.sessionDelegation = { payload: { expiresAt: end } };
  for (const field of [session.sessionBegin.scope, session.sessionDelegation.payload]) {
    field.expiresAt = end - 1;
    assert.equal((await read()).terms.paymentPossibleUntil, end - 7 * minute - 1);
    field.expiresAt = end;
  }
  operation.expiresAt = iso(end - 1);
  assert.equal((await read()).terms.paymentPossibleUntil, end - 7 * minute - 1);
});

test('the earlier cutoff wins on either side of equal payment times', async t => {
  const { operation, read, end } = await portal(t);
  const cutoff = end - 7 * minute;
  for (const offset of [-1, 0, 1]) {
    operation.handoffExpiresAt = iso(cutoff + PAYMENT_REPORT_MARGIN_MS + offset);
    assert.equal((await read()).terms.paymentPossibleUntil, cutoff + Math.min(offset, 0));
  }
});

test('the relay requires positive session times and the page requires a positive cutoff', async t => {
  const { operation, read } = await portal(t);
  const windowEnd = () => paymentWindowEnd({
    handoff_expires_at: operation.handoffExpiresAt, expires_at: operation.expiresAt, state: JSON.stringify(operation.state),
  });
  const session = operation.state.protocol.sessionCommandCapability;
  for (const value of [-1, 0, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    session.expiresAt = value;
    assert.throws(windowEnd, { causeCode: PAYMENT_WINDOW_ENDED });
    assert.equal((await read()).terms.paymentPossibleUntil, undefined);
  }
  for (const value of [1, PAYMENT_REPORT_MARGIN_MS - 1, PAYMENT_REPORT_MARGIN_MS, PAYMENT_REPORT_MARGIN_MS + 1]) {
    session.expiresAt = value;
    const end = value - PAYMENT_REPORT_MARGIN_MS;
    assert.equal(windowEnd(), end);
    assert.equal((await read()).terms.paymentPossibleUntil, end > 0 ? end : undefined);
  }
});

test('a session with no readable end shows no payment time', async t => {
  const { operation, read } = await portal(t);
  for (const session of [{}, { sessionBegin: { scope: { expiresAt: 'unknown' } } }]) {
    operation.state.protocol = session;
    assert.equal((await read()).terms.paymentPossibleUntil, undefined);
  }
  const text = await render(t, await read());
  assert.doesNotMatch(text, /Approve before|Payment possible until|Invalid Date|Approve exact terms/);
  assert.match(text, /The payment time cannot be read\. Cancel this purchase in ChatGPT and prepare a new one if you still want to buy\./);
});

test('unreadable approval and handoff ends leave the view available without a payment time', async t => {
  const { operation, read, end } = await portal(t);
  for (const [object, key] of [[operation, 'handoffExpiresAt'], [operation, 'expiresAt'], [operation.terms, 'approvalExpiresAt']]) {
    for (const value of [undefined, 'invalid', 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      object[key] = value;
      assert.equal((await read()).terms.paymentPossibleUntil, undefined, key);
    }
    object[key] = iso(end);
  }
  for (const offset of [-1, 0, 1]) {
    operation.terms.approvalExpiresAt = iso(7 * minute + offset);
    assert.equal((await read()).terms.paymentPossibleUntil, offset === 1 ? 1 : undefined);
  }
});

test('both delegated ends are required even with a readable command capability', async t => {
  const { operation, read, end } = await portal(t);
  operation.terms.protocol = { sellerTransport: { delegation: 'seller-session-delegation/v1' } };
  const session = operation.state.protocol;
  session.sessionBegin = { scope: { expiresAt: end } };
  session.sessionDelegation = { payload: { expiresAt: end } };
  for (const field of [session.sessionBegin.scope, session.sessionDelegation.payload]) {
    for (const value of [undefined, null, 'invalid', 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      field.expiresAt = value;
      assert.equal((await read()).terms.paymentPossibleUntil, undefined);
    }
    field.expiresAt = end;
    assert.equal((await read()).terms.paymentPossibleUntil, end - 7 * minute);
  }
});

for (const status of ['agreement_pending', 'payment_handoff']) {
  test(`the route and page omit the payment time for ${status}`, async t => {
    const { read, end } = await portal(t, status);
    const view = await read();
    assert.equal(Object.hasOwn(view.terms, 'paymentPossibleUntil'), false);
    view.terms.paymentPossibleUntil = end;
    assert.doesNotMatch(await render(t, view), /Payment possible until|payment time cannot be read|payment time is over/);
  });
}

test('an unknown outcome shows its next step without a payment time', async t => {
  const { read } = await portal(t);
  const view = await read();
  view.evidence = { outcomeUnknown: true, next: 'The result is unknown. Do not pay again.' };
  const text = await render(t, view);
  assert.match(text, /The result is unknown. Do not pay again\./);
  assert.doesNotMatch(text, /Payment possible until|payment time cannot be read|payment time is over|prepare a new|Approve exact terms/i);
});

test('an unreadable approval end leaves the page without an approval action', async t => {
  const { operation, read } = await portal(t);
  operation.terms.approvalExpiresAt = 'unreadable';
  const text = await render(t, await read());
  assert.match(text, /The payment time cannot be read/);
  assert.doesNotMatch(text, /Approve exact terms/);
});

for (const warning of ['not sent', 'wallet note', 'unknown', 'payment status']) {
  test(`an unreadable time leaves the ${warning} warning on its own`, async t => {
    const { operation, read } = await portal(t);
    delete operation.terms.approvalExpiresAt;
    const view = await read();
    if (warning === 'not sent') view.paymentNotSent = true;
    if (warning === 'unknown') view.evidence = { outcomeUnknown: true, next: 'Do not pay again.' };
    if (warning === 'payment status') view.paymentStatus = 'Do not pay again.';
    const text = await render(t, view, warning === 'wallet note' ? JSON.stringify({ nonce: 7, txHash: null }) : null);
    assert.match(text, warning === 'not sent' ? /The price was not sent to the seller/ : warning === 'wallet note' ? /This payment may have been sent/ : /Do not pay again/);
    assert.doesNotMatch(text, /Approve exact terms|payment time cannot be read|prepare a new/i);
  });
}

for (const value of [START + 0.5, Number.MAX_SAFE_INTEGER + 1, 0, -1, Number.MAX_SAFE_INTEGER]) {
  test(`the page asks for a new purchase when the approval time is unreadable (${value})`, async t => {
    const { read } = await portal(t);
    const view = await read();
    view.terms.paymentPossibleUntil = value;
    const text = await render(t, view);
    assert.doesNotMatch(text, /Payment possible until|Invalid Date|Approve exact terms/);
    assert.match(text, /The payment time cannot be read\. Cancel this purchase in ChatGPT and prepare a new one if you still want to buy\./);
  });
}

// Approved purchases without a readable payment time show the same row as awaiting_approval and hide the send button.
test('an approved purchase with no time shows the unreadable row and hides the send button', async t => {
  const { operation, read } = await portal(t, 'approved');
  delete operation.handoffExpiresAt;
  const view = await read();
  assert.equal(view.terms.paymentPossibleUntil, undefined);
  const text = await render(t, view);
  assert.match(text, /The payment time cannot be read\. Cancel this purchase in ChatGPT and prepare a new one if you still want to buy\./);
  assert.doesNotMatch(text, /Payment possible until|Send payment from wallet|Approve exact terms/);
});

test('issued and unprovable requests carry no retirement capability', async t => {
  const { createDelivery, read } = await portal(t, 'agreement_pending');
  createDelivery.forOperation = () => ({ state: 'issued' });
  assert.deepEqual((await read()).delivery, { state: 'issued', canProveUnused: true });
  createDelivery.forOperation = () => ({ state: 'claimed' });
  createDelivery.unsignedRequest = () => null;
  assert.deepEqual((await read()).delivery, { state: 'claimed', canProveUnused: false });
  createDelivery.forOperation = () => ({ state: 'claimed', retirement: 'pending-retirement' });
  assert.deepEqual((await read()).delivery, { state: 'claimed', retirement: 'pending-retirement', canProveUnused: false });
});

test('the page and chat describe a fetched request according to the client', async t => {
  const { operation, read } = await portal(t, 'agreement_pending');
  const view = await read();
  assert.deepEqual(view.delivery, { id: 'TEST-delivery', state: 'claimed', retirement: null, canProveUnused: true, canReleaseRetired: supportsRetired });
  const page = await render(t, view);
  const wallet = operation.terms.buyer.wallet;
  const number = `Another transaction from wallet ${wallet} uses up the account number of that request`;
  const guidance = supportsRetired ? `${number}. Once that happens, check this page again.`
    : `${feeAdvice} ${number}. Once that happens, check this page again. If the request was never recorded, the check only records that it can no longer be used and the wallet stays locked.`;
  assert.ok(page.includes(guidance), page);
  const chat = walletReleaseText({ state: 'may-have-been-sent', purchaseId: operation.id });
  assert.equal(chat, `Purchase ${operation.id} may already have reached the wallet, so this wallet stays locked. Do not send it again. ${numberUsed} that purchase again on its page.`);
  for (const text of [page, chat]) {
    assert.equal(text.includes('cannot free the wallet yet'), !supportsRetired);
  }
  assert.ok(page.includes('Once that happens, check'));
  assert.equal(chat.includes('Once that happens, check'), supportsRetired);
  assert.doesNotMatch(walletReleaseText({ state: 'stays-locked', purchaseId: operation.id }), /another transaction|other transaction/i);
});

test('a fetched request with no client capability shown gives the fee advice', async t => {
  const { read } = await portal(t, 'agreement_pending');
  const view = await read();
  delete view.delivery.canReleaseRetired;
  const text = await render(t, view);
  assert.ok(text.includes(feeAdvice), text);
  assert.match(text, /Once that happens, check this page again\. If the request was never recorded, the check only records that it can no longer be used and the wallet stays locked\./);
  assert.doesNotMatch(text, /after it, check|check this page again to free/i);
});

test('a retired request with release unavailable explains the result of a check', async t => {
  const { read, createDelivery } = await portal(t, 'agreement_pending');
  createDelivery.forOperation = () => ({ id: 'TEST-delivery', state: 'claimed', retirement: 'retired' });
  createDelivery.unsignedRequest = () => null;
  const view = await read();
  assert.deepEqual(view.delivery, { id: 'TEST-delivery', state: 'claimed', retirement: 'retired', canProveUnused: false, canReleaseRetired: false });
  delete createDelivery.unsignedRequest;
  assert.deepEqual((await read()).delivery, { id: 'TEST-delivery', state: 'claimed', retirement: 'retired', canReleaseRetired: false });
  const text = await render(t, view);
  assert.match(text, /Check this page again to see the recorded status. The wallet stays locked\./);
  assert.doesNotMatch(text, /Another transaction/);
});

async function portalWith(t, { status = 'awaiting_approval', recoveryHeld = false, link = 'current', stopGuard = null, now = () => START } = {}) {
  const operation = purchaseOperation('op-relay', status);
  const end = START + 10 * minute;
  operation.handoffExpiresAt = operation.expiresAt = iso(end);
  Object.assign(operation.terms, { approvalExpiresAt: iso(end), listing: { listingId: 'item', version: 1 } });
  operation.state = { protocol: { sessionCommandCapability: { expiresAt: end } } };
  const db = openDatabase(':memory:');
  seedPurchase(db, { operationId: operation.id, accountId: operation.accountId, wallet: BUYER, status });
  const linkState = { owner: operation.accountId, generation: 'gen-1' };
  const accounts = { walletOwner: () => linkState.owner, walletLinkGeneration: () => linkState.generation };
  if (link !== 'missing') {
    createRecoveryRows({ db, now }).create({
      operationId: operation.id, accountId: operation.accountId, wallet: BUYER, accounts, currentBindingDigest: () => 'bind-1',
    });
  }
  if (link === 'changed-generation') linkState.generation = 'gen-2';
  if (link === 'changed-owner') linkState.owner = 'acct-other';
  const saved = { operation, history: [], ...(recoveryHeld ? { recoveryHeld: true } : {}) };
  const { service } = purchaseService({ operation, answers: {} });
  service.status = () => saved;
  const app = express();
  const router = createPortalRouter({ config: { publicOrigin: PUBLIC_ORIGIN }, db, accounts, purchases: service, logger: recordingLogger(), stopGuard, now, timeline: { record() {} } });
  app.use(router);
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { await router.drainPurchasePolls(); await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); db.close(); });
  const read = async () => {
    const response = await fetch(`${origin}/portal/api/purchase/${operation.id}/view`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'handoff-token' }) });
    assert.equal(response.status, 200);
    return response.json();
  };
  return { operation, read, end, saved, linkState };
}

function mcpStatus(t, operation, { shown = {}, savedExtra = {}, stopGuard = null } = {}) {
  Object.assign(operation.terms, { network: 'testnet', rail: 'demos-native:DEM' });
  operation.terms.price.amount = '1';
  operation.terms.listing.contentHash = 'a'.repeat(64);
  const accounts = { resolveFromToken: () => ({ id: operation.accountId }) };
  const saved = { operation, approval: null, history: [], ...savedExtra };
  const protocolEvidence = operation.terms.protocol ? { protocol: { stage: 'seller-committed', next: 'Separately approve the exact native DEM debit.', layers: {} } } : { protocol: null };
  const purchases = { status: () => saved, portalEvidence: () => protocolEvidence };
  const server = createMcpServerFactory({ config: { publicOrigin: PUBLIC_ORIGIN, authMode: 'fixture' },
    logger: recordingLogger(), services: { accounts, purchases, stopGuard, shownPurchase: () => shown } })();
  t.after(() => server.close());
  const tool = server._registeredTools.get_purchase_status;
  const authInfo = { scopes: [SCOPES.ACCOUNT_READ], extra: { issuer: 'wallet', subject: operation.accountId } };
  return { tool, call: () => tool.handler({ operationId: operation.id }, { http: { authInfo } }) };
}

test('the view reports restart hold, changed wallet link, server time, and global stop', async t => {
  const normal = await portalWith(t, { status: 'awaiting_approval', now: () => START + 1234 });
  const normalView = await normal.read();
  assert.equal(normalView.serverNow, START + 1234);
  assert.equal(normalView.recoveryHeld, undefined);
  assert.equal(normalView.linkChanged, undefined);
  assert.equal(typeof normalView.terms.paymentPossibleUntil, 'number');

  const noRow = await portalWith(t, { status: 'awaiting_approval', link: 'missing' });
  assert.equal((await noRow.read()).linkChanged, undefined);

  const held = await portalWith(t, { status: 'awaiting_approval', recoveryHeld: true });
  const heldView = await held.read();
  assert.equal(heldView.recoveryHeld, true);
  assert.equal(Object.hasOwn(heldView.terms, 'paymentPossibleUntil'), false);

  for (const link of ['changed-generation', 'changed-owner']) {
    const changed = await portalWith(t, { status: 'approved', link });
    const changedView = await changed.read();
    assert.equal(changedView.linkChanged, true);
    assert.equal(Object.hasOwn(changedView.terms, 'paymentPossibleUntil'), false);
  }

  const stopGuard = { isSuspended: () => false, stoppedNow: () => true, middleware: () => (_req, _res, next) => next() };
  const stopped = await portalWith(t, { status: 'awaiting_approval', stopGuard });
  assert.equal((await stopped.read()).writesStopped, true);
});

for (const status of ['awaiting_approval', 'approved']) {
  test(`the page hides time, buttons, next step, and cancel for holds on ${status}`, async t => {
    const { read, end } = await portal(t, status);
    const base = await read();
    base.terms.paymentPossibleUntil = end;
    base.serverNow = START;
    base.evidence.protocol = { stage: 'seller-committed', next: 'Separately approve the exact native DEM debit.', layers: {} };

    const restartText = await render(t, { ...base, recoveryHeld: true });
    assert.match(restartText, /This purchase is on hold after a restart\. A payment may still be open\. Do not pay again\./);
    assert.doesNotMatch(restartText, /Payment possible until|Approve exact terms|Send payment from wallet|Separately approve|Cancel this purchase/);

    const nodeText = await render(t, { ...base, recoveryHeld: true, nodeChanged: true });
    assert.match(nodeText, /This purchase is only read back, because the server's node or its settings were changed\. Do not pay again\./);
    assert.doesNotMatch(nodeText, /Payment possible until|Approve exact terms|Send payment from wallet|Separately approve|Cancel this purchase/);

    const linkText = await render(t, { ...base, linkChanged: true });
    assert.match(linkText, /This purchase is on hold because the wallet link has changed\. Do not pay again\./);
    assert.doesNotMatch(linkText, /Payment possible until|Approve exact terms|Send payment from wallet|Separately approve|Cancel this purchase/);
  });

  test(`the page hides an older approval next step when ${status} time is over or unreadable`, async t => {
    const { read, end } = await portal(t, status);
    const future = await read();
    future.terms.paymentPossibleUntil = end;
    future.serverNow = end - 1;
    future.evidence.protocol = { stage: 'seller-committed', next: 'Separately approve the exact native DEM debit.', layers: {} };
    assert.match(await render(t, future), /Separately approve the exact native DEM debit\./);

    const over = await render(t, { ...future, serverNow: end });
    assert.match(over, /The payment time is over\. Cancel this purchase in ChatGPT and prepare a new one if you still want to buy\./);
    assert.doesNotMatch(over, /Separately approve|Approve exact terms|Send payment from wallet/);

    const unread = { ...future, terms: { ...future.terms } };
    delete unread.terms.paymentPossibleUntil;
    const unreadText = await render(t, unread);
    assert.match(unreadText, /The payment time cannot be read\. Cancel this purchase in ChatGPT and prepare a new one if you still want to buy\./);
    assert.doesNotMatch(unreadText, /Separately approve|Approve exact terms|Send payment from wallet/);
  });

  test(`the page compares ${status} time with serverNow when the computer clock is an hour ahead or behind`, async t => {
    const { read, end } = await portal(t, status);
    const view = await read();
    view.terms.paymentPossibleUntil = end;
    view.evidence.protocol = { agreement: { deadline: end, price: view.terms.price }, layers: {} };

    t.mock.method(Date, 'now', () => end + 60 * minute);
    const aheadText = await render(t, { ...view, serverNow: end - 1 });
    assert.ok(aheadText.includes('Payment possible until' + new Date(end).toLocaleString()), aheadText);
    assert.match(aheadText, status === 'approved' ? /Send payment from wallet/ : /Approve exact terms/);
    assert.doesNotMatch(aheadText, /The payment time is over/);

    t.mock.method(Date, 'now', () => end - 60 * minute);
    const behindText = await render(t, { ...view, serverNow: end });
    assert.match(behindText, /The payment time is over\. Cancel this purchase in ChatGPT and prepare a new one if you still want to buy\./);
    assert.doesNotMatch(behindText, /Payment possible until|Approve exact terms|Send payment from wallet/);
  });

  test(`the page omits cancel advice while writes are stopped on ${status}`, async t => {
    const { read, end } = await portal(t, status);
    const base = await read();
    base.terms.paymentPossibleUntil = end;
    base.serverNow = end;
    for (const flag of [{ writesSuspended: true }, { writesStopped: true }]) {
      const overText = await render(t, { ...base, ...flag });
      assert.match(overText, /The payment time is over\./);
      assert.doesNotMatch(overText, /Cancel this purchase|prepare a new|Approve exact terms|Send payment from wallet/i);

      const unread = { ...base, ...flag, terms: { ...base.terms } };
      delete unread.terms.paymentPossibleUntil;
      const unreadText = await render(t, unread);
      assert.match(unreadText, /The payment time cannot be read\./);
      assert.doesNotMatch(unreadText, /Cancel this purchase|prepare a new|Approve exact terms|Send payment from wallet/i);
    }
  });

  test(`chat replaces the older next step for held, elapsed, unreadable, and stopped ${status}`, async t => {
    const { operation, end } = await portal(t, status);
    operation.terms.protocol = { profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1', jobId: 'job-1' };
    const cutoff = end - 7 * minute;

    const held = await mcpStatus(t, operation, { savedExtra: { recoveryHeld: true } }).call();
    assert.equal(held.structuredContent.next, 'This purchase is on hold after a restart. A payment may still be open. Do not pay again.');
    assert.equal(held.structuredContent.protocol.next, held.structuredContent.next);

    t.mock.method(Date, 'now', () => cutoff);
    const over = await mcpStatus(t, operation).call();
    assert.equal(over.structuredContent.next, 'The payment time is over. Cancel this purchase in ChatGPT and prepare a new one if you still want to buy.');
    assert.equal(over.structuredContent.protocol.next, over.structuredContent.next);

    const stopGuard = { isSuspended: () => false, stoppedNow: () => true, middleware: () => (_req, _res, next) => next() };
    const overStopped = await mcpStatus(t, operation, { stopGuard }).call();
    assert.equal(overStopped.structuredContent.next, 'The payment time is over.');

    delete operation.handoffExpiresAt;
    const unread = await mcpStatus(t, operation).call();
    assert.equal(unread.structuredContent.next, 'The payment time cannot be read. Cancel this purchase in ChatGPT and prepare a new one if you still want to buy.');
    assert.equal(unread.structuredContent.protocol.next, unread.structuredContent.next);

    const unreadStopped = await mcpStatus(t, operation, { stopGuard }).call();
    assert.equal(unreadStopped.structuredContent.next, 'The payment time cannot be read.');

    const linked = await mcpStatus(t, operation, { savedExtra: { linkChanged: true } }).call();
    assert.equal(linked.structuredContent.recoveryHeld, false);
    assert.equal(Object.hasOwn(linked.structuredContent, 'linkChanged'), false);
    assert.equal(Object.hasOwn(linked.structuredContent.terms, 'paymentPossibleUntil'), false);
    assert.equal(linked.structuredContent.next, 'This purchase is on hold because the wallet link has changed. Do not pay again.');
    assert.equal(linked.structuredContent.protocol.next, linked.structuredContent.next);

    const linkedReported = await mcpStatus(t, operation, { savedExtra: { linkChanged: true, coordinates: { reportedTxHash: 'b'.repeat(64) } } }).call();
    assert.equal(Object.hasOwn(linkedReported.structuredContent.terms, 'paymentPossibleUntil'), false);
    assert.equal(linkedReported.structuredContent.next, 'This purchase is on hold because the wallet link has changed. Do not pay again.');
    assert.equal(linkedReported.structuredContent.protocol.next, linkedReported.structuredContent.next);

    const linkedHeld = await mcpStatus(t, operation, { savedExtra: { recoveryHeld: true, linkChanged: true } }).call();
    assert.equal(linkedHeld.structuredContent.next, 'This purchase is on hold after a restart. A payment may still be open. Do not pay again.');

    const linkedUnknown = await mcpStatus(t, operation, { shown: { outcomeUnknown: true }, savedExtra: { linkChanged: true } }).call();
    assert.match(linkedUnknown.structuredContent.next, /It is not known whether your wallet signed or sent something/);

    const suspendedGuard = { isSuspended: () => true, stoppedNow: () => false, middleware: () => (_req, _res, next) => next() };
    const suspended = await mcpStatus(t, operation, { stopGuard: suspendedGuard }).call();
    assert.doesNotMatch(suspended.structuredContent.next, /The payment time cannot be read|The payment time is over/);
    const linkedSuspended = await mcpStatus(t, operation, { stopGuard: suspendedGuard, savedExtra: { linkChanged: true } }).call();
    assert.equal(linkedSuspended.structuredContent.next, suspended.structuredContent.next);
    assert.equal(Object.hasOwn(linkedSuspended.structuredContent.terms, 'paymentPossibleUntil'), false);
  });

  test(`the page keeps hold text once with a reported hash or payment status on ${status}`, async t => {
    const { read, end } = await portal(t, status);
    const base = await read();
    base.terms.paymentPossibleUntil = end;
    base.serverNow = START;
    base.evidence.protocol = { stage: 'seller-committed', next: 'Separately approve the exact native DEM debit.', layers: {} };
    const holds = [
      [{ recoveryHeld: true }, 'This purchase is on hold after a restart. A payment may still be open. Do not pay again.'],
      [{ recoveryHeld: true, nodeChanged: true }, "This purchase is only read back, because the server's node or its settings were changed. Do not pay again."],
      [{ linkChanged: true }, 'This purchase is on hold because the wallet link has changed. Do not pay again.'],
    ];
    for (const [extra, expected] of holds) {
      for (const variant of [
        { ...base, ...extra, evidence: { ...base.evidence, reportedTxHash: 'b'.repeat(64) } },
        { ...base, ...extra, paymentStatus: 'Payment status: unknown. Do not pay again.' },
      ]) {
        const text = await render(t, variant);
        assert.equal(text.split(expected).length - 1, 1, text);
        assert.doesNotMatch(text, /Separately approve|Approve exact terms|Send payment from wallet|Cancel this purchase/);
      }
    }
  });

  test(`the page keeps the suspended notice once when ${status} is held, elapsed, or unreadable`, async t => {
    const { read, end } = await portal(t, status);
    const base = await read();
    const notice = 'This purchase is paused while writes are stopped. Do not pay again.';
    base.writesSuspended = true;
    base.terms.paymentPossibleUntil = end;
    base.serverNow = end;
    base.evidence.protocol = { stage: 'seller-committed', next: notice, layers: {} };
    const unread = { ...base, terms: { ...base.terms } };
    delete unread.terms.paymentPossibleUntil;
    for (const variant of [{ ...base, recoveryHeld: true }, { ...base, linkChanged: true }, base, unread]) {
      const text = await render(t, variant);
      assert.equal(text.split(notice).length - 1, 1, text);
      assert.doesNotMatch(text, /Approve exact terms|Send payment from wallet|Cancel this purchase/);
    }
  });

  test(`the page shows the changed-node notice once when ${status} is suspended and recovery-held`, async t => {
    const { read, end } = await portal(t, status);
    const base = await read();
    const suspended = 'This purchase is paused while writes are stopped. Do not pay again.';
    const nodeChanged = "This purchase is only read back, because the server's node or its settings were changed. Do not pay again.";
    base.writesSuspended = true;
    base.recoveryHeld = true;
    base.nodeChanged = true;
    base.terms.paymentPossibleUntil = end;
    base.serverNow = end;
    const both = await render(t, { ...base, evidence: { ...base.evidence, protocol: { stage: 'seller-committed', next: `${suspended} ${nodeChanged}`, layers: {} } } });
    assert.equal(both.split(nodeChanged).length - 1, 1, both);
    assert.equal(both.split(suspended).length - 1, 1, both);
    assert.doesNotMatch(both, /Approve exact terms|Send payment from wallet|Cancel this purchase/);
    const onlyNode = await render(t, { ...base, evidence: { ...base.evidence, protocol: { stage: 'seller-committed', next: nodeChanged, layers: {} } } });
    assert.equal(onlyNode.split(nodeChanged).length - 1, 1, onlyNode);
    const unheld = await render(t, { ...base, recoveryHeld: false, evidence: { ...base.evidence, protocol: { stage: 'seller-committed', next: nodeChanged, layers: {} } } });
    assert.equal(unheld.split(nodeChanged).length - 1, 1, unheld);
  });

  test(`a reported transaction hash suppresses the payment time row on ${status}`, async t => {
    const { read, end } = await portal(t, status);
    const base = await read();
    base.evidence = { ...base.evidence, reportedTxHash: 'b'.repeat(64) };
    for (const [until, serverNow] of [[end, START], [end, end], [undefined, START]]) {
      const view = { ...base, serverNow, terms: { ...base.terms } };
      if (until === undefined) delete view.terms.paymentPossibleUntil;
      else view.terms.paymentPossibleUntil = until;
      const text = await render(t, view);
      assert.doesNotMatch(text, /Payment possible until|The payment time is over|The payment time cannot be read/);
    }
  });
}

test('the status schema notes the Agreement deadline applies before an Agreement is saved', async t => {
  const { operation } = await portal(t);
  const { tool } = mcpStatus(t, operation);
  assert.equal(
    tool.outputSchema.shape.terms.shape.paymentPossibleUntil.description,
    'Latest known payment cutoff in epoch milliseconds. Before an Agreement is saved, the Agreement may set an earlier deadline.',
  );
});

for (const status of ['agreement_pending', 'payment_handoff']) {
  test(`a past readable payment time leaves ${status} unaffected`, async t => {
    const { read, end } = await portal(t, status, { unsigned: status === 'agreement_pending' });
    const view = await read();
    view.terms.paymentPossibleUntil = end;
    view.serverNow = end + minute;
    if (status === 'agreement_pending') assert.equal(view.agreementSigningRevision, 7);
    const text = await render(t, view);
    assert.doesNotMatch(text, /Payment possible until|The payment time is over|The payment time cannot be read|Cancel this purchase/);
    if (status === 'agreement_pending') assert.match(text, /Sign the DACS Agreement/);
  });
}
