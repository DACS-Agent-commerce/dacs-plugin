import { unsignedAgreement } from './helpers/unsigned-agreement.mjs';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { describeRecovery, operatorAuthLine } from '../public/portal-intent/intent.mjs';
import { createStage5 } from '../public/portal-intent/create-stage.mjs';
import { fakeDocument, flush, Node } from './helpers/portal-auto-dom.mjs';
import { matchingPayment, saveApproval } from './helpers/approved-record.mjs';
import { createFakeLocks } from './helpers/wallet-fence-doubles.mjs';

const address = '0x' + '1'.repeat(64), id = 'purchase';
const domain = { mode: 'public-chain-read', network: 'test', chainIdentity: 'a'.repeat(64) };
const noteKey = 'dacs:payment:' + id;
const laneFor = kind => JSON.stringify(kind === 'pay' ? [kind, id, 1] : [kind, id]);
const started = lane => ({ lane, hash: null, identity: { operationId: id, pinVersion: 'v1', approvalRevision: 'approval' },
  records: [{ seq: 1, kind: 'signing-started', passId: 'pass' }] });

let wallet, pages = 0;
export function openEmbeddedWallet(_root, { onProviderReady, onPublicState }) {
  wallet.onProviderReady = onProviderReady;
  wallet.onPublicState = onPublicState;
  onProviderReady(wallet);
  return { ready: Promise.resolve(), destroy() {} };
}

async function page(t, kind, initial, { history, send, status, change, during, onReport, rechecked, lost, refusedCheck, viewUnavailable } = {}) {
  const document = fakeDocument(), window = new Node('window'), storage = new Map(), calls = [];
  const lane = laneFor(kind);
  const localStorage = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) };
  const globals = { document, window, Node, localStorage, sessionStorage: localStorage, navigator: { locks: createFakeLocks() },
    location: { pathname: '/portal/purchase/' + id, hash: '' } };
  for (const [key, value] of Object.entries(globals)) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => { if (saved) Object.defineProperty(globalThis, key, saved); else Reflect.deleteProperty(globalThis, key); });
  }
  localStorage.setItem('dacs:' + id, 'test');
  if (kind === 'pay' && !send) localStorage.setItem(noteKey, JSON.stringify({ nonce: 1, txHash: null }));
  const view = { id, status: kind === 'pay' ? 'payment_handoff' : 'agreement_pending',
    ...(kind === 'create' && { delivery: { state: 'claimed' }, canDecline: initial === 'ended' }), termsHash: 'terms', evidence: {},
    terms: { domain, buyer: { wallet: address }, listing: {}, price: {}, seller: {}, network: domain.network, rail: 'demos-native:DEM' } };
  const reports = [], paths = [];
  if (status) view.status = status;
  if (['plan', 'start'].includes(initial)) Object.assign(view, unsignedAgreement('identity', { layers: {} }));
  Object.assign(view, change);
  if (kind === 'pay') {
    view.paymentStatus = 'Payment status under review.';
    if (view.evidence) view.evidence.protocol = { stage: 'agreement-anchored', nativePayment: {}, layers: {} };
    if (send) {
      view.status = 'approved';
      view.terms.paymentPossibleUntil = Date.now() + 60_000;
      Object.assign(view.terms, { seller: { payee: '0x' + '7'.repeat(64) }, price: { amount: '1', amountOs: '1000000000' } });
      saveApproval({ storage: localStorage, id, terms: view.terms, termsHash: view.termsHash, address });
    }
  }
  t.mock.method(globalThis, 'fetch', async (path, init) => {
    paths.push(path);
    if (path.endsWith('/agreement/identity')) {
      if (initial === 'plan') wallet.network = 'different';
      return Response.json({ error: 'unavailable', message: 'Agreement details unavailable.' }, { status: 409 });
    }
    if (path.endsWith('/wallet-check')) return refusedCheck
      ? Response.json({ error: refusedCheck, message: 'Payment check paused.' }, { status: 409 })
      : Response.json({ id, ready: true });
    if (path.endsWith('/handoff')) {
      view.status = 'payment_handoff';
      return Response.json({ ...view, serverNow: Date.now(), paymentEnd: view.terms.paymentPossibleUntil, payload: matchingPayment(view.terms, address) });
    }
    if (path.endsWith('/report')) {
      reports.push(JSON.parse(init.body));
      await onReport?.();
      return Response.json(view);
    }
    if (path.endsWith('/recheck')) return Response.json({ ...view, ...rechecked });
    if (path.endsWith('/profile')) return Response.json({ writes: 'off' });
    assert.ok(path.endsWith('/view'));
    if (viewUnavailable && paths.some(step => step.endsWith('/wallet-check'))) throw new Error('view unavailable');
    return Response.json(view);
  });
  window.demos = { request: () => assert.fail('unexpected extension request') };
  wallet = {
    state: initial, lost: Boolean(lost), isDacsEmbeddedWallet: true, network: initial === 'network' ? 'different' : domain.network,
    writeProfile: () => ({ ...domain, network: wallet.network, methods: ['sendTransaction'], profile: 'testnet-tp1', pinVersion: 'v1', evidenceMode: 'testnet-tp1-pinned' }),
    async request({ method, params }) {
      if (method === 'connect') return { success: true, data: wallet.address ?? address };
      calls.push([method, params]);
      if (wallet.switchAt === method) wallet.network = 'different';
      if (method === 'readEffectHistory' && wallet.state === 'unreadable') return { success: false, error: { code: 'unreadable' } };
      if (method === 'sendTransaction' && send) {
        await during?.();
        return send;
      }
      if (method === 'readEffectHistory') return { success: true, data: history ? history(lane) : started(lane) };
      if (method === 'giveBackLease' || method === 'readLease') return { success: true, data: { state: wallet.state, ...(wallet.lost ? { lost: true } : {}) } };
      throw new Error('unexpected wallet request');
    },
  };
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      return specifier.endsWith('/embedded-wallet-bridge.mjs') ? { shortCircuit: true, url: import.meta.url } : next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const flow = document.getElementById('flow');
  await import('../public/portal/portal.js?' + kind + '-' + initial + (pages += 1));
  await flush();
  await document.getElementById('use-embedded').fire('click');
  await document.getElementById('connect').fire('click');
  await flush();
  const button = label => flow.querySelectorAll('button').find(b => b.text === label);
  return { flow, storage, calls, button, paths, reports, retry: () => flow.querySelectorAll('button').filter(b => b.text === 'Ask again') };
}

for (const kind of ['pay', 'create']) {
  test(kind + ' reload checks the same lane and offers one retry until the lease ends', async t => {
    const p = await page(t, kind, 'held');
    const lane = laneFor(kind);
    assert.match(p.flow.text, /wallet stays held/i);
    assert.equal(p.retry().length, 1);
    if (kind === 'pay') assert.ok(p.storage.has(noteKey));
    assert.deepEqual(p.calls.map(([method]) => method), ['readEffectHistory', 'readLease']);
    wallet.state = 'ended';
    await p.retry()[0].fire('click');
    assert.match(p.flow.text, /permission was given back/i);
    assert.equal(p.retry().length, 0);
    if (kind === 'pay') assert.equal(p.storage.has(noteKey), false);
    assert.deepEqual(p.calls, ['readEffectHistory', 'readLease', 'readEffectHistory', 'giveBackLease'].map(method => [method, [{ lane }]]));
  });
}

test('an unknown payment lease keeps the note and explains the hold', async t => {
  const p = await page(t, 'pay', 'unknown');
  assert.match(p.flow.text, /cannot tell yet/i);
  assert.match(p.flow.text, /wallet stays held/i);
  assert.ok(p.storage.has(noteKey));
  assert.doesNotMatch(p.flow.text, /Send payment from wallet/);
});

test('Agreement recovery consults the saved lease for an unsigned pass and preserves the descriptor', async () => {
  const lane = laneFor('create');
  for (const [state, sentence] of [
    ['held', /wallet stays held.*permission.*Ask again/i], ['unknown', /cannot tell.*permission.*wallet stays held/i],
    ['ended', /unused permission was given back.*Nothing was signed or sent/], ['key-called', /may have signed.*wallet stays held/i],
    ['not-requested', /No permission was requested.*cancel/], ['refused', /server refused permission.*cancel/],
    ['unsaved', /could not save the permission.*wallet stays held.*Ask again/i],
    ['missing', /no record of the permission.*Do not send again/],
  ]) {
    const calls = [];
    const unexpected = () => assert.fail('unexpected approval or write');
    const stage = createStage5({
      descriptors: { read: async () => ({ agreementHash: 'a'.repeat(64), approvalRevision: 'approval', deliveryId: 'delivery' }), remove: unexpected },
      session: { readCreateHistory: async () => started(lane), request: async args => {
        calls.push(args);
        return { success: true, data: { state } };
      } },
      boundedJson: unexpected, now: Date.now,
    });
    const answer = await stage({ id, token: 'test', address, origin: 'https://example.invalid', recovery: true, api: unexpected,
      gate: { checkedClaimContext: unexpected, signCreateClaim: unexpected, expectAgreementCreate: unexpected, coverCreate: unexpected, openReadbackOnly() {} },
      start: { intent: { expiresAt: '2030-01-01T00:00:00.000Z' }, resume: { kind: 'create-recovery', delivery: { id: 'delivery', state: 'claimed' } } } });
    assert.deepEqual(calls, [{ method: 'giveBackLease', params: [{ lane }] }]);
    assert.equal(answer.answer, 'readback_only');
    assert.equal(answer.code, 'lease_' + state.replace('-', '_'));
    assert.equal(answer.recheck, ['held', 'unsaved'].includes(state));
    const [message, code, scope] = describeRecovery(answer).split('\n');
    assert.match(message, sentence);
    assert.doesNotMatch(message, /\blease\b/);
    assert.equal(code, 'Code: ' + answer.code);
    assert.equal(scope, 'Agreement: ' + 'a'.repeat(64) + ' (approval)');
  }
});

test('unreadable wallet history stays unknown and sends no return', async t => {
  const p = await page(t, 'pay', 'unreadable');
  assert.match(p.flow.text, /cannot tell yet/i);
  assert.ok(p.storage.has(noteKey));
  assert.deepEqual(p.calls.map(([method]) => method), ['readEffectHistory']);
});

test('the existing Agreement cancellation remains available when the purchase offers it after return', async t => {
  const p = await page(t, 'create', 'ended');
  assert.match(p.flow.text, /permission was given back/i);
  assert.match(p.flow.text, /No, end this purchase/);
  assert.doesNotMatch(p.flow.text, /Sign the DACS Agreement/);
  assert.equal(p.retry().length, 0);
});

for (const [state, text] of [
  ['not-requested', /no permission was requested/i], ['refused', /server refused permission/i],
  ['unsaved', /could not save the permission/i], ['unknown', /cannot tell yet/i],
]) {
  test('payment check remains available for ' + state, async t => {
    const p = await page(t, 'pay', state + '-check', {
      send: { success: false, error: { code: 'eb_lease_unknown', message: 'Nothing was signed or sent.' },
        data: { state: 'withheld', lease: state } },
    });
    await p.button('Send payment from wallet').fire('click');
    assert.deepEqual(p.reports, [{ token: 'test', walletError: 'Nothing was signed or sent.', walletErrorCode: 'eb_lease_unknown' }]);
    assert.match(p.flow.text, text);
    if (['not-requested', 'refused'].includes(state)) assert.match(p.flow.text, /can't go on.*cancel this purchase/i);
    assert.doesNotMatch(p.flow.text, /may have been sent|Send payment from wallet/);
    assert.equal(p.retry().length, ['unknown', 'unsaved'].includes(state) ? 1 : 0);
    assert.ok(p.storage.has(noteKey));
    await p.button('Re-check DACS steps').fire('click');
    assert.ok(p.paths.some(path => path.endsWith('/recheck')));
    assert.equal(p.calls.filter(([name]) => name === 'sendTransaction').length, 1);
  });
}

for (const [name, history] of [
  ['empty', lane => ({ lane, records: [], hash: null })],
  ['other', lane => ({ lane, records: [{ kind: 'confirm-started' }], hash: null })],
  ['missing', started],
]) {
  test('a payment note keeps the wallet check with ' + name + ' permission history', async t => {
    const p = await page(t, 'pay', name, { history });
    assert.match(p.flow.text, /payment may have been sent/i);
    assert.match(p.flow.text, /Payment status under review/);
    assert.ok(p.button('Re-check DACS steps'));
    const check = p.button('Check this payment in your wallet');
    assert.ok(check);
    if (name === 'missing') {
      wallet.state = 'held';
      await check.fire('click');
      assert.match(p.flow.text, /wallet stays held/i);
      assert.equal(p.retry().length, 1);
      assert.ok(p.storage.has(noteKey));
    }
  });
}

test('an unmatched wallet network is explained before any history or permission request', async t => {
  const p = await page(t, 'pay', 'network');
  assert.deepEqual(p.calls, []);
  assert.match(document.getElementById('log').text, /cannot be matched to the network/);
  assert.ok(p.storage.has(noteKey));
  assert.ok(p.button('Re-check DACS steps'));
});

test('the Agreement error remains visible when the network changes during the request', async t => {
  const p = await page(t, 'create', 'plan', { history: lane => ({ lane, records: [], hash: null }) });
  await p.button('Review the DACS purchase').fire('click');
  assert.match(document.getElementById('log').text, /Agreement details unavailable/);
  assert.equal(p.retry().length, 0);
});

for (const change of ['address', 'source']) {
  test('a change of wallet ' + change + ' clears the permission notice and action', async t => {
    const p = await page(t, 'pay', change);
    wallet.state = 'held';
    await document.getElementById('connect').fire('click');
    assert.equal(p.retry().length, 1);
    if (change === 'address') {
      wallet.address = '0x' + '2'.repeat(64);
      await document.getElementById('connect').fire('click');
    } else await document.getElementById('use-extension').fire('click');
    assert.equal(p.retry().length, 0);
    assert.ok(p.button('Check this payment in your wallet'));
    assert.ok(p.storage.has(noteKey));
  });
}

for (const [name, kind, options, next] of [
  ['an open payment', 'pay', {}, 'cancel'],
  ['a cancelled purchase', 'pay', { status: 'cancelled' }, 'again'],
  ['an Agreement that can be ended', 'create', { change: { canDecline: true } }, 'cancel'],
  ['an Agreement that cannot be ended', 'create', { change: { canDecline: false } }, null],
]) {
  test('a returned permission names the possible next step of ' + name, async t => {
    const p = await page(t, kind, 'ended', options);
    assert.match(p.flow.text, /The unused permission was given back\. Nothing was signed or sent\./);
    assert.equal(/You can ask to cancel this purchase/.test(p.flow.text), next === 'cancel');
    assert.equal(/start again in ChatGPT/.test(p.flow.text), next === 'again');
  });
}

for (const [state, says, mayHaveSigned] of [
  ['ended', /permission was given back/, false], ['refused', /server refused permission/, false],
  ['not-requested', /No permission was requested/, false], ['unsaved', /could not save the permission/, false],
  ['held', /The server has not confirmed that the permission was given back/, true],
  ['unknown', /cannot tell yet whether permission was granted/, true], ['key-called', /The wallet may have signed\./, true],
]) {
  test('the notice of a fetched request stays beside the permission state ' + state, async t => {
    const p = await page(t, 'create', state, { change: { delivery: { state: 'claimed', retirement: 'pending-retirement' }, canDecline: true } });
    assert.match(p.flow.text, says);
    assert.match(p.flow.text, /A wallet already fetched the Agreement request for this purchase\. A withdrawal check for that request is still waiting\./);
    assert.match(p.flow.text, /send no other transaction from/);
    assert.equal(/may have signed the request/.test(p.flow.text), mayHaveSigned);
    assert.doesNotMatch(p.flow.text, /\blease/i);
    assert.equal(p.retry().length, ['held', 'unsaved', 'unknown'].includes(state) ? 1 : 0);
    assert.ok(p.button('Re-check DACS steps'));
    assert.ok(p.button('No, end this purchase'));
    assert.equal(p.button('Sign the DACS Agreement'), undefined);
  });
}

test('the page offers to ask again after a Start that ended without a signature', async t => {
  let pass = null;
  const p = await page(t, 'create', 'start', { history: lane => pass ?? { lane, records: [], hash: null } });
  assert.equal(p.retry().length, 0);
  pass = started(laneFor('create'));
  wallet.state = 'held';
  await p.button('Review the DACS purchase').fire('click');
  assert.equal(p.retry().length, 1);
  wallet.state = 'ended';
  await p.retry()[0].fire('click');
  assert.match(p.flow.text, /permission was given back/);
  assert.deepEqual(p.calls.map(([method]) => method).slice(-2), ['readEffectHistory', 'giveBackLease']);
});

for (const state of ['held', 'ended']) {
  test('a payment answer that arrives after a change of wallet shows no notice of the earlier wallet: ' + state, async t => {
    const p = await page(t, 'pay', 'switch', {
      send: { success: false, error: { code: 'eb_lease_unknown', message: 'Nothing was signed or sent.' }, data: { state: 'withheld', lease: state } },
      during: () => document.getElementById('use-extension').fire('click'),
    });
    await p.button('Send payment from wallet').fire('click');
    assert.equal(p.calls.filter(([name]) => name === 'sendTransaction').length, 1);
    assert.equal(p.retry().length, 0);
    assert.doesNotMatch(p.flow.text, /permission was given back/);
    assert.equal(p.storage.has(noteKey), state === 'held');
    assert.equal(Boolean(p.button('Check this payment in your wallet')), state === 'held');
    assert.equal(p.button('Send payment from wallet'), undefined);
  });
}

test('an unsaved permission offers a return without claiming a response', async t => {
  const p = await page(t, 'pay', 'unsaved');
  assert.match(p.flow.text, /return is unconfirmed.*wallet stays held/i);
  assert.doesNotMatch(p.flow.text, /asked to/);
  assert.equal(p.retry().length, 1);
  wallet.state = 'ended';
  await p.retry()[0].fire('click');
  assert.deepEqual(p.calls.map(([method]) => method), ['readEffectHistory', 'readLease', 'readEffectHistory', 'giveBackLease']);
  assert.equal(p.storage.has(noteKey), false);
  assert.equal(p.retry().length, 0);
});

test('checking a payment with no permission record explains the next step and retains the note', async t => {
  const p = await page(t, 'pay', 'missing');
  const log = document.getElementById('log');
  assert.doesNotMatch(log.text, /no record of the permission/);
  await p.button('Check this payment in your wallet').fire('click');
  assert.match(log.text, /This wallet has no record of the permission\. Do not pay again\..*cancel this purchase/);
  assert.deepEqual(p.calls.map(([method]) => method), ['readEffectHistory', 'readLease', 'readEffectHistory', 'readEffectHistory', 'readLease']);
  assert.ok(p.storage.has(noteKey));
  assert.equal(p.button('Send payment from wallet'), undefined);
});

for (const state of ['unreadable', 'unknown']) {
  test('Ask again reads the permission after ' + state + ' and waits for a separate return click', async t => {
    const p = await page(t, 'pay', state);
    assert.equal(p.retry().length, 1);
    wallet.state = 'held';
    await p.retry()[0].fire('click');
    assert.deepEqual(p.calls.slice(-2).map(([method]) => method), ['readEffectHistory', 'readLease']);
    assert.equal(p.calls.some(([method]) => method === 'giveBackLease'), false);
    assert.match(p.flow.text, /has not confirmed/);
    assert.ok(p.storage.has(noteKey));
    wallet.state = 'ended';
    await p.retry()[0].fire('click');
    assert.deepEqual(p.calls.slice(-2).map(([method]) => method), ['readEffectHistory', 'giveBackLease']);
    assert.equal(p.storage.has(noteKey), false);
    assert.equal(p.retry().length, 0);
  });
}

for (const state of ['held', 'unknown', 'ended', 'key-called', 'unsaved', 'refused', 'not-requested']) {
  test('Agreement decline follows the server alongside the ' + state + ' permission notice', async t => {
    for (const canDecline of [true, false]) {
      const p = await page(t, 'create', state, { change: { delivery: undefined, canDecline } });
      assert.match(p.flow.text, /permission|wallet may have signed/i);
      assert.equal(p.flow.querySelectorAll('button').filter(b => b.text === 'No, end this purchase').length, Number(canDecline));
      assert.ok(p.button('Re-check DACS steps'));
      assert.equal(p.button('Sign the DACS Agreement'), undefined);
      assert.doesNotMatch(p.flow.text, /Review and sign/);
    }
  });
}

test('Start describes giving back the unused permission', () => {
  const line = operatorAuthLine(address);
  assert.match(line, /except giving back the unused permission/);
  assert.doesNotMatch(line, /\blease\b/);
});

test('only a matching cancellation view authorizes the wallet to discard saved access', async t => {
  for (const [status, change, confirmed] of [
    ['cancelled', {}, true], ['cancelled', { id: 'other' }, false],
    ['cancelled', { evidence: { outcomeUnknown: true } }, false],
    ['expired', {}, false], ['payment_uncertain', {}, false],
  ]) {
    const p = await page(t, 'pay', 'held', { status, change });
    const read = p.calls.find(([method]) => method === 'readLease');
    assert.equal(read?.[1][0].cancelledPurchase, confirmed ? id : undefined);
    assert.equal(p.calls.some(([method]) => method === 'giveBackLease'), false);
    assert.ok(p.storage.has(noteKey));
  }
});

test('a cancellation read during recheck updates access on the same page', async t => {
  const p = await page(t, 'pay', 'held', { rechecked: { status: 'cancelled' } });
  await p.button('Re-check DACS steps').fire('click');
  await flush();
  assert.deepEqual(p.calls.at(-1), ['readLease', [{ lane: laneFor('pay'), cancelledPurchase: id }]]);
  assert.ok(p.storage.has(noteKey));
  assert.equal(p.calls.some(([method]) => method === 'giveBackLease'), false);
});

test('a cancelled Agreement is checked only for its own saved access', async t => {
  const p = await page(t, 'create', 'held', { status: 'cancelled' });
  assert.deepEqual(p.calls.at(-1), ['readLease', [{ lane: laneFor('create'), cancelledPurchase: id }]]);
  assert.equal(p.button('Sign the DACS Agreement'), undefined);
});

for (const method of ['readEffectHistory', 'giveBackLease']) {
  test('a network change during ' + method + ' retires the notice and keeps the payment note', async t => {
    const p = await page(t, 'pay', 'held');
    wallet.switchAt = method;
    wallet.state = 'ended';
    await p.retry()[0].fire('click');
    assert.equal(p.calls.at(-1)[0], method);
    assert.ok(p.storage.has(noteKey));
    assert.equal(p.retry().length, 0);
    assert.ok(p.button('Check this payment in your wallet'));
    assert.doesNotMatch(p.flow.text, /permission was given back/);
    assert.match(document.getElementById('log').text, /cannot be matched to the network/);
  });
}

for (const change of ['lock', 'session', 'network']) {
  test('an embedded wallet ' + change + ' change clears the earlier permission notice', async t => {
    const p = await page(t, 'pay', 'held');
    assert.equal(p.retry().length, 1);
    if (change === 'lock') wallet.onPublicState({ locked: true });
    else if (change === 'session') wallet.onProviderReady({ ...wallet });
    else {
      wallet.network = 'different';
      await p.retry()[0].fire('click');
    }
    assert.equal(p.retry().length, 0);
    assert.ok(p.storage.has(noteKey));
    assert.ok(p.button('Check this payment in your wallet'));
    assert.deepEqual(p.calls.map(([method]) => method), ['readEffectHistory', 'readLease']);
  });
}

test('an unrecognized permission reply keeps a read-only retry', async t => {
  const p = await page(t, 'pay', 'unrecognized');
  assert.equal(p.retry().length, 1);
  wallet.state = 'refused';
  await p.retry()[0].fire('click');
  assert.equal(p.calls.at(-1)[0], 'readLease');
  assert.match(p.flow.text, /server refused permission/);
  assert.ok(p.storage.has(noteKey));
});

test('a cancelled payment with an unknown permission follows the server cancellation view, also after reload', async t => {
  const confirmed = await page(t, 'pay', 'unknown', { status: 'cancelled' });
  assert.match(confirmed.flow.text, /This purchase was cancelled\..*cannot confirm the permission return here\. The wallet may still be held\. Do not send this request again\. Once the wallet is free, you can start again in ChatGPT\./);
  assert.doesNotMatch(confirmed.flow.text, /cannot tell yet whether permission was granted/);
  assert.equal(confirmed.retry().length, 0);
  const reloaded = await page(t, 'pay', 'unknown', { status: 'cancelled' });
  assert.match(reloaded.flow.text, /This purchase was cancelled\..*cannot confirm the permission return here\. The wallet may still be held\. Do not send this request again\. Once the wallet is free, you can start again in ChatGPT\./);
  assert.equal(reloaded.retry().length, 0);
  for (const change of [{ evidence: undefined }, { id: 'other' }]) {
    const unconfirmed = await page(t, 'pay', 'unknown', { status: 'cancelled', change });
    assert.match(unconfirmed.flow.text, /The wallet cannot tell yet whether permission was granted\. The wallet stays held\. Do not send again\./);
    assert.doesNotMatch(unconfirmed.flow.text, /This purchase was cancelled|start again in ChatGPT/);
  }
});

test('an open payment with an unknown permission stays held without offering cancel', async t => {
  const p = await page(t, 'pay', 'unknown');
  assert.match(p.flow.text, /The wallet cannot tell yet whether permission was granted\. The wallet stays held\. Do not send again\./);
  assert.doesNotMatch(p.flow.text, /You can ask to cancel this purchase/);
  assert.equal(p.retry().length, 1);
});

test('a lost unsaved permission speaks of this page only without offering cancel or retry', async t => {
  const p = await page(t, 'pay', 'unknown', { lost: true });
  const expected = 'This page cannot find out whether permission was granted. Another open tab of this purchase may still know; look there first. The wallet stays held. Do not send this request again.';
  assert.equal(p.flow.querySelector('p[role="alert"]')?.text, expected);
  assert.doesNotMatch(p.flow.text, /cannot find out any more|cannot tell yet|You can ask to cancel this purchase/);
  assert.equal(p.retry().length, 0);
});

test('the Agreement recovery dialog keeps the lost permission answer and uses the same sentence as the page', async t => {
  const p = await page(t, 'create', 'unknown', { lost: true });
  const pageAlert = p.flow.querySelector('p[role="alert"]')?.text;
  const lane = laneFor('create');
  const unexpected = () => assert.fail('unexpected approval or write');
  const stage = createStage5({
    descriptors: { read: async () => ({ agreementHash: 'a'.repeat(64), approvalRevision: 'approval', deliveryId: 'delivery' }), remove: unexpected },
    session: { readCreateHistory: async () => started(lane), request: async () => ({ success: true, data: { state: 'unknown', lost: true } }) },
    boundedJson: unexpected, now: Date.now,
  });
  const answer = await stage({ id, token: 'test', address, origin: 'https://example.invalid', recovery: true, api: unexpected,
    gate: { checkedClaimContext: unexpected, signCreateClaim: unexpected, expectAgreementCreate: unexpected, coverCreate: unexpected, openReadbackOnly() {} },
    start: { intent: { expiresAt: '2030-01-01T00:00:00.000Z' }, resume: { kind: 'create-recovery', delivery: { id: 'delivery', state: 'claimed' } } } });
  assert.equal(answer.answer, 'readback_only');
  assert.equal(answer.code, 'lease_lost');
  assert.equal(answer.recheck, false);
  const [message, code, scope] = describeRecovery(answer).split('\n');
  assert.equal(message, pageAlert);
  assert.doesNotMatch(message, /\blease\b/);
  assert.equal(code, 'Code: lease_lost');
  assert.equal(scope, 'Agreement: ' + 'a'.repeat(64) + ' (approval)');
});

test('lost is ignored unless the reply succeeds with state unknown', async t => {
  const p = await page(t, 'pay', 'held', { lost: true });
  assert.match(p.flow.text, /server has not confirmed that the permission was given back/);
  assert.doesNotMatch(p.flow.text, /Another open tab/);
  assert.equal(p.retry().length, 1);
  wallet.request = async ({ method }) => {
    if (method === 'connect') return { success: true, data: address };
    if (method === 'readEffectHistory') return { success: true, data: started(laneFor('pay')) };
    if (method === 'readLease') return { success: false, data: { state: 'unknown', lost: true } };
    throw new Error('unexpected wallet request');
  };
  await p.retry()[0].fire('click');
  assert.match(p.flow.text, /cannot tell yet whether permission was granted/);
  assert.doesNotMatch(p.flow.text, /Another open tab/);
  assert.equal(p.retry().length, 1);
  const lane = laneFor('create');
  const unexpected = () => assert.fail('unexpected approval or write');
  for (const [reply, expectedCode, expectedRecheck] of [
    [{ success: true, data: { state: 'held', lost: true } }, 'lease_held', true],
    [{ success: false, data: { state: 'unknown', lost: true } }, 'lease_unknown', false],
  ]) {
    const stage = createStage5({
      descriptors: { read: async () => ({ agreementHash: 'a'.repeat(64), approvalRevision: 'approval', deliveryId: 'delivery' }), remove: unexpected },
      session: { readCreateHistory: async () => started(lane), request: async () => reply },
      boundedJson: unexpected, now: Date.now,
    });
    const answer = await stage({ id, token: 'test', address, origin: 'https://example.invalid', recovery: true, api: unexpected,
      gate: { checkedClaimContext: unexpected, signCreateClaim: unexpected, expectAgreementCreate: unexpected, coverCreate: unexpected, openReadbackOnly() {} },
      start: { intent: { expiresAt: '2030-01-01T00:00:00.000Z' }, resume: { kind: 'create-recovery', delivery: { id: 'delivery', state: 'claimed' } } } });
    assert.equal(answer.code, expectedCode);
    assert.equal(answer.recheck, expectedRecheck);
  }
});

test('a cancelled purchase with a lost unknown permission uses the cancelled wording without retry', async t => {
  const p = await page(t, 'pay', 'unknown', { status: 'cancelled', lost: true });
  assert.match(p.flow.text, /This purchase was cancelled\. The wallet cannot confirm the permission return here\. The wallet may still be held\. Do not send this request again\. Once the wallet is free, you can start again in ChatGPT\./);
  assert.match(p.flow.text, /Another open tab of this purchase may still know. Look there first/);
  assert.doesNotMatch(p.flow.text, /The wallet stays held/);
  assert.equal(p.retry().length, 0);
});

for (const state of ['held', 'unsaved']) {
  test('a cancelled purchase with permission ' + state + ' uses the cancelled wording without retry', async t => {
    const p = await page(t, 'pay', state, { status: 'cancelled' });
    assert.match(p.flow.text, /This purchase was cancelled\. The wallet cannot confirm the permission return here\. The wallet may still be held\. Do not send this request again\. Once the wallet is free, you can start again in ChatGPT\./);
    assert.doesNotMatch(p.flow.text, /The wallet stays held/);
    assert.equal(p.retry().length, 0);
  });
}

for (const [kind, verb] of [['pay', 'pay'], ['create', 'send']]) {
  test('Ask again explains a missing permission record on the page for ' + kind, async t => {
    const p = await page(t, kind, 'unknown');
    const log = document.getElementById('log');
    wallet.state = 'missing';
    await p.retry()[0].fire('click');
    assert.match(log.text, new RegExp(`This wallet has no record of the permission\\. Do not ${verb} again\\..*cancel this purchase`));
  });
}

for (const switchKind of ['provider', 'address']) {
  test('a late payment error answer keeps the notice of the newer wallet after ' + switchKind + ' change', async t => {
    let switched = false;
    const nextAddress = '0x' + '9'.repeat(64);
    const p = await page(t, 'pay', 'held', {
      send: { success: false, error: { code: 'eb_lease_unknown', message: 'Nothing was signed or sent.' }, data: { state: 'withheld', lease: 'refused' } },
      onReport: async () => {
        if (switched) return;
        switched = true;
        if (switchKind === 'provider') {
          wallet.onProviderReady({ ...wallet });
          await document.getElementById('connect').fire('click');
          await flush();
        } else {
          wallet.address = nextAddress;
          wallet.onPublicState({ locked: true });
          wallet.onPublicState({ locked: false });
          await document.getElementById('connect').fire('click');
          await flush();
        }
      },
    });
    await p.button('Send payment from wallet').fire('click');
    assert.equal(switched, true);
    assert.equal(p.retry().length, 0);
    assert.doesNotMatch(p.flow.text, /server refused permission/);
  });
}

test('Agreement recovery reports unknown when giveBackLease answers success false', async () => {
  const lane = laneFor('create');
  const unexpected = () => assert.fail('unexpected approval or write');
  const stage = createStage5({
    descriptors: { read: async () => ({ agreementHash: 'a'.repeat(64), approvalRevision: 'approval', deliveryId: 'delivery' }), remove: unexpected },
    session: { readCreateHistory: async () => started(lane), request: async () => ({ success: false, error: { code: 'x', message: 'y' } }) },
    boundedJson: unexpected, now: Date.now,
  });
  const answer = await stage({ id, token: 'test', address, origin: 'https://example.invalid', recovery: true, api: unexpected,
    gate: { checkedClaimContext: unexpected, signCreateClaim: unexpected, expectAgreementCreate: unexpected, coverCreate: unexpected, openReadbackOnly() {} },
    start: { intent: { expiresAt: '2030-01-01T00:00:00.000Z' }, resume: { kind: 'create-recovery', delivery: { id: 'delivery', state: 'claimed' } } } });
  assert.equal(answer.answer, 'readback_only');
  assert.equal(answer.code, 'lease_unknown');
  assert.match(describeRecovery(answer), /cannot tell yet whether permission was granted/i);
});

test('a permission notice for a payment leaves the fetched Agreement warning intact', async t => {
  const p = await page(t, 'pay', 'refused', { rechecked: {
    status: 'agreement_pending', delivery: { state: 'claimed' }, evidence: { protocol: { stage: 'agreement-signing', layers: {} } },
  } });
  assert.match(p.flow.text, /server refused permission/i);
  await p.button('Re-check DACS steps').fire('click');
  await flush();
  assert.match(p.flow.text, /A wallet already fetched the Agreement request/);
  assert.match(p.flow.text, /may have signed the request/);
  assert.equal(p.button('Sign the DACS Agreement'), undefined);
});

for (const refusedCheck of ['recovery_held', 'seller_suspended']) {
  test('the kept native payment shows the action for ' + refusedCheck, async t => {
    const p = await page(t, 'pay', refusedCheck, { send: true, refusedCheck, viewUnavailable: refusedCheck === 'seller_suspended' });
    await p.button('Send payment from wallet').fire('click');
    await flush();
    assert.ok(p.paths.at(-2).endsWith('/wallet-check') && p.paths.at(-1).endsWith('/view'));
    assert.equal(p.calls.some(([name]) => name === 'sendTransaction'), false);
    assert.deepEqual(p.reports, []);
    if (refusedCheck === 'recovery_held') {
      assert.match(p.flow.text, /Do not pay again/);
      assert.equal(p.button('Send payment from wallet'), undefined);
    } else {
      assert.match(p.flow.text, /after “Re-check DACS steps”/);
      assert.equal(p.flow.querySelectorAll('button').filter(b => b.text === 'Re-check DACS steps').length, 1);
    }
  });
}
