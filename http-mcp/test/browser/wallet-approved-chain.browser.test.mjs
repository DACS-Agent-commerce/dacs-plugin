// A testnet-tp1 payment or Agreement CREATE is signed, confirmed and broadcast only on the chain that was approved: one
// view of the node's network answer is taken at approval and compared again at the key, before the confirmation and
// before the broadcast. The chain itself is named by its genesis block, read from the node before the approval and again
// before the signature. Through the real session, boundary, durable records and runtime.
import test from 'node:test';
import assert from 'node:assert/strict';
import { transactionWallet } from '../helpers/tp1-transaction-wallet.mjs';

const KINDS = ['pay', 'create'];
const DROPPED = Symbol('dropped');
const posts = (w) => w.posts.map(({ extra }) => extra);
const kindsOf = (w) => w.rows().map(({ kind }) => kind);
const OTHER_IDENTITY = 'e'.repeat(64);

// Sets or drops one member of a network answer, named by its path.
function change(answer, path, value) {
  const keys = path.split('.'), last = keys.pop();
  const parent = keys.reduce((object, key) => object[key], answer);
  if (value === DROPPED) delete parent[last]; else parent[last] = value;
  return answer;
}

// Every member the view holds: dropped, of another type, and another value of the right type. A node need not name its
// chain, but a chain it names must be the pinned one.
const difference = (path, value) => ({ name: `${path} ${value === DROPPED ? 'missing' : JSON.stringify(value)}`, apply: (w) => change(w.network, path, value) });
const UNUSABLE = [
  difference('chainId', '7'), difference('chainId', -1),
  difference('chainIdentity', null), difference('chainIdentity', 7), difference('chainIdentity', OTHER_IDENTITY),
  // The runtime hands over an object, so the member can be there without a value.
  difference('chainIdentity', undefined),
  difference('forks', DROPPED), difference('forks', 'none'),
  difference('forks.osDenomination', DROPPED), difference('forks.osDenomination.activated', DROPPED), difference('forks.osDenomination.activated', 1),
  difference('forks.signatureDomain', DROPPED), difference('forks.signatureDomain.activated', DROPPED), difference('forks.signatureDomain.activated', 0),
  { name: 'the whole answer unreadable', apply: (w) => { w.network = () => {}; } },
];
// These could be approved, but none of them is what was approved.
const DIFFERENCES = [...UNUSABLE, difference('chainId', DROPPED), difference('chainId', null), difference('chainId', 8),
  difference('forks.osDenomination.activated', false), difference('forks.signatureDomain.activated', true)];
// What the server's reading of the genesis block can turn into, and the wallet's answer to it.
const GENESIS = [
  { name: 'another genesis', code: 'tp1_identity_unapproved', apply: (w) => { w.genesis = OTHER_IDENTITY; } },
  { name: 'a failed read', code: 'tp1_authority_failed', apply: (w) => { w.onRead = () => { throw new TypeError('connection reset'); }; } },
];

for (const kind of KINDS) {
  test(`${kind}: the answer a node really gives, which names no chain, is approved, signed and sent`, async (t) => {
    for (const { name, apply } of [{ name: 'unchanged', apply() {} }, difference('chainId', 1), difference('chainId', 0),
      // Without an active signature fork no signature holds the chain number.
      difference('chainId', null), difference('chainId', DROPPED),
      { name: 'the pinned chain named', apply: (w) => { w.network.chainIdentity = w.binding.chainIdentity; } }]) {
      const w = await transactionWallet(t, kind);
      assert.deepEqual(Object.keys(w.network).sort(), ['chainId', 'forkScheduleDigest', 'forks', 'nodeVersion']);
      apply(w);
      const answer = await w.send();
      assert.equal(answer.success, true, name + JSON.stringify(answer.error));
      assert.deepEqual([w.prompts.length, w.inputs, posts(w)], [1, [w.signed.hash], ['confirmTx', 'broadcastTx']], name);
      w.restore();
    }
  });

  test(`${kind}: with the signature fork active, an answer without a chain number gets no approval page`, async (t) => {
    for (const { name, apply } of [difference('chainId', null), difference('chainId', DROPPED)]) {
      const w = await transactionWallet(t, kind);
      w.network.forks.signatureDomain.activated = true;
      apply(w);
      const answer = await w.send();
      assert.deepEqual([answer.success, answer.error.code, answer.data.state], [false, 'payload_mismatch', 'held'], name);
      assert.deepEqual([w.prompts, w.inputs, w.auths, w.rows(), posts(w)], [[], [], [], [], []], name);
      w.restore();
    }
  });

  test(`${kind}: the genesis block is read again before the approval page; another one or a failed read shows no page`, async (t) => {
    for (const { name, code, apply } of GENESIS) {
      const w = await transactionWallet(t, kind);
      // A first request ends at its approval page and leaves a genesis reading that is only a moment old.
      w.onConsent = () => { throw new Error('the page was closed'); };
      await w.send();
      assert.deepEqual([w.prompts.length, w.reads > 0, w.rows()], [1, true, []]);
      w.onConsent = undefined;
      apply(w);
      const answer = await w.send();
      assert.deepEqual([w.prompts.length, w.inputs, w.rows(), posts(w)], [1, [], [], []], name);
      assert.deepEqual([answer.success, answer.error.code, answer.data.state], [false, code, 'held'], name);
      w.restore();
    }
  });

  test(`${kind}: a genesis block that changes or cannot be read between the approval and the signature gets no signature`, async (t) => {
    for (const { name, code, apply } of GENESIS) for (const after of ['the approval', 'the signature lease']) {
      const w = await transactionWallet(t, kind);
      if (after === 'the approval') w.onConsent = () => apply(w);
      else w.phase = (phase) => { if (phase === 'signature') apply(w); };
      const answer = await w.send();
      assert.deepEqual([answer.success, answer.error.code], [false, code], `${name} after ${after}`);
      // The runtime is not asked to sign at all.
      assert.deepEqual([w.prompts.length, w.events.includes('sign'), w.inputs, posts(w)], [1, false, [], []], `${name} after ${after}`);
      assert.deepEqual(kindsOf(w), after === 'the approval' ? [] : ['signing-started'], `${name} after ${after}`);
      w.restore();
    }
  });

  test(`${kind}: a chain number that is missing at approval and there when the signer asks gets no signature`, async (t) => {
    const w = await transactionWallet(t, kind);
    w.network.chainId = null;
    w.answer = async () => ({ ...structuredClone(w.network), chainId: 7 });
    const answer = await w.send();
    assert.deepEqual([answer.error?.code, w.prompts.length, w.inputs, posts(w)], ['payload_mismatch', 1, [], []]);
  });

  test(`${kind}: a network answer that names another chain or no usable signing rules is refused before the approval`, async (t) => {
    for (const { name, apply } of UNUSABLE) {
      const w = await transactionWallet(t, kind);
      apply(w);
      const answer = await w.send();
      assert.deepEqual([answer.success, answer.data.state], [false, 'held'], name);
      assert.ok(['payload_mismatch', 'upstream_unavailable'].includes(answer.error.code), name + answer.error.code);
      assert.deepEqual([w.prompts, w.inputs, w.auths, w.rows(), posts(w)], [[], [], [], [], []], name);
      w.restore();
    }
  });

  test(`${kind}: a network answer that differs only when the signer asks reaches no signature`, async (t) => {
    for (const { name, apply } of DIFFERENCES) {
      const w = await transactionWallet(t, kind);
      // Only the runtime's own read, made while it signs, gets the other answer.
      w.answer = async () => {
        const seen = { network: structuredClone(w.network) };
        apply(seen);
        return structuredClone(seen.network);
      };
      const answer = await w.send();
      assert.equal(w.prompts.length, 1, name);
      assert.ok(w.events.includes('sign'), name);
      assert.deepEqual([w.inputs, posts(w)], [[], []], name);
      assert.deepEqual([answer.success, answer.data.state], [false, 'withheld'], name);
      assert.deepEqual(kindsOf(w), ['signing-started'], name);
      w.restore();
    }
  });

  test(`${kind}: a chain number that is 7 at approval and 8 when the signer asks names its refusal`, async (t) => {
    const w = await transactionWallet(t, kind);
    w.answer = async () => ({ ...structuredClone(w.network), chainId: 8 });
    const answer = await w.send();
    assert.deepEqual([answer.error.code, w.inputs, posts(w)], ['payload_mismatch', [], []]);
  });

  test(`${kind}: a fork that changes the signature form after the approval gets no signature`, async (t) => {
    for (const active of [true, false]) {
      const w = await transactionWallet(t, kind);
      w.network.forks.signatureDomain.activated = !active;
      w.answer = async () => change(structuredClone(w.network), 'forks.signatureDomain.activated', active);
      const answer = await w.send();
      assert.deepEqual([answer.success, w.inputs, posts(w)], [false, [], []], String(active));
      w.restore();
    }
    // The same form at every read signs that form.
    const w = await transactionWallet(t, kind);
    w.network.forks.signatureDomain.activated = true;
    assert.equal((await w.send()).success, true);
    assert.deepEqual(w.inputs, ['demos-tx:v1:7:' + w.signed.hash]);
  });

  test(`${kind}: a network answer that differs before the confirmation sends no confirm request`, async (t) => {
    for (const { name, apply } of DIFFERENCES) {
      const w = await transactionWallet(t, kind);
      w.afterSign = () => apply(w);
      const answer = await w.send();
      assert.deepEqual([answer.error?.code, answer.data.state, answer.data.hash], ['payload_mismatch', 'withheld', w.signed.hash], name);
      assert.deepEqual([w.inputs.length, posts(w), kindsOf(w).at(-1)], [1, [], 'confirm-withheld'], name);
      w.restore();
    }
  });

  test(`${kind}: a network answer that differs before the broadcast sends none, and the outcome is unknown with hash and nonce`, async (t) => {
    for (const { name, apply } of DIFFERENCES) {
      const w = await transactionWallet(t, kind);
      // The last moment before the broadcast: the relay's answer to the claim.
      w.phase = (phase) => { if (phase === 'broadcast') apply(w); };
      const answer = await w.send(), { suspended, ...data } = answer.data;
      assert.deepEqual([answer.error?.code, answer.error?.cause, data], ['outcome_unknown', 'payload_mismatch',
        { lane: w.lane, hash: w.signed.hash, nonce: 1, state: 'unknown' }], name);
      assert.deepEqual(suspended, { lane: w.lane, kind: 'broadcast-withheld', code: 'payload_mismatch' }, name);
      assert.deepEqual([posts(w), w.sent, kindsOf(w).at(-1)], [['confirmTx'], undefined, 'broadcast-withheld'], name);
      const reached = w.events.filter((event) => event !== 'network');
      const again = await w.send();
      assert.deepEqual([again.error.code, again.data.hash, w.inputs.length, posts(w)], ['outcome_unknown', w.signed.hash, 1, ['confirmTx']], name);
      assert.deepEqual(w.events.filter((event) => event !== 'network'), reached, name);
      w.restore();
    }
  });

  test(`${kind}: the last comparison and the use of the key are one tick`, async (t) => {
    const w = await transactionWallet(t, kind);
    let awaited = null, atKey;
    // Each read of the chain number starts a tick anew, so the primitive sees whether one ended after the last read.
    w.answer = async () => Object.defineProperty(structuredClone(w.network), 'chainId', { enumerable: true, get() {
      const mine = awaited = { ended: false };
      queueMicrotask(() => { mine.ended = true; });
      return 7;
    } });
    // The recorder of the primitive's inputs runs at the primitive itself, after every check of the wallet.
    w.inputs.push = function record(...input) { atKey = awaited?.ended; return Array.prototype.push.apply(this, input); };
    assert.equal((await w.send()).success, true);
    assert.equal(atKey, false);
  });

  test(`${kind}: a fork's current height moves between the reads and stops nothing`, async (t) => {
    const w = await transactionWallet(t, kind);
    let height = 3014;
    const { forks } = w.network;
    forks.signatureDomain = { activationHeight: null, activated: false, get currentHeight() { return ++height; } };
    assert.equal((await w.send()).success, true);
    assert.ok(height > 3016, String(height));
  });
}

test('create: a network answer that differs once the approval is given leaves no record at all', async (t) => {
  for (const { name, apply } of DIFFERENCES) {
    const w = await transactionWallet(t, 'create');
    w.onConsent = () => apply(w);
    const answer = await w.send();
    assert.deepEqual([w.prompts.length, w.rows(), w.events.includes('sign'), w.inputs, posts(w)], [1, [], false, [], []], name);
    assert.equal(w.events.includes('bind'), false, `${name}: the relay lane is not bound`);
    assert.deepEqual([answer.success, answer.data.state], [false, 'held'], name);
    assert.ok(['payload_mismatch', 'upstream_unavailable'].includes(answer.error.code), name + answer.error.code);
    w.restore();
  }
});

test('create: a node route that changes after the approval binds no relay lane and leaves no record', async (t) => {
  const w = await transactionWallet(t, 'create'), { get } = w.journal;
  // The journal is read after the pass's own connection check, so only the check before the bind can see this change.
  w.journal.get = (key) => { w.demos.rpc_url = 'https://other.invalid/'; return get(key); };
  const answer = await w.send();
  assert.deepEqual([answer.success, answer.data.state, answer.error.code], [false, 'held', 'payload_mismatch'], answer.error.message);
  assert.deepEqual([w.prompts.length, w.events.includes('bind'), w.rows(), w.inputs, posts(w)], [1, false, [], [], []]);
});

test('create: an earlier transaction still open in the nonce lane binds no relay lane and leaves no record', async (t) => {
  const w = await transactionWallet(t, 'create'), earlier = { stage: 'broadcast-started', hash: 'f'.repeat(64), nonce: 0 };
  await w.journal.put(w.nonceLane, earlier);
  const answer = await w.send();
  assert.deepEqual([answer.success, answer.data.state, answer.error.code, answer.data.hash, answer.data.nonce], [false, 'unknown', 'outcome_unknown', earlier.hash, earlier.nonce], answer.error.message);
  assert.deepEqual([w.prompts.length, w.events.includes('bind'), w.rows(), w.inputs, posts(w)], [1, false, [], [], []]);
});

test('the write profile lists exactly what sendTransaction accepts, with and without a journal', async (t) => {
  for (const journalled of [true, false]) {
    const accepted = [];
    for (const kind of KINDS) {
      const w = await transactionWallet(t, kind);
      // An object that cannot keep a CREATE's entry is not a journal; the relay double only asks it for its snapshot.
      if (!journalled) { w.journal = { snapshot: () => [] }; await w.reload(); }
      const answer = await w.send(), profile = w.session.getWriteProfile();
      if (answer.success) accepted.push(kind === 'pay' ? 'native-send' : w.request.kind);
      else assert.deepEqual([answer.error.code, w.inputs], ['not_configured', []]);
      assert.equal(profile.nativeOnly, !journalled);
      if (kind === 'create') assert.deepEqual(profile.transactionKinds, accepted);
      w.restore();
    }
    assert.equal(accepted.length, journalled ? 2 : 1);
  }
});
