import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createLeaseRecords } from '../public/portal/embedded-wallet/lease-records.mjs';
import { createFakeIndexedDb } from './helpers/indexeddb-double.mjs';
import { createFakeLocks } from './helpers/wallet-fence-doubles.mjs';

const lane = JSON.stringify(['pay', 'purchase', 1]), address = '0x' + 'a'.repeat(64), passId = 'pass';
const capability = 'c'.repeat(43), leaseId = '0123456789abcdef'.repeat(2);
const leaseHash = createHash('sha256').update(leaseId).digest('hex');
const scope = { network: 'test', chainIdentity: 'd'.repeat(64), bindingUrl: 'https://example.invalid/binding' };
const ended = { givenBack: true, ended: true };
const started = { lane, hash: null, records: [{ kind: 'signing-started', passId }] };

function world() {
  const indexedDB = createFakeIndexedDb(), locks = createFakeLocks(), posts = [];
  const tab = (values = {}) => createLeaseRecords({ indexedDB: indexedDB.restart(), locks, address, lane, ...scope, ...values });
  const first = tab({ indexedDB });
  const rows = () => indexedDB.data.get('dacs-wallet-leases').stores.get('records').rows;
  const row = () => [...rows().values()][0];
  const post = async (...args) => { posts.push(args); return ended; };
  const recover = (session = tab(), history = started, send = post) => session.giveBack(async () => history, send);
  async function granted() {
    await first.ask(passId, capability);
    assert.equal(row().state, 'asked');
    assert.equal(row().leaseHash, null);
    await first.granted(passId, leaseId);
    assert.equal(row().leaseHash, leaseHash);
    assert.ok(!JSON.stringify(row()).includes(leaseId));
  }
  return { indexedDB, first, tab, posts, rows, row, recover, granted };
}

test('a second tab saves the return before the request and a reloaded tab completes it once', async () => {
  const w = world();
  await w.granted();
  const request = [{ phase: 'give-back', address, leaseHash }, capability];
  assert.equal(await w.recover(w.tab(), started, async (...args) => {
    assert.equal(w.row().state, 'given-back');
    assert.deepEqual(args, request);
    throw new Error('answer unavailable');
  }), 'held');
  await assert.rejects(w.first.callKey(passId));
  assert.equal(await w.recover(), 'ended');
  assert.equal(await w.recover(), 'ended');
  assert.deepEqual(w.posts, [request]);
  assert.ok(!JSON.stringify(w.row()).includes(capability));
  await assert.rejects(w.tab().ask('next', capability));
});

test('one key call is durable across closure and excludes any return', async () => {
  const w = world();
  await w.granted();
  await w.first.callKey(passId);
  assert.equal(w.row().state, 'key-called');
  await assert.rejects(w.tab().callKey(passId));
  assert.equal(await w.recover(), 'key-called');
  assert.deepEqual(w.posts, []);
});

test('concurrent tabs choose one outcome under the same lock in either order', async () => {
  for (const keyFirst of [true, false]) {
    const w = world();
    await w.granted();
    const key = () => w.first.callKey(passId).then(() => true, () => false);
    const results = await Promise.all(keyFirst ? [key(), w.recover()] : [w.recover(), key()]);
    assert.deepEqual(results, keyFirst ? [true, 'key-called'] : ['ended', false]);
    assert.equal(w.posts.length, keyFirst ? 0 : 1);
  }
});

test('the record, grant and unsigned pass must agree before a return', async () => {
  for (const change of [
    w => w.rows().clear(), w => { delete w.row().state; }, w => { w.row().leaseHash = 'f'.repeat(64); },
    w => { w.row().capability = 'x'.repeat(43); }, w => { w.row().passId = 'another'; },
    w => { w.row().extra = true; },
  ]) {
    const w = world();
    await w.granted();
    change(w);
    assert.equal(await w.recover(), 'unknown');
    await assert.rejects(w.first.callKey(passId));
    assert.deepEqual(w.posts, []);
  }
  const w = world();
  await w.first.ask(passId, capability);
  assert.equal(await w.recover(), 'unknown');
  await assert.rejects(w.first.granted(passId, 'invalid'));
  await assert.rejects(w.first.callKey(passId));
  await w.first.granted(passId, leaseId);
  for (const history of [null, { ...started, records: [] }, { ...started, hash: 'f'.repeat(64) },
    { ...started, records: [{ kind: 'signing-started', passId: 'other' }] },
    { ...started, records: [...started.records, { kind: 'signed', passId }] }]) {
    assert.equal(await w.recover(w.tab(), history), 'unknown');
  }
  assert.equal(await w.recover(w.tab({ address: '0x' + 'b'.repeat(64) })), 'missing');
  assert.deepEqual(w.posts, []);
});

test('strict storage commits precede each operation', async () => {
  for (const name of ['QuotaExceededError', 'NotAllowedError']) {
    const w = world();
    const refuse = state => w.indexedDB.abortAt(rows => rows[0]?.state === state, new DOMException('storage unavailable', name));
    refuse('asked');
    await assert.rejects(w.first.ask(passId, capability));
    assert.equal(w.row(), undefined);
    w.indexedDB.abortRule = null;
    await w.granted();
    refuse('key-called');
    await assert.rejects(w.first.callKey(passId));
    refuse('given-back');
    assert.equal(await w.recover(w.first), 'unknown');
    assert.equal(w.row().state, 'asked');
    assert.deepEqual(w.posts, []);
  }
  const tab = world().tab({ indexedDB: createFakeIndexedDb({ strictDurability: false }) });
  await assert.rejects(tab.ask(passId, capability));
});

test('only an exact acknowledgement completes the return, all other answers keep it pending', async () => {
  const w = world();
  await w.granted();
  for (const reply of [null, { error: 'give_back_unavailable' }, { givenBack: true, ended: false, reason: 'in-use' },
    { ended: true }, { ...ended, error: 'unavailable' }, { ...ended, ended: 'true' }]) {
    assert.equal(await w.recover(w.tab(), started, async () => reply), 'held');
    assert.equal(w.row().state, 'given-back');
    await assert.rejects(w.first.callKey(passId));
  }
  assert.equal(await w.recover(), 'ended');
});

test('an acknowledgement is complete only after its strict commit', async () => {
  const w = world();
  await w.granted();
  w.indexedDB.abortAt(rows => rows[0]?.state === 'ended', new DOMException('storage full', 'QuotaExceededError'));
  assert.equal(await w.recover(w.first), 'held');
  assert.equal(w.row().state, 'given-back');
  await assert.rejects(w.tab().callKey(passId));
  assert.equal(await w.recover(), 'ended');
  assert.equal(w.posts.length, 2);
  assert.deepEqual(w.posts[1], w.posts[0]);
});

test('a session without purchase access records the key but cannot give a lease back', async () => {
  const w = world();
  await w.first.ask(passId, null);
  await w.first.granted(passId, leaseId);
  assert.equal(await w.recover(), 'unknown');
  assert.deepEqual(w.posts, []);
  await w.first.callKey(passId);
  assert.equal(w.row().state, 'key-called');
});

test('the original request remains separate from the key or return decision', async () => {
  for (const decision of ['key', 'return', 'missing', 'changed']) {
    const w = world();
    await w.granted();
    const requests = w.indexedDB.data.get('dacs-wallet-leases').stores.get('requests');
    assert.ok(requests);
    assert.deepEqual([...requests.rows.values()], [passId]);
    if (decision === 'key') await w.first.callKey(passId);
    else if (decision === 'return') assert.equal(await w.recover(), 'ended');
    else {
      if (decision === 'missing') requests.rows.clear();
      else requests.rows.set([...requests.rows.keys()][0], 'another pass');
      assert.equal(await w.recover(), 'unknown');
      await assert.rejects(w.tab().callKey(passId));
      assert.deepEqual(w.posts, []);
      continue;
    }
    assert.deepEqual([...requests.rows.values()], [passId]);
  }
});

for (const winner of ['key', 'return']) {
  test('the ' + winner + ' decision stands when the browser ends the other lock after the read', async t => {
    const w = world();
    await w.granted();
    const locks = { async request(_name, _options, enter) {
      enter();
      throw new DOMException('lock ended', 'AbortError');
    } };
    const delayed = w.tab({ locks });
    const key = tab => tab.callKey(passId).then(() => true, () => false);
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    let decision;
    // The first checksum is over the row just read. Complete the other transaction before continuing.
    t.mock.method(crypto.subtle, 'digest', async (...args) => {
      decision = winner === 'key' ? await key(w.first) : await w.recover();
      return digest(...args);
    }, { times: 1 });
    const later = winner === 'key' ? await w.recover(delayed) : await key(delayed);
    assert.deepEqual([decision, later, w.row().state, w.posts.length], winner === 'key'
      ? [true, 'unknown', 'key-called', 0] : ['ended', false, 'ended', 1]);
  });
}

test('the request belongs to one wallet, network, chain and binding address', async () => {
  const w = world();
  await w.granted();
  for (const [change, expected] of [[{ network: 'other' }, 'unknown'], [{ chainIdentity: 'e'.repeat(64) }, 'unknown'],
    [{ bindingUrl: scope.bindingUrl + '/other' }, 'unknown'], [{ address: '0x' + 'b'.repeat(64) }, 'missing']]) {
    const other = w.tab(change);
    assert.equal(await w.recover(other), expected);
    await assert.rejects(other.callKey(passId));
    assert.deepEqual(w.posts, []);
  }
  assert.equal(await w.recover(), 'ended');
  assert.equal(w.posts.length, 1);
});

test('the write transaction checks the original request independently of its decision', async t => {
  const w = world();
  await w.granted();
  const requests = w.indexedDB.data.get('dacs-wallet-leases').stores.get('requests').rows;
  const before = structuredClone(w.row());
  const digest = crypto.subtle.digest.bind(crypto.subtle);
  t.mock.method(crypto.subtle, 'digest', (...args) => {
    requests.set([...requests.keys()][0], 'another pass');
    return digest(...args);
  }, { times: 1 });
  await assert.rejects(w.first.callKey(passId), { code: 'eb_lease_unknown' });
  assert.deepEqual(w.row(), before);
  assert.deepEqual(w.posts, []);
});

test('no saved record reports missing in both modes and invalid scope is rejected', async () => {
  const w = world();
  assert.equal(await w.recover(w.first, started, null), 'missing');
  assert.equal(await w.recover(), 'missing');
  for (const key of Object.keys(scope)) {
    for (const value of ['', undefined]) assert.throws(() => w.tab({ [key]: value }), { code: 'eb_lease_unknown' });
  }
  assert.deepEqual(w.posts, []);
});

test('a stored unused permission bars the key and retains access while its lane is busy', async () => {
  const w = world();
  await w.first.ask(passId, capability);
  await w.first.unused(passId, 'unsaved', leaseHash);
  await assert.rejects(w.first.callKey(passId), { code: 'eb_lease_unknown' });
  const held = await w.tab().giveBack(async () => started, () => assert.fail('unexpected return'), () => true, { cancelledPurchase: 'purchase' });
  assert.equal(held, 'unsaved');
  assert.equal(w.row().capability, capability);
  assert.equal(await w.recover(), 'ended');
  assert.equal(w.posts.length, 1);
});

test('no saved record reports unknown for non-matching history or a busy lane', async () => {
  const w = world();
  for (const history of [null, { ...started, lane: 'other' }, { ...started, records: [] },
    { ...started, hash: 'f'.repeat(64) }, { ...started, records: [{ kind: 'signed', passId }] }]) {
    assert.equal(await w.recover(w.first, history, null), 'unknown');
    assert.equal(await w.recover(w.first, history), 'unknown');
  }
  assert.equal(await w.first.giveBack(async () => started, null, () => true), 'unknown');
  assert.equal(await w.first.giveBack(async () => started, async () => ended, () => true), 'unknown');
  assert.equal(await w.first.giveBack(async () => started, null, () => false), 'missing');
  assert.deepEqual(w.posts, []);
});

test('an unsaved grant in memory is saved before returning and reports lost only when free without it', async () => {
  const w = world();
  await w.first.ask(passId, capability);
  let lost = false;
  assert.equal(await w.tab().giveBack(async () => started, null, () => true, { onLost: () => { lost = true; } }), 'unknown');
  assert.equal(lost, false);
  assert.equal(await w.tab().giveBack(async () => started, null, () => false, { onLost: () => { lost = true; } }), 'unknown');
  assert.equal(lost, true);
  const unsaved = { passId, leaseHash, capability };
  assert.equal(await w.first.giveBack(async () => started, null, () => false, { unsaved }), 'unsaved');
  assert.equal(w.row().state, 'asked');
  let stateDuringPost = null;
  const result = await w.first.giveBack(async () => started, async (...args) => {
    stateDuringPost = w.row().state;
    w.posts.push(args);
    return ended;
  }, () => false, { unsaved });
  assert.equal(stateDuringPost, 'unsaved');
  assert.equal(result, 'ended');
  assert.equal(w.row().state, 'ended');
  assert.equal(w.row().capability, null);
  await assert.rejects(w.first.callKey(passId));
  assert.equal(w.posts.length, 1);
});

test('concurrent returns of an unsaved grant with failing storage send one return request', async () => {
  const w = world();
  await w.first.ask(passId, capability);
  w.indexedDB.abortAt(rows => rows[0]?.leaseHash, new DOMException('storage full', 'QuotaExceededError'));
  const unsaved = { passId, leaseHash, capability };
  const attempt = () => w.first.giveBack(async () => started, async (...args) => {
    w.posts.push(args);
    throw new Error('answer unavailable');
  }, () => false, { unsaved });
  assert.deepEqual(await Promise.all([attempt(), attempt()]), ['unknown', 'unknown']);
  assert.equal(w.posts.length, 1);
  assert.equal(w.row().state, 'asked');
  assert.equal(w.row().leaseHash, null);
});

test('malformed unsaved grant fields stay unknown and report lost when the lane is free', async () => {
  for (const bad of [
    { passId: 'other', leaseHash, capability },
    { passId, leaseHash, capability: 'short' },
    { passId, leaseHash: 'invalid', capability },
  ]) {
    const w = world();
    await w.first.ask(passId, capability);
    let lost = false;
    assert.equal(await w.first.giveBack(async () => started, async (...args) => {
      w.posts.push(args);
      return ended;
    }, () => false, { unsaved: bad, onLost: () => { lost = true; } }), 'unknown');
    assert.equal(lost, true);
    assert.equal(w.row().state, 'asked');
    assert.equal(w.row().leaseHash, null);
    assert.deepEqual(w.posts, []);
  }
});

test('failed save of an unsaved grant while the lane is held sends no fallback return', async () => {
  const w = world();
  await w.first.ask(passId, capability);
  w.indexedDB.abortAt(rows => rows[0]?.leaseHash, new DOMException('storage full', 'QuotaExceededError'));
  const unsaved = { passId, leaseHash, capability };
  const post = async (...args) => {
    w.posts.push(args);
    throw new Error('answer unavailable');
  };
  assert.equal(await w.first.giveBack(async () => started, post, () => true, { unsaved }), 'unknown');
  assert.equal(w.posts.length, 0);
  assert.equal(unsaved.sent, undefined);
  assert.equal(await w.first.giveBack(async () => started, post, () => false, { unsaved }), 'unknown');
  assert.equal(w.posts.length, 1);
  assert.equal(unsaved.sent, true);
});
