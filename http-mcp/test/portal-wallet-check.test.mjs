// The purchase page right before and right after its wallet: the server's check before a payment and before the Agreement signature, and
// the one read of the saved purchase after a signature whose request failed. Each case counts what the wallet was asked for.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { flush } from './helpers/portal-auto-dom.mjs';
import { portalHarness, tabStorage } from './helpers/portal-auto-harness.mjs';

const PINNED = { profile: 'testnet-tp1', evidenceMode: 'testnet-tp1-pinned', network: 'TEST', chainIdentity: 'b'.repeat(64), methods: ['sendTransaction'] };
const DOMAIN = { mode: 'public-chain-read', network: PINNED.network, chainIdentity: PINNED.chainIdentity };
const SEND = 'Send payment from wallet', APPROVE = 'Approve exact terms', SIGN = 'dacs-sign-agreement', DECLINE = 'dacs-decline';
const PAUSED = 'This purchase is paused, so your wallet was not asked for the payment; keep this page open: the payment stays ready here, and you can send it after';
const NO_WORD = 'The server did not confirm that this purchase still waits for its payment, so your wallet was not asked for it; you can try again.';
const AGREEMENT_PAUSED = 'This purchase is paused, so your wallet was not asked to sign the Agreement; nothing was paid, and you can go on';
const refusal = (error, status = 409) => ({ ok: false, status, data: { error, message: `TEST ${error}` } });
const lost = () => Promise.reject(new TypeError('TEST the answer is lost'));

/**
 * One tab on the server double `server`, whose saved purchase is `server.view`. A native payment is handed out once. `answers[step]`
 * takes the place of the double's own answer.
 */
function open(server, { page = 'plain', shared, storage, answers = {} } = {}) {
  const read = () => structuredClone(server.view), h = portalHarness(new Proxy({}, { get: (_, key) => server.view[key], ownKeys: () => Reflect.ownKeys(server.view), getOwnPropertyDescriptor: (_, key) => ({ value: server.view[key], enumerable: true, configurable: true }) }),
    async (path, body, enrich) => {
      const step = path.split('/purchase/TEST/')[1];
      if (answers[step]) return answers[step](enrich, body);
      if (step === 'challenge') return { ok: true, data: { challengeId: 'TEST-challenge', expiresAt: new Date(Date.now() + 60_000).toISOString() } };
      if (['approve', 'handoff'].includes(step)) {
        if (server.native && server.handed) return refusal('native_payment_already_issued');
        server.handed = true;
        server.view.status = 'payment_handoff';
        return { ok: true, data: { ...enrich(read()), payload: enrich.payment({ nonce: 7 }), relayAccess: { capability: 'TEST-capability' } } };
      }
      if (step === 'report') { server.reports.push(body); server.view.status = 'broadcast_reported'; }
      return { ok: true, data: enrich(read()) };
    }, { page, shared, storage, domain: DOMAIN, profile: PINNED, onCheck: () => server.check?.() });
  const flow = h.document.getElementById('flow'), named = label => flow.querySelectorAll('button').find(({ text }) => text === label);
  return { ...h, named, button: id => flow.querySelector(`button[id="${id}"]`), text: () => flow.text, log: () => h.document.getElementById('log').text,
    steps: () => h.requests.map(({ path }) => path.split('/purchase/TEST/')[1]), asked: method => h.wallet.filter(request => request.method === method).length,
    async click(button) { await button.fire('click'); await flush(); } };
}
const payment = (native, status = 'approved') => ({ native, handed: false, reports: [], check: null,
  view: { id: 'TEST', status, evidence: { protocol: { stage: 'agreement-anchored', ...(native ? { nativePayment: {} } : {}) } } } });

// What the server answers to the check, and what the page says.
const CHECKS = {
  'the stop file is there': [() => refusal('writes_stopped'), PAUSED],
  'a pause is saved': [() => refusal('writes_suspended'), PAUSED],
  'the seller steps are paused': [() => refusal('seller_suspended'), PAUSED],
  'the stop cannot be read': [() => refusal('stop_check_failed', 503), PAUSED],
  'no answer comes': [lost, NO_WORD],
  'the server fails': [() => refusal('internal_error', 500), NO_WORD],
  'the purchase moved on': [() => refusal('invalid_state'), NO_WORD],
  'the answer is for another purchase': [() => ({ ok: true, data: { id: 'pur_other', ready: true } }), NO_WORD],
  'the answer is no yes': [() => ({ ok: true, data: { id: 'TEST', ready: false } }), NO_WORD],
};

for (const page of ['plain', 'hooked', 'auto-advance']) for (const native of [true, false]) {
  test(`${page} page, ${native ? 'native' : 'other'} payment: without the server's yes the wallet is not asked, and a repeat sends the payment once`, async () => {
    const server = payment(native), h = open(server, { page });
    try {
      await h.start();
      let handoffs = 0;
      for (const [name, [answer, text]] of Object.entries(CHECKS)) {
        const checks = h.checks.length, views = h.steps().filter(step => step === 'view').length;
        const sellerPaused = name === 'the seller steps are paused';
        server.check = answer;
        server.view.sellerSuspension = sellerPaused ? { id: 'TEST-suspension' } : null;
        await h.click(h.named(SEND));
        assert.equal(Boolean(h.named('Re-check DACS steps')), sellerPaused, `${name}: ${h.text()}`);
        handoffs += native && handoffs ? 0 : 1;
        assert.equal(h.checks.length, checks + 1, `${name}: one check`);
        assert.deepEqual([h.asked('sendTransaction'), h.shared.notes(), server.reports, h.storage.getItem('dacs:auto:TEST:payment')], [0, [], [], null], `${name}: nothing asked, noted or reported`);
        assert.ok(h.log().includes(text), `${name}: ${h.log()}`);
        // A repeat of a kept payment reads the purchase before it as well.
        assert.equal(h.steps().filter(step => step === 'view').length - views, native && checks ? 2 : 1, `${name}: reads`);
        assert.equal(h.steps().filter(step => step === 'handoff').length, handoffs, `${name}: a native payment is handed out once`);
        assert.ok(h.named(SEND) && !h.named(SEND).disabled, `${name}: ${h.text()}`);
      }
      server.check = null;
      await h.click(h.named(SEND));
      assert.deepEqual([h.asked('sendTransaction'), h.wallet.length, server.reports.filter(({ txHash }) => txHash).length > 0 || page === 'auto-advance'], [1, 1, true], h.log());
      assert.equal(h.named(SEND), undefined, 'the payment is not offered again');
    } finally { h.destroy(); }
  });
}

for (const page of ['plain', 'hooked', 'auto-advance']) test(`${page} page refuses a payment without a readable end before asking the wallet`, async () => {
  for (const [step, native, end] of [['approve', true], ['handoff', true], ['handoff', false], ['handoff', true, null], ['handoff', true, '123']]) {
    const approving = step === 'approve', server = payment(native, approving ? 'awaiting_approval' : 'approved');
    const handOut = enrich => {
      server.view.status = 'payment_handoff';
      const view = enrich(structuredClone(server.view));
      if (end === undefined) delete view.paymentEnd;
      else view.paymentEnd = end;
      return { ok: true, data: { ...view, payload: enrich.payment({ nonce: 7 }), relayAccess: { capability: 'TEST-capability' } } };
    };
    const h = open(server, { page, answers: { [step]: handOut } }), grants = [];
    h.context.fakeProvider.setRelayAccess = capability => grants.push(capability);
    try {
      await h.start();
      await h.click(h.named(approving ? APPROVE : SEND));
      assert.match(h.log(), /The payment end time cannot be verified/);
      assert.deepEqual(grants, []);
      assert.deepEqual([h.asked('sign'), h.asked('sendTransaction')], [approving ? 1 : 0, 0]);
      assert.deepEqual([h.shared.notes(), server.reports, h.storage.getItem('dacs:auto:TEST:payment')], [[], [], null]);
    } finally { h.destroy(); }
  }
});

for (const page of ['plain', 'auto-advance']) test(`${page} page: the wallet gets the end of the payment on the page's own clock, also for a kept payment`, async () => {
  const server = payment(true), LEFT = 90_000, handoff = enrich => {
    server.view.status = 'payment_handoff';
    const view = enrich(structuredClone(server.view));
    return { ok: true, data: { ...view, payload: enrich.payment({ nonce: 7 }), relayAccess: { capability: 'TEST-capability' }, paymentEnd: view.serverNow + LEFT } };
  };
  const h = open(server, { page, answers: { handoff } });
  try {
    await h.start();
    const before = performance.now();
    server.check = () => refusal('writes_suspended');
    await h.click(h.named(SEND));
    assert.equal(h.asked('sendTransaction'), 0);
    server.check = null;
    await h.click(h.named(SEND));
    const { payBy } = h.wallet.find(({ method }) => method === 'sendTransaction').effect;
    assert.ok(payBy >= before + LEFT - 1000 && payBy <= performance.now() + LEFT, String(payBy - before));
  } finally { h.destroy(); }
});

test('an approval whose payment meets a pause keeps the native payment, and the same click later sends it without a second approval', async () => {
  const server = payment(true, 'awaiting_approval'), h = open(server);
  await h.start();
  server.check = () => server.handed ? refusal('writes_suspended') : undefined;
  await h.click(h.named(APPROVE));
  assert.deepEqual([h.asked('sign'), h.asked('sendTransaction'), server.reports], [1, 0, []]);
  assert.ok(h.log().includes(`${PAUSED} “Re-check DACS steps”.`), h.log());
  server.check = null;
  await h.click(h.named(SEND));
  assert.deepEqual([h.asked('sign'), h.asked('sendTransaction'), h.steps().filter(step => ['approve', 'handoff'].includes(step))], [1, 1, ['approve']], h.log());
});

test('two tabs of one payment: a tab that the server did not hand the payment to asks no wallet, and the payment goes out once', async () => {
  const server = payment(true), shared = tabStorage(), first = open(server, { shared }), second = open(server, { shared, storage: tabStorage() });
  await first.start();
  await second.start();
  server.check = () => refusal('writes_stopped');
  await first.click(first.named(SEND));
  server.check = null;
  await second.click(second.named(SEND));
  assert.deepEqual([first.asked('sendTransaction'), second.asked('sendTransaction'), second.checks.length], [0, 0, 0], second.log());
  await first.click(first.named(SEND));
  assert.deepEqual([first.asked('sendTransaction'), second.asked('sendTransaction')], [1, 0], first.log());
});

test('a wallet that changes while the server is asked gets no payment, and the right one sends it once', async () => {
  const server = payment(true), h = open(server), own = vm.runInContext('address', h.context);
  await h.start();
  server.check = () => { vm.runInContext(`address = '0x${'2'.repeat(64)}'`, h.context); };
  await h.click(h.named(SEND));
  assert.deepEqual([h.asked('sendTransaction'), server.reports], [0, []], h.log());
  vm.runInContext(`address = ${JSON.stringify(own)}`, h.context);
  server.check = null;
  await h.click(h.named(SEND));
  assert.deepEqual([h.asked('sendTransaction'), h.steps().filter(step => step === 'handoff').length], [1, 1], h.log());
});

const PLAN = { agreementSigningRevision: 7, signRequest: { summary: { amount: '1', amountOs: '1000000000', payee: 'TEST-payee', deadline: 'TEST' }, agreementHash: 'TEST-hash', agreementMessage: 'TEST-agreement' } };
const agreement = (more = {}) => ({ reports: [], view: { id: 'TEST', status: 'agreement_pending', agreementSignatureSaved: false, agreementWaitingForSeller: false, agreementSigningRevision: 7, delivery: null, canDecline: true, evidence: { protocol: { stage: 'agreement-signing', revision: 7 } }, ...more } });

test('the plain page asks for no Agreement signature once a side paused the purchase, and a repeat signs once', async () => {
  const server = agreement(), h = open(server, { answers: { 'agreement/plan': () => ({ ok: true, data: PLAN }),
    'agreement/sign': enrich => { server.view.agreementSignatureSaved = true; return { ok: true, data: enrich(server.view) }; } } });
  await h.start();
  for (const [pause, way] of [[{ writesSuspended: true }, 'after the pause'], [{ writesStopped: true }, 'after the pause'], [{ sellerSuspension: { id: 'TEST' } }, 'after “Re-check DACS steps”']]) {
    const drawn = server.view;
    server.view = { ...drawn, ...pause };
    await h.click(h.button(SIGN));
    assert.equal(h.asked('sign'), 0, way);
    assert.ok(h.log().includes(`${AGREEMENT_PAUSED} ${way}.`), h.log());
    server.view = drawn;
  }
  await h.click(h.button(SIGN));
  assert.deepEqual([h.asked('sign'), h.button(SIGN)], [1, null], h.log());
});

// Every signature that the page sends itself, with a request that fails after the wallet signed.
const SIGNED = {
  Agreement: { step: 'agreement/sign', make: agreement, signatures: 1, button: h => h.button(SIGN), answers: { 'agreement/plan': () => ({ ok: true, data: PLAN }) },
    saved: { agreementSignatureSaved: true, agreementWaitingForSeller: true }, drawn: /the seller has not answered yet/ },
  approval: { step: 'approve', make: () => payment(true, 'awaiting_approval'), signatures: 1, button: h => h.named(APPROVE), saved: { status: 'payment_handoff' }, drawn: /This payment was given to the purchase page once/ },
  'completion signature': { step: 'completion/countersign', signatures: 2, button: h => h.named('Counter-sign completed bundle'), saved: { evidence: { protocol: { stage: 'completed' } } }, drawn: /completed/,
    make: () => ({ reports: [], view: { status: 'settled_verified', evidence: { protocol: { stage: 'awaiting-countersignature' } } } }),
    answers: { 'completion/request': () => ({ ok: true, data: { signRequest: { bundleHash: 'TEST-bundle', bundleMessage: 'TEST-bundle-message', anchorMessage: 'TEST-anchor' } } }) } },
};
for (const [name, { step, make, signatures, button, answers = {}, saved, drawn }] of Object.entries(SIGNED)) {
  test(`after a failed request with the ${name} the page reads the purchase once and draws what is saved`, async () => {
    for (const [failure, reply] of Object.entries({ 'no answer': lost, 'an error': () => refusal('internal_error', 500), 'a stop': () => refusal('writes_stopped'), 'a refusal': () => refusal('invalid_state') })) {
      const server = make(), h = open(server, { answers: { ...answers, [step]: () => { Object.assign(server.view, saved); return reply(); } } });
      await h.start();
      await h.click(button(h));
      const steps = h.steps(), after = steps.slice(steps.indexOf(step) + 1);
      assert.deepEqual([after, h.wallet.length], [['view'], signatures], `${failure}: ${h.log()}`);
      assert.match(h.text(), drawn, failure);
      assert.equal(button(h) ?? null, null, `${failure}: the signature is not asked for again`);
    }
  });
}

test('a wallet that sends the approval itself and answers with its own error is followed by one read of the purchase', async () => {
  for (const [failure, reply] of Object.entries({ 'no answer': lost, 'an error': () => refusal('internal_error', 500), 'a stop': () => refusal('writes_stopped') })) {
    const server = payment(true, 'awaiting_approval'), h = open(server, { answers: { approve: () => { server.view.status = 'payment_handoff'; return reply(); } } });
    h.context.fakeProvider.request = async request => {
      h.wallet.push(request);
      try { return { success: true, data: { signature: 'TEST-signature', submitted: await request.effect.submit('TEST-signature') } }; }
      catch { return { success: false, error: { code: 'dispatch_not_acknowledged', message: 'TEST the wallet has no answer' } }; }
    };
    await h.start();
    await h.click(h.named(APPROVE));
    const steps = h.steps();
    assert.deepEqual([steps.slice(steps.indexOf('approve') + 1), h.wallet.length, h.named(APPROVE)], [['view'], 1, undefined], `${failure}: ${h.log()}`);
  }
});

test('while the purchase cannot be read after a failed Agreement request, the page offers neither a signature nor the end of the purchase', async () => {
  const server = agreement(), h = open(server, { answers: { 'agreement/plan': () => ({ ok: true, data: PLAN }), 'agreement/sign': lost } });
  await h.start();
  const { fetch } = h.context;
  let sent = false;
  h.context.fetch = async (path, options) => {
    if (path.endsWith('/agreement/sign')) sent = true;
    if (sent && path.endsWith('/view')) throw new TypeError('TEST the read is lost');
    return fetch(path, options);
  };
  await h.click(h.button(SIGN));
  assert.equal(h.asked('sign'), 1, h.log());
  for (const id of [SIGN, DECLINE]) assert.ok(!h.button(id) || h.button(id).disabled || h.button(id).hidden, `${id}: ${h.text()}`);
  assert.equal(h.button('dacs-recheck').disabled, false);
  // The button of the old drawing does nothing.
  if (h.button(SIGN)) await h.click(h.button(SIGN));
  assert.equal(h.asked('sign'), 1);
});

test('the Agreement waits for a matching passive answer and a deliberate retry', async () => {
  for (const check of [lost, () => refusal('writes_suspended'), () => refusal('recovery_held'),
    () => ({ ok: true, data: {} }), () => ({ ok: true, data: { id: 'other', ready: true } })]) {
    const server = agreement(), h = open(server, { answers: { 'agreement/plan': () => ({ ok: true, data: PLAN }) } });
    server.check = check;
    await h.start();
    await h.click(h.button(SIGN));
    assert.deepEqual([h.asked('sign'), h.steps().includes('agreement/sign'), server.reports], [0, false, []]);
    assert.match(h.log(), /paused|hold|unknown|not confirm/i);
    assert.deepEqual(h.checks[0].agreement, { id: 'TEST', wallet: '0x' + '1'.repeat(64), termsHash: 'TEST-terms-hash',
      contentHash: 'x', agreementHash: 'TEST-hash', agreementMessage: 'TEST-agreement', revision: 7 });
    server.check = null;
    await flush();
    assert.equal(h.checks.length, 1);
    await h.click(h.button(SIGN));
    assert.deepEqual([h.asked('sign'), h.steps().filter(step => step === 'agreement/sign').length], [1, 1], h.log());
  }
});

test('approval checks the challenge before the prompt and inside the wallet before signing', async () => {
  for (const phase of ['prompt', 'signature']) {
    for (const check of [lost, () => refusal('writes_stopped'), () => refusal('writes_suspended'), () => refusal('seller_suspended'),
      () => refusal('recovery_held'), () => refusal('invalid_state'), () => ({ ok: true, data: { ready: true } })]) {
      const server = payment(true, 'awaiting_approval'), h = open(server);
      let prompts = 0, signatures = 0;
      h.context.fakeProvider.request = async ({ method, effect }) => {
        if (method !== 'sign') return { success: false };
        prompts++;
        if (await effect.approvalRefresh() !== true) return { success: false, error: { code: 'approval_consumed' } };
        signatures++;
        return 'TEST-signature';
      };
      server.check = () => phase === 'prompt' || prompts ? check() : undefined;
      await h.start();
      await h.click(h.named(APPROVE));
      await flush();
      assert.deepEqual([prompts, signatures, h.steps().includes('approve'), h.shared.keys(), server.reports],
        [phase === 'prompt' ? 0 : 1, 0, false, [], []], h.log());
      assert.equal(h.checks[0].approval.challengeId, 'TEST-challenge');
      assert.match(h.log(), /paused|hold|unknown|expired/i);
      assert.equal(h.document.getElementById('flow').querySelectorAll('button').filter(b => b.text === APPROVE).length, 1);
      server.check = null;
      await h.click(h.named(APPROVE));
      assert.deepEqual([signatures, h.steps().filter(step => step === 'approve').length], [1, 1], h.log());
    }
  }
});

test('an expired or undated approval challenge stays before the wallet prompt', async () => {
  for (const expiresAt of [new Date(0).toISOString(), undefined]) {
    const server = payment(true, 'awaiting_approval'), h = open(server, { answers: {
      challenge: () => ({ ok: true, data: { challengeId: 'TEST-challenge', expiresAt } }),
    } });
    await h.start();
    await h.click(h.named(APPROVE));
    assert.deepEqual([h.wallet, h.shared.keys(), h.steps().includes('approve')], [[], [], false]);
    assert.match(h.log(), /expired/i);
  }
});

test('only a completed signature check authorizes a prompt and a late answer has no effect', { timeout: 5000 }, async () => {
  for (const step of ['agreement', 'approval']) {
    for (const late of [false, true]) {
      const server = step === 'agreement' ? agreement() : payment(true, 'awaiting_approval');
      const h = open(server, { answers: { 'agreement/plan': () => ({ ok: true, data: PLAN }) } });
      const entered = Promise.withResolvers(), answer = Promise.withResolvers();
      let controller;
      h.context.AbortSignal = { timeout(ms) {
        assert.ok(ms > 0 && ms <= 10_000);
        controller = new AbortController();
        return controller.signal;
      } };
      server.check = () => {
        entered.resolve();
        return late ? answer.promise : { ok: true, status: 202, data: { id: 'TEST', ready: true } };
      };
      await h.start();
      const button = () => step === 'agreement' ? h.button(SIGN) : h.named(APPROVE);
      const click = h.click(button());
      await Promise.race([entered.promise, click]);
      if (late) controller?.abort();
      await click;
      answer.resolve({ ok: true, status: 200, data: { id: 'TEST', ready: true } });
      await flush();
      assert.equal(h.checks.length, 1, h.log());
      assert.deepEqual([h.wallet, h.shared.keys(), h.steps().includes('approve'), h.steps().includes('agreement/sign')], [[], [], false, false]);
      assert.match(h.log(), /unknown/i);
      assert.ok(button() && !button().disabled);
    }
  }
});

for (const page of ['plain', 'auto-advance']) {
  for (const reason of ['writes_suspended', 'writes_stopped', 'recovery_held', 'invalid_state', 'wallet_changed', 'lost']) {
    test(`${page} payment checks ${reason} under the lock and keeps one handoff for a fresh click`, async () => {
      const server = payment(true), h = open(server, { page });
      let signatures = 0, locked = false;
      const locks = h.context.navigator.locks;
      h.context.navigator.locks = { request: (key, options, work) => locks.request(key, options, async lock => {
        if (key !== 'dacs:payment:TEST') return work(lock);
        locked = Boolean(lock);
        try { return await work(lock); } finally { locked = false; }
      }) };
      const wallet = h.context.fakeProvider, request = wallet.request;
      wallet.request = async req => {
        if (req.method === 'sendTransaction' && await req.effect.approvalRefresh()) signatures++;
        return request(req);
      };
      let underLock;
      server.check = () => {
        if (h.checks.length !== 2) return;
        underLock = locked;
        server.view.sellerSuspension = { id: 'TEST-suspension' };
        if (reason === 'lost') return lost();
        if (reason === 'wallet_changed') { wallet.writeProfile = () => ({ ...PINNED, network: 'OTHER' }); return; }
        return refusal(reason);
      };
      try {
        await h.start();
        await h.click(h.named(SEND));
        assert.equal(underLock, true);
        assert.deepEqual([h.wallet, h.shared.notes(), h.storage.getItem('dacs:auto:TEST:payment'), server.reports], [[], [], null, []]);
        assert.equal(h.steps().at(-1), 'view');
        assert.ok(h.named('Re-check DACS steps'), h.text());
        assert.doesNotMatch(h.text(), /may have been sent/);
        wallet.writeProfile = () => PINNED;
        server.view.sellerSuspension = null;
        if (reason === 'recovery_held') {
          assert.equal(h.named(SEND), undefined);
          await h.click(h.named('Re-check DACS steps'));
          assert.deepEqual([h.wallet, h.shared.notes(), h.storage.getItem('dacs:auto:TEST:payment'), server.reports], [[], [], null, []]);
          assert.ok(h.named(SEND), h.text());
        }
        await h.click(h.named(SEND));
        assert.deepEqual([signatures, h.asked('sendTransaction'), h.steps().filter(step => step === 'handoff').length], [1, 1, 1], h.log());
        assert.equal(h.named(SEND), undefined);
      } finally { h.destroy(); }
    });
  }
}

for (const source of ['prior attempt', 'concurrent same nonce', 'concurrent other nonce', 'saved hash', 'wallet error', 'unknown answer']) {
  test(`a payment note stays for a ${source}`, async () => {
    const server = payment(true), h = open(server, { page: 'auto-advance' });
    const key = 'dacs:payment:TEST', note = JSON.stringify({ nonce: source === 'concurrent other nonce' ? 8 : 7, txHash: source === 'saved hash' ? 'b'.repeat(64) : null });
    let calls = 0;
    const asked = ['wallet error', 'unknown answer'].includes(source);
    h.context.fakeProvider.request = async ({ method, effect }) => {
      if (method !== 'sendTransaction') return { success: false };
      calls++;
      await effect.approvalRefresh();
      if (source === 'wallet error') throw Object.assign(new Error('TEST'), { notAsked: true });
      return { success: false, error: { code: 'outcome_unknown' } };
    };
    server.check = () => {
      if (source === 'prior attempt' && h.checks.length === 1) h.shared.setItem(key, note);
      if (!asked && h.checks.length === 2) {
        h.shared.setItem(key, note);
        if (source !== 'saved hash') return refusal('writes_suspended');
      }
      if (calls) return refusal('writes_stopped');
    };
    try {
      await h.start();
      await h.click(h.named(SEND));
      assert.equal(calls, Number(asked));
      assert.equal(h.shared.getItem(key), note);
      assert.equal(h.named(SEND), undefined);
      if (asked) assert.equal(h.storage.getItem('dacs:auto:TEST:payment'), 'asked');
      if (source === 'unknown answer') assert.equal(server.reports.length, 1);
    } finally { h.destroy(); }
  });
}

test('a wallet check needs explicit HTTP success and releases its abort listener', async () => {
  const server = payment(true), h = open(server);
  const fetch = h.context.fetch, listeners = new Set();
  h.context.AbortSignal = { timeout: () => ({
    addEventListener(_type, listener) { listeners.add(listener); },
    removeEventListener(_type, listener) { listeners.delete(listener); },
  }) };
  h.context.fetch = async (...args) => {
    const reply = await fetch(...args);
    if (args[0].endsWith('/wallet-check')) delete reply.status;
    return reply;
  };
  await h.start();
  await h.click(h.named(SEND));
  assert.deepEqual([h.wallet, h.shared.notes(), server.reports, listeners.size], [[], [], [], 0]);
  h.context.fetch = fetch;
  await h.click(h.named(SEND));
  assert.deepEqual([h.asked('sendTransaction'), listeners.size], [1, 0]);
});

test('a saved link hold needs a current view before the kept native payment is offered', async () => {
  for (const page of ['plain', 'auto-advance']) {
    const server = payment(true), h = open(server, { page });
    server.check = () => {
      if (h.checks.length !== 2) return;
      server.view.linkChanged = true;
      return refusal('recovery_held');
    };
    try {
      await h.start();
      await h.click(h.named(SEND));
      const read = () => h.named('Re-check DACS steps');
      for (const stillHeld of [true, false]) {
        assert.equal(h.named(SEND), undefined);
        assert.ok(read(), h.text());
        server.view.linkChanged = stillHeld;
        await h.click(read());
        assert.deepEqual([h.wallet, h.shared.notes(), h.storage.getItem('dacs:auto:TEST:payment'), server.reports], [[], [], null, []]);
      }
      await h.click(h.named(SEND));
      assert.deepEqual([h.asked('sendTransaction'), h.steps().filter(step => step === 'handoff').length], [1, 1]);
    } finally { h.destroy(); }
  }
});

test('a refresh refusal inside the wallet keeps the requested payment with empty history', async () => {
  const server = payment(true), h = open(server, { page: 'auto-advance' });
  let calls = 0;
  server.check = () => calls ? refusal('writes_suspended') : undefined;
  h.context.fakeProvider.request = async ({ method, effect, params }) => {
    if (method === 'readEffectHistory') return { success: true, data: { lane: params[0].lane, hash: null, records: [] } };
    calls++;
    await effect.approvalRefresh();
    return { success: false, data: null, error: { code: 'approval_consumed', message: 'TEST' } };
  };
  try {
    await h.start();
    await h.click(h.named(SEND));
    assert.deepEqual([calls, server.reports.length, h.checks.length], [1, 1, 3]);
    assert.deepEqual(JSON.parse(h.shared.getItem('dacs:payment:TEST')), { nonce: 7, txHash: null });
    assert.equal(h.storage.getItem('dacs:auto:TEST:payment'), 'asked');
    assert.equal(h.named(SEND), undefined);
  } finally { h.destroy(); }
});
