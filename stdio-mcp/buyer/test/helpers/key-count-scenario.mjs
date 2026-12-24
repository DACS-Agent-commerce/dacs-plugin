// Counts every key that is made, every private key that is read in and every signature, from before the buyer's files are loaded.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const counts = {}, subtle = Object.getPrototypeOf(crypto.webcrypto.subtle);
function count(owner, names, isCounted = () => true) {
  for (const name of names) {
    const real = owner[name];
    counts[name] = 0;
    owner[name] = function (...args) { if (isCounted(...args)) counts[name]++; return Reflect.apply(real, this, args); };
  }
}
count(crypto, ['generateKeyPair', 'generateKeyPairSync', 'createPrivateKey', 'createSign', 'sign']);
syncBuiltinESMExports();
count(subtle, ['generateKey', 'sign']);
count(subtle, ['importKey'], (format, key, algorithm, extractable, usages) => usages.includes('sign') || format === 'pkcs8');

const { newest, openBuyer, settle } = await import('./buyer-world.mjs'), { openServer } = await import('./registered-server.mjs');
// An Ed25519 private key as text: its fixed first bytes in hex and base64, and the words of a PEM file.
const START = Buffer.from('302e020100300506032b657004220420', 'hex'), traces = [START, START.toString('hex'), START.toString('hex').toUpperCase(), START.subarray(0, 15).toString('base64'), 'PRIVATE KEY', '"seed"', 'secretKey'];

/** `job.kind` is 'buyer', 'restart' on the same files, or 'server' for a new purchase and one status call through the registered tools. */
export default async function run(world) {
  const { keystoreRealPath, kind } = world.job, s = kind === 'server' ? await openServer(world) : null, b = s ? s.b : openBuyer(world), codes = [];
  if (s) codes.push((await s.buy({ new_purchase: true })).answer.code, (await s.status(newest(world).id)).answer.outcome.code);
  else if (kind === 'buyer') codes.push((await settle(b.buyer.buy(b.request))).code, (await settle(b.buyer.resume({ purchaseId: newest(world).id }))).code);
  else codes.push((await b.buyer.buy(b.request)).outcome.code, (await b.buyer.status(newest(world).id)).outcome.code);
  const used = { ...counts }, files = ['.purchases.json', '.purchases.sqlite', '.purchases.sqlite-wal'].map(end => keystoreRealPath + end).filter(existsSync).map(path => readFileSync(path));
  const found = traces.filter(trace => files.some(file => file.includes(trace))).map(String);

  // The counters do count.
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  crypto.createPrivateKey(privateKey.export({ type: 'pkcs8', format: 'pem' }));
  crypto.sign(null, Buffer.from('x'), privateKey);
  const pair = await crypto.webcrypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  await crypto.webcrypto.subtle.sign('Ed25519', pair.privateKey, Buffer.from('x'));
  await crypto.webcrypto.subtle.importKey('pkcs8', privateKey.export({ type: 'pkcs8', format: 'der' }), 'Ed25519', false, ['sign']);
  assert.ok(privateKey.export({ type: 'pkcs8', format: 'der' }).includes(START));
  for (const name of ['generateKeyPairSync', 'createPrivateKey', 'generateKey', 'sign', 'importKey']) assert.ok(counts[name] > used[name], `${name} is not counted`);
  return { codes, used, files: files.length, found, effects: b.effects() };
}
