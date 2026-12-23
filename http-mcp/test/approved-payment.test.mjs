// The record of what a buyer approved: when it is made, when it is read, and which payment it accepts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { approvedPayment, approvedTerms, createApprovedPayments, matchApproved, matchTerms, readApproved } from '../public/portal/approved-payment.mjs';
import { approvalMessage, matchingPayment } from './helpers/approved-record.mjs';
import { tabStorage } from './helpers/portal-auto-harness.mjs';

const ID = 'op_TEST', TERMS_HASH = 'TEST-terms-hash';
const PAYEE = `0x${'7'.repeat(64)}`, BUYER = `0x${'ab'.repeat(32)}`, OTHER = `0x${'9'.repeat(64)}`;
const CHAIN = 'c'.repeat(64);
const BINDING = { source: 'devnet-agreement-transport/v1', bindingVersion: 1, bindingId: 'TEST-binding', network: 'devnet', chainIdentity: CHAIN, pinVersion: 1, endpoint: 'TEST-endpoint', transportAuthority: 'TEST' };
const PROFILES = {
  'simulated-loopback': { domain: { mode: 'simulated-fixture', network: 'simulated', chainIdentity: null } },
  'devnet-agreement': { domain: { mode: 'public-chain-read', network: 'devnet', chainIdentity: CHAIN }, protocol: { transportBinding: BINDING } },
  'testnet-tp1': { domain: { mode: 'public-chain-read', network: 'testnet', chainIdentity: CHAIN }, protocol: {} },
};
const termsFor = (profile = 'devnet-agreement') => structuredClone({ rail: 'demos-native:DEM', network: PROFILES[profile].domain.network, buyer: { wallet: BUYER }, seller: { payee: PAYEE },
  price: { amount: '2.5', amountOs: '2500000000' }, ...PROFILES[profile] });
const approve = (terms = termsFor(), change = {}) => approvedPayment({ id: ID, terms, termsHash: TERMS_HASH, address: BUYER, message: approvalMessage({ id: ID, terms, termsHash: TERMS_HASH, address: BUYER }), ...change });
const plain = (value) => JSON.parse(JSON.stringify(value));
const named = (field) => (error) => error.message.endsWith(` (${field}).`);

test('a payment is accepted only when every field equals the approved purchase', async (t) => {
  const record = approve();
  const pay = (change = () => {}, from = BUYER) => { const payload = matchingPayment(termsFor(), from); change(payload.content, payload); return payload; };
  const accepted = {
    'the matching payment': [pay()],
    'an address without 0x and in capitals': [pay((c) => { c.to = PAYEE.slice(2); c.from = BUYER.slice(2).toUpperCase(); }), `0x${'AB'.repeat(32)}`],
  };
  for (const [name, [payload, address = BUYER]] of Object.entries(accepted)) await t.test(`accepted: ${name}`, () => matchApproved(record, payload, address));
  await t.test('accepted: a whole DEM amount as a number', () => {
    const terms = termsFor();
    terms.price = { amount: '3', amountOs: '3000000000' };
    const payload = matchingPayment(terms, BUYER);
    payload.content.amount = payload.content.data[1].args[1] = 3;
    matchApproved(approve(terms), payload, BUYER);
  });

  const both = (index, member, value) => (c) => { c[member] = value; c.data[1].args[index] = value; };
  const refused = {
    recipient: { 'another recipient': both(0, 'to', OTHER), 'another content recipient': (c) => { c.to = OTHER; }, 'another send recipient': (c) => { c.data[1].args[0] = OTHER; },
      'no content recipient': (c) => { delete c.to; }, 'no send recipient': (c) => { c.data[1].args[0] = undefined; }, 'an unreadable recipient': both(0, 'to', '0x7'), 'a list as the recipient': both(0, 'to', [PAYEE]) },
    amount: { 'another amount': both(1, 'amount', '2500000001'), 'another content amount': (c) => { c.amount = '1'; }, 'another send amount': (c) => { c.data[1].args[1] = '1'; },
      'no content amount': (c) => { delete c.amount; }, 'no send amount': (c) => { c.data[1].args[1] = undefined; }, 'an amount with a leading zero': both(1, 'amount', '02500000000'),
      'an OS amount as a number': both(1, 'amount', 2500000000), 'a fraction as a number': both(1, 'amount', 2.5), 'a negative amount': both(1, 'amount', '-2500000000'), 'a zero amount': both(1, 'amount', '0') },
    currency: { 'another transaction type': (c) => { c.type = 'storageProgram'; }, 'no transaction type': (c) => { delete c.type; }, 'no call': (c) => { delete c.data; }, 'another call': (c) => { c.data[0] = 'token'; },
      'another operation': (c) => { c.data[1].nativeOperation = 'burn'; }, 'a third part': (c) => { c.data.push({}); }, 'a third argument': (c) => { c.data[1].args.push('1'); }, 'another call member': (c) => { c.data[1].token = 'TEST'; },
      'no arguments': (c) => { delete c.data[1].args; }, 'no content': (_c, payload) => { delete payload.content; } },
    payer: { 'another sender': (c) => { c.from = OTHER; }, 'no sender': (c) => { delete c.from; }, 'an unreadable sender': (c) => { c.from = 5; } },
  };
  for (const [field, rows] of Object.entries(refused)) for (const [name, change] of Object.entries(rows)) {
    await t.test(`refused: ${name}`, () => assert.throws(() => matchApproved(record, pay(change), BUYER), named(field)));
  }
  for (const [name, address] of Object.entries({ 'another connected wallet': OTHER, 'no connected wallet': null })) {
    await t.test(`refused: ${name}`, () => assert.throws(() => matchApproved(record, pay(), address), named('payer')));
  }
  await t.test('refused: no payment', () => assert.throws(() => matchApproved(record, null, BUYER), named('currency')));

  await t.test('the same network in the terms is accepted in any member order', () => {
    const terms = termsFor();
    terms.domain = Object.fromEntries(Object.entries(terms.domain).reverse());
    matchTerms(record, terms);
  });
  for (const [name, change] of Object.entries({ 'another network': (v) => { v.network = 'other'; }, 'another domain network': (v) => { v.domain.network = 'other'; }, 'another chain': (v) => { v.domain.chainIdentity = 'd'.repeat(64); },
    'another mode': (v) => { v.domain.mode = 'simulated-fixture'; }, 'one more domain member': (v) => { v.domain.fork = 1; }, 'no domain': (v) => { delete v.domain; }, 'no network': (v) => { delete v.network; } })) {
    await t.test(`refused terms: ${name}`, () => { const terms = termsFor(); change(terms); assert.throws(() => matchTerms(record, terms), named('network')); });
  }
  await t.test('refused terms: none', () => assert.throws(() => matchTerms(record, undefined), named('network')));

  await t.test('a record made by hand or missing accepts nothing', () => {
    for (const value of [null, undefined, {}, { ...record, payee: 'TEST' }, { ...record, note: 'TEST' }]) {
      assert.throws(() => matchApproved(value, pay(), BUYER), named('approval record'));
      assert.throws(() => matchTerms(value, termsFor()), named('approval record'));
    }
  });
});

test('a record is made only when the text to sign equals the displayed terms, and only a complete record is read', async (t) => {
  for (const profile of Object.keys(PROFILES)) await t.test(`${profile}: made, saved and read back after a reload`, () => {
    const terms = termsFor(profile), record = approve(terms), storage = tabStorage();
    createApprovedPayments(() => storage).save(ID, record);
    const later = createApprovedPayments(() => storage).read(ID);
    assert.deepEqual(plain(later), { operation: ID, termsHash: TERMS_HASH, payee: PAYEE, amountOs: '2500000000', rail: 'demos-native:DEM', network: terms.network,
      chainIdentity: terms.domain.chainIdentity, payer: BUYER, domain: terms.domain, transportBinding: terms.protocol?.transportBinding ?? null });
    assert.equal(JSON.stringify(later), JSON.stringify(record));
    assert.ok(Object.isFrozen(later) && Object.isFrozen(later.domain));
    assert.deepEqual(plain(approvedTerms(later)), { domain: terms.domain, protocol: { transportBinding: terms.protocol?.transportBinding ?? null } });
  });

  const message = approvalMessage({ id: ID, terms: termsFor(), termsHash: TERMS_HASH, address: BUYER });
  for (const [line, field] of Object.entries({ operation: 'purchase', 'terms-hash': 'terms hash', network: 'network', 'network-identity': 'network', rail: 'currency', payee: 'recipient', amount: 'amount', 'amount-os': 'amount', address: 'payer' })) {
    const text = message.split('\n').find((entry) => entry.startsWith(`${line}: `));
    const other = { payee: `payee: ${OTHER}`, address: `address: ${OTHER}`, amount: 'amount: 2.4 DEM', 'amount-os': 'amount-os: 2400000000' }[line] ?? `${line}: TEST-other`;
    for (const [name, changed] of Object.entries({ 'another value': message.replace(text, other), missing: message.replace(`${text}\n`, ''), 'given twice': message.replace(text, `${text}\n${text}`) })) {
      await t.test(`the text's ${line} line is ${name}`, () => assert.throws(() => approve(termsFor(), { message: changed }), named(field)));
    }
  }
  await t.test('there is no text to sign', () => assert.throws(() => approve(termsFor(), { message: undefined }), named('purchase')));

  // The text stays the good one, so only the displayed terms differ.
  for (const [name, field, change, text = message] of [
    ['a DEM amount that is not the OS amount', 'amount', (v) => { v.price.amount = '25'; }],
    ['no DEM amount', 'amount', (v) => { delete v.price.amount; }],
    ['an OS amount as a number', 'amount', (v) => { v.price.amountOs = 2500000000; }],
    ['no recipient', 'recipient', (v) => { delete v.seller; }],
    ['an unreadable recipient that the text repeats', 'recipient', (v) => { v.seller.payee = '0x7'; }, message.replace(`payee: ${PAYEE}`, 'payee: 0x7')],
    ['another rail', 'currency', (v) => { v.rail = 'demos-native:OTHER'; }],
    ['another rail that the text repeats', 'currency', (v) => { v.rail = 'demos-native:OTHER'; }, message.replace('rail: demos-native:DEM', 'rail: demos-native:OTHER')],
    ['another domain network', 'network', (v) => { v.domain.network = 'other'; }],
    ['no chain identity on a public network', 'network', (v) => { v.domain.chainIdentity = null; }, message.replace(`genesis ${CHAIN}`, 'genesis null')],
    ['another buyer', 'payer', (v) => { v.buyer.wallet = OTHER; }],
    ['a list as the transport binding', 'network details', (v) => { v.protocol.transportBinding = []; }],
    ['network details that are too long', 'network details', (v) => { v.protocol.transportBinding.endpoint = 'x'.repeat(8192); }],
  ]) await t.test(`the displayed terms have ${name}`, () => { const terms = termsFor(); change(terms); assert.throws(() => approvedPayment({ id: ID, terms, termsHash: TERMS_HASH, address: BUYER, message: text }), named(field)); });
  await t.test('the connected wallet is not the buyer', () => assert.throws(() => approve(termsFor(), { address: OTHER }), named('payer')));

  const good = plain(approve());
  const stored = (value) => { const storage = tabStorage(); storage.setItem(`dacs:approved:${ID}`, typeof value === 'string' ? value : JSON.stringify(value)); return createApprovedPayments(() => storage).read(ID); };
  assert.deepEqual(plain(stored(good)), good);
  for (const member of Object.keys(good)) await t.test(`a saved record without ${member} is not read`, () => { const rest = { ...good }; delete rest[member]; assert.equal(stored(rest), null); });
  for (const [name, change] of Object.entries({ 'one more member': { note: 'TEST' }, 'another purchase': { operation: 'op_OTHER' }, 'an empty terms hash': { termsHash: '' }, 'an unreadable recipient': { payee: 'TEST' }, 'an unreadable payer': { payer: 'TEST' },
    'an amount as a number': { amountOs: 2500000000 }, 'a zero amount': { amountOs: '0' }, 'an amount of 79 digits': { amountOs: '1'.repeat(79) }, 'another rail': { rail: 'TEST' }, 'another network than its domain': { network: 'other' },
    'an empty network': { network: '', domain: { ...good.domain, network: '' } }, 'another chain than its domain': { chainIdentity: 'd'.repeat(64) }, 'no chain identity on a public network': { chainIdentity: null, domain: { ...good.domain, chainIdentity: null } },
    'a list as its domain': { domain: [] }, 'a list as its transport binding': { transportBinding: [] }, 'a text as its transport binding': { transportBinding: 'TEST' }, 'more than 8192 characters': { termsHash: 'x'.repeat(8192) } })) {
    await t.test(`a saved record with ${name} is not read`, () => assert.equal(stored({ ...good, ...change }), null));
  }
  await t.test('an undefined transport binding is an unknown shape', () => assert.equal(readApproved({ ...good, transportBinding: undefined }, ID), null));
  await t.test('empty network details are an unknown shape', () => assert.equal(readApproved({ ...good, domain: null }, ID), null));
  await t.test('damaged JSON is not read', () => assert.equal(stored('{"operation":'), null));
});

test('the saved terms hold nothing else and are removed when the purchase ends', () => {
  const storage = tabStorage(), payments = createApprovedPayments(() => storage), record = approve();
  assert.throws(() => payments.save(ID, { ...record, token: 'TEST' }), /not a complete record/);
  assert.throws(() => payments.save('op_OTHER', record), /not a complete record/);
  assert.deepEqual(storage.keys(), []);
  payments.save(ID, record);
  assert.deepEqual(storage.keys(), [`dacs:approved:${ID}`]);
  assert.deepEqual(Object.keys(JSON.parse(storage.getItem(`dacs:approved:${ID}`))), ['operation', 'termsHash', 'payee', 'amountOs', 'rail', 'network', 'chainIdentity', 'payer', 'domain', 'transportBinding']);
  payments.remove(ID);
  assert.deepEqual([storage.keys(), payments.read(ID)], [[], null]);
  payments.save(ID, record);
  createApprovedPayments(() => storage).remove(ID);
  assert.equal(payments.read(ID), null, 'another tab saw that the purchase ended');
});

test('a browser that refuses to save the approval keeps it for this page only', () => {
  const refusals = {
    'storage is full': { getItem: () => null, setItem() { throw new Error('TEST quota'); }, removeItem() {} },
    'storage keeps nothing': { getItem: () => null, setItem() {}, removeItem() {} },
    'storage is blocked': null,
  };
  for (const [name, storage] of Object.entries(refusals)) {
    const open = () => createApprovedPayments(() => { if (!storage) throw new Error('TEST blocked'); return storage; });
    const page = open(), record = approve();
    page.save(ID, record);
    assert.deepEqual(plain(page.read(ID)), plain(record), name);
    assert.equal(open().read(ID), null, `${name}: after a reload`);
    page.remove(ID);
    assert.equal(page.read(ID), null, `${name}: after the end`);
  }
});
