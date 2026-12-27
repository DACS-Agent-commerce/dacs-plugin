import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
import { relayRecord } from '../src/wallet/relay-record.mjs';
import { deliveryWorld } from './helpers/create-delivery-world.mjs';
import { admissionOver, otherBuyer, payGrant } from './helpers/payment-close-world.mjs';

test('a sweep ends its batch between signed grants', async t => {
  const w = deliveryWorld(), { db, accounts, clock: { now } } = w;
  t.after(() => w.close());
  const insert = db.prepare("INSERT INTO signed_relay_grants VALUES (?,?,?,?,'pay',?,'handoff',?,'signed','bind',?,?,?,?,NULL,NULL)");
  const admit = db.prepare('INSERT INTO signed_relay_auth VALUES (?,?,?,?,?)');
  // Twelve full grants leave room for eight rows of the next ten.
  for (let i = 0; i < 13; ++i) {
    const id = 'grant-' + i, key = sha256Hex(id), at = now() + i;
    insert.run(key, id, 'account', w.wallet.address, key, at + 60000, at, key, key, key);
    const count = i === 12 ? 10 : 16;
    for (let j = 0; j < count; ++j) admit.run(sha256Hex(id + '-' + j), key, key, j === count - 1 ? 'signature' : 'bind', at);
  }
  w.clock.at += 780000;
  const admission = admissionOver(db, { accounts, now });
  const buyer = await otherBuyer({ db, now, network: 'testnet', admission });
  const request = payGrant({ db, admission, now }, buyer);
  request.bind();
  const remaining = () => db.prepare("SELECT count(*) AS n FROM signed_relay_auth JOIN signed_relay_grants USING(capability_hash) WHERE operation_id LIKE 'grant-%'").get().n;
  assert.equal(remaining(), 10);
  w.clock.at += 60000;
  request.bind();
  assert.equal(remaining(), 0);
});

test('a sweep skips mixed-age leased grants and removes fully expired grants behind them', async t => {
  const w = deliveryWorld(), { db, accounts, clock: { now } } = w;
  t.after(() => w.close());
  const insert = db.prepare("INSERT INTO signed_relay_grants VALUES (?,?,?,?,'pay',?,'handoff',?,'signed','bind',?,?,?,?,NULL,NULL)");
  const admit = db.prepare('INSERT INTO signed_relay_auth VALUES (?,?,?,?,?)');
  const start = now();
  // 14 mixed-age grants put 210 expired rows ahead of grant-14 (exceeding the 200-row batch limit).
  for (let i = 0; i < 14; ++i) {
    const id = 'mixed-' + i, key = sha256Hex(id), at = start + i;
    insert.run(key, id, 'account', w.wallet.address, key, at + 60000, at, key, key, key);
    for (let j = 0; j < 15; ++j) admit.run(sha256Hex(id + '-' + j), key, key, j === 0 ? 'bind' : 'confirmTx', at);
    admit.run(sha256Hex(id + '-new'), key, key, 'signature', at + 700000);
  }
  const lateKey = sha256Hex('late-0'), lateAt = start + 14;
  insert.run(lateKey, 'late-0', 'account', w.wallet.address, lateKey, lateAt + 60000, lateAt, lateKey, lateKey, lateKey);
  for (let j = 0; j < 16; ++j) admit.run(sha256Hex('late-0-' + j), lateKey, lateKey, j === 15 ? 'signature' : 'bind', lateAt);
  w.clock.at += 780000;
  const admission = admissionOver(db, { accounts, now });
  const buyer = await otherBuyer({ db, now, network: 'testnet', admission });
  payGrant({ db, admission, now }, buyer).bind();
  const count = prefix => db.prepare('SELECT count(*) AS n FROM signed_relay_auth JOIN signed_relay_grants USING(capability_hash) WHERE operation_id LIKE ?').get(prefix + '%').n;
  assert.equal(count('mixed-'), 14 * 16);
  assert.equal(count('late-'), 0);
});

test('Agreement delivery and issuance require their own intact claim record', async t => {
  const w = deliveryWorld(), { delivery, db } = w, operationId = 'purchase';
  t.after(() => w.close());
  await w.send();
  const start = w.start();
  assert.ok(delivery.bindStart({ operationId, start }));
  const record = issuing => relayRecord(db, operationId, 'create', { at: w.clock.now(), issuing });
  const key = sha256Hex('create');
  delivery.claim({ operationId, start, consume() {}, mintRelay() {
    assert.equal(record(true).lane, 'unsigned');
    db.prepare(`INSERT INTO signed_relay_grants SELECT ?,operation_id,account_id,wallet,'create',request_hash,'claim',?,
      'signed','bind',?,?,?,?,NULL,NULL FROM agreement_create_deliveries`).run(key, w.clock.now() + 60000, w.clock.now(), key, key, key);
    for (const phase of ['bind', 'signature', 'confirmTx']) {
      db.prepare('INSERT INTO signed_relay_auth VALUES (?,?,?,?,?)').run(sha256Hex(phase), key, key, phase, w.clock.now());
    }
    return {};
  } });
  const release = () => delivery.releaseRecord({ operationId, accountId: w.load().accountId });
  assert.equal(record(false).lane, 'signed');
  assert.equal(release().complete, true);
  w.clock.at += 780000;
  db.exec('DELETE FROM signed_relay_auth');
  assert.equal(record(false).lane, 'unknown');
  assert.equal(record(true).lane, 'unknown');
  assert.equal(release().complete, false);
});
