// Real-factory purchase start tests: createPurchaseFactory -> factory.get() -> adapter.buy() through Approval 1,
// the authenticated seller exchange, the CREATE approval page, broadcast/readback and seller commitment, with every
// member of dacsProtocol built by the factory itself. Also covers client disconnect and stopWithClient wiring.
import assert from 'node:assert/strict';
import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import fs, { chmodSync, closeSync, constants, cpSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { inspect } from 'node:util';
import { disableUsedStorages } from '../helpers/async-storages.mjs';
import { runEntry } from '../helpers/entry-child.mjs';
import { doubles } from '../helpers/purchase-doubles.mjs';

process.env.NODE_ENV = 'test';
process.env.DACS_TEST_ACTIVATION_FIXTURE = 'testnet-tp1';
await import('../helpers/activation-hook.mjs');

const { fixedPriceAgreementLogicalAddress, sha256Hex } = await import('@kynesyslabs/dacs');
const { PAID_WRITE_FEE_CEILING_OS } = await import('@kynesyslabs/dacs-client');
const { composeNodeWalletSession, createNodeTransportOwner } = await import('@kynesyslabs/dacs-client/node-wallet');
const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
const { DACS_SELLER_HTTP_PATHS, TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
const { entropyToMnemonic } = await import('@scure/bip39');
const { wordlist } = await import('@scure/bip39/wordlists/english.js');
const { encryptMnemonic, writeKeystore } = await import('../../../dist/keystore.js');
const { SpendLedger } = await import('../../dist/spend.js');
const { BLOCK_ONE_HASH } = await import('../helpers/block-one.mjs');
const { stepFeeCeilings } = await import('../../src/fee-ceilings.mjs');
const { createPurchaseFactory, createPurchaseRuntime, listingPortFor } = await import('../../src/runtime.mjs');
const { createPurchaseTools } = await import('../../src/buyer-adapter.mjs');
const { noteRefusal, OUTWARD_REFUSALS, toToolResult } = await import('../../src/seller-output.mjs');
const { createBuyerServerFromEnv, stopWithClient } = await import('../../src/server.mjs');
const { createApprovalTerminal } = await import('../../src/approval-terminal.mjs');
const { signEnrollmentAnswer, trustedNode } = await import('../helpers/enrollment-proof-fixture.mjs');
const { createStartSeller, signedListing } = await import('../helpers/start-seller.mjs');
const { KEPT } = await import('../helpers/start-checks.mjs');
const { connectTools, expectResult } = await import('../helpers/tool-client.mjs');
const { party } = await import('./purchase-world.mjs');
const { row: listingRow } = await import('./fixtures/listing.mjs');

const RPC_URL = 'https://rpc.example.invalid/';
const DIRECTORY_ORIGIN = 'https://directory.example.invalid';
const APPROVAL_ORIGIN = 'https://buyer.example.invalid';
const SELLER_ORIGIN = 'https://seller.example.com';
const LISTING_ID = 'fixture-report', OTHER_LISTING_ID = 'fixture-second-report';
const PASSPHRASE = 'TEST-factory-passphrase';
const BLOCK_TWO_HASH = 'ee41ad17448a9723b1040b41a4d375ab9071f5a9bcdd363bc22dba150faf1bd5';
const ENROLL_BLOCK = { height: 1200, blockHash: 'c'.repeat(64) };
const FIRST_BLOCK = 10;
const DEM = 1_000_000_000n;
const START = 1_793_102_400_000;
const SELLER = party('factory start seller');
const nativeFetch = globalThis.fetch;

const accepted = response => ({ result: 200, response, require_reply: false, extra: '' });
const reply = (url, body, status = 200) => Object.defineProperty(Response.json(body, { status }), 'url', { value: String(url) });
/** Copy a folder. A copied folder takes its mode from the umask, and the private stores refuse one that others can read. */
function copyPrivate(from, to) {
  cpSync(from, to, { recursive: true, preserveTimestamps: true });
  for (const folder of [to, ...readdirSync(to, { recursive: true, withFileTypes: true }).filter(each => each.isDirectory()).map(each => join(each.parentPath, each.name))]) chmodSync(folder, 0o700);
}
const savedFiles = realpathSync(mkdtempSync(join(tmpdir(), 'factory-start-saved-')));
after(() => rmSync(savedFiles, { recursive: true, force: true }));
const settle = promise => Promise.resolve(promise).then(value => ({ code: null, value }), error => ({ code: error?.code ?? error?.name, message: error?.message, error }));

/** Derive a deterministic buyer keystore through the client's own wallet loader (never preloading demosdk). */
async function createBuyerKeystore(dir, fetchImpl, clock, keystorePath) {
  const phrase = entropyToMnemonic(new Uint8Array(32).fill(5), wordlist);
  const key = new TextEncoder().encode(phrase);
  const bootDir = join(dir, 'boot');
  mkdirSync(bootDir, { recursive: true, mode: 0o700 });
  const owner = createNodeTransportOwner({ endpoint: RPC_URL, transportAuthority: 'dacs-stdio-buyer', fetchImpl });
  const journal = openDurableWalletJournal({ path: join(bootDir, 'boot.sqlite'), mode: 'create' });
  let bootstrap;
  try {
    bootstrap = await composeNodeWalletSession({
      owner, journal, key, identityRecord: TP1_APPROVED_IDENTITY_RECORD, clock,
      stopped: () => false, feeCeilingOs: PAID_WRITE_FEE_CEILING_OS,
      listings: { isRegistered: () => false }, purchases: { findByJobId: () => null },
      participantImplementations: { entriesFor: () => [] }, approve: async () => false,
    });
    const address = bootstrap.wallet.getPublicAccount().address;
    writeKeystore(keystorePath, encryptMnemonic(phrase, PASSPHRASE, { N: 2 ** 14, address }));
    return { keystorePath, address };
  } finally {
    key.fill(0);
    await bootstrap?.close();
    journal.close();
    await owner.close();
    rmSync(bootDir, { recursive: true, force: true });
  }
}

/** Count wallet key signatures (both message signs and transaction signs) without weakening anything. `onMessageSigned(count)` runs right after each message signature. */
async function countWalletSignatures(t, onMessageSigned) {
  const { Demos } = await import('@kynesyslabs/demosdk/websdk');
  const proto = Object.getPrototypeOf(new Demos().crypto);
  const origTxSign = Demos.prototype.sign;
  const origMsgSign = Demos.prototype.signMessage;
  const origKeySign = proto.sign;
  const txScope = new AsyncLocalStorage();
  const counts = { messages: 0, transactions: 0 };
  t.mock.method(Demos.prototype, 'sign', function countedTx(...args) {
    return txScope.run(true, () => Reflect.apply(origTxSign, this, args));
  });
  t.mock.method(Demos.prototype, 'signMessage', function countedMsg(...args) {
    const count = ++counts.messages, signing = Reflect.apply(origMsgSign, this, args);
    return onMessageSigned ? signing.then(signed => { onMessageSigned(count); return signed; }) : signing;
  });
  t.mock.method(proto, 'sign', function countedKey(...args) {
    if (txScope.getStore()) counts.transactions++;
    return Reflect.apply(origKeySign, this, args);
  });
  return counts;
}

/**
 * Stand up a real purchase factory with a scripted node, Directory and seller.
 * Every member of `dacsProtocol` is built by `createPurchaseFactory` itself.
 * `password({dir, stateDir})` returns the settings that say where the keystore's password is. With `isDefaultKeystore` the keystore lies where
 * the server looks for it when `DEMOS_KEYSTORE` is unset. `settings` replaces single settings of the environment. `saved` is what `keep()` of
 * another world gave: this one goes on from there, over its own copy of the files, the node and the counts, and with another seller connection.
 */
async function createFactoryWorld(t, {
  password = () => ({ DEMOS_KEYSTORE_PASSPHRASE: PASSPHRASE }),
  isDefaultKeystore = false,
  settings = {},
  answer = () => 'approve',
  onPagePrepared = null,
  onBroadcast = null,
  onMessageSigned = null,
  wrapStopWithClient = null,
  nodeMode = 'answer',
  saved = null,
} = {}) {
  // The world before this one is done.
  disableUsedStorages();
  // The saved files name their own paths, so a copy lies where they were. The tests of this file run one after another.
  const dir = saved?.dir ?? realpathSync(mkdtempSync(join(tmpdir(), 'factory-start-')));
  if (saved) copyPrivate(saved.files, dir);
  chmodSync(dir, 0o700);
  const stateDir = join(dir, 'state');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const began = performance.now();
  let offset = saved?.offset ?? 0;
  // Clock moves at real pace with performance.now() so the approval guard's two-clock check stays aligned.
  const clock = { now: () => Math.floor(START + (performance.now() - began) + offset) };
  t.mock.method(Date, 'now', clock.now);
  if (!saved) new SpendLedger(stateDir, 10_000n * DEM, () => new Date(clock.now())).setUserLimit(1_000n * DEM);

  const listings = new Map([LISTING_ID, OTHER_LISTING_ID].map(listingId => [listingId, signedListing(SELLER, { listingId, origin: SELLER_ORIGIN, now: START })]));
  const locatorOf = listingId => `stor-${sha256Hex(`${SELLER.claim} ${listingId} factory`).slice(0, 40)}`;
  const listingAt = address => listings.get([...listings.keys()].find(id => locatorOf(id) === address));
  const blocks = structuredClone(saved?.blocks ?? []);
  const node = {
    nonce: 7,
    height: FIRST_BLOCK,
    networkFee: 1,
    rpcFee: 0,
    mode: nodeMode,
    confirms: 0,
    broadcasts: 0,
    applied: [],
    proofs: [],
    ...structuredClone(saved?.node),
    /** Puts the last transaction that the node took and did not show into a block, as `change` leaves it. */
    include(change = signed => signed) {
      const number = Math.max(node.height + 1, FIRST_BLOCK);
      blocks.push({ signed: change(structuredClone(broadcastOf(node.applied.at(-1)))), number, timestamp: Math.floor(clock.now() / 1000) });
      node.height = number;
    },
  };

  const broadcastOf = data => data?.response?.data?.transaction ?? data;
  const programOf = ({ signed: { hash, content } }) => {
    const { data, metadata, programName, storageAddress } = content.data[1];
    return { success: true, storageAddress, programName, owner: content.from, data, metadata, createdByTx: hash, interactionTxs: [hash] };
  };
  let statusReads = saved?.statusReads ?? 0;

  async function nodeFetch(input, init) {
    const url = new URL(input?.url ?? input);
    const progLocator = url.pathname.split('/storage-program/')[1];
    if (progLocator) {
      const listing = listingAt(progLocator);
      if (listing) return reply(url, { success: true, storageAddress: progLocator, owner: SELLER.address, data: listing });
      const prog = blocks.map(programOf).find(({ storageAddress }) => storageAddress === progLocator);
      return reply(url, prog ?? { success: false }, prog ? 200 : 404);
    }
    const { method, params: [{ message, extra, data }] } = JSON.parse(init.body);
    node.onMessage?.(message ?? extra);
    if (method === 'execute') {
      if (extra === 'confirmTx') node.confirms++;
      if (extra === 'broadcastTx') {
        node.broadcasts++;
        node.applied.push(data);
        node.nonce++;
        const number = Math.max(node.height + 1, FIRST_BLOCK);
        if (!['lost', 'hidden'].includes(node.mode)) {
          blocks.push({ signed: structuredClone(broadcastOf(data)), number, timestamp: Math.floor(clock.now() / 1000) });
          node.height = number;
        }
        onBroadcast?.(node);
        if (node.mode === 'lost') throw new TypeError('fetch failed');
      }
      return reply(url, accepted({ data: { valid: true, message: 'fixture', gas_operation: null, transaction: data } }));
    }
    if (method !== 'nodeCall') return reply(url, { result: 400, response: 'error', require_reply: false, extra: '' });
    if (message === 'getBlockByNumber') {
      const n = data.blockNumber;
      // The pinned enrollment reader observes block 0 without reviewed Node2 fallback, while admission requires the
      // literal-error fallback or id: 1. Serve the Node2 400 fallback to admission and the plain block-0 record to SDK readers.
      if (n === 0) {
        return Object.keys(init?.headers ?? {})[0] === 'content-type'
          ? reply(url, { result: 400, response: 'error', extra: 'Block number not provided', require_reply: false })
          : reply(url, accepted({ number: 0, status: 'confirmed', hash: TP1_APPROVED_IDENTITY_RECORD.chainIdentity }));
      }
      if (n === '0') return reply(url, accepted({ number: 0, hash: TP1_APPROVED_IDENTITY_RECORD.chainIdentity }));
      if (n === 1 || n === 2) {
        const hashes = [TP1_APPROVED_IDENTITY_RECORD.chainIdentity, BLOCK_ONE_HASH, BLOCK_TWO_HASH];
        return reply(url, accepted({
          id: n + 1, number: n, hash: hashes[n], status: 'confirmed', proposer: '', next_proposer: '', validation_data: {}, attrs: {},
          content: {
            previousHash: hashes[n - 1], timestamp: 1_792_496_197, ordered_transactions: [], encrypted_transactions_hashes: {},
            per_address_transactions: {}, web2data: {}, peerlist: [], l2ps_partecipating_nodes: {}, l2ps_banned_nodes: {}, native_tables_hashes: {},
          },
        }));
      }
      if (n === ENROLL_BLOCK.height) return reply(url, accepted({ number: ENROLL_BLOCK.height, hash: ENROLL_BLOCK.blockHash }));
      const blk = blocks.find(({ number }) => number === n);
      if (blk) {
        return reply(url, accepted({
          number: blk.number, status: 'confirmed', hash: sha256Hex('block-' + blk.number),
          content: { timestamp: blk.timestamp, ordered_transactions: [blk.signed.hash] },
          // Only a CREATE names its chain. A block has its chain either way.
          validation_data: { chainIdentity: blk.signed.content.chainIdentity ?? TP1_APPROVED_IDENTITY_RECORD.chainIdentity },
        }));
      }
      return reply(url, { result: 400, response: 'error', require_reply: false, extra: 'unknown block' });
    }
    if (message === 'getLastBlockNumber') return reply(url, accepted(node.height));
    if (message === 'getAddressNonce') return reply(url, accepted(node.nonce));
    if (message === 'getAddressInfo') return reply(url, accepted({ balance: String(10n ** 20n) }));
    if (message === 'getNetworkParameters') return reply(url, accepted({ networkFee: node.networkFee, rpcFee: node.rpcFee, additionalFee: 0 }));
    if (message === 'getNetworkInfo') return reply(url, accepted({ chainId: 1, forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } } }));
    if (message === 'getStorageProgram') {
      const listing = listingAt(data?.storageAddress);
      if (listing) return reply(url, accepted({ storageAddress: data.storageAddress, owner: SELLER.address, data: listing }));
      return reply(url, accepted(null));
    }
    if (message === 'getParticipantEnrollmentProof') {
      const { version, ...request } = data;
      assert.equal(version, 1);
      node.proofs.push(request);
      return reply(url, signEnrollmentAnswer({ request, block: ENROLL_BLOCK }));
    }
    if (message === 'searchStoragePrograms') {
      const found = blocks.map(programOf).filter(({ programName }) => programName === data.query)
        .map(({ storageAddress, programName }) => ({ storageAddress, programName }));
      return reply(url, accepted(found));
    }
    if (message === 'getTransactionStatus') {
      const found = blocks.find(({ signed }) => signed.hash === data.hash);
      if (found) return reply(url, accepted({ state: 'included', blockNumber: found.number }));
      if (++statusReads >= 3) throw new TypeError('fetch failed');
      return reply(url, accepted({ state: 'unknown' }));
    }
    if (message === 'getTxByHash') {
      const found = blocks.find(({ signed }) => signed.hash === data.hash);
      return reply(url, accepted(found ? { ...found.signed, blockNumber: found.number, status: 'confirmed' } : null));
    }
    throw new Error(`unexpected node message: ${message}`);
  }

  /** The same node over the connection that carries the wallet's own reads. Its answers are marked with `mark` while there is one. */
  const ownerFetch = async (input, init) => {
    const answer = await nodeFetch(input, init);
    if (node.mark !== undefined) answer.headers.set('x-dacs-simulation', node.mark);
    return answer;
  };

  async function directoryFetch(input) {
    const url = new URL(input?.url ?? input);
    const summaries = () => [...listings].map(([id, listing]) => listingRow(listing, {
      anchor: { kind: 'storage-program', locator: locatorOf(id) },
      catalogObservedAt: START - 3_600_000,
      offering: { title: listing.offering.title },
      pricing: { kind: 'fixed' },
    }));
    if (url.pathname === `/api/dacs/sellers/${encodeURIComponent(SELLER.claim)}`) {
      return reply(url, { identity: listings.get(LISTING_ID).seller.identity, reputation: {}, deals: [], listings: summaries() });
    }
    const named = listings.get(/^\/api\/dacs\/listings\/([^/]+)\/1$/.exec(url.pathname)?.[1]);
    if (named && url.searchParams.get('seller') === SELLER.claim) return reply(url, named);
    if (url.pathname === '/api/dacs/listings') return reply(url, { listings: summaries() });
    return reply(url, { error: 'not_found' }, 404);
  }

  t.mock.method(globalThis, 'fetch', (input, init) => {
    const origin = new URL(input?.url ?? input).origin;
    if (origin === new URL(RPC_URL).origin) return nodeFetch(input, init);
    return nativeFetch(input, init);
  });

  const { keystorePath, address } = saved ?? await createBuyerKeystore(dir, nodeFetch, clock, isDefaultKeystore ? join(stateDir, 'wallet.keystore.json') : join(dir, 'buyer.keystore'));
  const sigs = Object.assign(await countWalletSignatures(t, onMessageSigned), saved?.sigs);
  const disconnect = new AbortController();
  const links = [...saved?.links ?? []], visits = [];
  const terminal = createApprovalTerminal({
    openSync: () => 9,
    writeSync(_fd, link) {
      links.push(link);
      const kind = links.length === 1 ? 'start' : 'anchor';
      // Visit once the link is active on the next tick.
      const visit = Promise.resolve().then(async () => {
        const html = await (await nativeFetch(link)).text();
        const action = await answer({ kind, number: links.length, link, html, disconnect, node });
        if (action === 'approve' || action === 'deny') {
          await nativeFetch(`${link}/${action}`, { method: 'POST', headers: { origin: new URL(link).origin } });
        }
      }).catch(() => {});
      visits.push(visit);
      return Buffer.byteLength(link);
    },
    closeSync() {},
  });

  const env = {
    DACS_BUYER_WALLET_MODE: 'keystore',
    DEMOS_NETWORK: 'testnet',
    DEMOS_WALLET_MODE: 'purchase-only',
    DEMOS_MCP_ENABLE_WRITES: '1',
    DEMOS_DAILY_CAP_DEM: '1000',
    DEMOS_STATE_DIR: stateDir,
    ...(!isDefaultKeystore && { DEMOS_KEYSTORE: keystorePath }),
    ...password({ dir, stateDir }),
    DEMOS_RPC_URL: RPC_URL,
    DACS_DIRECTORY_ORIGIN: DIRECTORY_ORIGIN,
    ...settings,
  };
  const runtimeDeps = {
    fetchImpl: nodeFetch,
    now: clock.now,
    purchaseConfig: { trustedNode, approvalOrigin: APPROVAL_ORIGIN },
  };
  const { purchaseConfig } = await createPurchaseRuntime(env, runtimeDeps);
  let asked = 0;
  const answerFetch = (input, init) => { asked++; return new URL(input?.url ?? input).origin === DIRECTORY_ORIGIN ? directoryFetch(input) : nodeFetch(input, init); };
  /** The tools of the real server over the same files, node and Directory. */
  const serverTools = async () => connectTools(t, await createBuyerServerFromEnv(env, { terminal, clock: clock.now, runtimeDeps: { ...runtimeDeps, fetchImpl: answerFetch } }));
  /** Runs jobs of entry-child.mjs in another process, over the same files, node and Directory. */
  async function inChild({ jobs, reported }) {
    const relay = createServer(async (request, response) => {
      const { url, init } = JSON.parse(Buffer.concat(await request.toArray()).toString());
      const answered = await answerFetch(url, init).catch(() => null);
      response.writeHead(answered?.status ?? 599).end(answered && await answered.text());
    });
    await new Promise(resolve => relay.listen(0, '127.0.0.1', resolve));
    try {
      return await runEntry({ jobs: jobs.map(job => ({ env, ...job })), reported, watched: [dir], startAt: clock.now(), relay: `http://127.0.0.1:${relay.address().port}/`, trustedNode, approvalOrigin: APPROVAL_ORIGIN });
    } finally { relay.closeAllConnections(); await new Promise(resolve => relay.close(resolve)); }
  }

  const stopFn = wrapStopWithClient
    ? (page, signal) => wrapStopWithClient(stopWithClient(page, signal), page, signal)
    : onPagePrepared
      ? (page, signal) => {
          const wrapped = stopWithClient(page, signal);
          return {
            ...wrapped,
            async prepare(input) {
              const handle = await wrapped.prepare(input);
              onPagePrepared(handle, input, disconnect);
              return handle;
            },
          };
        }
      : stopWithClient;

  const seams = {
    fetchImpl: ownerFetch,
    directoryFetchImpl: directoryFetch,
    chainFetchImpl: nodeFetch,
    clock,
    stepFeeCeilings,
    terminal,
    disconnect,
    stopWithClient: stopFn,
    exit: () => assert.fail('unexpected exit'),
  };
  const factory = createPurchaseFactory(purchaseConfig, seams);
  t.after(() => factory.close());
  /** A further factory over the same files, node and Directory, with a client that is there. The seller answers over its connection from now on. */
  async function anotherFactory() {
    const settings = Object.freeze({ ...purchaseConfig }), next = createPurchaseFactory(settings, { ...seams, disconnect: new AbortController() });
    t.after(() => next.close());
    world.seller = await openSeller(portOf(settings));
    return next;
  }

  const portOf = settings => listingPortFor(settings, { fetchImpl: ownerFetch, directoryFetchImpl: directoryFetch, chainFetchImpl: nodeFetch, clock }), port = portOf(purchaseConfig);
  async function openSeller(from) {
    const { binding, owner: transportOwner } = await from.ready(), opened = createStartSeller({
      party: SELLER,
      listings,
      binding,
      currentLocal: transportOwner.currentLocal,
      clock,
      origin: SELLER_ORIGIN,
      committed(jobId, anchored) {
        const { data, storageAddress, metadata } = anchored.content.data[1];
        const saved = {
          hash: metadata.contentHash,
          nativeAddress: storageAddress,
          createHash: anchored.hash,
          calls: {},
          unread: false,
          commitment: {
            address: `dacs2:commitment:${jobId}`,
            contentHash: sha256Hex(`commitment ${data.jobId}`),
            signer: SELLER.claim,
            committedAt: new Date(clock.now()).toISOString(),
            anchored: { jobId, by: SELLER.claim },
          },
        };
        doubles.agreements.set(jobId, saved).set(fixedPriceAgreementLogicalAddress(jobId), saved);
      },
    });
    doubles.sellers.set(SELLER_ORIGIN, opened);
    return opened;
  }
  const seller = await openSeller(port);
  for (const [address, agreement] of structuredClone(saved?.agreements ?? [])) doubles.agreements.set(address, agreement);
  t.after(() => {
    doubles.sellers.delete(SELLER_ORIGIN);
    doubles.agreements.clear();
  });

  const request = { listingId: LISTING_ID, version: 1, seller: SELLER.claim };
  /** Everything that another world needs to go on from here. Call it once the factory is closed. */
  function keep() {
    const files = join(savedFiles, basename(dir)), state = Object.fromEntries(Object.entries(node).filter(([, value]) => typeof value !== 'function'));
    copyPrivate(dir, files);
    return structuredClone({ dir, files, keystorePath, address, offset: Math.ceil(clock.now() - START) + 1, blocks, node: state, statusReads, sigs, links, agreements: [...doubles.agreements] });
  }
  const budgetLedger = () => new SpendLedger(`${keystorePath}.purchase-budget`, 10_000n * DEM, () => new Date(clock.now()), stateDir);
  const world = { dir, stateDir, keystorePath, address, clock, node, sigs, seller, factory, port, disconnect, links, visits, request, env, purchaseConfig, budgetLedger, serverTools, inChild, anotherFactory, asked: () => asked, keep, advance(ms) { offset += ms; } };
  return world;
}

/** Once the seller has the recorded order, the node names no network fee. So the payment step stops before its page, and the purchase stays open. */
async function buyUpToPayment(w) {
  w.node.onMessage = message => { if (message === 'getNetworkParameters' && w.seller.requests.includes(DACS_SELLER_HTTP_PATHS.commitments)) throw new TypeError('fetch failed'); };
  try { return await (await w.factory.get()).adapter.buy(w.request); } finally { w.node.onMessage = null; }
}
/** A purchase whose order is recorded, and whose payment nobody was asked for. */
async function recordOrder(t) {
  const w = await createFactoryWorld(t), view = await buyUpToPayment(w);
  await Promise.allSettled(w.visits);
  return { w, view };
}
const prepared = new Map();
/**
 * What `prepare` resolves, with its factory closed and `w` a world of this test alone. `prepare` runs once for all the tests that name it: each of them
 * goes on over its own copy of the files, the node, the seller's Agreements and the counts. The rest of the answer is plain data.
 */
async function preparedWorld(t, prepare) {
  if (!prepared.has(prepare)) prepared.set(prepare, (async () => {
    const { w, ...facts } = await prepare(t);
    await w.factory.close();
    const saved = w.keep();
    rmSync(w.dir, { recursive: true, force: true });
    t.mock.restoreAll();
    return { saved, facts: structuredClone(facts) };
  })());
  const { saved, facts } = await prepared.get(prepare);
  return { ...structuredClone(facts), w: await createFactoryWorld(t, { saved }) };
}
const NO_PASSWORD = {
  code: 'keystore_passphrase_unavailable',
  message: 'The password of your keystore could not be read. Name a file that only you can read (chmod 600) in DEMOS_KEYSTORE_PASSPHRASE_FILE, or set DEMOS_KEYSTORE_PASSPHRASE, and restart the server. The refused step opened no wallet and sent nothing.',
};
/** Put this text into a fresh file with exactly these permissions. */
function putFile(path, text, mode = 0o600) {
  rmSync(path, { recursive: true, force: true });
  writeFileSync(path, text);
  chmodSync(path, mode);
}
/** Everything this process writes from now on, as `{stdout, stderr}`. It is still written. The test runner writes its own messages to stdout. */
function watchOutput(t) {
  const seen = { stdout: '', stderr: '' };
  for (const name of Object.keys(seen)) {
    const { write } = process[name];
    t.mock.method(process[name], 'write', function written(chunk, ...rest) { seen[name] += Buffer.from(chunk); return Reflect.apply(write, this, [chunk, ...rest]); });
  }
  return seen;
}

test('a real purchase runs through createPurchaseFactory up to the confirmed payment with no test-supplied dacsProtocol members', async t => {
  let built = null, atPay = null;
  const w = await createFactoryWorld(t, { answer({ number, node }) {
    // The third page asks for the payment. The order is recorded by then.
    if (number === 3) atPay = { op: built.readers.operation(w.budgetLedger().keyedAll()[0].purchaseId), effects: [w.sigs.transactions, node.confirms, node.broadcasts] };
    return 'approve';
  } });
  built = await w.factory.get();
  assert.equal(w.factory.built(), true);
  assert.deepEqual(Object.keys(built), ['adapter', 'reconciliation', 'readers']);

  const answer = await settle(built.adapter.buy(w.request));
  await Promise.allSettled(w.visits);

  assert.equal(answer.code, null, answer.message);
  const view = answer.value, { op, effects } = atPay;
  assert.equal(op.id, view.purchaseId);
  assert.equal(op.status, 'awaiting_approval');
  assert.ok(op.state.protocol.agreement?.anchorReceipt, 'Agreement CREATE receipt is recorded');
  assert.ok(op.state.protocol.sellerReceipt, 'seller commitment receipt is recorded');
  assert.deepEqual(effects, [1, 1, 1], 'exactly one CREATE transaction signed and sent before the payment is asked');
  assert.ok(w.seller.requests.includes(DACS_SELLER_HTTP_PATHS.context), 'seller context step succeeded');
  assert.ok(w.node.proofs.length >= 1, 'enrollment proof was verified through the factory');
  assert.deepEqual([view.status, view.outcome.code, view.outcome.retry, view.next], ['settled_verified', 'settled_verified', 'none', 'none'], JSON.stringify(view));
  const paid = w.budgetLedger().keyedAll().find(row => row.stage === 'payment');
  assert.deepEqual(paid.settlements.at(-1)?.retained ?? paid.remaining, paid.parts, 'the whole amount stays counted');
  assert.deepEqual([w.links.length, w.sigs.transactions, w.node.confirms, w.node.broadcasts], [4, 2, 2, 2], 'four pages, and exactly one payment signed and sent');
  assert.equal(journalOf(w).approvals[view.purchaseId][2].closed, true, 'the approval of a confirmed payment is closed');

  await w.factory.close();
  assert.equal(w.factory.built(), false);
  assert.equal(readdirSync(w.dir).includes('buyer.keystore.purchase-lock'), false);
});

test('a new block right after the claim of an order record ends that purchase in the real factory, and the next one goes through', async t => {
  const w = await createFactoryWorld(t), { adapter } = await w.factory.get(), sent = () => [w.sigs.transactions, w.node.confirms, w.node.broadcasts];
  const claims = () => Object.values(JSON.parse(readFileSync(`${w.keystorePath}.purchases.json`, 'utf8')).useIntents ?? {}).map(slots => slots['1:anchor-create']?.writeState);
  w.node.onMessage = () => { if (claims()[0] === 'claimed') { w.node.onMessage = null; w.node.height++; } };
  const first = await settle(adapter.buy(w.request));
  assert.deepEqual([first.code, first.value?.status, first.value?.next, claims(), sent(), w.node.onMessage], [null, 'agreement_rejected', 'none', ['unsent'], [0, 0, 0], null], first.message);
  const next = await settle(adapter.buy({ ...w.request, newPurchase: true }));
  assert.deepEqual([next.code, next.value?.status, claims().sort(), sent()], [null, 'settled_verified', ['issued', 'unsent'], [2, 2, 2]], next.message);
  await Promise.allSettled(w.visits);
});

/** Change the node on the page with this number. The fourth page asks about the exact payment, right before it is sent. */
const onPage = (page, change) => ({ answer({ number, node }) { if (number === page) change(node); return 'approve'; } });
for (const [name, options] of Object.entries({
  'the node takes and never shows': onPage(4, node => { node.mode = 'hidden'; }),
  'is sent without an answer of the node': onPage(4, node => { node.mode = 'lost'; }),
  // The answer to the send is the first one with the mark.
  'the node shows only in answers marked as simulated': { onBroadcast(node) { if (node.broadcasts === 2) node.mark = 'fixture'; } },
  'the node shows only in answers with an empty mark': { onBroadcast(node) { if (node.broadcasts === 2) node.mark = ''; } },
})) {
  test(`a payment that ${name} stays unknown, keeps its whole amount and refuses the next purchase`, async t => {
    const w = await createFactoryWorld(t, options);
    const { adapter } = await w.factory.get(), { code, value: view } = await settle(adapter.buy(w.request));
    await Promise.allSettled(w.visits);
    assert.equal(code, null);
    assert.ok(['broadcast_reported', 'payment_uncertain'].includes(view.status), JSON.stringify(view));
    assert.deepEqual([view.outcome.class, view.outcome.retry, view.next, view.message], ['unknown', 'none', 'none', KEPT], JSON.stringify(view));
    assert.deepEqual([w.links.length, w.sigs.transactions, w.node.broadcasts], [4, 2, 2]);
    const amounts = () => w.budgetLedger().keyedAll().map(({ purchaseId, stage, released, remaining, parts }) => [purchaseId, stage, released, remaining, parts]);
    const kept = amounts().find(([, stage]) => stage === 'payment');
    assert.deepEqual([kept[2], kept[3]], [false, kept[4]], 'the whole amount stays reserved');

    const next = await settle(adapter.buy({ ...w.request, newPurchase: true }));
    assert.deepEqual([next.code, next.error?.details?.blockingPurchaseId], ['purchase_wallet_blocked', view.purchaseId], inspect(next));
    assert.deepEqual([w.links.length, w.sigs.transactions, w.node.broadcasts, amounts().length], [4, 2, 2, 2], 'nobody was asked, and nothing was signed, sent or reserved');
    assert.deepEqual(amounts().find(([, stage]) => stage === 'payment'), kept);
  });
}

// Up to the page of the order record nothing was given out for sending, so both amounts are free again. From the recorded order on they stay.
for (const [page, name, isKept] of [[1, 'the purchase', false], [2, 'the order record', false], [3, 'the payment', true], [4, 'the exact payment', true]]) {
  test(`a connection whose answers are marked as simulated from the page of ${name} on signs and sends nothing more`, async t => {
    let sent;
    const w = await createFactoryWorld(t, onPage(page, node => { node.mark = 'fixture'; sent = leftWallet(w); }));
    const { adapter } = await w.factory.get(), { code, value: view } = await settle(adapter.buy(w.request));
    await Promise.allSettled(w.visits);
    assert.deepEqual([w.links.length, leftWallet(w)], [page, sent], inspect({ code, view }));
    const [id] = Object.keys(journalOf(w).approvals), rows = w.budgetLedger().keyedAll().filter(row => row.purchaseId === id && row.stage === 'payment');
    assert.deepEqual([rows.length, rows[0]?.released, journalOf(w).useIntents[id]?.['2:payment']?.writeState], [1, !isKept, page === 4 ? 'approved' : undefined]);
    assert.equal((await savedStatus(w, id)).message?.endsWith(KEPT) ?? false, isKept);
    assert.doesNotMatch(JSON.stringify(view ?? null), /settled|broadcast/);
  });
}

const UNKNOWN_PAYMENT = ['payment_handoff', 'broadcast_reported', 'payment_uncertain'];
/** The view of `dacs_purchase_status` on the real server, which reads the saved records alone. */
const savedStatus = async (w, purchaseId) => (await (await w.serverTools())('dacs_purchase_status', { purchaseId })).structuredContent;
/** Everything that left this wallet: message signatures, transaction signatures, confirm requests and broadcasts. */
const leftWallet = w => [w.sigs.messages, w.sigs.transactions, w.node.confirms, w.node.broadcasts];
const journalOf = w => JSON.parse(readFileSync(`${w.keystorePath}.purchases.json`, 'utf8'));
const paymentMarkOf = (w, purchaseId) => journalOf(w).entries[purchaseId].payment;
/** A purchase whose payment was sent once and has no result. `change` runs on the page of the exact payment, `onSent` right after the send. */
async function buyUnconfirmed(t, { change = node => { node.mode = 'hidden'; }, onSent = () => {} } = {}) {
  const w = await createFactoryWorld(t, { answer({ number, node }) { if (number === 4) change(node); return 'approve'; }, onBroadcast(node) { if (node.broadcasts === 2) onSent(w); } });
  const { adapter } = await w.factory.get(), first = await settle(adapter.buy(w.request)), purchaseId = first.value?.purchaseId;
  await Promise.allSettled(w.visits);
  assert.ok(UNKNOWN_PAYMENT.includes(first.value?.status), inspect(first));
  assert.deepEqual([w.sigs.transactions, w.node.broadcasts, paymentMarkOf(w, purchaseId)], [2, 2, 'issued']);
  return { w, adapter, purchaseId, sent: leftWallet(w) };
}
/** A payment that was sent once and that the node took and never showed, for a server that starts after it. */
async function sendUnconfirmed(t) {
  const { w, purchaseId, sent } = await buyUnconfirmed(t);
  return { w, purchaseId, sent };
}
/** The purchase is shown as paid, its amount counts once and its wallet is free, with nothing signed or sent for it since `sent`. */
async function assertPaidOnce({ w, purchaseId, sent }, adapter) {
  const view = await adapter.status(purchaseId), rows = w.budgetLedger().keyedAll().filter(row => row.purchaseId === purchaseId && row.stage === 'payment');
  assert.deepEqual([view.status, view.outcome.code, paymentMarkOf(w, purchaseId)], ['settled_verified', 'settled_verified', 'done'], JSON.stringify(view));
  assert.equal((await savedStatus(w, purchaseId)).message, null, 'the amount of a paid purchase is not reserved any more');
  assert.deepEqual([rows.length, rows[0].settlements.length, rows[0].settlements[0].retained], [1, 1, rows[0].parts], 'the whole amount stays counted, once');
  assert.equal(journalOf(w).approvals[purchaseId][2].closed, true, 'the approval of the payment is closed');
  assert.deepEqual(leftWallet(w), sent, 'nothing was signed or sent again');
}
/** The purchase stays unknown with its whole amount, nothing is signed or sent, and no other purchase starts. */
async function assertStaysHeld({ w, purchaseId, sent }, adapter) {
  assert.equal(journalOf(w).approvals[purchaseId][2].closed, false);
  const view = await adapter.status(purchaseId), pages = w.links.length, kept = w.budgetLedger().keyedAll().find(row => row.purchaseId === purchaseId && row.stage === 'payment');
  assert.ok(UNKNOWN_PAYMENT.includes(view.status), JSON.stringify(view));
  assert.deepEqual([view.outcome.class, paymentMarkOf(w, purchaseId), kept.released, kept.remaining], ['unknown', 'issued', false, kept.parts]);
  assert.equal((await savedStatus(w, purchaseId)).message, KEPT);
  const next = await settle(adapter.buy({ ...w.request, newPurchase: true }));
  assert.deepEqual([next.code, next.error?.details?.blockingPurchaseId], ['purchase_wallet_blocked', purchaseId], inspect(next));
  assert.deepEqual([leftWallet(w), w.links.length], [sent, pages], 'nobody was asked, and nothing was signed or sent');
}
async function assertNextIsPaid({ w, sent }, adapter) {
  w.node.mode = 'answer';
  const next = await settle(adapter.buy({ ...w.request, listingId: OTHER_LISTING_ID }));
  await Promise.allSettled(w.visits);
  assert.deepEqual([next.code, next.value?.status], [null, 'settled_verified'], inspect(next));
  assert.deepEqual(leftWallet(w).slice(1), sent.slice(1).map(count => count + 2), 'one order record and one payment more');
}

for (const [name, buy] of Object.entries({
  'the node shows late': t => preparedWorld(t, sendUnconfirmed),
  'was sent without an answer of the node': t => buyUnconfirmed(t, { change: node => { node.mode = 'lost'; } }),
  'was sent right before the client left': t => buyUnconfirmed(t, { onSent: w => w.disconnect.abort() }),
})) {
  test(`a payment that ${name} is confirmed at the next start, and the next purchase goes through`, async t => {
    const bought = await buy(t), { w } = bought;
    await w.factory.close();
    w.node.include();
    const { adapter } = await (await w.anotherFactory()).get();
    await assertPaidOnce(bought, adapter);
    assert.deepEqual(w.seller.requests, [], 'the start sent the seller nothing');
    await assertNextIsPaid(bought, adapter);
  });
}

test('a payment that the node shows after the approved time is still confirmed at the next start, and the seller is sent nothing', async t => {
  const bought = await preparedWorld(t, sendUnconfirmed), { w } = bought;
  w.advance(25 * 3_600_000);
  w.node.include();
  const { adapter } = await (await w.anotherFactory()).get();
  await assertPaidOnce(bought, adapter);
  assert.deepEqual(w.seller.requests, []);
});

test('a repeat while the payment is being sent answers at once and signs and sends nothing', async t => {
  let repeat = null, isOpen = true;
  // Bound here, so the repeat is a call of its own as another tool call is, and not one from inside the payment.
  const ask = AsyncResource.bind(world => settle(world.factory.get().then(({ adapter }) => adapter.buy(world.request))).then(answer => ({ ...answer, isFirstOpen: isOpen })));
  const { w, purchaseId } = await buyUnconfirmed(t, { onSent(world) { repeat = ask(world); } });
  isOpen = false;
  const { value, isFirstOpen } = await repeat;
  assert.deepEqual([value?.purchaseId, value?.outcome.class, isFirstOpen], [purchaseId, 'unknown', true]);
  assert.deepEqual(leftWallet(w).slice(1), [2, 2, 2]);
});

for (const [name, setup] of Object.entries({
  'the node shows late': {},
  'was sent without an answer of the node': { change: node => { node.mode = 'lost'; } },
})) {
  test(`a payment that ${name} is confirmed by a repeat of its purchase, and the next purchase goes through`, async t => {
    const bought = await buyUnconfirmed(t, setup), { w, adapter } = bought, early = await adapter.buy(w.request);
    assert.deepEqual([early.purchaseId, early.outcome.class], [bought.purchaseId, 'unknown'], JSON.stringify(early));
    await assertStaysHeld(bought, adapter);
    w.node.include();
    const requests = w.seller.requests.length, view = await adapter.buy(w.request);
    assert.deepEqual([view.purchaseId, view.status], [bought.purchaseId, 'settled_verified'], JSON.stringify(view));
    // The client tells the seller of a proven payment, as after a payment that is confirmed in its own call. The wallet signs nothing for that.
    assert.deepEqual(w.seller.requests.slice(requests), [DACS_SELLER_HTTP_PATHS.payments]);
    await assertPaidOnce(bought, adapter);
    await assertNextIsPaid(bought, adapter);
  });
}

test('a payment that is still not in a block, or cannot be read, stays held at a start, and a later start confirms it', async t => {
  const bought = await preparedWorld(t, sendUnconfirmed), { w } = bought;
  const early = await w.anotherFactory();
  await assertStaysHeld(bought, (await early.get()).adapter);
  await early.close();
  w.node.include();
  w.node.onMessage = message => { if (['getTransactionStatus', 'getTxByHash'].includes(message)) throw new TypeError('fetch failed'); };
  const unread = await w.anotherFactory();
  await assertStaysHeld(bought, (await unread.get()).adapter);
  await unread.close();
  w.node.onMessage = null;
  const { adapter } = await (await w.anotherFactory()).get();
  await assertPaidOnce(bought, adapter);
  await assertNextIsPaid(bought, adapter);
});

test('another transaction at the nonce of an unconfirmed payment proves nothing: the purchase is not shown as paid and its wallet stays held', async t => {
  const bought = await buyUnconfirmed(t), { w, purchaseId } = bought, other = 'ab'.repeat(32);
  w.node.include(signed => ({ ...signed, hash: other }));
  assert.equal((await bought.adapter.buy(w.request)).outcome.class, 'unknown');
  await assertStaysHeld(bought, bought.adapter);
  await w.factory.close();
  const { adapter, readers } = await (await w.anotherFactory()).get();
  await assertStaysHeld(bought, adapter);
  assert.equal(JSON.stringify([readers.operation(purchaseId), readers.history(purchaseId)]).includes(other), false, 'the other hash is saved nowhere');
});

test('two processes that start at once confirm a late payment once', async t => {
  const bought = await preparedWorld(t, sendUnconfirmed), { w } = bought;
  w.node.include();
  const start = () => w.inChild({ jobs: [{ direct: true }] }), answers = (await Promise.all([start(), start()])).map(([[{ answer }]]) => answer.code);
  assert.ok(answers.includes(null) && answers.every(code => [null, 'journal_locked'].includes(code)), inspect(answers));
  const { adapter } = await (await w.anotherFactory()).get();
  await assertPaidOnce(bought, adapter);
  await assertNextIsPaid(bought, adapter);
});

test('factory.get() builds to completion and factory.close() closes every opened resource so a fresh factory can reopen', async t => {
  const w = await createFactoryWorld(t);
  const built = await w.factory.get();
  assert.equal(w.factory.built(), true);
  assert.deepEqual(Object.keys(built), ['adapter', 'reconciliation', 'readers']);
  const files = readdirSync(w.dir);
  assert.ok(files.includes('buyer.keystore.purchases.sqlite'), 'purchase store opened');
  assert.ok(files.includes('buyer.keystore.wallet-journal.sqlite'), 'wallet journal opened');
  assert.equal(files.includes('buyer.keystore.purchase-lock'), false, 'no stray lock after get()');

  await w.factory.close();
  assert.equal(w.factory.built(), false);
  assert.equal(readdirSync(w.dir).includes('buyer.keystore.purchase-lock'), false);
  await assert.rejects(w.port.ready(), { code: 'purchase_composition_closed' });

  // A fresh factory over the same keystore and state reopens the store and wallet journal cleanly.
  const cfg2 = Object.freeze({ ...w.purchaseConfig });
  const factory2 = createPurchaseFactory(cfg2, {
    fetchImpl: globalThis.fetch,
    directoryFetchImpl: async () => { throw new Error('unexpected directory call'); },
    chainFetchImpl: globalThis.fetch,
    clock: w.clock,
    stepFeeCeilings,
    disconnect: new AbortController(),
    stopWithClient,
    exit: () => assert.fail('unexpected exit'),
  });
  t.after(() => factory2.close());
  await factory2.get();
  assert.equal(factory2.built(), true);
  await factory2.close();
  assert.equal(factory2.built(), false);
  assert.equal(readdirSync(w.dir).includes('buyer.keystore.purchase-lock'), false);
});

test('when the client leaves after a yes, no later step runs and an uncertain send stays uncertain with amount held', async t => {
  await t.test('client leaves after yes on Approval 1: no further signature or send', async t => {
    const w = await createFactoryWorld(t, {
      onPagePrepared(handle, input, disconnect) {
        if (input.card.headline.startsWith('START')) {
          handle.decision.then(ans => { if (ans === true) disconnect.abort(); }, () => {});
        }
      },
    });
    const built = await w.factory.get();
    const answer = await settle(built.adapter.buy(w.request));
    await Promise.allSettled(w.visits);

    // After Approval 1 resolves 'approved', disconnect aborts before any signature or seller request.
    if (answer.code !== null) {
      assert.equal(answer.code, 'writes_stopped');
    } else {
      assert.equal(answer.value.outcome.code, 'writes_stopped');
    }
    assert.equal(w.sigs.messages, 0, 'no message signed after disconnect');
    assert.equal(w.sigs.transactions, 0, 'no transaction signed after disconnect');
    assert.equal(w.node.confirms, 0);
    assert.equal(w.node.broadcasts, 0);
    assert.deepEqual(w.seller.requests, []);
  });

  await t.test('client leaves after yes on the CREATE page: no CREATE signature and no send', async t => {
    const w = await createFactoryWorld(t, {
      onPagePrepared(handle, input, disconnect) {
        if (!input.card.headline.startsWith('START')) {
          handle.decision.then(ans => { if (ans === true) disconnect.abort(); }, () => {});
        }
      },
    });
    const built = await w.factory.get();
    const answer = await settle(built.adapter.buy(w.request));
    await Promise.allSettled(w.visits);

    assert.equal(answer.code, null, answer.message);
    const op = built.readers.operation(answer.value.purchaseId);
    assert.equal(answer.value.outcome.class, 'held', JSON.stringify({ view: answer.value, attempts: op.state.protocol.attempts }));
    assert.equal(answer.value.outcome.code, 'writes_stopped', JSON.stringify(answer.value));
    assert.equal(w.sigs.transactions, 0, 'CREATE must not be signed after disconnect');
    assert.equal(w.node.confirms, 0);
    assert.equal(w.node.broadcasts, 0);
    // Both stages remain reserved (not treated as released/unsent during a stop).
    const debits = w.budgetLedger().keyedAll().filter(r => r.purchaseId === answer.value.purchaseId);
    assert.deepEqual(debits.filter(r => !r.released).map(r => r.stage).sort(), ['anchor', 'payment']);
  });

  await t.test('client leaves after the send: no further signature, outcome stays unknown, amount stays held', async t => {
    let w;
    w = await createFactoryWorld(t, {
      nodeMode: 'lost',
      onBroadcast() {
        // Client disconnects right after broadcastTx was sent and the reply is lost.
        w.disconnect.abort();
      },
    });
    const built = await w.factory.get();
    const answer = await settle(built.adapter.buy(w.request));
    await Promise.allSettled(w.visits);

    assert.equal(answer.code, null, answer.message);
    const view = answer.value;
    assert.equal(view.outcome.class, 'unknown', JSON.stringify(view));
    assert.notEqual(view.outcome.class, 'refused');
    assert.equal(view.status, 'agreement_pending');
    assert.equal(w.sigs.transactions, 1, 'no second transaction signed');
    assert.equal(w.node.broadcasts, 1);
    // Seller commitment was never called after the lost send and disconnect.
    assert.equal(w.seller.requests.includes(DACS_SELLER_HTTP_PATHS.commitments), false);
    const op = built.readers.operation(view.purchaseId);
    assert.equal(op.status, 'agreement_pending');
    assert.equal(op.state.protocol.walletAnchorClaimed, true);
    const debits = w.budgetLedger().keyedAll().filter(r => r.purchaseId === view.purchaseId);
    assert.deepEqual(debits.filter(r => !r.released).map(r => r.stage).sort(), ['anchor', 'payment']);
  });
});

test('a client that leaves right after a wallet signature stops the next request to the seller', async t => {
  for (const number of [1, 2, 3, 4]) await t.test(`message signature ${number}`, async t => {
    let asked = null;
    const w = await createFactoryWorld(t, { onMessageSigned(count) { if (count === number) { asked = [...w.seller.requests]; w.disconnect.abort(); } } });
    const built = await w.factory.get(), answer = await settle(built.adapter.buy(w.request));
    await Promise.allSettled(w.visits);
    assert.ok(asked, 'the wallet signed');
    assert.deepEqual(w.seller.requests, asked, 'the seller gets no further request');
    assert.deepEqual([w.sigs.messages, w.sigs.transactions, w.node.confirms, w.node.broadcasts], [number, 0, 0, 0]);
    // The wallet asks for the stop once more before it hands a signature over, so this one stays with it.
    assert.deepEqual([answer.value?.outcome.code, answer.value?.message], ['wallet_signature_refused', KEPT], inspect(answer));
  });
});

const named = { fileOf: ({ dir }) => join(dir, 'unlock'), settings: file => ({ DEMOS_KEYSTORE_PASSPHRASE_FILE: file }) };
for (const [name, { isDefaultKeystore = false, fileOf, settings }] of Object.entries({
  'the file that is named': named,
  'the default file beside the default keystore': { isDefaultKeystore: true, fileOf: ({ stateDir }) => join(stateDir, 'wallet.passphrase'), settings: () => ({}) },
})) {
  test(`a purchase opens its wallet with the password that is in ${name} when the wallet opens`, async t => {
    const output = watchOutput(t), EARLIER = 'TEST-an-earlier-password', put = (file, text) => putFile(file, text + '\n');
    let file;
    const w = await createFactoryWorld(t, {
      isDefaultKeystore,
      password(folders) { put(file = fileOf(folders), EARLIER); return settings(file); },
      // The checks before the first approval find another password, so a kept one would not open the wallet.
      answer({ kind }) { if (kind === 'start') put(file, PASSPHRASE); return 'approve'; },
    });
    const { adapter } = await w.factory.get(), answer = await settle(adapter.buy(w.request));
    await Promise.allSettled(w.visits);
    assert.equal(answer.code, null, answer.message);
    assert.equal(answer.value.status, 'settled_verified', JSON.stringify(answer.value));
    assert.deepEqual([w.sigs.transactions, w.node.broadcasts], [2, 2], 'the wallet opened for the CREATE and for the payment, and signed each once');
    await w.factory.close();
    const everything = output.stdout + output.stderr + inspect(answer, { depth: Infinity });
    for (const secret of [PASSPHRASE, EARLIER]) assert.ok(!everything.includes(secret), 'the password is nowhere');
  });
}

/** The wallet did not open after the first approval: the purchase ended, and the ledger freed both of its stages. */
function assertEndedUnopened(w, answer, code) {
  const view = answer.value;
  assert.deepEqual([answer.code, view?.outcome, view?.status, view?.next], [null, { class: 'refused', code, retry: 'explicit-new', transportInvoked: false }, 'cancelled', 'none'], inspect(answer));
  const debits = w.budgetLedger().keyedAll().filter(row => row.purchaseId === view.purchaseId);
  assert.deepEqual(debits.map(row => [row.stage, row.released]).sort(), [['anchor', true], ['payment', true]]);
  assert.doesNotMatch(view.message, /still counts/);
}

test('a factory keeps no password: when the file goes away during the approval, the next wallet does not open', async t => {
  let file;
  const w = await createFactoryWorld(t, {
    password: folders => { putFile(file = named.fileOf(folders), PASSPHRASE); return named.settings(file); },
    // The second page belongs to the first wallet. Its no ends the first purchase, so that another one may begin on the third.
    answer({ number }) { if (number === 3) rmSync(file); return number === 2 ? 'deny' : 'approve'; },
  });
  const { adapter } = await w.factory.get(), first = await settle(adapter.buy(w.request)), signed = w.sigs.messages;
  assert.ok(signed > 0, `the first wallet opened: ${inspect(first)}`);
  const second = await settle(adapter.buy({ ...w.request, newPurchase: true }));
  await Promise.allSettled(w.visits);
  assertEndedUnopened(w, second, NO_PASSWORD.code);
  assert.deepEqual([w.links.length, w.sigs.messages, w.sigs.transactions], [3, signed, 0], 'the second purchase was approved and signed nothing');
});

for (const [name, [status, stopAt]] of Object.entries({
  'whose wallet does not open': ['awaiting_approval', (node, file) => rmSync(file)],
  'whose approval the node cannot answer': ['approved', node => { node.onMessage = message => { if (message === 'getAddressNonce') throw new TypeError('fetch failed'); }; }],
})) {
  test(`a payment step ${name} after a yes names the amount that stays reserved, and so do a repeat and the saved status`, async t => {
    let file;
    const w = await createFactoryWorld(t, {
      password: folders => { putFile(file = named.fileOf(folders), PASSPHRASE); return named.settings(file); },
      // The third page asks for the payment. The order is recorded by then.
      answer({ number, node }) { if (number === 3) stopAt(node, file); return 'approve'; },
    });
    const { adapter } = await w.factory.get(), { code, value: view } = await settle(adapter.buy(w.request)), sent = leftWallet(w);
    await Promise.allSettled(w.visits);
    w.node.onMessage = null;
    assert.deepEqual([code, view?.status, view?.message?.endsWith(KEPT), sent.slice(1), w.links.length], [null, status, true, [1, 1, 1], 3], inspect(view));
    assert.equal(w.budgetLedger().keyedAll().find(row => row.stage === 'payment').released, false);
    for (const shown of [await adapter.buy(w.request), await savedStatus(w, view.purchaseId)]) assert.deepEqual([shown.purchaseId, shown.message], [view.purchaseId, KEPT]);
    assert.deepEqual(leftWallet(w), sent);
  });
}

test('with both sources set the setting is used, right or wrong, as the other server does', async t => {
  const both = (setting, inFile) => ({ dir }) => {
    putFile(join(dir, 'unlock'), inFile);
    return { DEMOS_KEYSTORE_PASSPHRASE: setting, DEMOS_KEYSTORE_PASSPHRASE_FILE: join(dir, 'unlock') };
  };
  const buy = async password => {
    const w = await createFactoryWorld(t, { password }), answer = await settle((await w.factory.get()).adapter.buy(w.request));
    await Promise.allSettled(w.visits);
    await w.factory.close();
    t.mock.restoreAll();
    return { w, answer, code: answer.code, signed: w.sigs.transactions, text: inspect(answer, { depth: Infinity }) };
  };
  const right = await buy(both(PASSPHRASE, 'TEST-another-password'));
  assert.deepEqual([right.code, right.signed], [null, 2]);
  const wrong = await buy(both('TEST-another-password', PASSPHRASE));
  assertEndedUnopened(wrong.w, wrong.answer, 'keystore_unlock_failed');
  assert.deepEqual([wrong.w.links.length, wrong.signed, wrong.w.sigs.messages, wrong.w.seller.requests], [1, 0, 0, []], 'one approval, and nothing was signed or sent');
  for (const { text } of [right, wrong]) for (const secret of [PASSPHRASE, 'TEST-another-password']) assert.ok(!text.includes(secret));
});

test('a password that cannot be read refuses before any approval and before anything is reserved, and nothing shows the password or its file', async t => {
  const ends = [];
  t.after(() => ends.forEach(end => closeSync(end)));
  const broken = {
    'no file': () => {},
    'an empty file': file => putFile(file, ''),
    'a file with only a line end': file => putFile(file, '\n'),
    ...Object.fromEntries([0o640, 0o620, 0o610, 0o604, 0o602, 0o601].map(mode => [`a file with mode ${mode.toString(8)}`, file => putFile(file, PASSPHRASE, mode)])),
    'a file that its owner cannot read': file => putFile(file, PASSPHRASE, 0o000),
    'a folder': file => mkdirSync(file, { mode: 0o700 }),
    'a link to nothing': (file, target) => symlinkSync(target, file),
    'a link to a file that others can read': (file, target) => { putFile(target, PASSPHRASE, 0o644); symlinkSync(target, file); },
    'a link to a private file': (file, target) => { putFile(target, PASSPHRASE); symlinkSync(target, file); },
    // Its other end stays open, so that any opening returns here, also one that waits.
    'a pipe': file => { execFileSync('mkfifo', ['-m', '600', file]); ends.push(openSync(file, constants.O_RDWR | constants.O_NONBLOCK)); },
    'a file that is too large': file => putFile(file, PASSPHRASE + '\n'.repeat(4096)),
  };
  for (const [name, put] of Object.entries(broken)) await t.test(name, async t => {
    const output = watchOutput(t), errors = [];
    let file;
    const w = await createFactoryWorld(t, { password: ({ dir }) => ({ DEMOS_KEYSTORE_PASSPHRASE_FILE: file = join(dir, 'unlock') }) }), target = join(w.dir, 'target');
    const clear = () => { for (const path of [file, target]) rmSync(path, { recursive: true, force: true }); };
    const untouched = (before, when) => {
      assert.equal(w.budgetLedger().remainingToday(), before, `${when}: the daily limit is unchanged`);
      assert.deepEqual(w.budgetLedger().keyedAll(), [], `${when}: nothing is reserved`);
      assert.deepEqual([w.links.length, w.sigs, w.node.confirms, w.node.broadcasts, w.seller.requests], [0, { messages: 0, transactions: 0 }, 0, 0, []], `${when}: nobody was asked, and nothing was signed or sent`);
    };
    const refused = async (run, when) => {
      const before = w.budgetLedger().remainingToday(), { code, error } = await settle(run());
      assert.equal(code, NO_PASSWORD.code, `${when}: ${inspect(error)}`);
      assert.deepEqual([error.message, 'cause' in error], [NO_PASSWORD.code, false], when);
      errors.push(error);
      untouched(before, when);
    };
    clear(); put(file, target);
    await refused(() => w.factory.get(), 'building');
    assert.equal(w.factory.built(), false);

    // The same factory builds once the file can be read. A later purchase checks the file again.
    clear(); putFile(file, PASSPHRASE);
    const { adapter } = await w.factory.get();
    clear(); put(file, target);
    await refused(() => adapter.buy(w.request), 'buying');

    // The tool gives the fixed text and leaves one line with the code on stderr.
    const met = [], tools = createPurchaseTools(adapter, error => { met.push(error); noteRefusal('dacs_buy', error, 'call'); });
    const before = w.budgetLedger().remainingToday(), written = output.stderr.length, { result, isError } = await tools.buy(w.request), answer = toToolResult('dacs_buy', result, { isError });
    assert.deepEqual([result, isError], [NO_PASSWORD, true]);
    expectResult(answer, NO_PASSWORD, true);
    assert.equal(output.stderr.slice(written), `dacs-buyer dacs_buy: ${NO_PASSWORD.code} at call\n`);
    assert.deepEqual(met.map(error => [error.code, error.message, 'cause' in error]), [[NO_PASSWORD.code, NO_PASSWORD.code, false]], inspect(met));
    untouched(before, 'through the tool');
    const everything = output.stdout + output.stderr + JSON.stringify(answer) + inspect([errors, met, result], { depth: Infinity, showHidden: true });
    for (const secret of [PASSPHRASE, file, target]) assert.ok(!everything.includes(secret), secret);
  });
  await t.test('through the tools of the real server', async t => {
    const output = watchOutput(t);
    let file;
    const w = await createFactoryWorld(t, { password: ({ dir }) => ({ DEMOS_KEYSTORE_PASSPHRASE_FILE: file = join(dir, 'unlock') }) });
    broken['a file with mode 640'](file);
    const call = await w.serverTools(), before = w.budgetLedger().remainingToday(), written = output.stderr.length, answer = await call('dacs_buy', w.request);
    expectResult(answer, NO_PASSWORD, true);
    assert.equal(output.stderr.slice(written), `dacs-buyer dacs_buy: ${NO_PASSWORD.code} at call\n`);
    assert.deepEqual([w.budgetLedger().remainingToday(), w.budgetLedger().keyedAll()], [before, []], 'nothing is reserved');
    assert.deepEqual([w.links.length, w.sigs, w.node.confirms, w.node.broadcasts, w.seller.requests], [0, { messages: 0, transactions: 0 }, 0, 0, []], 'nobody was asked, and nothing was signed or sent');
    const everything = output.stdout + output.stderr + JSON.stringify(answer);
    for (const secret of [PASSPHRASE, file]) assert.ok(!everything.includes(secret), secret);
  });
});

test('only a new purchase needs the password, and a stop file is answered first', async t => {
  let file;
  const w = await createFactoryWorld(t, { password: folders => { putFile(file = named.fileOf(folders), PASSPHRASE); return named.settings(file); } });
  const { adapter } = await w.factory.get(), first = await settle(adapter.buy(w.request)), another = { ...w.request, newPurchase: true };
  await Promise.allSettled(w.visits);
  assert.equal(first.value?.status, 'settled_verified', inspect(first));
  rmSync(file);
  const repeat = await settle(adapter.buy(w.request));
  assert.deepEqual([repeat.code, repeat.value?.purchaseId, repeat.value?.status], [null, first.value.purchaseId, 'settled_verified'], 'the saved purchase is only read');
  assert.equal((await settle(adapter.buy(another))).code, NO_PASSWORD.code);
  writeFileSync(join(w.stateDir, 'STOP'), '');
  assert.equal((await settle(adapter.buy(another))).code, 'writes_stopped');
  assert.equal(w.links.length, 4, 'nobody was asked again');
});

test('runtime wires stopWithClient onto the approval page so a client disconnect ends an open page without approval', async t => {
  let stopWithClientCalls = 0, wrappedPrepareCalls = 0, seenSignal = null;
  const w = await createFactoryWorld(t, {
    wrapStopWithClient(wrapped, _rawPage, signal) {
      stopWithClientCalls++;
      seenSignal = signal;
      return {
        ...wrapped,
        prepare(input) {
          wrappedPrepareCalls++;
          return wrapped.prepare(input);
        },
      };
    },
    answer({ link, disconnect }) {
      // Client disconnects while Approval 1 page is open and unanswered, then an attempt to approve arrives late.
      return (async () => {
        disconnect.abort();
        await nativeFetch(`${link}/approve`, { method: 'POST', headers: { origin: new URL(link).origin } }).catch(() => {});
        return 'leave';
      })();
    },
  });
  const built = await w.factory.get();
  const answer = await settle(built.adapter.buy(w.request));
  await Promise.allSettled(w.visits);

  assert.equal(stopWithClientCalls, 1, 'createPurchaseFactory must wrap rawPage with seams.stopWithClient');
  assert.equal(seenSignal, w.disconnect.signal);
  assert.equal(wrappedPrepareCalls, 1, 'adapter must use the stopWithClient-wrapped page');
  assert.notEqual(answer.code, null, 'open page ended by client disconnect must refuse');
  assert.equal(w.sigs.messages, 0);
  assert.equal(w.sigs.transactions, 0);
  assert.equal(w.node.confirms, 0);
  assert.equal(w.node.broadcasts, 0);
  assert.deepEqual(w.seller.requests, []);
});

/** Every file below `dir` with its bytes. */
const filesOf = dir => Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
  .map(({ parentPath, name }) => join(parentPath, name)).sort().map(path => [path, readFileSync(path, 'base64')]));

/** Copy the saved purchase `id` for another wallet, in the same store and until the test ends. Returns the number of the copy. */
function saveForAnotherWallet(t, w, id) {
  const db = new DatabaseSync(w.keystorePath + '.purchases.sqlite', { enableForeignKeyConstraints: false }), number = 'pur_' + 'b'.repeat(16);
  const row = { ...db.prepare('SELECT * FROM operations WHERE id = ?').get(id), id: number, account_id: 'local:0x' + 'b'.repeat(64), job_id: null, handoff_token_hash: 'b'.repeat(64) };
  const names = Object.keys(row);
  db.prepare(`INSERT INTO operations (${names}) VALUES (${names.map(() => '?')})`).run(...Object.values(row));
  t.after(() => { db.prepare('DELETE FROM operations WHERE id = ?').run(number); db.close(); });
  return number;
}

/** Runs `run` and makes `change` right after look number `at` for the stop file. The server looks for that file between its own check of the daily
 * limit and the factory's, and the factory looks only behind its own. Resolves the value of `run`, the number of looks and the files opened. */
async function afterStopLook(t, w, change, run, at = 1) {
  const { lstatSync, openSync: open } = fs, stop = join(w.stateDir, 'STOP'), opened = [];
  let looks = 0;
  const watched = [t.mock.method(fs, 'lstatSync', (path, ...rest) => {
    const isLook = path === stop && ++looks === at;
    try { return Reflect.apply(lstatSync, fs, [path, ...rest]); } finally { if (isLook) change(); }
  }), t.mock.method(fs, 'openSync', (path, ...rest) => { opened.push(String(path)); return Reflect.apply(open, fs, [path, ...rest]); })];
  syncBuiltinESMExports();
  try { return { value: await run(), looks, opened }; } finally { for (const { mock } of watched) mock.restore(); syncBuiltinESMExports(); }
}

test('through the real server a limit of 4000 DEM lets a purchase reach its first page, 10 DEM do not cover its fees, and without a limit setting nobody is asked', async t => {
  for (const [cap, code, pages] of [['4000', 'approval_declined', 1], ['10', 'purchase_budget_cap_exceeded', 0], [undefined, 'purchase_limit_invalid', 0], ['', 'purchase_limit_invalid', 0], ['${user_config.daily_cap_dem}', 'purchase_limit_invalid', 0]]) {
    const w = await createFactoryWorld(t, { settings: { DEMOS_DAILY_CAP_DEM: cap }, answer: () => 'deny' }), answer = await (await w.serverTools())('dacs_buy', w.request);
    await Promise.allSettled(w.visits);
    assert.deepEqual([answer.structuredContent.code ?? answer.structuredContent.outcome?.code, w.links.length], [code, pages], `${cap}: ${inspect(answer.structuredContent)}`);
    assert.deepEqual([w.sigs, w.node.confirms, w.node.broadcasts, w.seller.requests, w.budgetLedger().keyedAll()], [{ messages: 0, transactions: 0 }, 0, 0, [], []], String(cap));
    t.mock.restoreAll();
  }
});

test('while the daily limit refuses, a repeated dacs_buy answers the saved view of a started purchase and changes nothing', async t => {
  const { w, view: { purchaseId } } = await preparedWorld(t, recordOrder), limitsFile = join(w.stateDir, 'limits.json');
  assert.ok(w.budgetLedger().spentToday() > 10n * DEM, 'the Start is debited');
  const saved = readFileSync(limitsFile, 'utf8'), limitOf = dailyCapOs => JSON.stringify({ ...JSON.parse(saved), dailyCapOs: String(dailyCapOs) }) + '\n';
  const missing = 'purchase_limit_missing', damaged = 'purchase_limit_damaged', used = 'purchase_budget_cap_exceeded', invalid = 'purchase_limit_invalid';
  const limits = { lowered: [used, limitOf(10n * DEM)], zero: [used, limitOf(0n)], missing: [missing, null], damaged: [damaged, '{broken'] };
  const put = (file, text) => { if (text === null) rmSync(file, { force: true }); else writeFileSync(file, text); };
  const refusal = code => ({ code, message: OUTWARD_REFUSALS[code] });
  // SQLite's own shared index is left out, and so is a log of it that holds nothing.
  const files = () => Object.fromEntries(Object.entries(filesOf(w.dir)).filter(([path, bytes]) => !path.endsWith('-shm') && !(path.endsWith('-wal') && bytes === '')));
  const effects = () => [w.links.length, { ...w.sigs }, w.node.confirms, w.node.broadcasts, w.seller.requests.length, w.budgetLedger().keyedAll()];
  const { verified, ...view } = (await (await w.serverTools())('dacs_purchase_status', { purchaseId })).structuredContent, done = effects();
  assert.deepEqual([verified, view.purchaseId, view.status, view.outcome.class, view.approvals, view.labels.verification], [false, purchaseId, 'awaiting_approval', 'unknown', { 1: 'approved', 2: 'open' }, 'Saved record only. Not verified.']);
  assert.doesNotMatch(JSON.stringify(view), /Nothing was signed/);
  const repeats = [w.request, { purchaseId }];

  await t.test('in a new process', async () => {
    const others = [{ ...w.request, version: 2 }, { purchaseId: 'pur_' + 'a'.repeat(16) }, { ...w.request, new_purchase: true }], cases = Object.entries(limits).map(([name, [code, text]]) => {
      const stateDir = join(w.dir, name);
      mkdirSync(stateDir, { mode: 0o700 });
      put(join(stateDir, 'limits.json'), text);
      return [name, code, { DEMOS_STATE_DIR: stateDir }];
    });
    cases.push(['no limit setting', invalid, { DEMOS_DAILY_CAP_DEM: undefined }]);
    const before = files(), rows = await w.inChild({ jobs: cases.map(([, , settings]) => ({ env: { ...w.env, ...settings }, calls: [...repeats, ...others].map(args => ['dacs_buy', args]) })) });
    for (const [index, [name, code]] of cases.entries()) for (const [at, { answer, databases, requests, links, opened }] of rows[index].entries()) {
      const isRepeat = at < repeats.length, isNew = at === rows[index].length - 1, { purchaseId: number } = [...repeats, ...others][at];
      expectResult(answer, isRepeat ? view : number ? { code } : refusal(code), !isRepeat);
      assert.deepEqual([databases, requests, links], [isNew ? [] : [w.keystorePath + '.purchases.sqlite'], 0, 0], `${name} ${at}`);
      assert.deepEqual(opened.filter(path => /lock|wallet-journal/.test(path)), [], `${name} ${at}`);
    }
    assert.deepEqual([files(), effects()], [before, done]);
  });

  // The code, the file that brings it, and what is written into that file.
  const spendFile = `${w.keystorePath}.purchase-budget/spend-ledger.json`, budgets = join(w.stateDir, 'purchase-budgets.json');
  const faults = { ...Object.fromEntries(Object.entries(limits).map(([name, [code, text]]) => [name, [code, limitsFile, text]])),
    'a damaged spend file': [invalid, spendFile, '{broken'], 'a damaged list of spend files': ['purchase_budget_reconciliation_required', budgets, '{broken'] };
  /** The requests with a saved purchase, with a number that this wallet has not saved, and without a number. */
  const asked = foreign => [...repeats.map(args => [args, () => view]), ...[foreign, 'pur_' + 'a'.repeat(16)].map(number => [{ purchaseId: number }, code => ({ code })]),
    ...[{ ...w.request, version: 2 }, { ...w.request, new_purchase: true }].map(args => [args, code => OUTWARD_REFUSALS[code] ? refusal(code) : { code }])];

  await t.test('and a number that this wallet has not saved gives the code alone', async t => {
    const foreign = saveForAnotherWallet(t, w, purchaseId), call = await w.serverTools(), before = files();
    for (const [name, [code, file, text]] of Object.entries(faults)) {
      const kept = readFileSync(file, 'utf8');
      try {
        put(file, text);
        for (const [args, expected] of asked(foreign)) expectResult(await call('dacs_buy', args), expected(code), !repeats.includes(args));
      } finally { put(file, kept); }
      assert.deepEqual([files(), effects()], [before, done], name);
    }
  });

  await t.test('and another refusal of the factory stays as it is', async t => {
    const call = await w.serverTools(), stop = join(w.stateDir, 'STOP'), before = files(), requests = w.asked();
    for (const args of repeats) {
      let seen;
      try { seen = await afterStopLook(t, w, () => writeFileSync(stop, ''), () => call('dacs_buy', args)); } finally { rmSync(stop, { force: true }); }
      expectResult(seen.value, { code: 'writes_stopped' }, true);
      assert.deepEqual([seen.looks, files(), effects(), w.asked()], [2, before, done, requests]);
    }
  });

  await t.test('and requests that meet one refusal of the factory together each get their own answer', async t => {
    // An unreadable journal ends the first request's look for its purchase before the second request, which looks for none, is answered.
    const call = await w.serverTools(), journal = w.keystorePath + '.purchases.json', records = readFileSync(journal), others = [{ ...w.request, new_purchase: true }];
    for (const [name, [code, file, text]] of Object.entries(faults)) for (const isReadable of [true, false]) {
      const kept = readFileSync(file, 'utf8'), numbered = isReadable ? { purchaseId: 'pur_' + 'a'.repeat(16) } : { purchaseId };
      let seen;
      try {
        if (!isReadable) writeFileSync(journal, 'x');
        seen = await afterStopLook(t, w, () => put(file, text), () => Promise.all([numbered, ...others].map(args => call('dacs_buy', args))), 2);
      } finally { put(file, kept); writeFileSync(journal, records); }
      const [alone, whole] = seen.value;
      // The text of this one code says nothing about a purchase.
      expectResult(alone, !isReadable && code === invalid ? refusal(code) : { code }, true);
      expectResult(whole, OUTWARD_REFUSALS[code] ? refusal(code) : { code }, true);
      assert.deepEqual([seen.looks, effects()], [2, done], `${name} ${isReadable}`);
    }
  });

  await t.test('and with records that cannot be read it only names the limit', async t => {
    const call = await w.serverTools(), output = watchOutput(t);
    const faults = { '.purchases.sqlite': 'purchase_store_unavailable', '.purchases.json': 'purchase_journal_unreadable', '': 'keystore_address_unavailable' };
    t.after(() => writeFileSync(limitsFile, saved));
    for (const [suffix, fault] of Object.entries(faults)) {
      const path = w.keystorePath + suffix, kept = readFileSync(path);
      writeFileSync(path, 'x');
      try {
        for (const [code, text] of Object.values(limits)) for (const args of repeats) {
          put(limitsFile, text);
          const before = files(), written = output.stderr.length;
          expectResult(await call('dacs_buy', args), { code }, true);
          assert.equal(output.stderr.slice(written), `dacs-buyer dacs_buy: ${fault} at call\ndacs-buyer dacs_buy: ${code} at call\n`);
          assert.deepEqual([files(), effects()], [before, done], `${suffix} ${code}`);
        }
      } finally { writeFileSync(path, kept); }
    }
  });

  await t.test('in the server that has shown it before', async t => {
    const call = await w.serverTools(), shown = await call('dacs_buy', w.request), output = watchOutput(t);
    assert.deepEqual([shown.structuredContent.purchaseId, shown.structuredContent.status], [purchaseId, 'awaiting_approval']);
    t.after(() => writeFileSync(limitsFile, saved));
    for (const [name, [code, text]] of Object.entries(limits)) for (const args of repeats) {
      put(limitsFile, text);
      const before = files(), written = output.stderr.length;
      expectResult(await call('dacs_buy', args), view);
      assert.equal(output.stderr.slice(written), `dacs-buyer dacs_buy: ${code} at call\n`);
      assert.deepEqual([files(), effects()], [before, done], name);
    }
  });

  await t.test('also when the limit changes between the check of the server and the one of the factory', async t => {
    const foreign = saveForAnotherWallet(t, w, purchaseId), call = await w.serverTools(), output = watchOutput(t), before = files(), requests = w.asked();
    for (const [name, [code, file, text]] of Object.entries(faults)) for (const [args, expected] of asked(foreign)) {
      const kept = readFileSync(file, 'utf8'), written = output.stderr.length;
      let seen;
      try { seen = await afterStopLook(t, w, () => put(file, text), () => call('dacs_buy', args)); } finally { put(file, kept); }
      expectResult(seen.value, expected(code), !repeats.includes(args));
      assert.equal(output.stderr.slice(written), `dacs-buyer dacs_buy: ${code} at call\n`);
      assert.deepEqual([seen.looks, seen.opened.filter(path => /lock|wallet-journal/.test(path)), files(), effects(), w.asked()], [1, [], before, done, requests], name);
    }
    // With the limit as it was, the same server builds its factory and answers from it.
    const { value: { structuredContent: later }, looks } = await afterStopLook(t, w, () => {}, () => call('dacs_buy', w.request));
    assert.deepEqual([later.purchaseId, later.status, later.verified, later.labels.verification, looks > 1, w.asked() > requests], [purchaseId, 'awaiting_approval', undefined, undefined, true, true]);
    assert.deepEqual(effects(), done);
    // From then on an error of the call itself is answered as such, also when the limit changes behind the check of the server.
    for (const [name, [, file, text]] of Object.entries(faults)) {
      const kept = readFileSync(file, 'utf8'), written = output.stderr.length;
      try { expectResult((await afterStopLook(t, w, () => put(file, text), () => call('dacs_buy', { purchaseId }))).value, { code: 'buyer_operation_refused' }, true); } finally { put(file, kept); }
      assert.deepEqual([output.stderr.slice(written).split('\n')[0], effects()], ['dacs-buyer dacs_buy: resume_unbuilt at call', done], name);
    }
  });
});

test('while the daily limit refuses, a repeated dacs_buy shows the hold of the running factory', async t => {
  const { w, view: { purchaseId } } = await preparedWorld(t, recordOrder), limitsFile = join(w.stateDir, 'limits.json');
  // The ledger gets an event that the purchase journal does not know. It frees nothing, and the next factory holds the purchase.
  const ledger = w.budgetLedger(), [record] = ledger.keyedAll(), spent = ledger.spentToday();
  ledger.settle(record.key, 'not-in-the-journal', record.remaining, { release: false });
  assert.deepEqual([record.purchaseId, ledger.spentToday()], [purchaseId, spent]);
  const saved = readFileSync(limitsFile, 'utf8'), zero = JSON.stringify({ ...JSON.parse(saved), dailyCapOs: '0' }) + '\n', call = await w.serverTools();
  const effects = () => [w.links.length, { ...w.sigs }, w.node.confirms, w.node.broadcasts, w.seller.requests.length, w.budgetLedger().keyedAll()], done = effects();
  const under = async (text, args) => {
    if (text === null) rmSync(limitsFile); else writeFileSync(limitsFile, text);
    try { return await call('dacs_buy', args); } finally { writeFileSync(limitsFile, saved); }
  };
  // Before the factory runs there is no hold to show.
  const cold = (await under(zero, { purchaseId })).structuredContent;
  assert.deepEqual([cold.purchaseId, cold.outcome.class], [purchaseId, 'unknown']);
  assert.equal((await call('dacs_buy', w.request)).structuredContent.outcome.code, 'purchase_held_unmatched');
  const { verified, ...held } = (await call('dacs_purchase_status', { purchaseId })).structuredContent;
  assert.deepEqual([verified, held.outcome, held.next, held.message], [false, { class: 'held', code: 'purchase_held_unmatched', retry: 'none', transportInvoked: null }, 'none', OUTWARD_REFUSALS.purchase_held_unmatched]);
  for (const text of [zero, null, '{broken']) for (const args of [w.request, { purchaseId }]) expectResult(await under(text, args), held);
  assert.deepEqual(effects(), done);
});

test('with a count of zero purchases a day nobody is asked, and a count that becomes zero on the open page refuses the approved Start at its debit', async t => {
  const code = 'purchase_budget_cap_exceeded';
  for (const [when, pages, listed] of [['before', 0, { code, message: OUTWARD_REFUSALS[code] }], ['on the page', 1, { code }], ['never', 1]]) await t.test(when, async t => {
    const setCount = dailyPurchases => writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), dailyPurchases }) + '\n');
    const w = await createFactoryWorld(t, { answer() { if (when === 'on the page') setCount(0); return 'approve'; } }), file = join(w.stateDir, 'limits.json');
    setCount(when === 'before' ? 0 : 1);
    const spent = w.budgetLedger().spentToday(), answer = await (await w.serverTools())('dacs_buy', w.request);
    await Promise.allSettled(w.visits);
    assert.equal(w.links.length, pages);
    if (listed) {
      expectResult(answer, listed, true);
      assert.deepEqual([w.sigs, w.node.confirms, w.node.broadcasts, w.budgetLedger().keyedAll(), w.budgetLedger().spentToday()], [{ messages: 0, transactions: 0 }, 0, 0, [], spent]);
    // The control: with room for one purchase the same Start is debited and goes on to its first signature.
    } else assert.deepEqual([answer.structuredContent.code, w.budgetLedger().keyedAll().length > 0, w.budgetLedger().spentToday() > spent, w.sigs.messages > 0], [undefined, true, true, true], inspect(answer.structuredContent));
  });
});

test('under a Node version below the floor buy and status open no journal, database, spend file or keystore, and under the running one they do', async t => {
  const { w, view: saved } = await preparedWorld(t, recordOrder);
  assert.equal(saved.status, 'awaiting_approval');
  const status = ['dacs_purchase_status', { purchaseId: saved.purchaseId }];
  const before = filesOf(w.dir), [refused] = await w.inChild({ jobs: [{ calls: [status, ['dacs_buy', { ...w.request, new_purchase: true }], ['dacs_buy', { purchaseId: saved.purchaseId }]] }], reported: '23.3.0' });
  const listed = { code: 'runtime_unsupported', message: OUTWARD_REFUSALS.runtime_unsupported.replace(process.version, 'v23.3.0') };
  assert.match(listed.message, /v23\.3\.0/);
  assert.equal(refused.length, 3);
  for (const { answer, ...used } of refused) {
    expectResult(answer, listed, true);
    assert.deepEqual(used, { opened: [], databases: [], requests: 0, links: 0 });
  }
  assert.deepEqual(filesOf(w.dir), before);

  // The control: without another version the status reads the store, and a wallet with no open purchase reaches the first page. So the counters
  // do see an opening.
  const [[shown]] = await w.inChild({ jobs: [{ calls: [status] }] });
  assert.deepEqual([shown.answer.structuredContent.purchaseId, shown.answer.structuredContent.verified], [saved.purchaseId, false]);
  assert.ok(shown.databases.length > 0 && shown.opened.includes(w.keystorePath), inspect(shown));
  t.mock.restoreAll();
  const other = await createFactoryWorld(t), [[buy]] = await other.inChild({ jobs: [{ calls: [['dacs_buy', other.request]] }] });
  assert.deepEqual([buy.links, buy.databases.length > 0, buy.opened.some(path => path.includes('/spend-ledger.json')), buy.requests > 0], [1, true, true, true], inspect(buy));
  assert.equal(buy.answer.structuredContent.outcome?.code ?? buy.answer.structuredContent.code, 'approval_declined');
});

test("a purchase factory called directly refuses a Node version that passes the floor and is outside the client's own range", async t => {
  const w = await createFactoryWorld(t), before = filesOf(w.dir), jobs = [{ direct: true }];
  for (const reported of ['22.13.0', '23.4.0', '24.0.0']) {
    const [[{ answer, databases, links }]] = await w.inChild({ jobs, reported }), after = filesOf(w.dir);
    assert.deepEqual([answer, databases, links, w.node.confirms, w.node.broadcasts], [{ code: 'runtime_unsupported', built: false }, [], 0, 0, 0], reported);
    // The keystore and the limits are as they were, and no spend file is there.
    assert.deepEqual(Object.fromEntries(Object.keys(before).map(path => [path, after[path]])), before, reported);
    assert.deepEqual(Object.keys(after).filter(path => path.endsWith('spend-ledger.json')), [], reported);
  }
  const [[{ answer }]] = await w.inChild({ jobs });
  assert.deepEqual(answer, { code: null, built: true });
});
