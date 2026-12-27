import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_RECORD_CHARS } from '../public/portal/approved-payment.mjs';
import { createPaymentNotes } from '../public/portal/payment-notes.mjs';

const key = 'dacs:payment:TEST';
const check = key + ':check';
const unknown = /cannot tell yet whether the payment was sent/;
const blocked = /This browser blocks or lacks the storage or the tab check that this page needs\. Allow it, then try again\./;
const locks = { request: (name, options, work) => work({ name }) };
const NOT_REQUESTED = /payment was not requested in this attempt/;

test('a failed storage trial uses the current payment note and retains its refusal code', async () => {
  for (const state of ['empty', 'noted', 'unreadable']) {
    const saved = new Map();
    const storage = {
      getItem(name) {
        if (state === 'unreadable' && saved.has(check)) throw new Error('TEST read');
        return saved.get(name) ?? null;
      },
      setItem(name, value) {
        saved.set(name, value);
        if (state === 'noted') saved.set(key, JSON.stringify({ nonce: 7, txHash: null }));
      },
      removeItem() { throw new Error('TEST trial'); },
    };
    const notes = createPaymentNotes(() => storage, () => locks);
    let calls = 0;
    await assert.rejects(notes.requireNotes('TEST', 'approved', () => { calls++; }), {
      code: state === 'noted' ? 'payment_noted' : 'payment_not_recorded',
      notAsked: true,
      message: state === 'empty' ? /payment was not requested in this attempt/ : unknown,
    });
    assert.equal(calls, 0);
    assert.equal(saved.has(key), state === 'noted');
  }
});

test('the checked action keeps its error and the attempt description ends with the lock', async () => {
  const saved = new Map();
  const storage = { getItem: name => saved.get(name) ?? null, setItem: (name, value) => saved.set(name, value), removeItem: name => saved.delete(name) };
  const notes = createPaymentNotes(() => storage, () => locks);
  const failure = Object.assign(new Error('TEST action'), { code: 'test_action' });
  assert.match(notes.requestStatus('TEST'), unknown);
  await assert.rejects(notes.requireNotes('TEST', 'approved', async () => {
    await Promise.resolve();
    assert.match(notes.requestStatus('TEST'), /payment was not requested in this attempt/);
    assert.match(notes.requestStatus('OTHER'), unknown);
    throw failure;
  }), error => error === failure && error.code === 'test_action');
  assert.match(notes.requestStatus('TEST'), unknown);
  assert.equal(saved.size, 0);
});

test('an unknown or missing status falls back to the unknown message on a failed trial', async () => {
  const saved = new Map();
  const storage = { getItem: name => saved.get(name) ?? null, setItem: () => { throw new Error('TEST quota'); }, removeItem: () => {} };
  const notes = createPaymentNotes(() => storage, () => locks);
  for (const status of ['payment_uncertain', undefined, 'other']) {
    let calls = 0;
    await assert.rejects(notes.requireNotes('TEST', status, () => { calls++; }), error => {
      assert.equal(error.code, 'payment_not_recorded');
      assert.equal(error.notAsked, true);
      assert.match(error.message, unknown);
      assert.doesNotMatch(error.message, /not requested in this attempt|sent nothing/i);
      return true;
    });
    assert.equal(calls, 0);
  }
});

test('once keeps the unknown outcome when evidence reports a hash or unknown outcome', async () => {
  for (const evidence of [{ reportedTxHash: 'a'.repeat(64) }, { outcomeUnknown: true }, {}]) {
    const saved = new Map();
    const throwingLocks = {
      request(name, options, work) {
        if (name === key) throw new Error('TEST lock');
        return work({ name });
      },
    };
    const notes = createPaymentNotes(() => ({
      getItem: name => saved.get(name) ?? null,
      setItem: (name, value) => saved.set(name, value),
      removeItem: name => saved.delete(name),
    }), () => throwingLocks);
    const hasEvidence = Boolean(evidence.reportedTxHash || evidence.outcomeUnknown);
    await assert.rejects(notes.requireNotes('TEST', 'approved', () => notes.once('TEST', 7, () => {}, undefined, evidence)), error => {
      assert.equal(error.code, 'payment_not_recorded');
      assert.match(error.message, hasEvidence ? unknown : NOT_REQUESTED);
      if (hasEvidence) assert.doesNotMatch(error.message, NOT_REQUESTED);
      return true;
    });

    const forgetStorage = {
      getItem: name => saved.get(name) ?? null,
      setItem(name, value) { if (name === check) saved.set(name, value); },
      removeItem: name => saved.delete(name),
    };
    const forgetNotes = createPaymentNotes(() => forgetStorage, () => locks);
    await assert.rejects(forgetNotes.requireNotes('TEST', 'approved', () => forgetNotes.once('TEST', 7, () => {}, undefined, evidence)), error => {
      assert.equal(error.code, 'payment_not_recorded');
      assert.match(error.message, hasEvidence ? unknown : NOT_REQUESTED);
      if (hasEvidence) assert.doesNotMatch(error.message, NOT_REQUESTED);
      return true;
    });
  }
});

test('blocked storage or lock manager names its cause and avoids repeated refusal wording', async () => {
  const brokenStorage = { getItem() { throw new Error('TEST blocked'); }, setItem() {}, removeItem() {} };
  const brokenLocks = { request() { throw new Error('TEST blocked'); } };
  const noRead = createPaymentNotes(() => brokenStorage, () => locks);
  assert.throws(() => noRead.refuseNoted('TEST', true), error => {
    assert.equal(error.code, 'payment_not_recorded');
    assert.match(error.message, unknown);
    assert.match(error.message, blocked);
    assert.doesNotMatch(error.message, /Do not pay again\./);
    assert.match(error.message, /Do not buy it again\./);
    return true;
  });

  const saved = new Map();
  const storage = { getItem: name => saved.get(name) ?? null, setItem: (name, value) => saved.set(name, value), removeItem: name => saved.delete(name) };
  const noLocks = createPaymentNotes(() => storage, () => brokenLocks);
  await assert.rejects(noLocks.requireNotes('TEST', 'awaiting_approval', () => {}), error => {
    assert.equal(error.code, 'payment_not_recorded');
    assert.match(error.message, unknown);
    assert.match(error.message, blocked);
    assert.doesNotMatch(error.message, /Do not pay again\./);
    assert.match(error.message, /Do not buy it again\./);
    return true;
  });

  saved.set(key, JSON.stringify({ nonce: 7, txHash: null }));
  const noted = createPaymentNotes(() => storage, () => locks);
  assert.throws(() => noted.refuseNoted('TEST', true), error => {
    assert.equal(error.code, 'payment_noted');
    assert.doesNotMatch(error.message, /Do not pay again\./);
    assert.match(error.message, /Do not buy it again\./);
    assert.doesNotMatch(error.message, blocked);
    return true;
  });
});

test('the storage trial for approval reserves space for the note and maximum approval record', async () => {
  const noteSize = JSON.stringify({ nonce: Number.MAX_SAFE_INTEGER, txHash: null }).length;
  const approvedKey = 'dacs:approved:TEST';
  const bothTotal = noteSize + key.length + MAX_RECORD_CHARS + approvedKey.length;
  for (const room of [noteSize + check.length, bothTotal - 1, bothTotal]) {
    const saved = new Map();
    const total = () => [...saved].reduce((sum, [k, v]) => sum + k.length + v.length, 0);
    const storage = {
      getItem: name => saved.get(name) ?? null,
      setItem(name, value) {
        const previous = saved.get(name);
        const delta = value.length - (previous?.length ?? 0) + (previous === undefined ? name.length : 0);
        if (total() + delta > room) throw new Error('TEST quota');
        saved.set(name, value);
      },
      removeItem: name => saved.delete(name),
    };
    const notes = createPaymentNotes(() => storage, () => locks);
    let ran = 0;
    if (room < bothTotal) {
      await assert.rejects(notes.requireNotes('TEST', 'awaiting_approval', () => { ran++; }), {
        code: 'payment_not_recorded',
        notAsked: true,
        message: /This attempt sent nothing\. The browser's storage may be full; free some space before you try again\. The purchase stays held\./,
      });
      assert.equal(ran, 0);
    } else {
      await notes.requireNotes('TEST', 'awaiting_approval', () => {
        ran++;
        storage.setItem(approvedKey, 'x'.repeat(MAX_RECORD_CHARS));
        storage.setItem(key, JSON.stringify({ nonce: Number.MAX_SAFE_INTEGER, txHash: null }));
      });
      assert.equal(ran, 1);
      assert.equal(saved.has(check), false);
      assert.equal(saved.has(approvedKey), true);
      assert.equal(saved.has(key), true);
    }
  }
});
