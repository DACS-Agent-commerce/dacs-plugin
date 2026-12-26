// Several buyers want the one node connection of the signed relay: each gets it alone, in the order they came, with an own answer.
import test from 'node:test';
import assert from 'node:assert/strict';
await import('./helpers/lift-purchase-hold.mjs');
const { sha256Hex } = await import('@kynesyslabs/dacs');
const { payable, sendCreate, signedWorld } = await import('./helpers/signed-relay-world.mjs');
const { gatedRelay, turns, until } = await import('./helpers/gated-relay.mjs');

const ok = (answer, name) => assert.equal(answer.status, 200, `${name}: ${JSON.stringify(answer.body)}`);

test('two buyers who wait while a third holds the connection each get it alone and in their order', async t => {
  const s = await signedWorld(t), g = await gatedRelay(s);
  let round = 0;
  for (const [second, third] of [['signature', 'bind'], ['bind', 'signature'], ['signature', 'signature'], ['bind', 'bind']]) for (const first of ['b', 'c']) {
    round += 1;
    await t.test(`${second} then ${third}, the account of ${first === 'b' ? 'the first' : 'the last'} of them proven first`, async t => {
      t.after(g.free);
      const [a, b, c] = ['a', 'b', 'c'].map(name => g.buyer(`${name}-${round}`)), phases = { b: second, c: third }, who = { b, c }, bindings = {};
      for (const name of ['b', 'c']) if (phases[name] === 'signature') bindings[name] = (await who[name].bind()).body.binding;
      const before = { b: b.admissions(), c: c.admissions() };
      const call = name => (phases[name] === 'bind' ? who[name].bind() : who[name].signature(bindings[name]));
      const fence = await g.fence(a.wallet.address), held = a.bind();
      await until('the first bind is under way', () => a.admissions() === 1);
      const answers = {};
      for (const name of ['b', 'c']) {
        const asked = g.asked(who[name].id);
        answers[name] = call(name);
        await until(`${name} waits`, () => g.asked(who[name].id) > asked);
        await turns();
        g.hold(who[name].id);
      }
      assert.deepEqual([b.admissions(), c.admissions()], [before.b, before.c]);
      // The holder ends while both wait; both are asked for their account again.
      await fence.release();
      ok(await held, 'a');
      await until('both are asked again', () => g.held(b.id) && g.held(c.id));
      g.answer(who[first].id); await turns();
      if (first === 'c') assert.equal(c.admissions(), before.c, 'the last waits for the one before it');
      g.answer(who[first === 'b' ? 'c' : 'b'].id);
      const answered = await answers.b;
      ok(answered, 'b');
      let nudge = null;
      if (second === 'signature') {
        assert.equal(b.grant().lease_hash, sha256Hex(answered.body.leaseId));
        await turns();
        assert.equal(c.admissions(), before.c, 'the last waits while the lease is held');
        // The lease ends at its time; the next call notices.
        await g.release(b.wallet.address, answered.body.leaseId);
        g.clock.ahead = 31_000; nudge = new AbortController();
        a.bind({ signal: nudge.signal }).catch(() => {});
        await until('the last is admitted', () => c.admissions() === before.c + 1);
        g.clock.ahead = 0;
      }
      const last = await answers.c;
      ok(last, 'c'); nudge?.abort();
      assert.equal(c.admissions(), before.c + 1);
      if (third === 'signature') {
        assert.equal(c.grant().lease_hash, sha256Hex(last.body.leaseId));
        await g.release(c.wallet.address, last.body.leaseId);
        g.clock.ahead = 31_000;
        ok(await a.bind(), 'a again');
        g.clock.ahead = 0;
      }
    });
  }
});

for (const [end, late] of [['close'], ['deadline'], ['close', true], ['deadline', true], ['answer']]) {
  test(`a bind keeps its place during the second account proof until ${end}${late ? ' with a later proof result' : ''}`, async t => {
    const busyWaitMs = end === 'deadline' ? 4000 : 60_000;
    const s = await signedWorld(t), g = await gatedRelay(s, { busyWaitMs });
    const a = g.buyer('a'), b = g.buyer('b'), client = new AbortController();
    const waiting = new AbortController();
    t.after(() => { client.abort(); waiting.abort(); });
    g.hold(a.id);
    let first, next;
    a.bind({ signal: client.signal }).then(answer => { first = answer; }, error => { first = error.name; });
    await until('first account proof', () => g.held(a.id));
    const start = performance.now();
    g.answer(a.id); g.hold(a.id);
    await until('second account proof', () => g.held(a.id));
    const answerProof = g.take(a.id);
    // Put the second deadline well after the first while both buyers are in line.
    if (end === 'deadline') await new Promise(resolve => setTimeout(resolve, busyWaitMs / 2));
    b.bind({ signal: waiting.signal }).then(answer => { next = answer; }, error => { next = error.name; });
    await until('second buyer waits', () => g.asked(b.id) >= 2);
    await turns();
    assert.deepEqual([first, next, a.admissions(), b.admissions()], [undefined, undefined, 0, 0]);

    if (end === 'close') client.abort();
    else if (end === 'answer') {
      const fence = await g.fence(a.wallet.address);
      g.answer(a.id); answerProof();
      await until('first buyer admitted', () => a.admissions() === 1);
      assert.equal(b.admissions(), 0);
      await fence.release();
    }
    await until('first request finishes', () => first);
    if (end === 'close') assert.equal(first, 'AbortError');
    else if (end === 'deadline') {
      // The timer uses whole milliseconds. Round the elapsed interval up to its tick.
      assert.ok(Math.ceil(performance.now() - start) >= busyWaitMs);
      assert.deepEqual([first.status, first.body.error], [409, 'relay_busy']);
    } else ok(first, 'a');
    await until('second buyer gets the connection', () => next);
    ok(next, 'b');
    if (late) { answerProof(); await turns(); }
    assert.deepEqual([a.admissions(), b.admissions()], [end === 'answer' ? 1 : 0, 1]);
  });
}

test('a call that is refused at its turn gives the connection to the next one', async t => {
  const s = await signedWorld(t), g = await gatedRelay(s), [a, b, c] = ['a', 'b', 'c'].map(name => g.buyer(name));
  const fence = await g.fence(a.wallet.address), held = a.bind();
  await until('the first bind is under way', () => a.admissions() === 1);
  const refused = b.bind(); await until('b waits', () => g.asked('b') > 0); await turns();
  const next = c.bind(); await until('c waits', () => g.asked('c') > 0); await turns();
  s.w.db.prepare('UPDATE signed_relay_grants SET expires_at=1 WHERE capability_hash=?').run(b.relay.capabilityHash);
  await fence.release();
  ok(await held, 'a');
  assert.deepEqual([(await refused).status, b.admissions(), b.grant().lane_stage], [403, 0, 'unsigned']);
  ok(await next, 'c');
});

test('the broadcast answer of a lease that ended leaves the connection to the call that took it', async t => {
  const s = await signedWorld(t), create = await sendCreate(s), payment = await payable(s, create), g = await gatedRelay(s);
  g.watch('a', payment.relay);
  const { address } = s.wallet, leaseId = await payment.steps.lease(payment.transfer), [b, c] = ['b', 'c'].map(name => g.buyer(name));
  const confirmed = await payment.steps.confirm(payment.tx); ok(confirmed, 'confirm');
  ok(await payment.steps.claim(leaseId, payment.tx.hash), 'claim');
  // The router's clock is past the lease, so b takes the connection; the client itself still keeps it for the lease, then for the test, then for b.
  g.clock.ahead = 31_000;
  const between = g.fence(address), waiting = b.bind();
  await until('b took the connection', () => b.admissions() === 1);
  const last = c.bind(); await until('c waits', () => g.asked('c') > 0); await turns();
  const before = s.node.broadcasts.length, sent = await payment.steps.broadcast(confirmed.body); ok(sent, 'broadcast');
  const fence = await between; await turns();
  assert.deepEqual([s.node.broadcasts.length, c.admissions()], [before + 1, 0], 'c still waits for b');
  await fence.release();
  ok(await waiting, 'b'); ok(await last, 'c');
});
