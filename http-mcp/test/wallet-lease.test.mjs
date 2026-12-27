import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { transactionWallet } from './helpers/tp1-transaction-wallet.mjs';

const { Demos } = await import('../public/portal/embedded-wallet/demos-runtime.mjs');

const leaseId = 'c0ffee00'.repeat(4), capability = 'a'.repeat(43);
const leaseHash = createHash('sha256').update(leaseId).digest('hex');
const ended = { givenBack: true, ended: true };
const phases = w => w.events.filter(event => ['signature', 'release', 'give-back'].includes(event));
const record = w => [...(w.indexedDB.data.get('dacs-wallet-leases')?.stores.get('records').rows.values() ?? [])][0];
const state = w => record(w)?.state;

async function linked(t, kind, options) {
  const w = await transactionWallet(t, kind, options);
  w.session.setRelayAccess(capability);
  w.returns = [];
  w.phase = (phase, init) => {
    const binding = w.observe();
    if (phase === 'signature') {
      w.atRequest = state(w);
      w.savedAccess = record(w).capability;
      if (w.refusal) return Response.json({ error: 'relay_access_denied' }, { status: w.refusal });
      w.address = JSON.parse(init.body).address;
      if (w.change) binding.connectionId = 'changed';
      if (w.lostGrant) throw new Error('answer unavailable');
    }
    if (phase === 'release') w.release = JSON.parse(init.body);
    if (phase === 'give-back') {
      w.returns.push({ body: JSON.parse(init.body), headers: init.headers, credentials: init.credentials, saved: state(w) });
      return w.replyToReturn ? w.replyToReturn() : ended;
    }
    return { binding, leaseId };
  };
  w.recover = (session = w.session) => session.request({ method: 'giveBackLease', params: [{ lane: w.lane }] });
  return w;
}

for (const kind of ['pay', 'create']) {
  test(kind + ' commits before asking and returns the unused grant with the same purchase access', async t => {
    const w = await linked(t, kind);
    w.change = true;
    const result = await w.send();
    assert.equal(w.atRequest, 'asked');
    assert.equal(result.success, false);
    assert.equal(result.data.lease, 'ended');
    assert.deepEqual(phases(w), ['signature', 'give-back']);
    assert.deepEqual(w.returns, [{
      body: { phase: 'give-back', address: w.address, leaseHash },
      headers: { 'content-type': 'application/json', 'x-dacs-relay-access': capability },
      credentials: 'same-origin', saved: 'given-back',
    }]);
    assert.deepEqual([w.inputs, w.posts], [[], []]);
    await w.reload();
    assert.equal((await w.recover()).data.state, 'ended');
    assert.equal((await w.send()).success, false);
    assert.equal(w.returns.length, 1);
    assert.deepEqual([w.inputs, w.posts], [[], []]);
  });

  test(kind + ' saves the key step before signing and keeps the ordinary release after broadcast', async t => {
    const w = await linked(t, kind);
    let atKey;
    w.afterSign = () => { atKey = state(w); };
    assert.equal((await w.send()).success, true);
    assert.equal(atKey, 'key-called');
    assert.deepEqual(phases(w), ['signature', 'release']);
    assert.deepEqual([w.inputs.length, w.posts.length], [1, 2]);
    await w.reload();
    await w.recover();
    assert.deepEqual(phases(w), ['signature', 'release']);
    assert.deepEqual([w.inputs.length, w.posts.length], [1, 2]);
  });

  test(kind + ' waits for strict storage before the request and before the transaction key', async t => {
    for (const step of ['asked', 'key-called']) {
      const w = await linked(t, kind);
      w.indexedDB.abortAt(rows => rows[0]?.state === step, new DOMException('storage full', 'QuotaExceededError'));
      const result = await w.send();
      assert.equal(result.success, false);
      assert.equal(result.error.code, 'eb_lease_unknown');
      assert.equal(result.data.state, 'withheld');
      assert.deepEqual(phases(w), step === 'asked' ? [] : ['signature', 'give-back']);
      assert.equal(result.data.lease, step === 'asked' ? 'not-requested' : 'ended');
      assert.match(result.error.message, /nothing was signed or sent/i);
      assert.deepEqual([w.inputs, w.posts], [[], []]);
      w.restore();
    }
  });

  test(kind + ' saves the hash for another return after a grant storage refusal', async t => {
    const w = await linked(t, kind);
    w.indexedDB.abortAt(rows => rows[0]?.state === 'asked' && rows[0].leaseHash, new DOMException('storage full', 'QuotaExceededError'));
    w.replyToReturn = () => Response.json({ error: 'give_back_unavailable' }, { status: 409 });
    const result = await w.send();
    assert.equal(result.success, false);
    assert.equal(result.error.code, 'eb_lease_unknown');
    assert.equal(result.data.state, 'withheld');
    assert.equal(result.data.lease, 'unsaved');
    assert.equal(result.error.message, 'The wallet could not save the permission for signing. Nothing was signed or sent. The return is unconfirmed. The wallet stays held. Do not send this request again. Use “Ask again” to check the return.');
    assert.doesNotMatch(result.error.message, /asked to/);
    assert.deepEqual(phases(w), ['signature', 'give-back']);
    assert.deepEqual(w.returns, [{
      body: { phase: 'give-back', address: w.address, leaseHash },
      headers: { 'content-type': 'application/json', 'x-dacs-relay-access': capability },
      credentials: 'same-origin', saved: 'unsaved',
    }]);
    assert.deepEqual([record(w).leaseHash, record(w).capability], [leaseHash, capability]);
    assert.ok(!JSON.stringify(record(w)).includes(leaseId));
    await w.reload();
    w.session.setRelayAccess('b'.repeat(43));
    const read = await w.session.request({ method: 'readLease', params: [{ lane: w.lane }] });
    assert.deepEqual([read.data.state, w.returns.length], ['unsaved', 1]);
    w.replyToReturn = null;
    assert.equal((await w.recover()).data.state, 'ended');
    assert.deepEqual(w.returns[1], w.returns[0]);
    assert.equal(record(w).capability, null);
    assert.equal((await w.recover()).data.state, 'ended');
    assert.deepEqual(phases(w), ['signature', 'give-back', 'give-back']);
    assert.deepEqual([w.inputs, w.posts], [[], []]);
  });

  test(kind + ' records a refused request separately from an unavailable answer', async t => {
    for (const status of [403, 409, 500]) {
      const w = await linked(t, kind);
      w.refusal = status;
      const result = await w.send();
      const state = status === 500 ? 'unknown' : 'refused';
      assert.equal(result.data.lease, state);
      assert.equal(w.savedAccess, null);
      assert.equal(record(w).capability, null);
      assert.match(result.error.message, status === 500 ? /cannot/ : /refused.*nothing was signed or sent/i);
      await w.reload();
      assert.equal((await w.recover()).data.state, state);
      assert.deepEqual(phases(w), ['signature']);
      assert.deepEqual([w.inputs, w.posts], [[], []]);
      w.restore();
    }
  });

  test(kind + ' shows a committed key decision even when the save acknowledgement is missing', async t => {
    const w = await linked(t, kind);
    w.indexedDB.loseAnswerAt(rows => rows[0]?.state === 'key-called', new DOMException('unavailable', 'AbortError'));
    const result = await w.send();
    assert.equal(result.data.lease, 'key-called');
    assert.match(result.error.message, /may have signed/i);
    assert.deepEqual([w.inputs, w.posts, w.returns], [[], [], []]);
  });

  test(kind + ' keeps the unsigned pass after the key was used and the page closed', async t => {
    const w = await linked(t, kind);
    w.indexedDB.abortAt(rows => rows.some(row => row.kind === 'signed'), new DOMException('unavailable', 'AbortError'));
    assert.equal((await w.send()).success, false);
    assert.deepEqual(w.rows().map(r => r.kind), ['signing-started']);
    await w.reload();
    assert.equal((await w.recover()).data.state, 'key-called');
    assert.equal((await w.send()).success, false);
    assert.deepEqual([w.inputs.length, w.posts.length, w.returns.length], [1, 0, 0]);
  });
}

test('the same return survives a lost answer, a refused phase and a pending client reply', async t => {
  const w = await linked(t, 'pay');
  w.change = true;
  w.replyToReturn = () => { throw new Error('answer unavailable'); };
  const result = await w.send();
  assert.equal(result.data.lease, 'held');
  assert.equal(result.error.message, 'The server has not confirmed that the permission was given back. The wallet stays held. Do not send this request again. Use “Ask again” to check the return.');
  for (const [status, body] of [[403, { error: 'relay_access_denied' }], [409, { error: 'give_back_unavailable' }],
    [200, { givenBack: true, ended: false, reason: 'lane-busy' }], [403, ended]]) {
    await w.reload();
    w.session.setRelayAccess('b'.repeat(43));
    w.replyToReturn = () => Response.json(body, { status });
    assert.equal((await w.recover()).data.state, 'held');
    assert.equal(state(w), 'given-back');
  }
  await w.reload();
  w.replyToReturn = null;
  assert.equal((await w.recover()).data.state, 'ended');
  assert.equal(w.returns.length, 6);
  for (const request of w.returns) assert.deepEqual(request, w.returns[0]);
  assert.deepEqual([w.inputs, w.posts], [[], []]);
});

test('a lease without its answer stays unknown on reload', async t => {
  const w = await linked(t, 'pay');
  w.lostGrant = true;
  const result = await w.send();
  assert.equal(result.data.lease, 'unknown');
  assert.match(result.error.message, /cannot/);
  assert.equal(record(w).capability, null);
  await w.reload();
  assert.equal((await w.recover()).data.state, 'unknown');
  assert.deepEqual(phases(w), ['signature']);
  assert.deepEqual([w.inputs, w.posts], [[], []]);
});

for (const kind of ['pay', 'create']) {
  test(kind + ' keeps the active tab in charge of its grant until the lane is free', async t => {
    const w = await linked(t, kind);
    const first = w.demos, second = await w.tab();
    let decision;
    const read = first.nodeCall.bind(first);
    first.nodeCall = async (...args) => {
      if (!decision && w.atRequest === 'asked') {
        decision = await w.recover(second);
        assert.equal(w.returns.length, 0);
        assert.equal(state(w), 'asked');
      }
      return read(...args);
    };
    const result = await w.send();
    assert.equal(decision?.data.state, 'held');
    assert.equal(result.success, true);
    assert.deepEqual([w.inputs.length, w.posts.length, w.returns.length], [1, 2, 0]);
    assert.deepEqual(phases(w), ['signature', 'release']);
  });

  test(kind + ' lets another tab complete a pending return on a free lane', async t => {
    const w = await linked(t, kind);
    const second = await w.tab();
    w.change = true;
    w.replyToReturn = () => ({ givenBack: true, ended: false, reason: 'lane-busy' });
    assert.equal((await w.send()).success, false);
    assert.equal(w.returns.length, 1);
    w.replyToReturn = null;
    assert.equal((await w.recover(second)).data.state, 'ended');
    assert.deepEqual(w.returns[1], w.returns[0]);
    assert.deepEqual([w.inputs, w.posts, w.returns.length], [[], [], 2]);
  });
}

test('pinned payment and Agreement requests also wait for storage without purchase access', async t => {
  for (const kind of ['pay', 'create']) {
    for (const step of ['asked', 'key-called']) {
      const w = await transactionWallet(t, kind);
      w.indexedDB.abortAt(rows => rows[0]?.state === step, new DOMException('storage refused', 'NotAllowedError'));
      const result = await w.send();
      assert.equal(result.success, false);
      assert.equal(result.error.code, 'eb_lease_unknown');
      assert.equal(result.data.state, 'withheld');
      assert.equal(result.error.message, "The wallet could not save this step. Nothing was signed or sent. This purchase can't go on. The wallet stays held.");
      assert.deepEqual(phases(w), step === 'asked' ? [] : ['signature', 'release']);
      assert.deepEqual([w.inputs, w.posts], [[], []]);
      w.restore();
    }
  }
});

test('the transaction input is checked before the key decision', async t => {
  const w = await linked(t, 'pay');
  w.atInner = tx => { tx.content.nonce += 1; };
  const result = await w.send();
  assert.equal(result.success, false);
  assert.deepEqual(phases(w), ['signature', 'give-back']);
  assert.deepEqual([w.inputs, w.posts], [[], []]);
});

test('passive lease readback on the same page leaves pending work for a deliberate retry', async t => {
  const w = await linked(t, 'create');
  w.change = true;
  w.replyToReturn = () => Response.json({ error: 'give_back_unavailable' }, { status: 409 });
  assert.equal((await w.send()).data.lease, 'held');
  const read = await w.session.request({ method: 'readLease', params: [{ lane: w.lane }] });
  assert.deepEqual([read.data.state, w.returns.length], ['held', 1]);
  w.replyToReturn = null;
  assert.equal((await w.recover()).data.state, 'ended');
  assert.equal(w.returns.length, 2);
});

test('two failed saves still allow this call to return its own unused permission once', async t => {
  const w = await linked(t, 'pay');
  w.indexedDB.abortAt(rows => rows[0]?.leaseHash, new DOMException('storage full', 'QuotaExceededError'));
  w.replyToReturn = () => { throw new Error('answer unavailable'); };
  const result = await w.send();
  assert.deepEqual(phases(w), ['signature', 'give-back']);
  assert.deepEqual(w.returns[0].body, { phase: 'give-back', address: w.address, leaseHash });
  assert.equal(result.data.lease, 'unknown');
  assert.doesNotMatch(result.error.message, /asked to/);
  assert.equal((await w.recover()).data.state, 'unknown');
  assert.deepEqual([w.inputs, w.posts, w.returns.length], [[], [], 1]);
});

test('a permission lock timeout saves and returns the unused permission once the lock clears', async t => {
  const w = await linked(t, 'pay');
  const request = w.locks.request.bind(w.locks);
  let timedOut = false;
  w.locks.request = (name, ...args) => {
    if (!timedOut && name.includes('lease:') && w.atRequest === 'asked') {
      timedOut = true;
      w.clock.advance(10001);
    }
    return request(name, ...args);
  };
  const result = await w.send();
  assert.ok(timedOut);
  assert.deepEqual([state(w), record(w).leaseHash, record(w).capability], ['ended', leaseHash, null]);
  assert.equal(result.data.lease, 'ended');
  assert.deepEqual(phases(w), ['signature', 'give-back']);
  assert.equal(w.returns[0].saved, 'unsaved');
  assert.deepEqual(w.returns[0].body, { phase: 'give-back', address: w.address, leaseHash });
  assert.deepEqual([w.inputs, w.posts], [[], []]);
});

test('a permission lock failure saves and returns the unused permission once the lock clears', async t => {
  const w = await linked(t, 'pay');
  const request = w.locks.request.bind(w.locks);
  let failed = false;
  w.locks.request = (name, ...args) => {
    if (!failed && name.includes('lease:') && w.atRequest === 'asked') {
      failed = true;
      return Promise.reject(new Error('lock unavailable'));
    }
    return request(name, ...args);
  };
  const result = await w.send();
  assert.ok(failed);
  assert.deepEqual([state(w), record(w).leaseHash, record(w).capability], ['ended', leaseHash, null]);
  assert.equal(result.data.lease, 'ended');
  assert.deepEqual(phases(w), ['signature', 'give-back']);
  assert.equal(w.returns[0].saved, 'unsaved');
  assert.deepEqual(w.returns[0].body, { phase: 'give-back', address: w.address, leaseHash });
  assert.deepEqual([w.inputs, w.posts], [[], []]);
});

test('an unlinked grant storage refusal releases the permission by ID', async t => {
  const w = await transactionWallet(t, 'pay');
  let release, address;
  w.phase = (phase, init) => {
    if (phase === 'signature') address = JSON.parse(init.body).address;
    if (phase === 'release') release = JSON.parse(init.body);
    return { binding: w.observe(), leaseId };
  };
  w.indexedDB.abortAt(rows => rows[0]?.state === 'asked' && rows[0].leaseHash, new DOMException('storage full', 'QuotaExceededError'));
  assert.equal((await w.send()).success, false);
  assert.deepEqual(phases(w), ['signature', 'release']);
  assert.deepEqual(release, { phase: 'release', address, leaseId });
  assert.deepEqual([record(w).capability, w.inputs, w.posts], [null, [], []]);
});

test('a saved request without its acknowledgement stays unknown', async t => {
  const w = await linked(t, 'pay');
  w.indexedDB.loseAnswerAt(rows => rows[0]?.state === 'asked', new DOMException('unavailable', 'AbortError'));
  const result = await w.send();
  assert.equal(state(w), 'asked');
  assert.equal(result.data.lease, 'unknown');
  assert.match(result.error.message, /wallet stays held/i);
  assert.deepEqual([phases(w), w.inputs, w.posts], [[], [], []]);
});

for (const field of ['binding', 'checksum', 'requests']) {
  test('an unreadable ' + field + ' record keeps the permission unknown after a refusal', async t => {
    const w = await linked(t, 'create');
    const phase = w.phase;
    w.refusal = 403;
    w.phase = (name, init) => {
      if (name === 'signature') {
        if (field === 'requests') w.indexedDB.data.get('dacs-wallet-leases').stores.get('requests').rows.clear();
        else record(w)[field] = 'different';
      }
      return phase(name, init);
    };
    const result = await w.send();
    assert.equal(result.data.lease, 'unknown');
    assert.match(result.error.message, /cannot.*wallet stays held/i);
    assert.deepEqual([phases(w), w.inputs, w.posts], [['signature'], [], []]);
  });
}

for (const kind of ['pay', 'create']) {
  test(kind + ' removes saved access on cancellation without recording a return or resending', async t => {
    const w = await linked(t, kind);
    w.change = true;
    w.replyToReturn = () => { throw new Error('answer unavailable'); };
    assert.equal((await w.send()).data.lease, 'held');
    await w.reload();
    const read = cancelledPurchase => w.session.request({ method: 'readLease', params: [{ lane: w.lane, cancelledPurchase }] });
    assert.equal((await read('another')).data.state, 'held');
    assert.equal(record(w).capability, capability);
    assert.equal((await read('purchase')).data.state, 'unknown');
    assert.deepEqual([record(w).capability, record(w).leaseHash], [null, leaseHash]);
    await w.reload();
    assert.equal((await w.recover()).data.state, 'unknown');
    assert.equal((await w.send()).success, false);
    assert.deepEqual([phases(w), w.inputs, w.posts], [['signature', 'give-back'], [], []]);
  });
}

test('locking after the request record commits leaves permission unrequested', async t => {
  const w = await linked(t, 'pay');
  w.indexedDB.abortAt(rows => {
    if (rows[0]?.state === 'asked') w.session.lock();
    return false;
  });
  assert.equal((await w.send()).success, false);
  assert.equal(state(w), 'not-requested');
  assert.deepEqual([phases(w), w.inputs, w.posts], [[], [], []]);
});

test('permission replies require a plain refusal or a complete grant', async t => {
  for (const [status, body] of [[403, { error: true }], [409, { error: 'refused', leaseId }], [200, { leaseId: 'invalid' }]]) {
    const w = await linked(t, 'pay');
    const phase = w.phase;
    w.phase = (name, init) => name === 'signature' ? Response.json(body, { status }) : phase(name, init);
    const result = await w.send();
    assert.equal(result.data.lease, 'unknown');
    assert.deepEqual([phases(w), w.inputs, w.posts], [['signature'], [], []]);
    w.restore();
  }
});

test('failed save and failed return lock keep the grant in memory until Ask again ends it once', async t => {
  const w = await linked(t, 'pay');
  const request = w.locks.request.bind(w.locks);
  let block = true;
  w.locks.request = (name, ...args) => {
    if (block && name.includes('lease:') && w.atRequest === 'asked') return Promise.reject(new Error('lock unavailable'));
    return request(name, ...args);
  };
  const result = await w.send();
  assert.equal(result.data.lease, 'unknown');
  assert.deepEqual([state(w), record(w).leaseHash, w.returns.length], ['asked', null, 0]);
  block = false;
  assert.deepEqual((await w.session.request({ method: 'readLease', params: [{ lane: w.lane }] })).data, { state: 'unsaved' });
  const both = await Promise.all([w.recover(), w.recover()]);
  assert.deepEqual(both.map(entry => entry.data.state), ['ended', 'ended']);
  assert.equal(w.returns.length, 1);
  assert.equal(w.returns[0].saved, 'unsaved');
  assert.deepEqual([state(w), record(w).leaseHash, record(w).capability], ['ended', leaseHash, null]);
  assert.deepEqual([w.inputs, w.posts], [[], []]);
});

test('failed save and failed return request recover on Ask again once storage and server answer', async t => {
  const w = await linked(t, 'pay');
  w.indexedDB.abortAt(rows => rows[0]?.leaseHash, new DOMException('storage full', 'QuotaExceededError'));
  w.replyToReturn = () => { throw new Error('answer unavailable'); };
  assert.equal((await w.send()).data.lease, 'unknown');
  assert.deepEqual([state(w), record(w).leaseHash, w.returns.length], ['asked', null, 1]);
  w.indexedDB.abortRule = null;
  w.replyToReturn = null;
  assert.deepEqual((await w.session.request({ method: 'readLease', params: [{ lane: w.lane }] })).data, { state: 'unsaved' });
  const both = await Promise.all([w.recover(), w.recover()]);
  assert.deepEqual(both.map(entry => entry.data.state), ['ended', 'ended']);
  assert.equal(w.returns.length, 2);
  assert.equal(w.returns[1].saved, 'unsaved');
  assert.deepEqual([state(w), record(w).leaseHash, record(w).capability], ['ended', leaseHash, null]);
  assert.deepEqual([w.inputs, w.posts], [[], []]);
});

test('reloading after an unsaved grant and failed return stays held and reports lost without time expiry', async t => {
  const w = await linked(t, 'pay');
  const request = w.locks.request.bind(w.locks);
  let block = true;
  w.locks.request = (name, ...args) => {
    if (block && name.includes('lease:') && w.atRequest === 'asked') return Promise.reject(new Error('lock unavailable'));
    return request(name, ...args);
  };
  assert.equal((await w.send()).data.lease, 'unknown');
  block = false;
  await w.reload();
  w.clock.advance(24 * 60 * 60 * 1000);
  const read = await w.session.request({ method: 'readLease', params: [{ lane: w.lane }] });
  assert.deepEqual(read.data, { state: 'unknown', lost: true });
  const retry = await w.recover();
  assert.deepEqual(retry.data, { state: 'unknown', lost: true });
  assert.deepEqual([state(w), record(w).leaseHash, w.returns.length, w.inputs, w.posts], ['asked', null, 0, [], []]);
});

test('an active lane with no saved record answers unknown without lost', async t => {
  const w = await linked(t, 'pay');
  const second = await w.tab();
  const request = w.locks.request.bind(w.locks);
  let checked;
  w.locks.request = (name, ...args) => {
    if (!checked && name.includes('lease:')) {
      checked = second.request({ method: 'readLease', params: [{ lane: w.lane }] });
    }
    return request(name, ...args);
  };
  assert.equal((await w.send()).success, true);
  assert.equal((await checked).data.state, 'unknown');
  assert.equal((await checked).data.lost, undefined);
});

test('an unsaved grant stays across locking the same address and is isolated from another account on the same lane', async t => {
  let savedMnemonic = null;
  const w = await linked(t, 'pay', {
    extend: Runtime => class extends Runtime {
      async connectWallet(phrase, ...args) {
        if (!savedMnemonic) savedMnemonic = phrase;
        return super.connectWallet(phrase, ...args);
      }
    },
  });
  const request = w.locks.request.bind(w.locks);
  let block = true;
  w.locks.request = (name, ...args) => {
    if (block && name.includes('lease:') && w.atRequest === 'asked') return Promise.reject(new Error('lock unavailable'));
    return request(name, ...args);
  };
  assert.equal((await w.send()).data.lease, 'unknown');
  block = false;
  w.session.lock();
  const other = new Demos();
  await w.session.importMnemonic(other.newMnemonic());
  const otherAddress = w.session.getPublicAccount().address;
  const leaseDb = w.indexedDB.data.get('dacs-wallet-leases');
  const records = leaseDb.stores.get('records').rows;
  const requests = leaseDb.stores.get('requests').rows;
  const [firstMapKey, firstRow] = [...records.entries()][0];
  const otherIdbKey = JSON.stringify([otherAddress, w.lane]);
  const otherRow = { ...structuredClone(firstRow) };
  otherRow.checksum = createHash('sha256')
    .update(JSON.stringify([otherIdbKey, otherRow.binding, otherRow.passId, otherRow.state, otherRow.leaseHash, otherRow.capability]))
    .digest('hex');
  requests.set(JSON.stringify(otherIdbKey), requests.get(firstMapKey));
  records.set(JSON.stringify(otherIdbKey), otherRow);
  assert.deepEqual((await w.session.request({ method: 'readLease', params: [{ lane: w.lane }] })).data, { state: 'unknown', lost: true });
  w.session.lock();
  await w.session.importMnemonic(savedMnemonic);
  assert.deepEqual((await w.session.request({ method: 'readLease', params: [{ lane: w.lane }] })).data, { state: 'unsaved' });
});

test('an unsaved grant is removed from memory when a final answer is returned', async t => {
  for (const finalState of ['ended', 'key-called', 'refused', 'not-requested']) {
    const w = await linked(t, 'pay');
    const request = w.locks.request.bind(w.locks);
    let block = true;
    w.locks.request = (name, ...args) => {
      if (block && name.includes('lease:') && w.atRequest === 'asked') return Promise.reject(new Error('lock unavailable'));
      return request(name, ...args);
    };
    assert.equal((await w.send()).data.lease, 'unknown');
    block = false;
    const recordsStore = () => w.indexedDB.data.get('dacs-wallet-leases').stores.get('records').rows;
    const [mapKey, askedRow] = [...recordsStore().entries()][0];
    const idbKey = JSON.parse(mapKey);
    const snapshot = structuredClone(askedRow);
    if (finalState === 'ended') {
      assert.equal((await w.recover()).data.state, 'ended');
    } else {
      const next = {
        ...snapshot,
        state: finalState,
        leaseHash: finalState === 'key-called' ? leaseHash : null,
        capability: null,
      };
      next.checksum = createHash('sha256')
        .update(JSON.stringify([idbKey, next.binding, next.passId, next.state, next.leaseHash, next.capability]))
        .digest('hex');
      recordsStore().set(mapKey, next);
      assert.deepEqual((await w.session.request({ method: 'readLease', params: [{ lane: w.lane }] })).data, { state: finalState });
    }
    // Restore the earlier asked row solely to observe whether the in-memory identifier was cleared.
    recordsStore().set(mapKey, snapshot);
    assert.deepEqual((await w.session.request({ method: 'readLease', params: [{ lane: w.lane }] })).data, { state: 'unknown', lost: true });
    w.restore();
  }
});
