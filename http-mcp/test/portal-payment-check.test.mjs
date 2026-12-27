import test from 'node:test';
import assert from 'node:assert/strict';
import { portalHarness, tabLocks, tabStorage } from './helpers/portal-auto-harness.mjs';

const profile = { profile: 'testnet-tp1', evidenceMode: 'testnet-tp1-pinned', network: 'TEST', chainIdentity: 'b'.repeat(64), methods: ['sendTransaction'] };
const domain = { mode: 'public-chain-read', network: profile.network, chainIdentity: profile.chainIdentity };
const evidence = { protocol: { stage: 'agreement-anchored', nativePayment: {} } };
const CHECK = 'dacs:payment:TEST:check';
const PAYMENT = 'dacs:payment:TEST';
const APPROVE = 'Approve exact terms';
const SEND = 'Send payment from wallet';
const UNKNOWN = { success: false, data: null, error: { code: 'outcome_unknown', message: 'TEST unknown' } };
const GUIDANCE = /The purchase stays held\. Check the purchase status in ChatGPT\. Do not buy it again\./;
const UNKNOWN_PAYMENT = /This browser cannot tell yet whether the payment was sent\./;
const BLOCKED = /This browser blocks or lacks the storage or the tab check that this page needs\. Allow it, then try again\./;
const THIS_ATTEMPT = /The approval was signed\. The payment was not requested in this attempt\./;
const UNSENT = /sent nothing|nothing was (signed|sent|paid)|never requested|not requested in this attempt|wallet was not asked/i;

function page({ auto = false, initial = 'approved', shared = tabStorage(), locks = tabLocks(shared), onRequest, onHandoff } = {}) {
  const h = portalHarness({ status: initial, evidence }, (path, body, enrich) => {
    if (path.endsWith('/challenge')) return { ok: true, data: { challengeId: 'TEST', expiresAt: new Date(Date.now() + 60000).toISOString() } };
    const data = enrich({ status: 'payment_handoff', evidence });
    if (/\/(approve|handoff)$/.test(path)) {
      onHandoff?.(data);
      data.payload = enrich.payment({ nonce: 7 });
    }
    return { ok: true, data };
  }, { auto, shared, locks, domain, profile });
  const provider = h.context.fakeProvider, request = provider.request;
  provider.request = async (req) => {
    onRequest?.(req.method);
    const reply = await request(req);
    return req.method === 'sendTransaction' ? UNKNOWN : reply;
  };
  const flow = h.document.getElementById('flow');
  h.click = (label) => flow.querySelectorAll('button').find((b) => b.text === label).fire('click');
  h.text = () => flow.text + h.document.getElementById('log').text;
  h.routes = () => h.requests.map(({ path }) => path.split('/').at(-1)).filter((name) => name !== 'view');
  h.methods = () => h.wallet.map(({ method }) => method);
  return h;
}

for (const auto of [false, true]) {
  const entry = auto ? 'automatic' : 'default';
  for (const stage of ['before approval', 'after approval', 'after payment request']) {
    test(`${entry} page describes storage loss ${stage}`, async () => {
      const shared = tabStorage();
      const loseStorage = () => { shared.getItem = shared.setItem = () => { throw new Error('TEST storage'); }; };
      const h = page({ auto, initial: 'awaiting_approval', shared, onRequest(method) {
        if (stage === 'after payment request' && method === 'sendTransaction') loseStorage();
      }, onHandoff() { if (stage === 'after approval') loseStorage(); } });
      await h.start();
      if (stage === 'before approval') loseStorage();
      await h.click(APPROVE);
      if (stage === 'before approval') {
        assert.deepEqual([h.methods(), h.routes()], [[], []]);
        assert.match(h.text(), UNKNOWN_PAYMENT);
        assert.doesNotMatch(h.text(), UNSENT);
      } else if (stage === 'after approval') {
        assert.deepEqual([h.methods(), h.routes()], [['sign'], ['challenge', 'approve']]);
        assert.match(h.text(), GUIDANCE);
        assert.match(h.text(), UNKNOWN_PAYMENT);
        assert.doesNotMatch(h.text(), UNSENT);
        assert.doesNotMatch(h.text(), /wallet was not asked|sent nothing/i);
      } else {
        assert.deepEqual([h.methods(), h.routes()], [['sign', 'sendTransaction'], ['challenge', 'approve', 'report']]);
        assert.match(h.text(), /payment outcome unknown|this payment may have been sent/i);
        assert.doesNotMatch(h.text(), UNSENT);
      }
    });
  }
}

test('a later wallet history check keeps the outcome unknown when locks are unavailable', async () => {
  const shared = tabStorage();
  shared.setItem(PAYMENT, JSON.stringify({ nonce: 7, txHash: null }));
  const h = page({ shared, locks: null, initial: 'payment_handoff' });
  await h.start();
  await h.click('Check this payment in your wallet');
  assert.match(h.text(), /cannot tell yet/i);
  assert.doesNotMatch(h.text(), UNSENT);
  assert.deepEqual([h.methods(), h.routes(), shared.notes()], [[], [], [PAYMENT]]);
});

test('each payment route waits for its own storage check and requests one handoff', async () => {
  for (const initial of ['approved', 'awaiting_approval']) {
    const shared = tabStorage(), manager = tabLocks(shared), events = [];
    const locks = { request(name, options, work) {
      if (name === CHECK && !events.length) { events.push('busy'); return work(null); }
      return manager.request(name, options, work);
    } };
    const get = shared.getItem;
    shared.getItem = (key) => { if (key === CHECK) events.push('read'); return get(key); };
    const h = page({ initial, locks, shared, onHandoff() { events.push('handoff'); } });
    await h.start();
    await h.click(initial === 'approved' ? SEND : APPROVE);
    assert.deepEqual(events, ['busy', 'read', 'handoff']);
    assert.deepEqual(h.methods(), initial === 'approved' ? ['sendTransaction'] : ['sign', 'sendTransaction']);
    assert.deepEqual(h.routes(), initial === 'approved' ? ['handoff', 'report'] : ['challenge', 'approve', 'report']);
    assert.equal(get(CHECK), null);
  }
});

test('a busy check directs the buyer to the other tab and then to purchase status', { timeout: 5000 }, async () => {
  for (const initial of ['approved', 'awaiting_approval']) {
    let tries = 0;
    const locks = { request(name, options, work) { tries++; return work(null); } };
    const h = page({ initial, locks });
    await h.start();
    await h.click(initial === 'approved' ? SEND : APPROVE);
    assert.deepEqual([h.routes(), h.methods()], [[], []]);
    assert.ok(tries > 1);
    assert.match(h.text(), UNKNOWN_PAYMENT);
    assert.match(h.text(), /Wait for the other tab to finish or close it\. Then check the purchase status in ChatGPT\./);
    assert.doesNotMatch(h.document.getElementById('log').text, /again|not requested in this attempt/i);
    assert.doesNotMatch(h.text(), /sent nothing|nothing was paid/i);
  }
});

test('two tabs with unavailable storage each check and stop before the handoff', async () => {
  const shared = tabStorage(), manager = tabLocks(shared), checks = [];
  let busy = 0;
  const locks = { request(name, options, work) {
    return manager.request(name, options, async (lock) => {
      if (!lock) busy++;
      // Both clicks reach the lock manager before the first storage write.
      await Promise.resolve();
      return work(lock);
    });
  } };
  const tabs = [0, 1].map((index) => page({ shared: { ...shared, setItem(key, value) {
    if (key === CHECK) { checks.push(index); throw new Error('TEST storage'); }
    shared.setItem(key, value);
  } }, locks }));
  await Promise.all(tabs.map((h) => h.start()));
  await Promise.all(tabs.map((h) => h.click(SEND)));
  assert.ok(busy > 0);
  assert.deepEqual(checks.sort(), [0, 1]);
  for (const h of tabs) assert.deepEqual([h.routes(), h.methods()], [[], []]);
  assert.deepEqual(shared.notes(), []);
});

test('a signed approval and an unavailable payment note name the unrequested payment', async () => {
  const shared = tabStorage(), save = shared.setItem, writes = [];
  const h = page({ initial: 'awaiting_approval', shared, onRequest(method) {
    if (method === 'sign') shared.setItem = (key, value) => {
      if (key !== PAYMENT) return save(key, value);
      writes.push(key);
      throw new Error('TEST quota');
    };
  } });
  await h.start();
  await h.click(APPROVE);
  assert.deepEqual([h.methods(), h.routes(), writes], [['sign'], ['challenge', 'approve'], [PAYMENT]]);
  assert.match(h.text(), /This browser could not record the payment\./);
  assert.match(h.text(), THIS_ATTEMPT);
  assert.match(h.text(), GUIDANCE);
  assert.doesNotMatch(h.text(), /never requested/i);
  assert.doesNotMatch(h.text(), /wallet was not asked|sent nothing/i);
});

test('a note from another tab keeps its unknown status when storage becomes read-only', async () => {
  const shared = tabStorage(), h = page({ shared });
  await h.start();
  const note = JSON.stringify({ nonce: 7, txHash: null });
  shared.setItem(PAYMENT, note);
  shared.setItem = () => { throw new Error('TEST quota'); };
  await h.click(SEND);
  assert.deepEqual([h.methods(), h.routes(), shared.getItem(PAYMENT)], [[], [], note]);
  assert.match(h.text(), /This payment may have been sent/);
  assert.match(h.text(), GUIDANCE);
  assert.doesNotMatch(h.text(), /nothing was paid|never requested|sent nothing|Send payment from wallet/i);
});

test('an unreadable payment note stops both actions before the storage trial', async () => {
  for (const initial of ['approved', 'awaiting_approval']) for (const failures of [1, Infinity]) {
    const shared = tabStorage(), get = shared.getItem, save = shared.setItem, writes = [];
    let reads = 0;
    const h = page({ initial, shared });
    await h.start();
    shared.getItem = (key) => {
      if (key === PAYMENT && ++reads <= failures) throw new Error('TEST read');
      return get(key);
    };
    shared.setItem = (key, value) => { writes.push(key); save(key, value); };
    await h.click(initial === 'approved' ? SEND : APPROVE);
    assert.deepEqual([h.methods(), h.routes(), writes], [[], [], []]);
    assert.match(h.text(), UNKNOWN_PAYMENT);
    assert.doesNotMatch(h.text(), UNSENT);
  }
});

test('the handoff message uses the local check and the available payment evidence', async () => {
  for (const auto of [false, true]) for (const state of ['empty', 'unreadable', 'noted', 'reported', 'unknown']) {
    const shared = tabStorage(), get = shared.getItem;
    const h = page({ auto, shared, onHandoff(data) {
      shared.removeItem('dacs:approved:TEST');
      if (state === 'unreadable') shared.getItem = (key) => {
        if (key === PAYMENT) throw new Error('TEST read');
        return get(key);
      };
      if (state === 'noted') shared.setItem(PAYMENT, JSON.stringify({ nonce: 7, txHash: null }));
      if (state === 'reported') data.evidence = { ...data.evidence, reportedTxHash: 'a'.repeat(64) };
      if (state === 'unknown') data.evidence = { ...data.evidence, outcomeUnknown: true, next: 'Check the outcome.' };
    } });
    await h.start();
    await h.click(SEND);
    assert.deepEqual([h.methods(), h.routes()], [[], ['handoff']], state);
    const log = h.document.getElementById('log').text;
    assert.match(log, /no record of the terms you approved/, state);
    assert.match(log, GUIDANCE, state);
    assert.doesNotMatch(log, /browser where you approved it/, state);
    assert.match(log, state === 'empty' ? THIS_ATTEMPT : UNKNOWN_PAYMENT, state);
    if (state !== 'empty') assert.doesNotMatch(log, UNSENT, state);
    assert.doesNotMatch(log, /never requested/i);
  }
});

test('the payment lock uses the note available when the lock manager answers', async () => {
  const shared = tabStorage(), manager = tabLocks(shared), get = shared.getItem;
  const locks = { request(name, options, work) {
    if (name !== PAYMENT) return manager.request(name, options, work);
    shared.getItem = (key) => {
      if (key === PAYMENT) throw new Error('TEST read');
      return get(key);
    };
    throw new Error('TEST lock');
  } };
  const h = page({ shared, locks });
  await h.start();
  await h.click(SEND);
  assert.deepEqual([h.routes(), h.methods()], [['handoff'], []]);
  assert.match(h.text(), UNKNOWN_PAYMENT);
  assert.match(h.text(), GUIDANCE);
  assert.doesNotMatch(h.text(), UNSENT);
});

test('the automatic page checks its lifetime after waiting for the payment check', async () => {
  for (const close of [false, true]) {
    const shared = tabStorage(), manager = tabLocks(shared);
    let tries = 0;
    const locks = { async request(name, options, work) {
      if (name === CHECK) {
        if (++tries === 1) return work(null);
        if (close) await h.window.fire('pagehide');
      }
      return manager.request(name, options, work);
    } };
    const h = page({ auto: true, shared, locks });
    await h.start();
    const session = () => h.storage.keys().map((key) => [key, h.storage.getItem(key)]);
    const before = session();
    await h.click(SEND);
    assert.equal(tries, 2);
    assert.deepEqual(h.routes(), close ? [] : ['handoff', 'report']);
    assert.deepEqual(h.methods(), close ? [] : ['sendTransaction']);
    if (close) assert.deepEqual([shared.notes(), session()], [[], before]);
  }
});

test('a note arriving as the check becomes available takes priority on both routes', async () => {
  for (const initial of ['approved', 'awaiting_approval']) {
    const shared = tabStorage(), manager = tabLocks(shared), save = shared.setItem, writes = [];
    const note = JSON.stringify({ nonce: 7, txHash: null });
    let tries = 0;
    const locks = { request(name, options, work) {
      if (name === CHECK) {
        if (++tries === 1) return work(null);
        save(PAYMENT, note);
      }
      return manager.request(name, options, work);
    } };
    const h = page({ shared, locks, initial });
    await h.start();
    shared.setItem = (key, value) => { writes.push(key); save(key, value); };
    await h.click(initial === 'approved' ? SEND : APPROVE);
    assert.deepEqual([tries, writes, h.routes(), h.methods()], [2, [], [], []]);
    assert.equal(shared.getItem(PAYMENT), note);
    assert.match(h.text(), /This payment may have been sent/);
    assert.doesNotMatch(h.text(), /not requested in this attempt|never requested/i);
  }
});

async function keptPage(auto) {
  const shared = tabStorage(), manager = tabLocks(shared), events = [];
  let checked = false, change = true;
  const locks = { request(name, options, work) {
    return manager.request(name, options, async (lock) => {
      if (name === CHECK) {
        checked = true;
        try { return await work(lock); } finally { checked = false; }
      }
      if (change) {
        change = false;
        h.context.fakeProvider.writeProfile = () => ({ ...profile, network: 'OTHER' });
      }
      return work(lock);
    });
  } };
  const h = page({ auto, shared, locks, onRequest(method) { events.push([method, checked]); } });
  await h.start();
  await h.click(SEND);
  assert.deepEqual([h.routes(), h.methods(), shared.notes()], [['handoff'], [], []]);
  assert.match(h.text(), /wallet was changed/i);
  h.context.fakeProvider.writeProfile = () => profile;
  const fetch = h.context.fetch;
  h.context.fetch = (path, ...args) => {
    events.push([path.split('/').at(-1), checked]);
    return fetch(path, ...args);
  };
  return { h, shared, events, checked: () => checked };
}

test('the kept payment holds the check through refresh, wallet request and report', async () => {
  for (const auto of [false, true]) {
    const { h, events, checked } = await keptPage(auto);
    await h.click(SEND);
    assert.deepEqual(events, [['view', true], ['wallet-check', true], ['wallet-check', true], ['sendTransaction', true], ['report', true]]);
    assert.equal(checked(), false);
    assert.deepEqual([h.routes(), h.methods()], [['handoff', 'report'], ['sendTransaction']]);
  }
});

test('the kept payment checks for a note before trying read-only storage', async () => {
  for (const auto of [false, true]) for (const noted of [true, false]) {
    const { h, shared, events } = await keptPage(auto);
    const note = JSON.stringify({ nonce: 7, txHash: null }), writes = [];
    if (noted) shared.setItem(PAYMENT, note);
    shared.setItem = (key) => { writes.push(key); throw new Error('TEST quota'); };
    const log = h.document.getElementById('log'), before = log.text.length;
    await h.click(SEND);
    assert.deepEqual([events, h.methods(), h.routes()], [[], [], ['handoff']]);
    assert.deepEqual(writes, noted ? [] : [CHECK]);
    assert.equal(shared.getItem(PAYMENT), noted ? note : null);
    const message = log.text.slice(before);
    assert.match(message, noted ? UNKNOWN_PAYMENT : THIS_ATTEMPT);
    assert.match(message, GUIDANCE);
    if (noted) assert.doesNotMatch(h.document.getElementById('flow').text, /Send payment from wallet/);
  }
});

test('the storage trial covers the initial payment note before handoff and both note and approval record before approval', async () => {
  const size = JSON.stringify({ nonce: Number.MAX_SAFE_INTEGER, txHash: null }).length;
  const approvedKey = 'dacs:approved:TEST';
  const bothTotal = size + PAYMENT.length + 8192 + approvedKey.length;
  for (const room of [size - 1, size]) {
    const shared = tabStorage(), save = shared.setItem, lengths = [];
    const h = page({ initial: 'approved', shared });
    await h.start();
    shared.setItem = (key, value) => {
      if (key === CHECK || key === PAYMENT) {
        lengths.push(value.length);
        if (value.length > room) throw new Error('TEST quota');
      }
      save(key, value);
    };
    await h.click(SEND);
    assert.equal(shared.getItem(CHECK), null);
    if (room < size) {
      assert.deepEqual([h.routes(), h.methods(), lengths], [[], [], [size]]);
      assert.match(h.text(), THIS_ATTEMPT);
    } else {
      assert.equal(lengths[0], size);
      assert.ok(lengths[1] > 0 && lengths[1] <= size);
      assert.deepEqual(h.methods(), ['sendTransaction']);
      assert.deepEqual(h.routes(), ['handoff', 'report']);
    }
  }
  for (const room of [CHECK.length + size, bothTotal - 1, bothTotal]) {
    const shared = tabStorage(), save = shared.setItem, entries = new Map();
    const h = page({ initial: 'awaiting_approval', shared });
    await h.start();
    const total = () => [...entries].reduce((sum, [k, v]) => sum + k.length + v.length, 0);
    shared.setItem = (key, value) => {
      const prev = entries.get(key);
      const delta = value.length - (prev?.length ?? 0) + (prev === undefined ? key.length : 0);
      if (total() + delta > room) throw new Error('TEST quota');
      entries.set(key, value);
      save(key, value);
    };
    const remove = shared.removeItem;
    shared.removeItem = (key) => { entries.delete(key); remove(key); };
    await h.click(APPROVE);
    assert.equal(shared.getItem(CHECK), null);
    if (room < bothTotal) {
      assert.deepEqual([h.routes(), h.methods()], [[], []], `room ${room}`);
      assert.match(h.text(), /This attempt sent nothing/, `room ${room}`);
    } else {
      assert.deepEqual(h.methods(), ['sign', 'sendTransaction'], `room ${room}`);
      assert.deepEqual(h.routes(), ['challenge', 'approve', 'report'], `room ${room}`);
    }
  }
});

test('a payment note that becomes unreadable inside the check lock stops before handoff', async () => {
  for (const initial of ['approved', 'awaiting_approval']) {
    const shared = tabStorage(), manager = tabLocks(shared), get = shared.getItem, save = shared.setItem, writes = [];
    const locks = { request(name, options, work) {
      return manager.request(name, options, (lock) => {
        if (name === CHECK && lock) {
          shared.getItem = (key) => {
            if (key === PAYMENT) throw new Error('TEST read inside lock');
            return get(key);
          };
        }
        return work(lock);
      });
    } };
    const h = page({ initial, shared, locks });
    await h.start();
    shared.setItem = (key, value) => { writes.push(key); save(key, value); };
    await h.click(initial === 'approved' ? SEND : APPROVE);
    assert.deepEqual([h.routes(), h.methods(), writes], [[], [], []], initial);
    assert.match(h.text(), UNKNOWN_PAYMENT, initial);
    assert.match(h.text(), BLOCKED, initial);
    assert.doesNotMatch(h.text(), UNSENT, initial);
  }
});

test('once keeps unknown wording when handoff evidence already has a reported hash or unknown outcome', async () => {
  for (const kind of ['reported', 'unknown']) for (const mode of ['lock', 'forget']) {
    const shared = tabStorage(), manager = tabLocks(shared), save = shared.setItem;
    const locks = { request(name, options, work) {
      if (mode === 'lock' && name === PAYMENT) throw new Error('TEST lock');
      return manager.request(name, options, work);
    } };
    const h = page({ shared, locks, onHandoff(data) {
      if (kind === 'reported') data.evidence = { ...data.evidence, reportedTxHash: 'a'.repeat(64) };
      if (kind === 'unknown') data.evidence = { ...data.evidence, outcomeUnknown: true, next: 'Check the outcome.' };
      if (mode === 'forget') shared.setItem = (key, value) => { if (key !== PAYMENT) save(key, value); };
    } });
    await h.start();
    await h.click(SEND);
    assert.deepEqual([h.methods(), h.routes()], [[], ['handoff']], `${kind}/${mode}`);
    const log = h.document.getElementById('log').text;
    assert.match(log, UNKNOWN_PAYMENT, `${kind}/${mode}`);
    assert.doesNotMatch(log, THIS_ATTEMPT, `${kind}/${mode}`);
    assert.doesNotMatch(log, UNSENT, `${kind}/${mode}`);
  }
});
