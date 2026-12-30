import test from 'node:test';
import assert from 'node:assert/strict';
import { transactionWallet } from './helpers/tp1-transaction-wallet.mjs';
import { memoryAnchorJournal } from './helpers/dacs-storage-anchor-wallet-fixture.mjs';
import { ended, leaseId, leaseHash } from './helpers/lease-return.mjs';
import { endCancelled } from './helpers/payment-close-world.mjs';
import { savedPayment } from './helpers/web-key-payment.mjs';

const record = w => [...w.indexedDB.data.get('dacs-wallet-leases').stores.get('records').rows.values()][0];
const marked = rows => rows[0]?.state === 'key-called';

async function page(t, kind, options) {
  const w = await transactionWallet(t, kind, options);
  w.session.setRelayAccess('a'.repeat(43));
  w.returns = [];
  w.phase = (phase, init) => {
    if (phase !== 'give-back') return { binding: w.observe(), leaseId };
    w.returns.push(JSON.parse(init.body));
    return w.returnLease?.() ?? ended;
  };
  w.recover = async (session = w.session) =>
    (await session.request({ method: 'giveBackLease', params: [{ lane: w.lane }] })).data.state;
  w.marks = 0;
  w.indexedDB.abortAt(rows => {
    if (marked(rows)) {
      w.marks++;
      w.atMark?.();
    }
    return false;
  });
  return w;
}

for (const kind of ['create', 'pay']) {
  test(kind + ' makes the final reads before the mark and calls the key once', async t => {
    const w = await page(t, kind);
    let atMark, atKey;
    w.atMark = () => { atMark = [w.reads, w.stopReads]; };
    w.afterSign = () => { atKey = [w.reads, w.stopReads]; assert.equal(record(w).state, 'key-called'); };
    const result = await w.send();
    assert.equal(result.success, true, result.error?.code);
    assert.deepEqual(atMark, atKey);
    assert.deepEqual([w.marks, w.inputs.length, w.posts.length, w.returns.length], [1, 1, 2, 0]);
  });

  for (const cut of ['refused', 'failed', 'stop', 'deadline', 'content']) {
    test(kind + ' returns the unused permission after ' + cut, async t => {
      const host = kind === 'pay' && ['refused', 'failed', 'deadline'].includes(cut) ? await savedPayment(t) : null;
      const w = await page(t, kind);
      if (host) { w.session.setRelayAccess(host.capability); w.returnLease = host.giveBack; }
      const local = cut === 'deadline' || cut === 'content';
      w.atInner = tx => {
        if (cut === 'refused') w.changed = true;
        if (cut === 'failed') w.onRead = () => { throw new Error('offline'); };
        if (cut === 'stop') w.stopped = true;
        if (cut === 'deadline') w.atMark = () => w.clock.advance(10_001);
        if (cut === 'content') w.atMark = () => { tx.content.timestamp++; };
      };
      const answer = await w.send();
      assert.equal(answer.success, false);
      assert.equal(w.marks, local ? 1 : 0);
      assert.equal(answer.data.lease, 'ended', answer.error.code);
      assert.equal(record(w).state, 'ended');
      assert.deepEqual([w.inputs.length, w.posts.length, w.returns.map(r => r.leaseHash)], [0, 0, [leaseHash]]);
      assert.ok(!w.events.includes('release'));
      if (host) {
        w.restore();
        const parts = host.parts;
        assert.equal(parts.closePayment(host.input), 'closed');
        assert.equal(endCancelled(parts, host.input).status, 'cancelled');
        await host.second.submit();
      }
    });
  }

  test(kind + ' cannot undo a mark from a previous page or another tab', async t => {
    const w = await page(t, kind);
    let cut;
    const stopped = new Promise(resolve => { cut = resolve; });
    w.indexedDB.cutAt(rows => {
      if (!marked(rows)) return false;
      cut();
      return true;
    }, 'after');
    await Promise.race([stopped, w.send().then(() => assert.fail('missed the cut'))]);
    // The old process's live journal lock dies with it. Only the saved records cross the cut.
    w.journal = memoryAnchorJournal(w.journal.snapshot());
    await w.reload();
    const tab = await w.tab();
    assert.equal(await w.recover(), 'key-called');
    assert.equal(await w.recover(tab), 'key-called');
    assert.equal((await w.send()).success, false);
    assert.deepEqual([w.inputs, w.posts, w.returns], [[], [], []]);
  });

  test(kind + ' holds when the key itself throws the same refusal', async t => {
    let calls = 0, transaction = false;
    const w = await page(t, kind, { extend: Runtime => class extends Runtime {
      async connectWallet(...args) {
        await super.connectWallet(...args);
        const sign = this.crypto.sign.bind(this.crypto);
        this.crypto.sign = (...input) => {
          if (!transaction) return sign(...input);
          calls++;
          throw Object.assign(new Error('stopped'), { code: 'writes_stopped' });
        };
      }
    } });
    w.atInner = () => { transaction = true; };
    assert.equal((await w.send()).success, false);
    assert.equal(record(w).state, 'key-called');
    await w.reload();
    assert.equal(await w.recover(), 'key-called');
    assert.deepEqual([calls, w.posts, w.returns], [1, [], []]);
  });
}

test('a different saved row blocks the original writer from restoring the grant', async t => {
  const w = await page(t, 'pay');
  w.atMark = () => {
    w.clock.advance(10_001);
    queueMicrotask(() => { record(w).passId = 'different'; });
  };
  assert.equal((await w.send()).success, false);
  assert.equal(record(w).passId, 'different');
  assert.equal(await w.recover(), 'unknown');
  assert.deepEqual([w.inputs, w.posts, w.returns], [[], [], []]);
});
