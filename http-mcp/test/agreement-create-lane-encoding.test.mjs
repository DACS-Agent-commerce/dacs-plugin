// The text of an Agreement CREATE journal body and of a saved delivery event, compared with the SDK's canonical form.
// The signed content keeps the key order and the text that the wallet signed, because its hash is taken over them.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from '@kynesyslabs/dacs';
import * as client from '@kynesyslabs/dacs-client';
import { canonicalWithPreserved, walletLane } from '../src/portal/agreement-create-lane.mjs';
import { readCanonicalBody } from '../src/portal/agreement-create-routes.mjs';

const { canonicalize, sha256Hex } = core;
const wallet = '0x' + 'a1'.repeat(32), chainIdentity = 'c'.repeat(64), network = 'testnet';
const lane = walletLane({ network, chainIdentity, address: wallet });
const contentOf = (body) => body?.record?.signedTransaction?.content;
/** Both exports of the SDK that write a value as canonical text. */
const sdkTexts = (value) => [core.canonicalize(value), client.canonicalize(value)];

/** The content of a Demos transaction in the key order of the SDK's transaction, with `extra` members at the end. */
const walletContent = (extra = {}) => ({
  type: 'storageProgram', from: wallet, to: 'stor-' + 'b'.repeat(40), amount: '0',
  data: ['storageProgram', { operation: 'CREATE_STORAGE_PROGRAM', programName: 'agreement', encoding: 'json', data: { terms: 'one report', price: '1.5' } }],
  nonce: 7, timestamp: 1767225600000, transaction_fee: { network_fee: '1', rpc_fee: '0', additional_fee: '0', rpc_address: null },
  network, chainIdentity, ...extra,
});
const sorted = (value) => JSON.parse(canonicalize(value));

/** A saved lane record with this signed content, as the browser wallet writes it. */
function laneRecord(content, { stage = 'broadcast-started', ...more } = {}) {
  const hash = sha256Hex(JSON.stringify(content));
  return { lane, stage, nonce: 7, hash, signedTransaction: { hash, content, signature: { type: 'ed25519', data: '0x' + 'd'.repeat(128) }, status: '', blockNumber: null },
    approved: { nonce: 7, contentHash: '1'.repeat(64), envelopeHash: '2'.repeat(64), logicalAddress: 'dacs3:agreement:job' }, ...more };
}
const stageEvent = (record) => ({ stage: record.stage, hash: record.hash, nonce: record.nonce, lane, record });
const putBody = (record) => ({ token: 'purchase', op: 'put', lane, record });
/** The two places that write a lane record with its signed content: the saved browser stage and the journal request. */
const forms = [['a saved browser stage', stageEvent], ['a journal request', putBody]];

test('a value without a signed content has the bytes of the SDK\'s canonical form', () => {
  const plain = laneRecord(walletContent());
  const withContent = (content) => ({ ...plain, signedTransaction: { ...plain.signedTransaction, content } });
  const noContent = { ...plain, signedTransaction: { hash: plain.hash } };
  const values = [
    ['a pending retirement', { state: 'pending', hash: null, history: [], lane }],
    ['a retirement with its nonce proof', { state: 'retired', hash: null, nonceProof: { planned: 7, observed: 9 } }],
    ['a recovery pass', { startRecordId: 'start', expiresAt: 1767225600000, hash: null, withheldDigest: '3'.repeat(64) }],
    ['a journal read', { token: 'purchase', op: 'get', lane }],
    ['a record without a signed transaction', putBody({ lane, stage: 'broadcast-started' })],
    ['a record with null as its signed transaction', putBody({ ...plain, signedTransaction: null })],
    ['a signed transaction without a content', stageEvent(noContent)],
    ['a content of null', stageEvent(withContent(null))],
    ['a content of text', stageEvent(withContent('public bytes'))],
    ['an empty content text', stageEvent(withContent(''))],
    ['a content that is a list', stageEvent(withContent([{ b: 1, a: 2 }]))],
    ['null', null], ['an empty object', {}], ['an empty list', []], ['a text', 'text'],
  ];
  for (const [label, value] of values) for (const text of sdkTexts(value)) assert.equal(canonicalWithPreserved(value, contentOf(value)), text, label);
});

test('a signed content in sorted key order, as earlier versions saved it, has the bytes of the SDK\'s canonical form', () => {
  for (const [label, content] of [
    ['a whole content', sorted(walletContent())],
    ['an empty content', {}],
    ['one member', { nonce: 7 }],
    ['numbers', { a: 0, b: -1, c: 0.5, d: 1e-7, e: Number.MAX_SAFE_INTEGER, f: Number.MIN_SAFE_INTEGER }],
    ['empty and absent values', { a: '', b: null, c: [], d: {}, e: false }],
    ['unusual characters', { a: 'line\nbreak\ttab "quote" \\ / \u0001 \u2028 \u00e9 \u{1f600}', '\u00e9': 1, '\u{1f600}': 2 }],
  ]) {
    assert.equal(JSON.stringify(content), canonicalize(content), `${label}: the content is in sorted order`);
    for (const [form, bodyOf] of forms) {
      const value = bodyOf(laneRecord(content));
      for (const text of sdkTexts(value)) assert.equal(canonicalWithPreserved(value, contentOf(value)), text, `${form}: ${label}`);
    }
  }
});

test('a signed content keeps the key order and the text the wallet signed, and everything around it is canonical', () => {
  const contents = [
    ['the order of a Demos transaction', walletContent()],
    ['a member added at the end', walletContent({ from_ed25519_address: wallet })],
    ['numbers and empty values', walletContent({ z: 0, b: -1.25, a: 1e-7, empty: '', none: null, list: [], object: {} })],
    ['unusual characters', walletContent({ note: 'line\nbreak "quote" \\ \u0001 \u2028 \u00e9 \u{1f600}', '\u00e9': 1, a: 2 })],
    ['a letter with a separate accent', { note: 'e\u0301' }],
  ];
  for (const [label, content] of contents) for (const [form, bodyOf] of forms) {
    const record = laneRecord(content), value = bodyOf(record), text = canonicalWithPreserved(value, contentOf(value)), name = `${form}: ${label}`;
    // Everything but the content is canonical: with a mark in its place, the text is the SDK's.
    const mark = 'the signed content', around = bodyOf({ ...record, signedTransaction: { ...record.signedTransaction, content: mark } });
    assert.equal(text, canonicalize(around).replace(JSON.stringify(mark), () => JSON.stringify(content)), name);
    const saved = JSON.parse(text);
    assert.equal(sha256Hex(JSON.stringify(contentOf(saved))), record.hash, `${name}: the saved content has the signed hash`);
    assert.equal(canonicalWithPreserved(saved, contentOf(saved)), text, `${name}: writing the saved value again gives the same text`);
    // The SDK's canonical form is another text for these, and its content does not have the signed hash.
    for (const other of sdkTexts(value)) {
      assert.notEqual(other, text, name);
      assert.notEqual(sha256Hex(JSON.stringify(contentOf(JSON.parse(other)))), record.hash, `${name}: canonical form`);
    }
  }
});

test('a value without a canonical form is refused inside and beside a signed content', () => {
  const cycle = {}; cycle.self = cycle;
  const refused = [
    ['a number over the safe range', Number.MAX_SAFE_INTEGER + 1], ['a number that is not finite', Number.NaN], ['a big integer', 1n],
    ['half of a character pair', '\ud800'], ['a date', new Date(0)], ['a function', () => 1], ['a list with a gap', Array(1)], ['a value that holds itself', cycle],
  ];
  for (const [label, value] of refused) for (const [form, bodyOf] of forms) {
    const inside = bodyOf({ ...laneRecord(walletContent()), signedTransaction: { content: walletContent({ value }) } });
    assert.throws(() => canonicalWithPreserved(inside, contentOf(inside)), `${form}: ${label} inside`);
    if (['a date', 'a list with a gap', 'a value that holds itself'].includes(label)) continue;
    const beside = bodyOf({ ...laneRecord(walletContent()), value });
    assert.throws(() => canonicalWithPreserved(beside, contentOf(beside)), `${form}: ${label} beside`);
  }
});

test('the journal route takes exactly this text and refuses another order, spacing or spelling around the signed content', () => {
  const keys = ['token', 'op', 'lane', 'record'];
  const read = (text) => readCanonicalBody({ body: Buffer.from(text) }, keys, contentOf);
  const value = putBody(laneRecord(walletContent())), text = canonicalWithPreserved(value, contentOf(value));
  assert.equal(JSON.stringify(contentOf(read(text))), JSON.stringify(walletContent()));
  const accent = canonicalWithPreserved(putBody({ ...laneRecord(walletContent()), note: '\u00e9' }), null).replace('\u00e9', 'e\u0301');
  for (const [label, other] of [
    ['the order in which the browser built the body', JSON.stringify(value)], ['a space', text.replace(',"op":', ', "op":')], ['a number written another way', text.replace('"nonce":7', '"nonce":7.0')],
    ['a letter with a separate accent', accent], ['a member more', text.replace('{', '{"a":1,')], ['no text', ''], ['null', 'null'],
  ]) assert.throws(() => read(other), { code: 'invalid_request' }, label);
});
