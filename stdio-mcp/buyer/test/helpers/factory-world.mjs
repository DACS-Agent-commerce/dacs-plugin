// A real purchase factory over a scripted node, Directory and seller, for tests of the stop and of the approved network. The state folder and
// the keystore lie in two folders. Everything between the node, the seller's connector and the approval terminal is the real code.
// `openFactory` builds another factory over the same files, as a restart does.
import { linkFromWrite } from './approval-link.mjs';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { doubles } from './purchase-doubles.mjs';

process.env.NODE_ENV = 'test';
if (process.env.DACS_TEST_FACTORY_SWITCH === 'held') await import('./held-switch.mjs');
else {
  process.env.DACS_TEST_ACTIVATION_FIXTURE = 'testnet-tp1';
  await import('./activation-hook.mjs');
}
export const { observed, forget } = await import('./factory-observer.mjs');

const { fixedPriceAgreementLogicalAddress, sha256Hex } = await import('@kynesyslabs/dacs');
const { PAID_WRITE_FEE_CEILING_OS } = await import('@kynesyslabs/dacs-client');
const { composeNodeWalletSession, createNodeTransportOwner } = await import('@kynesyslabs/dacs-client/node-wallet');
const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
const { TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
const { entropyToMnemonic } = await import('@scure/bip39');
const { wordlist } = await import('@scure/bip39/wordlists/english.js');
const { encryptMnemonic, writeKeystore } = await import('../../../dist/keystore.js');
const { SpendLedger } = await import('../../dist/spend.js');
const { stepFeeCeilings } = await import('../../src/fee-ceilings.mjs');
const { createPurchaseFactory, createPurchaseRuntime } = await import('../../src/runtime.mjs');
const { createBuyerServerFromEnv, stopWithClient } = await import('../../src/server.mjs');
const { createApprovalTerminal } = await import('../../src/approval-terminal.mjs');
const { signEnrollmentAnswer, trustedNode } = await import('./enrollment-proof-fixture.mjs');
const { createStartSeller, signedListing } = await import('./start-seller.mjs');
const { connectTools } = await import('./tool-client.mjs');
const { party } = await import('../buyer/purchase-world.mjs');
const { row: listingRow } = await import('../buyer/fixtures/listing.mjs');
const { BLOCK_ONE_HASH } = await import('./block-one.mjs');

export const RPC_URL = 'https://rpc.example.invalid/', SELLER_ORIGIN = 'https://seller.example.com', LISTING_ID = 'fixture-report', DEM = 1_000_000_000n;
const DIRECTORY_ORIGIN = 'https://directory.example.invalid', PASSPHRASE = 'TEST-factory-passphrase', FIRST_BLOCK = 10, START = 1_793_102_400_000;
const BLOCK_TWO_HASH = 'ee41ad17448a9723b1040b41a4d375ab9071f5a9bcdd363bc22dba150faf1bd5', ENROLL_BLOCK = { height: 1200, blockHash: 'c'.repeat(64) };
export const SELLER = party('factory start seller');
const nativeFetch = globalThis.fetch;
export const accepted = response => ({ result: 200, response, require_reply: false, extra: '' });
const at = (response, url) => Object.defineProperty(response, 'url', { value: String(url) }), reply = (url, body, status = 200) => at(Response.json(body, { status }), url);

/** The value or the error of a promise, with the error's code. */
export const settle = promise => Promise.resolve(promise).then(value => ({ code: null, value }), error => ({ code: error?.code ?? error?.name, error }));
/** Opens an approval link, or presses one of its two buttons. */
export const visit = link => nativeFetch(link);
export const press = (link, action) => nativeFetch(`${link}/${action}`, { method: 'POST', headers: { origin: new URL(link).origin } });

/** Write a test keystore with an address that the client itself derives. */
async function writeBuyerKeystore(keyDir, fetchImpl, clock) {
  const phrase = entropyToMnemonic(new Uint8Array(32).fill(5), wordlist), key = new TextEncoder().encode(phrase), keystorePath = join(keyDir, 'buyer.keystore');
  const owner = createNodeTransportOwner({ endpoint: RPC_URL, transportAuthority: 'dacs-stdio-buyer', fetchImpl });
  const boot = join(keyDir, 'boot.sqlite'), journal = openDurableWalletJournal({ path: boot, mode: 'create' });
  let session;
  try {
    session = await composeNodeWalletSession({ owner, journal, key, identityRecord: TP1_APPROVED_IDENTITY_RECORD, clock, stopped: () => false,
      feeCeilingOs: PAID_WRITE_FEE_CEILING_OS, listings: { isRegistered: () => false }, purchases: { findByJobId: () => null },
      participantImplementations: { entriesFor: () => [] }, approve: async () => false });
    writeKeystore(keystorePath, encryptMnemonic(phrase, PASSPHRASE, { N: 2 ** 14, address: session.wallet.getPublicAccount().address }));
    return keystorePath;
  } finally {
    key.fill(0);
    await session?.close();
    journal.close();
    await owner.close();
    for (const suffix of ['', '-wal', '-shm']) rmSync(boot + suffix, { force: true });
  }
}

/** Counts what the wallet key signs, and keeps the signatures of transactions as hex. `onSigned(kind, count)` runs right after each signature, before the wallet hands it over. */
async function countSignatures(t, onSigned) {
  const { Demos } = await import('@kynesyslabs/demosdk/websdk'), proto = Object.getPrototypeOf(new Demos().crypto);
  const { sign, signMessage } = Demos.prototype, { sign: keySign } = proto, inTransaction = new AsyncLocalStorage(), counts = { messages: 0, transactions: 0, given: [] };
  t.mock.method(Demos.prototype, 'sign', function (...args) { return inTransaction.run(true, () => Reflect.apply(sign, this, args)); });
  t.mock.method(Demos.prototype, 'signMessage', function (...args) {
    const count = ++counts.messages;
    return Reflect.apply(signMessage, this, args).then(async signed => { await onSigned?.('message', count); return signed; });
  });
  t.mock.method(proto, 'sign', function (...args) {
    const signed = Reflect.apply(keySign, this, args);
    if (!inTransaction.getStore()) return signed;
    const count = ++counts.transactions;
    return Promise.resolve(signed).then(async result => { counts.given.push(Buffer.from(result.signature).toString('hex')); await onSigned?.('transaction', count); return result; });
  });
  return counts;
}

/**
 * Build the world and, unless openInitial is false, its first factory.
 * - `answer({number, link, html, world})` runs when a link is shown and answers 'approve', 'deny' or anything else for no press.
 * - `onAnswer(answer, number, world)` runs when a page got its answer, before the purchase goes on with it.
 * - `onSigned(kind, count, world)` runs after each signature. `onNode(event, world)` runs at 'confirmTx' and 'broadcastTx', before the answer.
 * - `onRead(name, world, init)` runs at each read of the node, before the answer, with the name of the node's call and the options of the request.
 * - `onDirectory(init, world)` runs at each read of the Directory, before the answer, with the options of the request.
 * - `chain(name, data, init)` and `directory(url)` may give a `Response` in place of the answer of the node or of the Directory. `name` is the node's call,
 *   'confirmTx' or 'broadcastTx', or 'storage-program' for a read of a program by its address.
 * - With `connector: 'real'` the client keeps its own seller connector. The file has imported seller-connector-hook.mjs first, and the test ends without a fault there.
 * - `node.chain` is the chain identity the node gives, and `node.isLost` loses the answer of a broadcast.
 * - `settings` are laid over the settings of the server. With `usesDefaultState` the state folder is the one the server takes by itself, in a home of its own.
 * - `startAt` is the time at which the world begins. The client writes the real time into its locks, so a world whose process gets killed begins now.
 * - `from` is what `saved()` of another world gave. This one has its files and its node and goes on a minute later. Signatures and links are counted anew.
 */
export async function createFactoryWorld(t, { answer = () => 'approve', onAnswer, onSigned, onNode, onRead, onDirectory, stopWithClient: wrap = stopWithClient, settings = {}, chain, directory, connector = 'double', usesDefaultState = false, from = null, startAt = from?.startAt ?? START, monotonic = () => performance.now(), openInitial = true } = {}) {
  const dir = from?.dir ?? realpathSync(mkdtempSync(join(tmpdir(), 'factory-world-'))), stateDir = join(dir, usesDefaultState ? '.demos-mcp' : 'state'), keyDir = join(dir, 'keys');
  if (usesDefaultState) { const { HOME } = process.env; process.env.HOME = dir; t.after(() => { process.env.HOME = HOME; }); }
  chmodSync(dir, 0o700);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (!from) for (const folder of [stateDir, keyDir]) mkdirSync(folder, { mode: 0o700 });
  const began = monotonic() - (from ? from.elapsed + 60_000 : 0);
  // The approval guard compares this clock with its monotonic clock.
  const clock = { now: () => Math.floor(startAt + monotonic() - began) };
  t.mock.method(Date, 'now', clock.now);
  if (!from) new SpendLedger(stateDir, 10_000n * DEM, () => new Date(clock.now())).setUserLimit(1_000n * DEM);

  const listing = signedListing(SELLER, { listingId: LISTING_ID, origin: SELLER_ORIGIN, now: startAt }), locator = `stor-${sha256Hex(`${SELLER.claim} ${LISTING_ID} factory`).slice(0, 40)}`;
  const summary = () => listingRow(listing, { anchor: { kind: 'storage-program', locator }, catalogObservedAt: startAt - 3_600_000, offering: { title: listing.offering.title }, pricing: { kind: 'fixed' } });
  const node = { nonce: 7, height: FIRST_BLOCK, confirms: 0, broadcasts: 0, reads: 0, chain: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, isLost: false, ...from?.node }, blocks = [...from?.blocks ?? []];
  let statusReads = 0, world = null;
  const programs = () => blocks.map(({ signed: { hash, content } }) => {
    const { data, metadata, programName, storageAddress } = content.data[1];
    return { success: true, storageAddress, programName, owner: content.from, data, metadata, createdByTx: hash, interactionTxs: [hash] };
  });
  const minedAs = hash => blocks.find(({ signed }) => signed.hash === hash);
  const chainBlock = n => {
    const hashes = [node.chain, BLOCK_ONE_HASH, BLOCK_TWO_HASH];
    return { id: n + 1, number: n, hash: hashes[n], status: 'confirmed', proposer: '', next_proposer: '', validation_data: {}, attrs: {},
      content: { previousHash: hashes[n - 1], timestamp: 1_792_496_197, ordered_transactions: [], encrypted_transactions_hashes: {}, per_address_transactions: {},
        web2data: {}, peerlist: [], l2ps_partecipating_nodes: {}, l2ps_banned_nodes: {}, native_tables_hashes: {} } };
  };

  const answers = {
    getBlockByNumber(url, { blockNumber: n }, init) {
      // The admission reads a node that has no block 0 by number. The client's pinned reader gets that block.
      if (n === 0 && Object.keys(init?.headers ?? {})[0] === 'content-type') return reply(url, { result: 400, response: 'error', extra: 'Block number not provided', require_reply: false });
      if (n === 0) return reply(url, accepted({ number: 0, status: 'confirmed', hash: node.chain }));
      if (n === '0') return reply(url, accepted({ number: 0, hash: node.chain }));
      if (n === 1 || n === 2) return reply(url, accepted(chainBlock(n)));
      if (n === ENROLL_BLOCK.height) return reply(url, accepted({ number: n, hash: ENROLL_BLOCK.blockHash }));
      const mined = blocks.find(({ number }) => number === n);
      if (!mined) return reply(url, { result: 400, response: 'error', require_reply: false, extra: 'unknown block' });
      return reply(url, accepted({ number: n, status: 'confirmed', hash: sha256Hex('block-' + n), content: { timestamp: mined.timestamp, ordered_transactions: [mined.signed.hash] },
        validation_data: { chainIdentity: node.chain } }));
    },
    getLastBlockNumber: url => reply(url, accepted(node.height)),
    getAddressNonce: url => reply(url, accepted(node.nonce)),
    getAddressInfo: url => reply(url, accepted({ balance: String(10n ** 20n) })),
    getNetworkParameters: url => reply(url, accepted({ networkFee: 1, rpcFee: 0, additionalFee: 0 })),
    getNetworkInfo: url => reply(url, accepted({ chainId: 1, nodeVersion: { version: '0.9.8' }, forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } } })),
    getStorageProgram: (url, data) => reply(url, accepted(data?.storageAddress === locator ? { storageAddress: locator, owner: SELLER.address, data: listing } : null)),
    getParticipantEnrollmentProof: (url, { version, ...request }) => { assert.equal(version, 1); return reply(url, signEnrollmentAnswer({ request, block: ENROLL_BLOCK })); },
    searchStoragePrograms: (url, { query }) => reply(url, accepted(programs().filter(({ programName }) => programName === query).map(({ storageAddress, programName }) => ({ storageAddress, programName })))),
    getTransactionStatus(url, { hash }) {
      const mined = minedAs(hash);
      if (mined) return reply(url, accepted({ state: 'included', blockNumber: mined.number }));
      if (++statusReads >= 3) throw new TypeError('fetch failed');
      return reply(url, accepted({ state: 'unknown' }));
    },
    getTxByHash(url, { hash }) { const mined = minedAs(hash); return reply(url, accepted(mined ? { ...mined.signed, blockNumber: mined.number, status: 'confirmed' } : null)); },
  };
  async function nodeFetch(input, init) {
    const url = new URL(input?.url ?? input), program = url.pathname.split('/storage-program/')[1];
    node.reads++;
    if (program) {
      const other = await chain?.('storage-program', { storageAddress: program }, init);
      if (other) return at(other, url);
      const found = program === locator ? { success: true, storageAddress: locator, owner: SELLER.address, data: listing } : programs().find(({ storageAddress }) => storageAddress === program);
      return reply(url, found ?? { success: false }, found ? 200 : 404);
    }
    const { method, params: [{ message, extra, data }] } = JSON.parse(init.body), other = await chain?.(method === 'execute' ? extra : message, data, init);
    if (other) return at(other, url);
    if (method === 'execute') {
      if (extra === 'confirmTx') node.confirms++;
      if (extra === 'broadcastTx') {
        node.broadcasts++;
        node.nonce++;
        if (!node.isLost) blocks.push({ signed: structuredClone(data?.response?.data?.transaction ?? data), number: node.height = Math.max(node.height + 1, FIRST_BLOCK), timestamp: Math.floor(clock.now() / 1000) });
      }
      await onNode?.(extra, world);
      if (extra === 'broadcastTx' && node.isLost) throw new TypeError('fetch failed');
      return reply(url, accepted({ data: { valid: true, message: 'fixture', gas_operation: null, transaction: data } }));
    }
    if (method !== 'nodeCall') return reply(url, { result: 400, response: 'error', require_reply: false, extra: '' });
    if (!Object.hasOwn(answers, message)) throw Error(`the node double has no answer for ${message}`);
    await onRead?.(message, world, init);
    return answers[message](url, data, init);
  }
  async function directoryFetch(input, init) {
    const url = new URL(input?.url ?? input);
    await onDirectory?.(init, world);
    const other = await directory?.(url);
    if (other) return at(other, url);
    if (url.pathname === `/api/dacs/sellers/${encodeURIComponent(SELLER.claim)}`) return reply(url, { identity: listing.seller.identity, reputation: {}, deals: [], listings: [summary()] });
    if (url.pathname === `/api/dacs/listings/${LISTING_ID}/1` && url.searchParams.get('seller') === SELLER.claim) return reply(url, listing);
    return url.pathname === '/api/dacs/listings' ? reply(url, { listings: [summary()] }) : reply(url, { error: 'not_found' }, 404);
  }
  t.mock.method(globalThis, 'fetch', (input, init) => new URL(input?.url ?? input).origin === new URL(RPC_URL).origin ? nodeFetch(input, init) : nativeFetch(input, init));

  // The client loads the wallet SDK with its first wallet, and only then can the signatures be counted. So a world over old files writes a spare keystore.
  const written = await writeBuyerKeystore(from ? mkdtempSync(join(dir, 'spare-')) : keyDir, nodeFetch, clock), keystorePath = from ? join(keyDir, 'buyer.keystore') : written, sigs = await countSignatures(t, (kind, count) => onSigned?.(kind, count, world));
  const links = [], visits = [];
  const terminal = createApprovalTerminal({ openSync: () => 9, closeSync() {}, writeSync(_fd, text) {
    const link = linkFromWrite(text);
    const number = links.push(link);
    visits.push(Promise.resolve().then(async () => {
      const action = await answer({ number, link, html: await (await visit(link)).text(), world });
      if (['approve', 'deny'].includes(action)) await press(link, action);
    }).catch(() => {}));
    return Buffer.byteLength(text);
  } });

  const env = { DACS_BUYER_WALLET_MODE: 'keystore', DEMOS_NETWORK: 'testnet', DEMOS_WALLET_MODE: 'purchase-only', DEMOS_MCP_ENABLE_WRITES: '1', DEMOS_DAILY_CAP_DEM: '1000',
    DEMOS_STATE_DIR: stateDir, DEMOS_KEYSTORE: keystorePath, DEMOS_KEYSTORE_PASSPHRASE: PASSPHRASE, DEMOS_RPC_URL: RPC_URL, DACS_DIRECTORY_ORIGIN: DIRECTORY_ORIGIN,
    DACS_TRUSTED_NODE_PUBLIC_KEY: trustedNode.publicKey, ...settings };
  const runtimeDeps = { fetchImpl: nodeFetch, now: clock.now, purchaseConfig: { trustedNode, approvalOrigin: 'https://buyer.example.invalid' } };
  const { purchaseConfig } = await createPurchaseRuntime(env, runtimeDeps);

  /** The client check around the page, with a note of each answer. */
  const noteAnswers = (page, signal) => {
    const wrapped = wrap(page, signal);
    if (!onAnswer) return wrapped;
    return { ...wrapped, async prepare(request) {
      const handle = await wrapped.prepare(request), number = links.length + 1;
      handle.decision.then(given => onAnswer(given, number, world), () => {});
      return handle;
    } };
  };
  /** `changes` are laid over the settings of this factory and `seams` over its parts. `create` may be the `createPurchaseFactory` of another copy of the runtime. */
  function openFactory({ stopWithClient: ownWrap = noteAnswers, changes = {}, seams = {}, create = createPurchaseFactory } = {}) {
    const disconnect = new AbortController(), config = Object.freeze({ ...purchaseConfig, ...changes });
    const shared = { fetchImpl: nodeFetch, directoryFetchImpl: directoryFetch, chainFetchImpl: nodeFetch, clock };
    const factory = create(config, { ...shared, stepFeeCeilings, terminal, disconnect, stopWithClient: ownWrap, exit: () => assert.fail('unexpected exit'), ...seams });
    t.after(() => factory.close());
    return { factory, disconnect, config };
  }
  // The seller answers over the connection of the newest factory, also one that the server built.
  const sellers = [], network = connector === 'real' ? await import('./seller-connector-hook.mjs') : null, connected = network?.sellers ?? doubles.sellers;
  if (network) for (const list of [network.requests, network.faults]) list.length = 0;
  // The service that reads a sent payment has a time limit for the seller, and asks the seller that the Start has met.
  observed.change.buildPurchaseService = (real, options) => { if (options.dacsProtocol.sellerRequestTimeoutMs === undefined) openSeller(options.admission); return real(options); };
  t.after(() => { connected.delete(SELLER_ORIGIN); doubles.agreements.clear(); assert.deepEqual(network?.faults ?? [], []); });
  function openSeller({ binding, currentLocal }) {
    const seller = createStartSeller({ party: SELLER, listings: new Map([[LISTING_ID, listing]]), binding, currentLocal, clock, origin: SELLER_ORIGIN, committed(jobId, anchored) {
      const { data, storageAddress, metadata } = anchored.content.data[1];
      const saved = { hash: metadata.contentHash, nativeAddress: storageAddress, createHash: anchored.hash, calls: {}, unread: false,
        commitment: { address: `dacs2:commitment:${jobId}`, contentHash: sha256Hex(`commitment ${data.jobId}`), signer: SELLER.claim, committedAt: new Date(clock.now()).toISOString(), anchored: { jobId, by: SELLER.claim } } };
      doubles.agreements.set(jobId, saved).set(fixedPriceAgreementLogicalAddress(jobId), saved);
    } });
    connected.set(SELLER_ORIGIN, seller);
    sellers.push(seller);
  }
  /** The tools of the real server over the same files, node and Directory. `more` is laid over its test input. `world.closeServer()` closes the newest one with its purchase parts, and `close()` of the tools their own. `own.terminal` takes the place of the shown pages, and `own.onElicit` hears each question to the client.
   * With `own.isAsStarted` the server has its purchase settings from the environment alone, as a started one has. */
  async function serverTools(more = {}, options, own = {}) {
    const server = await createBuyerServerFromEnv(env, { terminal: own.terminal ?? terminal, clock: clock.now, runtimeDeps: { ...runtimeDeps, purchaseConfig: own.isAsStarted ? undefined : { ...runtimeDeps.purchaseConfig, ...more },
      fetchImpl: (input, init) => new URL(input?.url ?? input).origin === DIRECTORY_ORIGIN ? directoryFetch(input, init) : nodeFetch(input, init) } });
    world.closeServer = () => server.close();
    return Object.assign(await connectTools(t, server, options, own.onElicit), { close: () => server.close() });
  }

  const markers = { 'KILL in the state folder': join(stateDir, 'KILL'), 'STOP in the state folder': join(stateDir, 'STOP'), 'KILL beside the keystore': join(keyDir, 'KILL') };
  world = { dir, stateDir, keyDir, keystorePath, clock, node, sigs, links, visits, env, runtimeDeps, purchaseConfig, markers, openFactory, serverTools, sellers, listing, locator,
    raise: name => writeFileSync(markers[name], ''), clear: name => rmSync(markers[name], { force: true }),
    request: { listingId: LISTING_ID, version: 1, seller: SELLER.claim }, reserved: () => new SpendLedger(`${keystorePath}.purchase-budget`, 10_000n * DEM, () => new Date(clock.now()), stateDir).keyedAll() };
  if (openInitial) Object.assign(world, openFactory());
  /** What left the wallet and what reached the node and the seller. */
  world.effects = () => ({ messages: sigs.messages, transactions: sigs.transactions, confirms: node.confirms, broadcasts: node.broadcasts, requests: sellers.reduce((sum, { requests }) => sum + requests.length, 0) });
  /** What another world needs to go on after this one, as plain data. */
  world.saved = () => ({ dir, startAt, elapsed: monotonic() - began, node, blocks, signed: { ...sigs } });
  /** The states of what the client's own journal has about each signed or sent artifact, in order. Every factory has to be closed. */
  world.records = async () => {
    const journal = openDurableWalletJournal({ path: `${keystorePath}.wallet-journal.sqlite`, mode: 'open' });
    try { return (await journal.entries()).map(([, value]) => value).filter(value => value?.state && value.artifactHash); } finally { journal.close(); }
  };
  return world;
}
