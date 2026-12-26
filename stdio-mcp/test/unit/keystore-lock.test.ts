/**
 * The keystore lock both servers share, on this server's side: every signature and send runs under it, every check runs
 * again once it is held, and only the file a call made is removed. The two-process tests are in buyer/test/buyer/keystore-lock.test.mjs.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs, { existsSync, fstatSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import https from 'node:https';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import net, { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { Demos } from '@kynesyslabs/demosdk/websdk';
import { Identities } from '@kynesyslabs/demosdk/abstraction';
import { DemosChain, type Wallet } from '../../src/chain.js';
import { keystoreLinked, writeBlocker } from '../../src/config.js';
import { encryptMnemonic, writeKeystore } from '../../src/keystore.js';
import { createLegacyWalletOpener } from '../../src/wallet-policy.js';
import { harness, keypair, readLedgerFile, ADDR_B, MNEMONIC, MockWallet, PASSPHRASE, type Harness } from '../helpers.js';

const DEM = 1_000_000_000n;
const HASH = 'ab'.repeat(32);
const SIGNING = ['preparePay', 'prepareAttest', 'proofPayload', 'signUtf8', 'broadcast'] as const;
const PAY = { to: ADDR_B, amount_dem: '1' };
const GIST = `https://gist.github.com/alice/${'a'.repeat(32)}`;
/** What the SDK asks GitHub for before it builds the attestation of `GIST`. */
const GITHUB_USER = '/users/alice';
const REF = { anchor: { kind: 'storage-program', locator: 'stor-' + HASH.slice(0, 40) }, contentHash: HASH };
const OFFER = {
  role: 'seller', listing_ref: { listingId: 'weather-api', version: 1, contentHash: HASH }, self_bundle_hash: HASH, self_vet_record_ref: REF,
  price: { amount: '1', currency: 'DEM' }, deliverable: { deliverableType: 'storage-program', hash: HASH }, deadline_unix_ms: Date.parse('2027-01-01T00:00:00Z'),
};
const LISTING = {
  listing_id: 'weather-api', listing_version: 1, display_name: 'Weather Co', pricing: { kind: 'fixed', price: { amount: '1', currency: 'DEM' } },
  offering: { title: 'Hourly weather', description: 'forecast', category: 'data.weather', tags: ['weather'], deliverable: { kind: 'attested-payload', payloadFormat: 'application/json' } },
};
/** What a person who finds the lock taken must read. */
const IN_USE = /in use, or a server stopped while using it.*Try again when that server has finished.*stop both servers, check on the chain whether the last payment went out, then remove/;

/** A server on a keystore file, with a record of each wallet call and the lock file as it was during that call. */
async function locked(t: TestContext, { keystorePath, wallet }: { keystorePath?: string; wallet?: MockWallet } = {}) {
  const h = await harness({}, { wallet, proofFetcher: { gist: async () => null, tweet: async () => null } });
  t.after(() => rmSync(h.config.stateDir, { recursive: true, force: true }));
  const key = keystorePath ?? join(h.config.stateDir, 'wallet.keystore.json');
  if (!existsSync(key)) writeFileSync(key, 'synthetic placeholder');
  h.config.keystorePath = key;
  const lock = `${realpathSync(key)}.purchase-lock`;
  const calls: Array<{ call: string; lock: string | null }> = [];
  for (const call of SIGNING) {
    const original = (h.wallet[call] as (...args: unknown[]) => Promise<unknown>).bind(h.wallet);
    Object.assign(h.wallet, {
      [call]: async (...args: unknown[]) => {
        calls.push({ call, lock: existsSync(lock) ? readFileSync(lock, 'utf8') : null });
        return original(...args);
      },
    });
  }
  let reserves = 0;
  const reserve = h.ledger.reserve.bind(h.ledger);
  h.ledger.reserve = (...args) => (reserves++, reserve(...args));
  return { ...h, key, lock, marker: `${key}.purchase-only`, calls, names: () => calls.map((c) => c.call), reserves: () => reserves };
}
type Locked = Awaited<ReturnType<typeof locked>>;

/** Prepare one write; the answer is the human's approval of it. */
async function approved(h: Harness, name = 'demos_tx_prepare', args: Record<string, unknown> = PAY) {
  const p = await h.call(name, args);
  assert.equal(p.isError, false, p.text);
  return { prepared_id: p.json.prepared_id as string, confirmation_code: h.channel.last().code };
}
const submit = async (h: Harness, name?: string, args?: Record<string, unknown>) => h.call('demos_tx_submit', await approved(h, name, args));

/** Replaces one `node:fs` function in every module until the test ends or `restore` is called. */
function replaceFs(t: TestContext, method: 'openSync' | 'closeSync' | 'unlinkSync' | 'fsyncSync' | 'lstatSync' | 'statSync' | 'readFileSync' | 'writeFileSync', replacement: (original: (...args: any[]) => any, ...args: any[]) => unknown) {
  const original = fs[method] as (...args: any[]) => any;
  const mock = t.mock.method(fs, method, (...args: any[]) => replacement(original, ...args));
  syncBuiltinESMExports();
  const restore = () => { mock.mock.restore(); syncBuiltinESMExports(); };
  t.after(restore);
  return restore;
}

async function counterpartyOffer(buyer: string) {
  const seller = await harness({}, { wallet: new MockWallet(keypair(31)) });
  const signed = await submit(seller, 'demos_dacs_create_offer_prepare', { ...OFFER, counterparty: { primary_claim: 'key:' + buyer.slice(2), bundle_hash: HASH, vet_record_ref: REF } });
  rmSync(seller.config.stateDir, { recursive: true, force: true });
  return signed.json.signed_offer;
}

const PATHS: Array<[string, (h: Locked, round: number) => Promise<{ isError: boolean; text: string }>, string[]]> = [
  ['a payment', (h) => submit(h), ['preparePay', 'broadcast']],
  ['the payment to itself', (h) => submit(h, 'demos_onboard_test_payment', {}), ['preparePay', 'broadcast']],
  ['an identity attestation', (h) => submit(h, 'demos_identity_attest_prepare', { kind: 'github', proof: GIST }), ['prepareAttest', 'broadcast']],
  ['an identity proof text', (h) => submit(h, 'demos_identity_proof_payload', { context: 'github', subject: 'alice' }), ['proofPayload']],
  ['the check of a published proof', (h) => h.call('demos_onboard_check_proof', { kind: 'github', username: 'alice', proof_url: GIST }), ['proofPayload']],
  ['an offer', (h) => submit(h, 'demos_dacs_create_offer_prepare', { ...OFFER, counterparty: { primary_claim: 'key:' + ADDR_B.slice(2), bundle_hash: HASH, vet_record_ref: REF } }), ['signUtf8']],
  ['a Listing', (h, round) => submit(h, 'demos_dacs_listing_prepare', { ...LISTING, listing_version: round }), ['signUtf8', 'signUtf8']],
  ['an accepted offer with its payment', async (h) => submit(h, 'demos_dacs_accept_prepare', { offer: await counterpartyOffer(h.wallet.address) }), ['preparePay', 'signUtf8', 'broadcast']],
  ['an accepted offer without a payment', async (h) => submit(h, 'demos_dacs_accept_prepare', { offer: await counterpartyOffer(h.wallet.address), pay: false }), ['signUtf8']],
];

for (const [what, run, expected] of PATHS) {
  test(`${what} is signed and sent only under one lock, which is given back`, async (t) => {
    const h = await locked(t);
    const r = await run(h, 1);
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(h.names(), expected);
    const [first] = h.calls;
    assert.ok(first!.lock, 'the lock is held at the first use of the key');
    for (const { call, lock } of h.calls) assert.equal(lock, first!.lock, `${call} ran under the same lock`);
    assert.equal(existsSync(h.lock), false);

    // The other server's lock: the same path uses no key and leaves that lock alone.
    h.calls.length = 0;
    const refused = await run(lockedAfterApproval(h), 2);
    assert.equal(refused.isError, true, refused.text);
    assert.match(refused.text, IN_USE);
    assert.deepEqual(h.names(), []);
  });
}

/** The same server, with the other server's lock appearing as soon as the approval was given. */
function lockedAfterApproval(h: Locked): Locked {
  return { ...h, call: async (name, args) => {
    if (name === 'demos_tx_submit' || name === 'demos_onboard_check_proof') writeFileSync(h.lock, '{"pid":1}');
    const r = await h.call(name, args);
    if (existsSync(h.lock)) assert.equal(readFileSync(h.lock, 'utf8'), '{"pid":1}', 'the other lock is untouched');
    return r;
  } };
}

const NONCE = 'getAddressNonce', MESSAGE = 'signMessage', PROOF = 'createWeb2ProofPayload', DOMAIN = 'createDomainProofPayload', CONFIRM = 'confirm', BROADCAST = 'broadcast';
/**
 * What comes right before each signature that the wallet key makes for a call: the read of the account number before a transaction, and
 * the SDK's own signing call before anything else. `confirm` and `broadcast` each sign their login to the node.
 */
const SIGNATURES: Record<string, string[]> = {
  'a payment': [NONCE, CONFIRM, BROADCAST],
  'the payment to itself': [NONCE, CONFIRM, BROADCAST],
  'an identity attestation': [NONCE, CONFIRM, BROADCAST],
  'an identity proof text': [PROOF],
  'an identity proof text for a domain': [DOMAIN],
  'the check of a published proof': [PROOF],
  'an offer': [MESSAGE],
  'a Listing': [MESSAGE, MESSAGE],
  'an accepted offer with its payment': [NONCE, CONFIRM, MESSAGE, BROADCAST],
  'an accepted offer without a payment': [MESSAGE],
};
const DOMAIN_PROOF: (typeof PATHS)[number] = ['an identity proof text for a domain', (h) => submit(h, 'demos_identity_proof_payload', { context: 'domain', subject: 'example.com' }), []];

/**
 * The server on its real wallet opener, chain client and SDK, with a keystore file and a loopback node. Before signature number
 * `loseBefore` (from 0) the lock file is replaced, or `lose` runs, as late as this test can: right before the SDK goes on to sign.
 * The node also answers the SDK's lookup of the GitHub user. A connection to any other address is refused, and the test fails.
 */
async function onRealWallet(t: TestContext, loseBefore?: number, lose = (key: string): void => { unlinkSync(`${key}.purchase-lock`); writeFileSync(`${key}.purchase-lock`, 'the other server'); }) {
  const steps: string[] = [], requests: string[] = [], sent = new Map<string, any>();
  let signatures = 0, lock = '', skew = 0, writesAtLoss: number[] | null = null;
  const writes = () => ['confirmTx', 'broadcastTx'].map((name) => requests.filter((one) => one === name).length);
  const step = (name: string): void => {
    if (steps.push(name) - 1 !== loseBefore) return;
    lose(lock.slice(0, -'.purchase-lock'.length));
    writesAtLoss = writes();
  };
  const reads: Record<string, (data: any) => unknown> = {
    getNetworkInfo: () => ({ forks: { osDenomination: { activated: true } } }),
    getNetworkParameters: () => ({ networkFee: 1, rpcFee: 1, additionalFee: 0 }),
    getLastBlockNumber: () => 100,
    getAddressNonce: () => { step(NONCE); return 3; },
    // The wallet looks for a payment that was not sent for a while. That time passes at once here.
    getTransactionStatus: ({ hash }) => { if (sent.has(hash)) return { state: 'included', blockNumber: 101 }; skew += 60_000; return { state: 'unknown' }; },
    getTxByHash: ({ hash }) => (sent.has(hash) ? { ...sent.get(hash), blockNumber: 101, status: 'confirmed' } : null),
    confirmTx: (transaction) => ({ data: { valid: true, message: 'ok', gas_operation: null, transaction } }),
    broadcastTx: (validity) => { const { transaction } = validity.response?.data ?? validity.data ?? validity; sent.set(transaction.hash, transaction); return 'accepted'; },
  };
  const node = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    if (request.method !== 'POST') return void response.end(request.url === GITHUB_USER ? JSON.stringify({ login: 'alice', id: 4711 }) : 'ok');
    const { method, params: [call] } = JSON.parse(body), name = method === 'nodeCall' ? call.message : call.extra;
    requests.push(name);
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ result: 200, response: reads[name]?.(call.data) ?? null, require_reply: false, extra: '' }));
  });
  node.listen(0, '127.0.0.1');
  await once(node, 'listening');
  t.after(() => { node.closeAllConnections(); node.close(); });
  const { port } = node.address() as AddressInfo, { request: httpsRequest } = https, { connect } = net.Socket.prototype, outside: string[] = [];
  t.mock.method(https, 'request', (options: any, answered: any) => (options.hostname === 'api.github.com' && options.path === GITHUB_USER
    ? httpRequest({ host: '127.0.0.1', port, path: GITHUB_USER }, answered) : httpsRequest(options, answered)));
  t.mock.method(net.Socket.prototype, 'connect', function (this: net.Socket, ...args: any[]) {
    const [first, host] = args.flat(), to = typeof first === 'object' ? first : { port: first, host };
    if (to.host === '127.0.0.1' && Number(to.port) === port) return (connect as any).apply(this, args);
    outside.push(`${to.host ?? 'localhost'}:${to.port ?? to.path}`);
    const refusal = new Error(`this test connects only to its own node, not to ${outside.at(-1)}`);
    process.nextTick(() => this.destroy(refusal));
    return this;
  });
  t.after(() => assert.deepEqual(outside, [], 'this test connects only to its own node'));

  const now = Date.now;
  t.mock.method(Date, 'now', () => now() + skew);
  for (const method of ['log', 'warn'] as const) t.mock.method(console, method, () => {});
  const key = Object.getPrototypeOf((new Demos() as any).crypto), sign = key.sign;
  t.mock.method(key, 'sign', function (this: unknown, ...args: unknown[]) { signatures++; return sign.apply(this, args); });
  for (const [owner, names] of [[Demos.prototype, [CONFIRM, BROADCAST, MESSAGE]], [Identities.prototype, [PROOF, DOMAIN]]] as Array<[any, string[]]>) for (const name of names) {
    const original = owner[name];
    t.mock.method(owner, name, function (this: unknown, ...args: unknown[]) { step(name); return original.apply(this, args); });
  }

  let open!: () => Promise<Wallet>;
  const h = await harness({}, { openWallet: () => open(), proofFetcher: { gist: async () => null, tweet: async () => null } });
  t.after(() => rmSync(h.config.stateDir, { recursive: true, force: true }));
  const keystorePath = join(h.config.stateDir, 'wallet.keystore.json');
  writeKeystore(keystorePath, encryptMnemonic(MNEMONIC, PASSPHRASE, { N: 2 ** 14 }));
  Object.assign(h.config, { keystorePath, keystorePassphrase: PASSPHRASE, mnemonicFile: undefined });
  lock = `${realpathSync(keystorePath)}.purchase-lock`;
  open = createLegacyWalletOpener(h.config, h.guard, new DemosChain(`http://127.0.0.1:${port}`, h.guard));
  const { address } = await open();
  return { h: { ...h, wallet: { address } } as unknown as Locked, lock, steps, signatures: () => signatures, writes, writesAtLoss: () => writesAtLoss };
}

for (const [what, run] of [...PATHS, DOMAIN_PROOF]) {
  const steps = SIGNATURES[what]!;
  test(`${what} makes ${steps.length} signature${steps.length === 1 ? '' : 's'} with the real wallet, each right after a known step`, async (t) => {
    const w = await onRealWallet(t);
    const r = await run(w.h, 1);
    assert.equal(r.isError, false, r.text);
    assert.deepEqual([w.steps, w.signatures()], [steps, steps.length]);
    assert.equal(existsSync(w.lock), false);
  });
  for (const [count, step] of steps.entries()) test(`${what} makes no signature after a lock that is replaced at its step ${count + 1}, ${step}`, async (t) => {
    const w = await onRealWallet(t, count);
    const r = await run(w.h, 1);
    assert.deepEqual(w.steps.slice(0, count + 1), steps.slice(0, count + 1), 'control: the lock was replaced at this step');
    assert.equal(w.signatures(), count, r.text);
    assert.deepEqual(w.writes(), w.writesAtLoss(), 'the node gets nothing more');
    // Until a transaction is signed the call is refused. After that its outcome is not known, and what it can cost stays charged.
    const isSigned = steps[0] === NONCE && count > 0;
    assert.equal(r.isError ? 'refused' : (r as any).json.status, !isSigned ? 'refused' : step === BROADCAST ? 'pending' : 'unknown', r.text);
    assert.equal(w.h.ledger.spentToday() > 0n, isSigned, String(w.h.ledger.spentToday()));
    assert.ok(r.text.includes(w.lock), r.text);
    assert.equal(readFileSync(w.lock, 'utf8'), 'the other server');
    if (w.writes()[0] === 0) assert.doesNotMatch(r.text, /sent to the RPC/, 'the node got nothing');
    if (step === CONFIRM) assert.match(r.text, /handed over for sending, so it may have reached the RPC/);
  });
}

test('the list of calls that use the wallet key is closed, and each one runs under the lock', () => {
  const src = join(import.meta.dirname, '../../src');
  const files = (readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts')).sort();
  const parsed = new Map(files.map((f) => [f, ts.createSourceFile(f, readFileSync(join(src, f), 'utf8'), ts.ScriptTarget.Latest, true)]));
  const visit = (node: ts.Node, see: (n: ts.Node) => void): void => { see(node); ts.forEachChild(node, (child) => visit(child, see)); };
  // Every method of the wallet, so that a new one is looked for as well, and everything that loads or uses the key itself.
  const names = new Set(['loadMnemonic', 'decryptKeystore', 'openWallet', 'connectWallet', 'signMessage']);
  visit(parsed.get('chain.ts')!, (n) => { if (ts.isInterfaceDeclaration(n) && n.name.text === 'Wallet') for (const m of n.members) if (ts.isMethodSignature(m)) names.add(m.name.getText()); });
  for (const name of SIGNING) assert.ok(names.has(name), name);
  /** The tool or function a node is in, and the call that runs it under the lock. `stage` hands its function to the submit tool. */
  const place = (node: ts.Node): string => {
    let where = '', under = '';
    for (let n = node; n.parent; n = n.parent) {
      const p = n.parent;
      if (ts.isCallExpression(p) && p.expression !== n) {
        const callee = p.expression.getText();
        if (!under && ['withKeystoreLock', 'stage'].includes(callee)) under = callee;
        if (!where && callee === 'server.registerTool') where = (p.arguments[0] as ts.StringLiteral).text;
      }
      if (!where && (ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p)) && p.name && p.name.getText() !== 'createServer') where = p.name.getText();
      if (!where && ts.isVariableDeclaration(p) && p.parent.parent.parent.parent && /^(getWallet|signAndCheckPay)$/.test(p.name.getText())) where = p.name.getText();
    }
    return `${where || 'module'}${under ? ` [${under}]` : ''}`;
  };
  const found: string[] = [], executes: string[] = [];
  for (const [file, source] of parsed) visit(source, (n) => {
    const name = ts.isPropertyAccessExpression(n) ? n.name.text : ts.isCallExpression(n) && ts.isIdentifier(n.expression) ? n.expression.text : '';
    if (names.has(name)) found.push(`${file}: ${name} in ${place(n)}`);
    if (name === 'execute' && file === 'server.ts') executes.push(place(n));
    if (name === 'signAndCheckPay') executes.push(place(n));
  });
  assert.deepEqual(found, [
    // The wallet itself. It signs nothing by itself; its callers are below.
    'chain.ts: connectWallet in openWallet',
    'chain.ts: signMessage in signUtf8',
    'chain.ts: broadcast in broadcast',
    // The signer the Listing tool hands over, see below.
    'dacs/listing.ts: signUtf8 in sealListing',
    'dacs/listing.ts: signUtf8 in sealListing',
    // A new wallet's own phrase, before it is a keystore.
    'index.ts: connectWallet in keystoreCreate',
    'index.ts: connectWallet in serve',
    // These read the key and sign nothing: the loader, and the passphrase checks of the wallet page.
    'keystore.ts: decryptKeystore in loadMnemonic',
    'onboard.ts: decryptKeystore in registerOnboardTools',
    'onboard.ts: decryptKeystore in demos_onboard_create_wallet',
    'onboard.ts: decryptKeystore in demos_onboard_create_wallet',
    'onboard.ts: proofPayload in demos_onboard_check_proof [withKeystoreLock]',
    'server.ts: openWallet in getWallet',
    // Called only by the two staged payments, see below.
    'server.ts: preparePay in signAndCheckPay',
    'server.ts: broadcast in preparePayment [stage]',
    // The wrapper that every tool gets stages this whole tool, so that only the submit tool runs it, under the lock. No call here shows that:
    // 'an identity proof text' in PATHS does, with its own lock and with the lock of the other server.
    'server.ts: proofPayload in demos_identity_proof_payload',
    'server.ts: prepareAttest in demos_identity_attest_prepare [stage]',
    'server.ts: broadcast in demos_identity_attest_prepare [stage]',
    'server.ts: signUtf8 in demos_dacs_create_offer_prepare [stage]',
    'server.ts: signUtf8 in demos_dacs_listing_prepare [stage]',
    'server.ts: signUtf8 in demos_dacs_accept_prepare [stage]',
    'server.ts: broadcast in demos_dacs_accept_prepare [stage]',
    'wallet-policy.ts: openWallet in createLegacyWalletOpener',
    'wallet-policy.ts: loadMnemonic in createLegacyWalletOpener',
  ]);
  assert.deepEqual(executes, ['preparePayment [stage]', 'demos_dacs_accept_prepare [stage]', 'demos_tx_submit [withKeystoreLock]'], 'a staged write runs only from the submit tool, under the lock');
});

const OUTCOMES: Array<[string, (h: Locked) => void, string | RegExp, string[], bigint]> = [
  ['a completed payment', () => {}, 'included', ['preparePay', 'broadcast'], 3n],
  ['a payment the node refuses', (h) => { h.wallet.nextValid = false; }, 'unknown', ['preparePay'], 3n],
  ['an error before the signature', (h) => { h.wallet.leak = 'throw'; }, /^Error: /, ['preparePay'], 0n],
  ['an error during the broadcast', (h) => broadcasts(h, async () => { throw new Error('connection lost'); }), 'unknown', ['preparePay', 'broadcast'], 3n],
  ['a broadcast whose result does not come in time', (h) => broadcasts(h, async (p) => ({ txHash: p.hash, state: 'pending' })), 'pending', ['preparePay', 'broadcast'], 3n],
];
/** Replaces the broadcast of one payment and still records it. */
function broadcasts(h: Locked, send: MockWallet['broadcast']) {
  const recorded = h.wallet.broadcast;
  h.wallet.broadcast = async (p) => { h.wallet.broadcast = recorded; h.calls.push({ call: 'broadcast', lock: existsSync(h.lock) ? readFileSync(h.lock, 'utf8') : null }); return send(p); };
}

for (const [what, arrange, outcome, expected, chargedDem] of OUTCOMES) {
  test(`${what} holds the lock until its result is known and then gives it back`, async (t) => {
    const h = await locked(t);
    arrange(h);
    const r = await submit(h);
    if (typeof outcome === 'string') assert.equal(r.json?.status, outcome, r.text);
    else assert.match(r.text, outcome);
    assert.deepEqual(h.names(), expected);
    for (const { call, lock } of h.calls) assert.ok(lock && lock === h.calls[0]!.lock, `${call} ran under the lock`);
    assert.equal(existsSync(h.lock), false, 'the lock is given back');
    assert.equal(h.ledger.spentToday(), chargedDem * DEM);
    // The next write is free to run.
    h.wallet.nextValid = true;
    h.wallet.leak = null;
    assert.equal((await submit(h)).json?.status, 'included');
  });
}

const NIGHT = Date.parse('2026-10-05T23:59:58Z');
const CHANGES: Array<[string, (h: Locked, id: string) => void, RegExp]> = [
  ['the purchase marker', (h) => writeFileSync(h.marker, ''), /purchase-only wallet: legacy signing is disabled/],
  ['the stop file', (h) => writeFileSync(join(h.config.stateDir, 'STOP'), ''), /stop|kill switch/],
  ['the end of the approval', (h) => h.setNow(NIGHT + h.config.confirmTtlMs), /expired/],
  ['the withdrawal of the approval', (h, id) => { h.gate.cancel(id); }, /denied or already-used/],
  ['a lower limit', (h) => h.ledger.setUserLimit(2n * DEM), /cap|limit/],
];
for (const [what, change, refusal] of CHANGES) {
  test(`${what} that comes between the approval and the lock stops the payment`, async (t) => {
    const h = await locked(t);
    h.setNow(NIGHT);
    const approval = await approved(h);
    let changed = 0;
    replaceFs(t, 'openSync', (open, path, ...rest) => {
      if (path === h.lock && changed++ === 0) change(h, approval.prepared_id);
      return open(path, ...rest);
    });
    const r = await h.call('demos_tx_submit', approval);
    assert.equal(changed, 1, 'control: the change came as the lock was taken');
    assert.equal(r.isError, true, r.text);
    assert.match(r.text, refusal);
    assert.deepEqual([h.names(), h.ledger.spentToday()], [[], 0n], 'nothing is signed or charged');
    // Every check comes before the debit, so a refusal never had to take one back. The limit is checked by the debit itself.
    assert.equal(h.reserves(), what === 'a lower limit' ? 1 : 0);
    assert.equal(existsSync(h.lock), false);
  });
}

test('a payment whose day ends between the approval and the lock is charged to the new day', async (t) => {
  const h = await locked(t);
  h.setNow(NIGHT);
  const approval = await approved(h);
  replaceFs(t, 'openSync', (open, path, ...rest) => { if (path === h.lock) h.setNow(NIGHT + 3_000); return open(path, ...rest); });
  assert.equal((await h.call('demos_tx_submit', approval)).json?.status, 'included');
  assert.deepEqual(readLedgerFile(h.config.stateDir).days, { '2026-10-06': String(3n * DEM) });
});

test("giving the lock back never removes another server's lock, and says so beside the payment's result", async (t) => {
  const h = await locked(t);
  // Someone removed the lock while the broadcast ran, and another server took it.
  broadcasts(h, async (p) => { writeFileSync(h.lock, 'the other server'); return { txHash: p.hash, state: 'included', blockNumber: 1001 }; });
  const r = await submit(h);
  assert.equal(r.json?.status, 'included', r.text);
  assert.ok(r.json.receipt.chain.tx_hash, 'the receipt is not lost');
  assert.ok(r.json.lock_warning.includes(h.lock));
  assert.equal(readFileSync(h.lock, 'utf8'), 'the other server');
});

for (const [what, arrange, shown] of [
  ['a completed payment', () => {}, (r: any) => { assert.equal(r.json?.status, 'included', r.text); return r.json.lock_warning; }],
  ['a failed payment', (h: Locked) => { h.wallet.preparePay = async () => { throw new Error('no connection'); }; }, (r: any) => { assert.equal(r.isError, true); assert.match(r.text, /no connection/); return r.text; }],
] as const) {
  test(`a lock that cannot be given back is reported with ${what}`, async (t) => {
    const h = await locked(t);
    arrange(h);
    const approval = await approved(h);
    const restore = replaceFs(t, 'unlinkSync', (unlink, path) => {
      if (path === h.lock) throw Object.assign(new Error('synthetic refusal'), { code: 'EACCES' });
      return unlink(path);
    });
    const r = await h.call('demos_tx_submit', approval);
    const text = shown(r);
    assert.ok(text.includes(h.lock) && /could not be given back \(EACCES\)/.test(text), text);
    assert.equal(existsSync(h.lock), true);
    // It is now nobody's: the next write refuses until a person removes it.
    restore();
    assert.match((await h.call('demos_tx_prepare', PAY)).text, IN_USE);
    unlinkSync(h.lock);
    await approved(h);
  });
}

test('a payment whose lock is removed or replaced after the signature is not broadcast', async (t) => {
  for (const other of [null, 'the other server']) {
    const h = await locked(t);
    const sign = h.wallet.preparePay;
    h.wallet.preparePay = async (...args) => {
      const p = await sign(...args);
      unlinkSync(h.lock);
      if (other) writeFileSync(h.lock, other);
      return p;
    };
    const r = await submit(h);
    assert.equal(r.json?.status, 'unknown', r.text);
    assert.deepEqual(h.names(), ['preparePay']);
    assert.ok(r.json.lock_warning.includes(h.lock));
    assert.equal(h.ledger.spentToday(), 3n * DEM, 'the signed bytes reached the node, so the amount stays charged');
    assert.equal(existsSync(h.lock) && readFileSync(h.lock, 'utf8'), other ?? false);
  }
});

for (const failing of ['the file', 'its folder']) {
  test(`a lock whose save fails at ${failing} signs nothing and is taken away again`, async (t) => {
    const h = await locked(t);
    const approval = await approved(h);
    const opened = new Map<number, string>();
    const restoreOpen = replaceFs(t, 'openSync', (open, path, ...rest) => { const fd = open(path, ...rest); opened.set(fd, String(path)); return fd; });
    let failed = 0;
    const restoreSync = replaceFs(t, 'fsyncSync', (sync, fd) => {
      const path = opened.get(fd);
      if (existsSync(h.lock) && failed === 0 && path === (failing === 'the file' ? h.lock : h.config.stateDir)) { failed++; throw Object.assign(new Error('synthetic refusal'), { code: 'ENOSPC' }); }
      return sync(fd);
    });
    const r = await h.call('demos_tx_submit', approval);
    restoreSync();
    restoreOpen();
    assert.equal(failed, 1, 'control: the save failed once');
    assert.equal(r.isError, true, r.text);
    assert.match(r.text, /could not save the wallet lock .*ENOSPC/);
    assert.deepEqual([h.names(), h.reserves()], [[], 0]);
    assert.equal(existsSync(h.lock), false);
    assert.equal((await h.call('demos_tx_submit', approval)).json?.status, 'included', 'the approval was not used up');
  });
}

test('two payments at once: the second server refuses without waiting, and its approval still works afterwards', async (t) => {
  const first = await locked(t);
  const second = await locked(t, { keystorePath: first.key, wallet: new MockWallet() });
  const waiting = await approved(second), approval = await approved(first);
  let finish = () => {};
  const started = new Promise<void>((resolve) => {
    broadcasts(first, async (p) => { resolve(); await new Promise<void>((r) => { finish = r; }); return { txHash: p.hash, state: 'included', blockNumber: 1001 }; });
  });
  const paying = first.call('demos_tx_submit', approval);
  await started;
  const held = readFileSync(first.lock, 'utf8');
  const refused = await second.call('demos_tx_submit', waiting);
  assert.match(refused.text, IN_USE);
  assert.deepEqual([second.names(), second.reserves()], [[], 0]);
  // The paying server itself asks for no second approval meanwhile, and says why.
  assert.match((await first.call('demos_tx_prepare', PAY)).text, IN_USE);
  const status = await first.call('demos_onboard_status');
  assert.equal(status.json.next.step, 'wallet in use');
  assert.match(status.json.next.say, IN_USE);
  assert.equal(readFileSync(first.lock, 'utf8'), held);
  finish();
  assert.equal((await paying).json?.status, 'included');
  assert.equal((await second.call('demos_tx_submit', waiting)).json?.status, 'included');
});

test('a keystore reached through a linked folder is one keystore with one lock', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'keystore-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'real'));
  symlinkSync(join(dir, 'real'), join(dir, 'linked'));
  // The lock then has two names. A payment must know its own lock under both.
  const h = await locked(t, { keystorePath: join(dir, 'linked', 'wallet') });
  assert.equal(h.lock, join(realpathSync(dir), 'real', 'wallet.purchase-lock'));
  let mode = 0;
  const approval = await approved(h);
  broadcasts(h, async (p) => { mode = statSync(h.lock).mode & 0o777; return { txHash: p.hash, state: 'included', blockNumber: 1001 }; });
  assert.equal((await h.call('demos_tx_submit', approval)).json?.status, 'included');
  assert.equal(mode, 0o600);
  const waiting = await approved(h);
  writeFileSync(h.lock, 'the other server');
  assert.match((await h.call('demos_tx_submit', waiting)).text, IN_USE);
});

for (const [tool, args, done] of [['demos_tx_prepare', PAY, 'included'], ['demos_identity_proof_payload', { context: 'github', subject: 'alice' }, 'signed']] as const) test(`a keystore with a second hard link, or with a count that cannot be read, takes no lock and signs nothing for ${tool}`, async (t) => {
  const h = await locked(t), real = realpathSync(h.key), second = join(h.config.stateDir, 'second.json');
  const approval = await approved(h, tool, args);
  const refused = async (what: string) => {
    const r = await h.call('demos_tx_submit', approval);
    assert.equal(r.isError, true, `${what}: ${r.text}`);
    assert.ok(r.text.includes(keystoreLinked(real)), `${what}: ${r.text}`);
    assert.deepEqual([h.names(), h.reserves(), existsSync(h.lock)], [[], 0, false], what);
  };
  linkSync(h.key, second);
  await refused('two names');
  unlinkSync(second);
  for (const [what, count] of [['a failed read', () => { throw Object.assign(new Error('synthetic refusal'), { code: 'EIO' }); }], ['no count', () => ({})], ['zero', () => ({ nlink: 0 })]] as const) {
    const restore = replaceFs(t, 'statSync', (stat, path, ...rest) => (path === real ? count() : stat(path, ...rest)));
    await refused(what);
    restore();
  }
  assert.equal((await h.call('demos_tx_submit', approval)).json?.status, done, 'with one name the same approval still works');
});

test('the text about a second name says where it can come from, also when the path of the keystore contains the passphrase', async (t) => {
  const h = await lockedUnderPassphrase(t), approval = await approved(h);
  linkSync(h.key, `${h.key}.4711.0a1b2c.tmp`);
  const r = await h.call('demos_tx_submit', approval);
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /^Error: the keystore <keystore> has more than one name \(hard link\), or their number cannot be read\. /);
  assert.match(r.text, /A set-up that was stopped can leave one in the same folder that ends in \.tmp: remove that one\./);
  assert.equal(h.guard.leaks(r.text), false, r.text);
});

for (const [step, count] of [[NONCE, 0], [CONFIRM, 1], [BROADCAST, 2]] as const) {
  test(`a payment makes no signature once the keystore has got a second name at its step ${count + 1}, ${step}`, async (t) => {
    const second = join(mkdtempSync(join(tmpdir(), 'keystore-lock-')), 'second');
    t.after(() => rmSync(dirname(second), { recursive: true, force: true }));
    const w = await onRealWallet(t, count, (key) => linkSync(key, second));
    const r = await submit(w.h);
    assert.deepEqual([w.steps.slice(0, count + 1), w.signatures()], [SIGNATURES['a payment']!.slice(0, count + 1), count], r.text);
    assert.deepEqual(w.writes(), w.writesAtLoss(), 'the node gets nothing more');
    assert.match(r.text, /has more than one name \(hard link\)/);
    assert.equal(existsSync(w.lock), false, 'the call gives its own lock back');
  });
}

/** What a server that was started while the lock was taken must say for as long as it runs. */
const RESTART = /was in use, or a server stopped while using it \(.*\), when this server started\. This server has no write tools until it is restarted: restart it and try again when that server has finished\./;

test('a server started while the lock is taken says that it must be restarted, also once the lock is gone', async (t) => {
  let lock = '';
  const h = await harness({ DEMOS_MNEMONIC_FILE: '' }, { beforeServer: (dir) => {
    writeFileSync(join(dir, 'wallet.keystore.json'), '{}');
    lock = `${realpathSync(join(dir, 'wallet.keystore.json'))}.purchase-lock`;
    writeFileSync(lock, 'the other server');
  } });
  t.after(() => rmSync(h.config.stateDir, { recursive: true, force: true }));
  for (const taken of [true, false]) {
    if (!taken) unlinkSync(lock);
    const { next } = (await h.call('demos_onboard_status')).json;
    assert.equal(next.step, 'wallet in use');
    for (const text of [(await h.call('demos_network_info')).json.safety.writes, next.say]) assert.ok(text.includes(lock) && RESTART.test(text), text);
    assert.equal((await h.client.listTools()).tools.some((tool) => tool.name === 'demos_tx_submit'), false, 'nothing unlocks it later');
  }
  assert.equal(writeBlocker(h.config), null, 'control: only the lock kept the write tools off');
});

test('the start-up line of a server started while the lock is taken says that it must be restarted', { timeout: 120_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'keystore-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'wallet.keystore.json'), '{}');
  writeFileSync(join(dir, 'wallet.keystore.json.purchase-lock'), 'the other server');
  const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
  const server = spawn(process.execPath, ['--import', loader, join(import.meta.dirname, '../../src/index.ts')], {
    env: { PATH: process.env.PATH, HOME: dir, TMPDIR: tmpdir(), DEMOS_STATE_DIR: dir, DEMOS_CONFIRM_CHANNELS: 'stderr', DEMOS_MCP_ENABLE_WRITES: '1' },
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  const ended = once(server, 'exit');
  t.after(() => { server.kill('SIGKILL'); return ended; });
  let said = '';
  for await (const text of server.stderr.setEncoding('utf8')) if ((said += text).includes('writes=') && said.endsWith('\n')) break;
  assert.match(said, /writes=off \(this wallet was in use/);
  assert.match(said, RESTART);
});

test('a folder that takes no lock file is named as the reason, and nothing is signed', async (t) => {
  for (const code of ['EROFS', 'EACCES', 'EPERM', 'ENOSPC']) {
    const h = await locked(t);
    const approval = await approved(h);
    const restore = replaceFs(t, 'openSync', (open, path, ...rest) => {
      if (path === h.lock) throw Object.assign(new Error('synthetic refusal'), { code });
      return open(path, ...rest);
    });
    const r = await h.call('demos_tx_submit', approval);
    restore();
    assert.equal(r.isError, true, r.text);
    if (code === 'ENOSPC') assert.doesNotMatch(r.text, /writable/, 'control: another fault is not blamed on the folder');
    else assert.equal(r.text, `Error: the folder of the keystore must be writable for the wallet lock ${h.lock} (${code}); nothing was signed`);
    assert.deepEqual([h.names(), h.reserves(), existsSync(h.lock)], [[], 0, false]);
    assert.equal((await h.call('demos_tx_submit', approval)).json?.status, 'included', 'the approval was not used up');
  }
});

test('a lock that is gone when it is given back is reported as removed, with no file to remove', async (t) => {
  for (const moment of ['during the broadcast', 'as it is given back']) {
    const h = await locked(t);
    const approval = await approved(h);
    let restore = () => {};
    if (moment === 'during the broadcast') broadcasts(h, async (p) => { unlinkSync(h.lock); return { txHash: p.hash, state: 'included', blockNumber: 1001 }; });
    else restore = replaceFs(t, 'unlinkSync', (unlink, path) => { if (path === h.lock) unlink(path); return unlink(path); });
    const r = await h.call('demos_tx_submit', approval);
    restore();
    assert.equal(r.json?.status, 'included', r.text);
    assert.equal(r.json.lock_warning, `The wallet lock ${h.lock} was removed while this call ran, so another server may have used this wallet. ` +
      'Before anything else, check on the chain whether the last payment went out.');
  }
});

/** A server whose keystore is in a folder named like its passphrase, which the secret check lets through in no answer. */
async function lockedUnderPassphrase(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'keystore-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, PASSPHRASE));
  return locked(t, { keystorePath: join(dir, PASSPHRASE, 'wallet') });
}

for (const [what, fails] of [['the result of a completed payment', false], ['the reason of a failed payment', true]] as const) {
  test(`a lock warning that the secret check refuses never hides ${what}`, async (t) => {
    for (const secret of ['in the path', 'in the warning itself']) {
      const h = secret === 'in the path' ? await lockedUnderPassphrase(t) : await locked(t);
      if (secret === 'in the warning itself') h.guard.register('could not be given back');
      if (fails) h.wallet.preparePay = async () => { throw new Error('no connection'); };
      const approval = await approved(h);
      const restore = replaceFs(t, 'unlinkSync', (unlink, path) => {
        if (path === h.lock) throw Object.assign(new Error('synthetic refusal'), { code: 'EACCES' });
        return unlink(path);
      });
      const r = await h.call('demos_tx_submit', approval);
      restore();
      assert.equal(existsSync(h.lock), true, 'control: the lock was not given back');
      if (fails) assert.match(r.text, /^Error: no connection/);
      else assert.ok(r.json?.status === 'included' && r.json.receipt.chain.tx_hash, r.text);
      if (secret === 'in the path') assert.match(r.text, /The wallet lock <keystore>\.purchase-lock could not be given back \(EACCES\)\. While that file exists/);
      else assert.doesNotMatch(r.text, /wallet lock/, 'a warning refused even without its path is left out');
      assert.equal(h.guard.leaks(r.text), false, r.text);
    }
  });
}

test('a lock warning still arrives in full after a long reason, and beside a reason that is withheld', async (t) => {
  for (const reason of ['x'.repeat(900), `wrong passphrase ${PASSPHRASE}`]) {
    const h = await locked(t);
    h.wallet.preparePay = async () => { unlinkSync(h.lock); throw new Error(reason); };
    const r = await submit(h);
    assert.equal(r.isError, true, r.text);
    assert.ok(r.text.startsWith(reason.startsWith('x') ? `Error: ${'x'.repeat(800)}. The wallet lock` : 'Error: error details withheld: they contained secret material. The wallet lock'), r.text);
    assert.match(r.text, /check on the chain whether the last payment went out\.$/);
    assert.equal(h.guard.leaks(r.text), false, r.text);
  }
});

test('a payment stopped by a lock that went away says so, also when the path of the lock contains the passphrase', async (t) => {
  const inUse = /this wallet is in use, or a server stopped while using it \(<keystore>\.purchase-lock\)/;
  for (const signed of [false, true]) {
    const h = await lockedUnderPassphrase(t);
    const reserve = h.ledger.reserve, sign = h.wallet.preparePay;
    if (signed) h.wallet.preparePay = async (...args) => { const p = await sign(...args); unlinkSync(h.lock); return p; };
    else h.ledger.reserve = (...args) => { unlinkSync(h.lock); return reserve(...args); };
    const r = await submit(h);
    assert.deepEqual(h.names(), signed ? ['preparePay'] : []);
    if (signed) {
      assert.equal(r.json?.status, 'unknown', r.text);
      assert.match(r.json.receipt.chain.tx_hash, /^[0-9a-f]{64}$/, 'the receipt of the signed payment is not lost');
      assert.match(r.json.receipt.chain.detail, inUse);
    } else assert.ok(r.isError && inUse.test(r.text), r.text);
    assert.match(r.text, /The wallet lock <keystore>\.purchase-lock was removed while this call ran/);
    assert.equal(h.guard.leaks(r.text), false, r.text);
  }
});

test('a payment refused by a locked ledger says so, also when the path of the state directory contains the passphrase', async (t) => {
  const h = await locked(t);
  const approval = await approved(h);
  writeFileSync(join(h.config.stateDir, 'spend-ledger.json.lock'), 'held');
  const reserve = h.ledger.reserve;
  h.ledger.reserve = (...args) => {
    unlinkSync(h.lock);
    // The ledger waits five seconds for its lock. They pass at once here.
    let ms = 0;
    const clock = t.mock.method(Date, 'now', () => (ms += 1_000));
    try { return reserve(...args); } finally { clock.mock.restore(); }
  };
  h.guard.register(basename(h.config.stateDir));
  const r = await h.call('demos_tx_submit', approval);
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /^Error: spend ledger is locked .*<state directory>\/spend-ledger\.json\.lock.*The wallet lock <keystore>\.purchase-lock was removed while this call ran/);
  assert.equal(h.guard.leaks(r.text), false, r.text);
});

const CHECK_PROOF ={ kind: 'github', username: 'alice', proof_url: GIST };

test('the check of a published proof looks for the purchase marker again once it holds the lock', async (t) => {
  const h = await locked(t);
  let made = 0;
  const restore = replaceFs(t, 'openSync', (open, path, ...rest) => {
    if (path === h.lock && made++ === 0) writeFileSync(h.marker, '');
    return open(path, ...rest);
  });
  const r = await h.call('demos_onboard_check_proof', CHECK_PROOF);
  restore();
  assert.equal(made, 1, 'control: the marker came as the lock was taken');
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /purchase-only wallet: legacy signing is disabled/);
  assert.deepEqual([h.names(), existsSync(h.lock)], [[], false], 'no proof text is signed');
});

test('a lock that cannot be given back is reported with the check of a published proof', async (t) => {
  const h = await locked(t);
  const restore = replaceFs(t, 'unlinkSync', (unlink, path) => {
    if (path === h.lock) throw Object.assign(new Error('synthetic refusal'), { code: 'EACCES' });
    return unlink(path);
  });
  const r = await h.call('demos_onboard_check_proof', CHECK_PROOF);
  restore();
  assert.deepEqual([r.json?.verified, h.names()], [false, ['proofPayload']], r.text);
  assert.ok(r.json.lock_warning?.includes(`${h.lock} could not be given back (EACCES)`), r.text);
});

test("a failed save leaves another server's lock alone when that took the place of its own", async (t) => {
  const h = await locked(t);
  const approval = await approved(h);
  let failed = 0;
  const restore = replaceFs(t, 'fsyncSync', (sync, fd) => {
    if (failed > 0 || !existsSync(h.lock) || fstatSync(fd).ino !== statSync(h.lock).ino) return sync(fd);
    failed++;
    // Its own file is still open here, so the new file cannot have the same inode.
    unlinkSync(h.lock);
    writeFileSync(h.lock, 'the other server');
    throw Object.assign(new Error('synthetic refusal'), { code: 'ENOSPC' });
  });
  const r = await h.call('demos_tx_submit', approval);
  restore();
  assert.equal(failed, 1, 'control: the save failed once');
  assert.match(r.text, /could not save the wallet lock .*ENOSPC.*nothing was signed/);
  assert.deepEqual([h.names(), h.reserves()], [[], 0]);
  assert.equal(existsSync(h.lock) && readFileSync(h.lock, 'utf8'), 'the other server');
});

for (const failing of ['the file', 'its folder']) {
  test(`a save that fails at ${failing} leaves another server's lock alone, also when that has the file number of its own closed file`, async (t) => {
    for (const readable of [true, false]) {
      const h = await locked(t);
      const approval = await approved(h);
      let own: { fd: number; ino: number } | undefined, taken = false, failed = 0;
      const restores = [
        replaceFs(t, 'openSync', (open, path, ...rest) => {
          const fd = open(path, ...rest);
          if (path === h.lock) own ??= { fd, ino: fstatSync(fd).ino };
          return fd;
        }),
        replaceFs(t, 'fsyncSync', (sync, fd) => {
          if (!own || failed > 0 || (failing === 'the file' ? fd !== own.fd : !taken)) return sync(fd);
          failed++;
          throw Object.assign(new Error('synthetic refusal'), { code: 'ENOSPC' });
        }),
        // The other server makes its lock right after the file was closed.
        replaceFs(t, 'closeSync', (close, fd) => {
          close(fd);
          if (taken || fd !== own?.fd) return;
          taken = true;
          rmSync(h.lock, { force: true });
          writeFileSync(h.lock, 'the other server');
        }),
        // ext4 gives the free number to that lock by itself. On a file system that does not, it is set here.
        replaceFs(t, 'lstatSync', (stat, path, ...rest) => {
          const found = stat(path, ...rest);
          return taken && path === h.lock && found ? Object.assign(found, { ino: own!.ino }) : found;
        }),
        replaceFs(t, 'readFileSync', (read, path, ...rest) => {
          if (!readable && taken && path === h.lock) throw Object.assign(new Error('synthetic refusal'), { code: 'EACCES' });
          return read(path, ...rest);
        }),
      ];
      const r = await h.call('demos_tx_submit', approval);
      for (const restore of restores.reverse()) restore();
      assert.deepEqual([failed, taken], [1, true], 'control: the save failed once, and the other server made its lock');
      assert.match(r.text, /could not save the wallet lock .*ENOSPC.*nothing was signed/);
      assert.deepEqual([h.names(), h.reserves()], [[], 0]);
      assert.equal(existsSync(h.lock) && readFileSync(h.lock, 'utf8'), 'the other server', readable ? 'readable' : 'not readable');
    }
  });
}

test('a lock that was written only in part is taken away again', async (t) => {
  const h = await locked(t);
  const approval = await approved(h);
  let part = '';
  const restore = replaceFs(t, 'writeFileSync', (write, file, data, ...rest) => {
    if (part || typeof file !== 'number' || !existsSync(h.lock)) return write(file, data, ...rest);
    write(file, String(data).slice(0, 10));
    part = readFileSync(h.lock, 'utf8');
    throw Object.assign(new Error('synthetic refusal'), { code: 'ENOSPC' });
  });
  const r = await h.call('demos_tx_submit', approval);
  restore();
  assert.equal(part.length, 10, 'control: the lock held only a part of its content');
  assert.match(r.text, /could not save the wallet lock .*ENOSPC.*nothing was signed/);
  assert.deepEqual([h.names(), h.reserves(), existsSync(h.lock)], [[], 0, false]);
  assert.equal((await h.call('demos_tx_submit', approval)).json?.status, 'included', 'the approval was not used up');
});

for (const [tool, said] of [
  ['demos_network_info', (json: any) => [json.safety.writes]],
  ['demos_onboard_status', (json: any) => [json.writes, json.next.say]],
] as const) {
  test(`${tool} says that the wallet is in use, also when the path of the lock contains the passphrase`, async (t) => {
    for (const taken of ['before the start', 'later']) {
      const dir = mkdtempSync(join(tmpdir(), 'keystore-lock-'));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      mkdirSync(join(dir, PASSPHRASE));
      const key = join(dir, PASSPHRASE, 'wallet'), take = () => writeFileSync(`${key}.purchase-lock`, 'the other server');
      writeFileSync(key, '{}');
      const h = await harness({ DEMOS_MNEMONIC_FILE: '', DEMOS_KEYSTORE: key }, { beforeServer: () => { if (taken === 'before the start') take(); } });
      t.after(() => rmSync(h.config.stateDir, { recursive: true, force: true }));
      if (taken === 'later') take();
      const r = await h.call(tool);
      assert.equal(r.isError, false, `${taken}: ${r.text}`);
      for (const text of said(r.json)) assert.ok(text.includes('(<keystore>.purchase-lock)') && (taken === 'later' ? IN_USE : RESTART).test(text), text);
      if (tool === 'demos_onboard_status') assert.equal(r.json.next.step, 'wallet in use');
      assert.equal(h.guard.leaks(r.text), false, r.text);
    }
  });
}

test('a keystore path that cannot be resolved refuses, and no lock file is made', async (t) => {
  const h = await locked(t);
  const approval = await approved(h);
  rmSync(h.key);
  const r = await h.call('demos_tx_submit', approval);
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /cannot resolve the keystore path \(ENOENT\)/);
  assert.deepEqual([h.names(), h.reserves()], [[], 0]);
  assert.equal(existsSync(h.lock), false);
});
