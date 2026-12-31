// A buyer with one payment that was sent and has no result, over a scripted node, Directory and seller, for tests of what a start does with
// it. The purchase factory, its adapter, guard, journal, ledger, store and client are the real ones. A seller command runs through the client's
// real HTTPS connector over a scripted socket, so the client's own limits end a wait. Import this module before any module of the buyer.
import { linkFromWrite } from './approval-link.mjs';
import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { EventEmitter } from 'node:events';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SELLER_ADDRESS } from '../../../../http-mcp/test/helpers/seller-connection.mjs';
import { BLOCK_ONE_HASH } from './block-one.mjs';
import { NODE_VERSION } from './node-version.mjs';
import { doubles } from './purchase-doubles.mjs';

process.env.NODE_ENV = 'test';
process.env.DACS_TEST_ACTIVATION_FIXTURE = 'testnet-tp1';
await import('./activation-hook.mjs');

const { canonicalize, fixedPriceAgreementLogicalAddress, sha256Hex } = await import('@kynesyslabs/dacs');
const { PAID_WRITE_FEE_CEILING_OS } = await import('@kynesyslabs/dacs-client');
const { composeNodeWalletSession, createNodeTransportOwner } = await import('@kynesyslabs/dacs-client/node-wallet');
const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
const { bindTp1Profile, DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS, TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
const { entropyToMnemonic } = await import('@scure/bip39');
const { wordlist } = await import('@scure/bip39/wordlists/english.js');
const { encryptMnemonic, writeKeystore } = await import('../../../dist/keystore.js');
const { SpendLedger } = await import('../../dist/spend.js');
const { movedApprovals, readApprovalArchive } = await import('../../src/approval-records.mjs');
const { stepFeeCeilings } = await import('../../src/fee-ceilings.mjs');
const { createPurchaseFactory, createPurchaseRuntime } = await import('../../src/runtime.mjs');
const { createBuyerServerFromEnv, stopWithClient } = await import('../../src/server.mjs');
const { createApprovalTerminal } = await import('../../src/approval-terminal.mjs');
const { signEnrollmentAnswer, trustedNode } = await import('./enrollment-proof-fixture.mjs');
const { createStartSeller, signedListing } = await import('./start-seller.mjs');
const { party } = await import('../buyer/purchase-world.mjs');
const { row: listingRow } = await import('../buyer/fixtures/listing.mjs');
// The query keeps the scripted connector of purchase-doubles.mjs out of the way.
const { createSellerHttpsConnector } = await import(new URL('./dacs/seller-https-connector.mjs?own', import.meta.resolve('@kynesyslabs/dacs-client')));
const { registerWalletBinding } = await import(new URL('./wallet/journal-identity.mjs', import.meta.resolve('@kynesyslabs/dacs-client')));

export const PAYMENTS = DACS_SELLER_HTTP_PATHS.payments;
const RPC_URL = 'https://rpc.example.invalid/', DIRECTORY_ORIGIN = 'https://directory.example.invalid', APPROVAL_ORIGIN = 'https://buyer.example.invalid', SELLER_ORIGIN = 'https://seller.example.com';
const LISTING_IDS = ['fixture-report', 'fixture-second-report', 'fixture-third-report', 'fixture-fourth-report', 'fixture-fifth-report'], PASSPHRASE = 'TEST-start-payment-passphrase', COMMANDS = `POST ${DACS_SELLER_SESSION_PATHS.commands}`;
const BLOCK_TWO_HASH = 'ee41ad17448a9723b1040b41a4d375ab9071f5a9bcdd363bc22dba150faf1bd5', ENROLL_BLOCK = { height: 1200, blockHash: 'c'.repeat(64) };
// The test's MCP client waits longer than any limit of the server or of the client package.
const CLIENT_LIMIT = 3_600_000;
const FIRST_BLOCK = 10, DEM = 1_000_000_000n, START = 1_793_102_400_000, SELLER = party('start payment seller');
const nativeFetch = globalThis.fetch, nextTurn = () => new Promise(resolve => setImmediate(resolve));

const accepted = response => ({ result: 200, response, require_reply: false, extra: '' });
const reply = (url, body, status = 200) => Object.defineProperty(Response.json(body, { status }), 'url', { value: String(url) });
export const settle = promise => Promise.resolve(promise).then(value => ({ code: null, value }), error => ({ code: error?.code ?? error?.name, message: error?.message, error }));

/** Write a deterministic keystore of the buyer. */
async function writeBuyerKeystore(dir, fetchImpl, clock) {
  const phrase = entropyToMnemonic(new Uint8Array(32).fill(5), wordlist), key = new TextEncoder().encode(phrase), bootDir = join(dir, 'boot'), keystorePath = join(dir, 'keys', 'buyer.keystore');
  for (const folder of [bootDir, join(dir, 'keys')]) mkdirSync(folder, { mode: 0o700 });
  const owner = createNodeTransportOwner({ endpoint: RPC_URL, transportAuthority: 'dacs-stdio-buyer', fetchImpl }), journal = openDurableWalletJournal({ path: join(bootDir, 'boot.sqlite'), mode: 'create' });
  let session;
  try {
    session = await composeNodeWalletSession({ owner, journal, key, identityRecord: TP1_APPROVED_IDENTITY_RECORD, clock, stopped: () => false, feeCeilingOs: PAID_WRITE_FEE_CEILING_OS,
      listings: { isRegistered: () => false }, purchases: { findByJobId: () => null }, participantImplementations: { entriesFor: () => [] }, approve: async () => false });
    writeKeystore(keystorePath, encryptMnemonic(phrase, PASSPHRASE, { N: 2 ** 14, address: session.wallet.getPublicAccount().address }));
    return keystorePath;
  } finally {
    key.fill(0);
    await session?.close();
    journal.close();
    await owner.close();
    rmSync(bootDir, { recursive: true, force: true });
  }
}

/** Counts every use of the wallet's key. The real functions still run. */
async function countKeyUses(t) {
  const { Demos } = await import('@kynesyslabs/demosdk/websdk'), proto = Object.getPrototypeOf(new Demos().crypto), real = proto.sign, uses = { count: 0 };
  t.mock.method(proto, 'sign', function (...args) { uses.count++; return Reflect.apply(real, this, args); });
  return uses;
}

/**
 * Open the world of one test file.
 * - node: `mode` is what becomes of the next broadcast ('answer', 'hidden' or 'lost'), `include()` puts the last hidden one into a block,
 *   `silent(message)` says which reads never answer, `lag` is how many milliseconds each read takes and `onRead(message)` runs before each.
 * - seller: `mode` is 'answer', 'silent' or 'slow' (one byte each second), `asked` lists the inner route of each command that reached its
 *   socket, `sent` the inner commands, `bytes` the full command bodies in base64url, and `refuse(name, answer)` and `answer(name, fn)` are those of start-seller.mjs.
 * - pay(which, {mode, leaves}) buys `requests[which]` with `mode` for its payment and returns the purchase number. With `leaves` the client is
 *   gone right after the send, before the result is saved.
 * - reopen(ids) makes confirmed payments sent ones without a result again. A wallet with an open payment starts no further purchase, so this
 *   is how several become open at once.
 * - register(ids) explicitly supplies the wallet registration and saved recovery digest for these purchases. A normal opening
 *   registers its own wallet and a new purchase already saves that digest.
 * - start() opens a further factory over the same files. server() connects a client to the real server over the same files.
 * - charge(id) is what the ledger holds for the payment of a purchase, and payment(id) adds the mark of the purchase journal, which keeps the
 *   latest purchases only.
 * - left() is everything that left the wallet: uses of its key, confirm requests and broadcasts.
 * - keep(name) keeps the files, the node and the time as they are now. restore(name) puts them back, with an answering seller and no extra
 *   registration. No factory may be open then.
 * - edit(change) runs `change(db)` on the saved purchases while no factory is open.
 * `t` needs `after` and `mock` alone, so the hooks of a whole file can own the world.
 */
export async function createPaymentWorld(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'start-payment-'))), files = join(dir, 'files'), stateDir = join(files, 'state');
  chmodSync(dir, 0o700);
  for (const folder of [files, stateDir]) mkdirSync(folder, { mode: 0o700 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const began = performance.now(), held = new Set();
  let offset = 0;
  // It moves with performance.now(), because the approval guard compares both clocks.
  const clock = { now: () => Math.floor(START + (performance.now() - began) + offset) };
  t.mock.method(Date, 'now', clock.now);
  new SpendLedger(stateDir, 10_000n * DEM, () => new Date(clock.now())).setUserLimit(1_000n * DEM);

  /** Only a pending request advances the simulated network clock. */
  const hold = (signal, ms) => new Promise((resolve, reject) => {
    const request = {};
    held.add(request);
    const end = () => { held.delete(request); clearTimeout(timer); reject(signal.reason); };
    const timer = ms === undefined ? undefined : setTimeout(() => {
      held.delete(request);
      signal?.removeEventListener('abort', end);
      resolve();
    }, ms);
    if (signal?.aborted) end(); else signal?.addEventListener('abort', end, { once: true });
  });

  const listings = new Map(LISTING_IDS.map(listingId => [listingId, signedListing(SELLER, { listingId, origin: SELLER_ORIGIN, now: START })]));
  const locatorOf = listingId => `stor-${sha256Hex(`${SELLER.claim} ${listingId} start payment`).slice(0, 40)}`, listingAt = address => listings.get(LISTING_IDS.find(each => locatorOf(each) === address));
  const broadcastOf = data => data?.response?.data?.transaction ?? data;
  const node = { nonce: 7, height: FIRST_BLOCK, mode: 'answer', confirms: 0, broadcasts: 0, last: null, blocks: [], unseen: 0, lag: 0, silent: () => false, onRead: () => {}, onBroadcast: () => {},
    include() {
      node.height++;
      node.blocks.push({ signed: structuredClone(node.last), number: node.height, timestamp: Math.floor(clock.now() / 1000) });
    } };
  const programOf = ({ signed: { hash, content } }) => {
    const { data, metadata, programName, storageAddress } = content.data[1];
    return { success: true, storageAddress, programName, owner: content.from, data, metadata, createdByTx: hash, interactionTxs: [hash] };
  };
  const creates = () => node.blocks.filter(({ signed }) => signed.content.type === 'storageProgram').map(programOf);
  function blockAnswer(number, headers) {
    // The enrollment reader takes the plain first block, and the admission takes the answer of a node that has none.
    if (number === 0 && Object.keys(headers ?? {})[0] === 'content-type') return { result: 400, response: 'error', extra: 'Block number not provided', require_reply: false };
    if (Number(number) === 0) return accepted({ number: 0, status: 'confirmed', hash: TP1_APPROVED_IDENTITY_RECORD.chainIdentity });
    if (number === 1 || number === 2) {
      const hashes = [TP1_APPROVED_IDENTITY_RECORD.chainIdentity, BLOCK_ONE_HASH, BLOCK_TWO_HASH];
      return accepted({ id: number + 1, number, hash: hashes[number], status: 'confirmed', proposer: '', next_proposer: '', validation_data: {}, attrs: {},
        content: { previousHash: hashes[number - 1], timestamp: 1_792_496_197, ordered_transactions: [], encrypted_transactions_hashes: {}, per_address_transactions: {}, web2data: {}, peerlist: [],
          l2ps_partecipating_nodes: {}, l2ps_banned_nodes: {}, native_tables_hashes: {} } });
    }
    if (number === ENROLL_BLOCK.height) return accepted({ number, hash: ENROLL_BLOCK.blockHash });
    const block = node.blocks.find(each => each.number === number);
    return block ? accepted({ number, status: 'confirmed', hash: sha256Hex(`block-${number}`), content: { timestamp: block.timestamp, ordered_transactions: [block.signed.hash] },
      validation_data: { chainIdentity: block.signed.content.chainIdentity ?? TP1_APPROVED_IDENTITY_RECORD.chainIdentity } }) : { result: 400, response: 'error', require_reply: false, extra: 'unknown block' };
  }
  const reads = {
    getLastBlockNumber: () => node.height, getAddressNonce: () => node.nonce, getAddressInfo: () => ({ balance: String(10n ** 20n) }),
    getNetworkParameters: () => ({ networkFee: 1, rpcFee: 0, additionalFee: 0 }),
    getNetworkInfo: () => ({ chainId: 1, nodeVersion: NODE_VERSION, forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } } }),
    getStorageProgram: ({ storageAddress }) => listingAt(storageAddress) ? { storageAddress, owner: SELLER.address, data: listingAt(storageAddress) } : null,
    searchStoragePrograms: ({ query }) => creates().filter(({ programName }) => programName === query).map(({ storageAddress, programName }) => ({ storageAddress, programName })),
    getTransactionStatus({ hash }) {
      const found = node.blocks.find(({ signed }) => signed.hash === hash);
      if (found) return { state: 'included', blockNumber: found.number };
      // The client asks for two minutes after a transaction that no block shows. A read that fails ends that at once.
      if (++node.unseen >= 3) throw new TypeError('fetch failed');
      return { state: 'unknown' };
    },
    getTxByHash({ hash }) {
      const found = node.blocks.find(({ signed }) => signed.hash === hash);
      return found ? { ...found.signed, blockNumber: found.number, status: 'confirmed' } : null;
    },
  };
  async function nodeFetch(input, init) {
    const url = new URL(input?.url ?? input), program = url.pathname.split('/storage-program/')[1];
    const { method, params: [{ message, extra, data }] } = program ? { params: [{ message: 'storage-program' }] } : JSON.parse(init.body), name = message ?? extra;
    node.onRead(name);
    if (node.silent(name)) return hold(init?.signal ?? input?.signal);
    if (node.lag) await hold(init?.signal ?? input?.signal, node.lag);
    if (program && listingAt(program)) return reply(url, { success: true, storageAddress: program, owner: SELLER.address, data: listingAt(program) });
    if (program) {
      const found = creates().find(({ storageAddress }) => storageAddress === program);
      return reply(url, found ?? { success: false }, found ? 200 : 404);
    }
    if (method === 'execute') {
      if (extra === 'confirmTx') node.confirms++;
      if (extra === 'broadcastTx') {
        const { mode } = node;
        node.broadcasts++;
        node.nonce++;
        node.last = structuredClone(broadcastOf(data));
        if (mode === 'answer') node.include();
        node.onBroadcast();
        if (mode === 'lost') throw new TypeError('fetch failed');
      }
      return reply(url, accepted({ data: { valid: true, message: 'fixture', gas_operation: null, transaction: data } }));
    }
    if (method !== 'nodeCall') return reply(url, { result: 400, response: 'error', require_reply: false, extra: '' });
    if (message === 'getBlockByNumber') return reply(url, blockAnswer(data.blockNumber, init?.headers));
    if (message === 'getParticipantEnrollmentProof') {
      const { version, ...request } = data;
      assert.equal(version, 1);
      return reply(url, signEnrollmentAnswer({ request, block: ENROLL_BLOCK }));
    }
    assert.equal(typeof reads[message], 'function', `the node double has no answer for ${message}`);
    return reply(url, accepted(reads[message](data)));
  }
  async function directoryFetch(input) {
    const url = new URL(input?.url ?? input), rows = () => [...listings].map(([listingId, listing]) => listingRow(listing, { anchor: { kind: 'storage-program', locator: locatorOf(listingId) },
      catalogObservedAt: START - 3_600_000, offering: { title: listing.offering.title }, pricing: { kind: 'fixed' } }));
    if (url.pathname === `/api/dacs/sellers/${encodeURIComponent(SELLER.claim)}`) return reply(url, { identity: listings.get(LISTING_IDS[0]).seller.identity, reputation: {}, deals: [], listings: rows() });
    const named = listings.get(/^\/api\/dacs\/listings\/([^/]+)\/1$/.exec(url.pathname)?.[1]);
    if (named) return reply(url, named);
    return url.pathname === '/api/dacs/listings' ? reply(url, { listings: rows() }) : reply(url, { error: 'not_found' }, 404);
  }
  const fetchImpl = (input, init) => new URL(input?.url ?? input).origin === DIRECTORY_ORIGIN ? directoryFetch(input) : nodeFetch(input, init);
  t.mock.method(globalThis, 'fetch', (input, init) => new URL(input?.url ?? input).hostname === '127.0.0.1' ? nativeFetch(input, init) : fetchImpl(input, init));

  // The client's own loader takes the wallet code first, so the count comes after it.
  const keystorePath = await writeBuyerKeystore(files, nodeFetch, clock), keyUses = await countKeyUses(t), pages = [], visits = [];
  const terminal = createApprovalTerminal({ openSync: () => 9, closeSync() {}, writeSync(_fd, text) {
    const link = linkFromWrite(text);
    const number = pages.push(link);
    visits.push(nextTurn().then(async () => {
      await (await nativeFetch(link)).text();
      await world.onPage(number);
      await nativeFetch(`${link}/approve`, { method: 'POST', headers: { origin: new URL(link).origin } });
    }).catch(() => {}));
    return Buffer.byteLength(text);
  } });
  const env = { DACS_BUYER_WALLET_MODE: 'keystore', DEMOS_NETWORK: 'testnet', DEMOS_WALLET_MODE: 'purchase-only', DEMOS_MCP_ENABLE_WRITES: '1', DEMOS_DAILY_CAP_DEM: '1000', DEMOS_STATE_DIR: stateDir,
    DEMOS_KEYSTORE: keystorePath, DEMOS_KEYSTORE_PASSPHRASE: PASSPHRASE, DEMOS_RPC_URL: RPC_URL, DACS_DIRECTORY_ORIGIN: DIRECTORY_ORIGIN };
  const runtimeDeps = { fetchImpl, now: clock.now, purchaseConfig: { trustedNode, approvalOrigin: APPROVAL_ORIGIN } }, { purchaseConfig } = await createPurchaseRuntime(env, runtimeDeps);

  // The seller has a binding of its own, so its sessions outlive every factory of the buyer.
  const local = Object.freeze({ endpoint: RPC_URL, transportAuthority: 'test-seller', connectionId: 'test-seller' }), binding = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local,
    readAuthority: async scope => ({ local: scope.local, chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, provenance: 'test', sessionId: scope.sessionId,
      participants: (scope.participants ?? []).map(claim => ({ claim, profile: { ...binding.profile }, modules: TESTNET_PROFILE_TP1.tuple })) }) });
  const opened = createStartSeller({ party: SELLER, listings, binding, currentLocal: () => local, clock, origin: SELLER_ORIGIN, committed(jobId, anchored) {
    const { data, storageAddress, metadata } = anchored.content.data[1];
    const saved = { hash: metadata.contentHash, nativeAddress: storageAddress, createHash: anchored.hash, calls: {}, unread: false, commitment: { address: `dacs2:commitment:${jobId}`,
      contentHash: sha256Hex(`commitment ${data.jobId}`), signer: SELLER.claim, committedAt: new Date(clock.now()).toISOString(), anchored: { jobId, by: SELLER.claim } } };
    doubles.agreements.set(jobId, saved).set(fixedPriceAgreementLogicalAddress(jobId), saved);
  } });
  const seller = { mode: 'answer', asked: [], sent: [], bytes: [], refuse: opened.refuse, answer: opened.answer };
  const stream = () => Object.assign(new EventEmitter(), { destroy() { held.delete(this); } });
  async function answerSocket(sent, onResponse) {
    const answered = await opened.routes[COMMANDS]({ body: sent }), response = Object.assign(stream(), { statusCode: answered.status, headers: answered.headers, complete: false });
    onResponse(response);
    const bytes = Buffer.from(answered.body);
    if (seller.mode !== 'slow') { response.emit('data', bytes); response.complete = true; response.emit('end'); return; }
    held.add(response);
    const next = at => setTimeout(() => {
      if (!held.has(response)) return;
      response.emit('data', bytes.subarray(at, at + 1));
      if (at + 1 < bytes.length) next(at + 1); else { held.delete(response); response.complete = true; response.emit('end'); }
    }, 1000);
    next(0);
  }
  const connector = createSellerHttpsConnector({ resolveHost: async () => [SELLER_ADDRESS], request(_options, onResponse) {
    const request = stream(), socket = stream();
    request.destroy = () => {
      if (held.delete(request)) queueMicrotask(() => request.emit('error', new Error('connection closed')));
    };
    channel('http.client.request.created').publish({ request });
    request.end = sent => {
      seller.bytes.push(Buffer.from(sent).toString('base64url'));
      seller.sent.push(JSON.parse(Buffer.from(sent).toString()).body);
      seller.asked.push(seller.sent.at(-1).route);
      if (seller.mode === 'silent') held.add(request);
      else answerSocket(sent, onResponse).catch(error => request.emit('error', error));
    };
    nextTurn().then(() => { request.emit('socket', socket); socket.emit('connect'); socket.emit('secureConnect'); });
    return request;
  } });
  doubles.sellers.set(SELLER_ORIGIN, { calls: opened.calls, routes: { ...opened.routes,
    [COMMANDS]: options => connector.send(Object.fromEntries(Object.entries(options).filter(([name]) => !['prepareTransmit', 'beforeTransmit'].includes(name)))) } });
  let registered = null;
  const { change } = doubles, optionsOf = () => doubles.factories.createProtocolPurchases.options;
  doubles.change = (name, made) => {
    if (name === 'createPurchaseService' && registered) registerWalletBinding(optionsOf().admission.binding, optionsOf().dacsProtocol.walletAgreement.journal, registered);
    return change(name, made);
  };
  t.after(() => { doubles.sellers.delete(SELLER_ORIGIN); doubles.agreements.clear(); doubles.change = change; });

  const journal = () => JSON.parse(readFileSync(`${keystorePath}.purchases.json`, 'utf8')), kept = join(dir, 'kept'), states = new Map();
  mkdirSync(kept, { mode: 0o700 });
  const world = { stateDir, keysDir: join(files, 'keys'), node, seller, clock, held, pages, requests: LISTING_IDS.map(listingId => ({ listingId, version: 1, seller: SELLER.claim })), onPage: () => {}, visited: () => Promise.allSettled(visits),
    left: () => [keyUses.count, node.confirms, node.broadcasts], journal,
    charge(purchaseId) {
      const [row, ...more] = new SpendLedger(`${keystorePath}.purchase-budget`, 10_000n * DEM, () => new Date(clock.now()), stateDir).keyedAll().filter(each => each.purchaseId === purchaseId && each.stage === 'payment');
      assert.equal(more.length, 0);
      return { released: row.released, settlements: row.settlements.length, isWhole: row.settlements.every(({ retained }) => String(Object.values(retained)) === String(Object.values(row.parts))) };
    },
    payment: purchaseId => {
      const doc = journal();
      const entry = doc.entries[purchaseId]
        ?? (doc.archivedAccounting ? readApprovalArchive(readFileSync(`${keystorePath}.purchase-approvals.json`, 'utf8'), doc).sealed[purchaseId]?.accounting?.entry : undefined);
      return { mark: entry.payment, ...world.charge(purchaseId) };
    },
    start() {
      const disconnect = new AbortController();
      const factory = createPurchaseFactory(Object.freeze({ ...purchaseConfig }), { fetchImpl: nodeFetch, directoryFetchImpl: directoryFetch, chainFetchImpl: nodeFetch, clock, stepFeeCeilings, terminal, disconnect,
        stopWithClient, exit: () => assert.fail('unexpected exit') });
      t.after(() => factory.close());
      return { get: () => factory.get(), close: () => factory.close(), disconnect };
    },
    async server() {
      const server = await createBuyerServerFromEnv(env, { terminal, clock: clock.now, runtimeDeps }), client = new Client({ name: 'start-payment-test', version: '1' }), [host, peer] = InMemoryTransport.createLinkedPair();
      const close = async () => { await client.close(); await server.close(); };
      t.after(close);
      await Promise.all([server.connect(host), client.connect(peer)]);
      return { tools: async () => (await client.listTools()).tools.map(({ name }) => name), call: async (name, args) => client.callTool({ name, arguments: args }, undefined, { timeout: CLIENT_LIMIT }), close };
    },
    async pay(which, { mode = 'answer', leaves = false } = {}) {
      const before = pages.length, sent = node.broadcasts, start = world.start();
      // A purchase opens four pages, the last for its payment, and broadcasts twice, the order record and the payment.
      world.onPage = number => { if (number === before + 4) node.mode = mode; };
      node.onBroadcast = () => { if (leaves && node.broadcasts === sent + 2) start.disconnect.abort(); };
      const work = async () => {
        const { adapter } = await start.get(), { purchaseId, status, outcome } = await adapter.buy(world.requests[which]);
        await world.visited();
        await start.close();
        assert.equal(node.broadcasts, sent + 2, [status, outcome.code].join(' '));
        return purchaseId;
      };
      // On held time a slow computer cannot use up a time limit of the purchase.
      const release = holdTime(t), { answer } = await secondsUntil(t, world, work(), 1500, true).finally(release);
      if (answer.code) throw answer.error;
      world.onPage = () => {};
      Object.assign(node, { mode: 'answer', unseen: 0, onBroadcast: () => {} });
      return answer.value;
    },
    reopen(ids) {
      // Model the journal before the closed slots moved. Keep their exact saved proofs and all ledger settlements.
      const doc = journal(), archive = readApprovalArchive(readFileSync(`${keystorePath}.purchase-approvals.json`, 'utf8'), doc);
      for (const id of ids) {
        const { approvals, useIntents } = archive.moved[id];
        assert.equal(useIntents['2:payment'].writeState, 'issued');
        doc.approvals[id] = approvals;
        doc.useIntents[id] = useIntents;
      }
      Object.assign(doc, movedApprovals(doc, archive, []).members);
      writeFileSync(`${keystorePath}.purchases.json`, JSON.stringify(doc), { mode: 0o600 });
      world.edit(db => {
        for (const id of ids) {
          db.prepare("UPDATE operations SET status = 'broadcast_reported' WHERE id = ?").run(id);
          db.prepare('UPDATE write_coordinates SET verified_at = NULL WHERE operation_id = ?').run(id);
        }
      });
    },
    register(ids) {
      const { admission: { binding }, dacsProtocol } = optionsOf(), { journalId } = dacsProtocol.walletAgreement.journal, { profile, recordDigest, local: { endpoint, transportAuthority } } = binding;
      world.edit(db => {
        for (const id of ids) {
          registered = JSON.parse(db.prepare('SELECT state FROM operations WHERE id = ?').get(id).state).protocol.sessionBegin.approvalSnapshot.buyer;
          db.prepare("UPDATE operations SET state = json_set(state, '$.protocol.sessionBegin.approvalSnapshot.recoveryDigest', ?) WHERE id = ?")
            .run(sha256Hex(canonicalize({ journalId, buyer: registered, profile, recordDigest, endpoint, transportAuthority })), id);
        }
      });
    },
    keep(name) { copyPrivate(files, join(kept, name)); states.set(name, { ...node, blocks: [...node.blocks], offset }); },
    restore(name) {
      const { offset: then, blocks, ...before } = states.get(name);
      rmSync(files, { recursive: true, force: true });
      copyPrivate(join(kept, name), files);
      Object.assign(node, before, { blocks: [...blocks] });
      Object.assign(seller, { mode: 'answer', asked: [], sent: [], bytes: [] });
      registered = null;
      offset = then;
    },
    edit(change) { const db = new DatabaseSync(`${keystorePath}.purchases.sqlite`); try { return change(db); } finally { db.close(); } },
    advance(ms) { offset += ms; } };
  return world;
}

/** Copy a folder. A copied folder takes its mode from the umask, and the private stores refuse one that others can read. */
function copyPrivate(from, to) {
  cpSync(from, to, { recursive: true, preserveTimestamps: true });
  for (const folder of [to, ...readdirSync(to, { recursive: true, withFileTypes: true }).filter(each => each.isDirectory()).map(each => join(each.parentPath, each.name))]) chmodSync(folder, 0o700);
}

/** Move every timer of the process by hand from now on, and the deadlines of requests with them, until the test ends or the answer is called. */
export function holdTime(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const deadline = t.mock.method(AbortSignal, 'timeout', ms => {
    const ending = new AbortController();
    setTimeout(() => ending.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), ms);
    return ending.signal;
  });
  return () => { deadline.mock.restore(); t.mock.timers.reset(); };
}
/** What `work` answers while no timer moves, as `settle` gives it, or null when it still waits after thirty seconds of real time. */
export async function atOnce(work) {
  const until = performance.now() + 30_000;
  let answer = null;
  settle(work).then(value => { answer = value; });
  while (!answer && performance.now() < until) await nextTurn();
  return answer;
}
/**
 * Resolve `{seconds, answer}` once `work` has settled: how many seconds had to pass for it, and what it answered as `settle` gives it. A second
 * passes only while a request waits for the node or the seller, or while nothing else goes on. It stops after `limit` seconds with `answer: null`.
 */
export async function secondsUntil(t, world, work, limit = 1500, setup = false, quietMs = 1000) {
  let answer = null, seconds = 0;
  settle(work).then(value => { answer = value; });
  // Measure idle time separately from the approval clocks used by the fixture.
  let last = process.hrtime.bigint();
  for (let quiet = 0; !answer && seconds < limit;) {
    for (let turn = 0; turn < 4 && !answer; turn++) await nextTurn();
    quiet++;
    if (answer || (!world.held.size && quiet < 400)) continue;
    // During setup, four hundred event loop turns can elapse during one local file write.
    if (setup && !world.held.size && process.hrtime.bigint() - last < 1_000_000_000n) continue;
    last = process.hrtime.bigint();
    quiet = 0;
    // While the local store is busy, use smaller ticks to keep the simulated network clock separate.
    const ms = world.held.size ? 1000 : quietMs;
    seconds += ms / 1000;
    world.advance(ms);
    t.mock.timers.tick(ms);
  }
  return { seconds, answer };
}
