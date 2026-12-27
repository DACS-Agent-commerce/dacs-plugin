import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { agreementRequestHash, DEVNET_AGREEMENT_KIND } from '@kynesyslabs/dacs-client';
import { openDatabase } from '../src/store/database.mjs';
import { relayRecord } from '../src/wallet/relay-record.mjs';
import { createPaymentNotSent } from '../src/sdk/payment-not-sent.mjs';
import { purchaseEndedText } from '../src/sdk/purchase-refusals.mjs';
import { BUYER, seedPurchase } from './helpers/relay-world.mjs';
import { otherBuyer, admissionOver, closeParts, payGrant } from './helpers/payment-close-world.mjs';

const id = 'order';

test('an unsigned handout requires the exact mark and a native transfer with matching hashes', async t => {
  const db = openDatabase(':memory:'), now = Date.now;
  t.after(() => db.close());
  const admission = admissionOver(db, { accounts: closeParts(db, { now }).accounts, now });
  const buyer = await otherBuyer({ db, now, id, admission, network: 'testnet' });
  payGrant({ db, now, admission }, buyer);
  const lane = () => relayRecord(db, id, 'pay').lane;
  const set = db.prepare("UPDATE operation_events SET data=? WHERE type='payment_handout_marked'");
  const { data } = db.prepare("SELECT data FROM operation_events WHERE type='payment_handout_marked'").get();
  for (const mark of [{}, { markId: '' }, { markId: 1 }, { ...JSON.parse(data), extra: true }]) {
    set.run(JSON.stringify(mark));
    assert.equal(lane(), 'unknown');
  }
  set.run(data);
  assert.equal(lane(), 'unsigned');
  const payload = JSON.parse(db.prepare('SELECT payload FROM write_coordinates').get().payload);
  payload.content.type = 'other';
  const hash = sha256Hex(canonicalize(payload));
  db.prepare('UPDATE write_coordinates SET payload=?,payload_hash=?').run(JSON.stringify(payload), hash);
  db.prepare("UPDATE operation_events SET data=json_set(data,'$.payloadHash',?) WHERE type='payment_handoff'").run(hash);
  db.prepare('UPDATE signed_relay_grants SET approved_hash=?').run(hash);
  assert.deepEqual(relayRecord(db, id, 'pay'), { lane: 'unknown', cause: 'payload_differs' });
});

test('the issued CREATE matches its saved delivery and the purchase inside the hashed request', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  seedPurchase(db, { operationId: id });
  db.exec("UPDATE operations SET status='agreement_pending',job_id='job',terms=json_set(terms,'$.network','testnet'),state='{\"protocol\":{}}'");
  db.prepare("INSERT INTO purchase_session_recovery VALUES (?, 'acct-relay', ?, 'link','digest','delivery','start','active',1,'now','now')").run(id, BUYER);
  const request = { kind: DEVNET_AGREEMENT_KIND, jobId: 'job', network: 'testnet', owner: 'did:demos:agent:' + BUYER.slice(2) };
  db.prepare(`INSERT INTO agreement_create_deliveries
    (delivery_id,operation_id,account_id,wallet,terms_hash,kind,request_bytes,request_hash,fee_ceiling_os,state,created_at)
    VALUES ('delivery',?,'acct-relay',?,'terms',?,?,?,'1','issued','now')`)
    .run(id, BUYER, request.kind, Buffer.from(canonicalize(request)), agreementRequestHash(request));
  const lane = () => relayRecord(db, id, 'create').lane;
  assert.equal(lane(), 'unsigned');
  db.exec("UPDATE agreement_create_deliveries SET delivery_id='another'");
  assert.equal(lane(), 'unknown');
  db.exec("UPDATE agreement_create_deliveries SET delivery_id='delivery'");
  for (const key of Object.keys(request)) {
    const changed = { ...request, [key]: 'other' };
    db.prepare('UPDATE agreement_create_deliveries SET request_bytes=?, request_hash=?')
      .run(Buffer.from(canonicalize(changed)), agreementRequestHash(changed));
    assert.equal(lane(), 'unknown', key);
  }
});

test('a wallet error needs saved coordinates to establish a payment was not sent', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const check = createPaymentNotSent({ db, hasPaymentGrant: () => true, signedLane: () => 'unsigned' });
  const read = { operation: { status: 'payment_uncertain' }, protocol: { nativePayment: true }, history: [{ type: 'payment_handoff' }, { type: 'wallet_error' }] };
  assert.equal(check({ id }, read), false);
  assert.equal(check({ id }, { ...read, coordinates: {} }), true);
  assert.match(purchaseEndedText({ state: 'record-unreadable', paymentSigned: true }), /started signing the payment/);
  assert.match(purchaseEndedText({ state: 'record-unreadable' }), /not known whether/);
});
