// Real-factory purchase start tests: createPurchaseFactory -> factory.get() -> adapter.buy() through Approval 1,
// the authenticated seller exchange, the CREATE approval page, broadcast/readback and seller commitment, with every
// member of dacsProtocol built by the factory itself. Also covers client disconnect and stopWithClient wiring.
import { linkFromWrite } from '../helpers/approval-link.mjs';
import assert from 'node:assert/strict';
import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import fs, { chmodSync, closeSync, constants, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { inspect } from 'node:util';
import { disableUsedStorages } from '../helpers/async-storages.mjs';
import { runEntry } from '../helpers/entry-child.mjs';
import { NODE_VERSION } from '../helpers/node-version.mjs';
import { doubles } from '../helpers/purchase-doubles.mjs';

process.env.NODE_ENV = 'test';
process.env.DACS_TEST_ACTIVATION_FIXTURE = 'testnet-tp1';
await import('../helpers/activation-hook.mjs');

const { contentHash, fixedPriceAgreementLogicalAddress, sha256Hex } = await import('@kynesyslabs/dacs');
const { PAID_WRITE_FEE_CEILING_OS } = await import('@kynesyslabs/dacs-client');
const { composeNodeWalletSession, createNodeTransportOwner } = await import('@kynesyslabs/dacs-client/node-wallet');
const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
const { assertTp1Authority, DACS_SELLER_DISCOVERY_FORMAT, DACS_SELLER_HTTP_PATHS, sellerSessionDelegationSigningBytes, TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
const { entropyToMnemonic } = await import('@scure/bip39');
const { wordlist } = await import('@scure/bip39/wordlists/english.js');
const { encryptMnemonic, writeKeystore } = await import('../../../dist/keystore.js');
const { SpendLedger } = await import('../../dist/spend.js');
const { BLOCK_ONE_HASH } = await import('../helpers/block-one.mjs');
const { stepFeeCeilings } = await import('../../src/fee-ceilings.mjs');
const { createDisplayListingVerifier, createPurchaseFactory, createPurchaseRuntime, listingPortFor } = await import('../../src/runtime.mjs');
const { createPurchaseTools } = await import('../../src/buyer-adapter.mjs');
const { consumeApprovedSelection } = await import('../../src/page.mjs');
const { noteRefusal, OUTWARD_REFUSALS, toToolResult } = await import('../../src/seller-output.mjs');
const { createBuyerServer, createBuyerServerFromEnv, stopWithClient } = await import('../../src/server.mjs');
const { createApprovalTerminal } = await import('../../src/approval-terminal.mjs');
const { signEnrollmentAnswer, trustedNode } = await import('../helpers/enrollment-proof-fixture.mjs');
const { parts } = await import('../helpers/factory-parts.mjs');
const { createStartSeller, signedListing } = await import('../helpers/start-seller.mjs');
const { unclaimedText, unknownDispatchText } = await import('../helpers/start-answers.mjs');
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
const settle = promise => Promise.resolve(promise).then(value => ({ code: null, value }), error => {
  // Keep the original error for checks and give the diagnostic a stable label for its purchase.
  const id = error?.details?.blockingPurchaseId;
  const message = error?.code === 'purchase_wallet_blocked' && id ? error.message.replaceAll(id, '<blocking purchase>') : error?.message;
  return { code: error?.code ?? error?.name, message, error };
});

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

/** Count wallet key signatures (both message signs and transaction signs) without weakening anything. `onMessageSigned(count)` runs right after each message signature.
 * `logins.count` counts the messages among them that are the client's own node logins, each over one bare hash. */
async function countWalletSignatures(t, onMessageSigned) {
  const { Demos } = await import('@kynesyslabs/demosdk/websdk');
  const proto = Object.getPrototypeOf(new Demos().crypto);
  const origTxSign = Demos.prototype.sign;
  const origMsgSign = Demos.prototype.signMessage;
  const origKeySign = proto.sign;
  const txScope = new AsyncLocalStorage();
  const counts = { messages: 0, transactions: 0 }, logins = { count: 0 };
  t.mock.method(Demos.prototype, 'sign', function countedTx(...args) {
    return txScope.run(true, () => Reflect.apply(origTxSign, this, args));
  });
  t.mock.method(Demos.prototype, 'signMessage', function countedMsg(...args) {
    const count = ++counts.messages, signing = Reflect.apply(origMsgSign, this, args);
    if (/^[0-9a-f]{64}$/.test(args[0])) logins.count++;
    return onMessageSigned ? signing.then(signed => { onMessageSigned(count); return signed; }) : signing;
  });
  t.mock.method(proto, 'sign', function countedKey(...args) {
    if (txScope.getStore()) counts.transactions++;
    return Reflect.apply(origKeySign, this, args);
  });
  return { sigs: counts, logins };
}

/**
 * Stand up a real purchase factory with a scripted node, Directory and seller.
 * Every member of `dacsProtocol` is built by `createPurchaseFactory` itself.
 * `password({dir, stateDir})` returns the settings that say where the keystore's password is. With `isDefaultKeystore` the keystore lies where
 * the server looks for it when `DEMOS_KEYSTORE` is unset. `settings` replaces single settings of the environment, `purchase` single settings of the
 * purchase. `enroll(request)` may change the node's answer about a seller, and `around` wraps parts of the factory (factory-parts.mjs).
 * `reopen()` closes the factory and builds a new one over the same files, with the same seller. `advance(ms)` moves the clock on.
 * `saved` is what `keep()` of another world gave: this one goes on from there, over its own copy of the files, the node and the counts, and with
 * another seller connection.
 */
async function createFactoryWorld(t, {
  password = () => ({ DEMOS_KEYSTORE_PASSPHRASE: PASSPHRASE }),
  isDefaultKeystore = false,
  defaultPassword = false,
  settings = {},
  answer = () => 'approve',
  onPagePrepared = null,
  onBroadcast = null,
  onMessageSigned = null,
  onNodeRequest = null,
  wrapStopWithClient = null,
  nodeMode = 'answer',
  enroll = null,
  purchase = {},
  around = {},
  saved = null,
} = {}) {
  parts.reset(around);
  // The world before this one is done.
  disableUsedStorages();
  // The saved files name their own paths, so a copy lies where they were. The tests of this file run one after another.
  const dir = saved?.dir ?? realpathSync(mkdtempSync(join(tmpdir(), 'factory-start-')));
  if (saved) copyPrivate(saved.files, dir);
  chmodSync(dir, 0o700);
  const stateDir = join(dir, 'state'), keyDir = isDefaultKeystore ? stateDir : join(dir, 'keys');
  if (!isDefaultKeystore) mkdirSync(keyDir, { recursive: true, mode: 0o700 });
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const began = performance.now();
  let offset = saved?.offset ?? 0;
  // Clock moves at real pace with performance.now() so the approval guard's two-clock check stays aligned.
  const clock = { now: () => Math.floor(START + (performance.now() - began) + offset) };
  t.mock.method(Date, 'now', clock.now);
  if (!saved) new SpendLedger(stateDir, 10_000n * DEM, () => new Date(clock.now())).setUserLimit(1_000n * DEM);

  const offers = [LISTING_ID, OTHER_LISTING_ID].map(listingId => ({ listing: signedListing(SELLER, { listingId, origin: SELLER_ORIGIN, now: START }),
    locator: `stor-${sha256Hex(`${SELLER.claim} ${listingId} factory`).slice(0, 40)}` }));
  const listings = new Map(offers.map(({ listing }) => [listing.listingId, listing]));
  const summaryOf = ({ listing, locator }) => listingRow(listing, {
    anchor: { kind: 'storage-program', locator },
    catalogObservedAt: START - 3_600_000,
    offering: { title: listing.offering.title },
    pricing: { kind: 'fixed' },
  });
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
    chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity,
  };

  const broadcastOf = data => data?.response?.data?.transaction ?? data;
  const programOf = ({ signed: { hash, content } }) => {
    const { data, metadata, programName, storageAddress } = content.data[1];
    return { success: true, storageAddress, programName, owner: content.from, data, metadata, createdByTx: hash, interactionTxs: [hash] };
  };
  let statusReads = saved?.statusReads ?? 0;

  async function nodeFetch(input, init) {
    await onNodeRequest?.(init?.body, String(input?.url ?? input));
    const url = new URL(input?.url ?? input);
    const progLocator = url.pathname.split('/storage-program/')[1];
    if (progLocator) {
      const offer = offers.find(({ locator }) => locator === progLocator);
      if (offer) return reply(url, { success: true, storageAddress: progLocator, owner: SELLER.address, data: offer.listing });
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
          : reply(url, accepted({ number: 0, status: 'confirmed', hash: node.chainIdentity }));
      }
      if (n === '0') return reply(url, accepted({ number: 0, hash: node.chainIdentity }));
      if (n === 1 || n === 2) {
        const hashes = [node.chainIdentity, BLOCK_ONE_HASH, BLOCK_TWO_HASH];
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
    if (message === 'getNetworkInfo') return reply(url, accepted({ chainId: 1, nodeVersion: NODE_VERSION, forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } } }));
    if (message === 'getStorageProgram') {
      const offer = offers.find(({ locator }) => locator === data?.storageAddress);
      return reply(url, accepted(offer ? { storageAddress: offer.locator, owner: SELLER.address, data: offer.listing } : null));
    }
    if (message === 'getParticipantEnrollmentProof') {
      const { version, ...request } = data;
      assert.equal(version, 1);
      node.proofs.push(request);
      return reply(url, signEnrollmentAnswer({ request, block: ENROLL_BLOCK, ...await enroll?.(request) }));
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
    if (url.pathname === `/api/dacs/sellers/${encodeURIComponent(SELLER.claim)}`) {
      return reply(url, { identity: offers[0].listing.seller.identity, reputation: {}, deals: [], listings: offers.map(summaryOf) });
    }
    const offer = offers.find(({ listing }) => url.pathname === `/api/dacs/listings/${listing.listingId}/1`);
    if (offer && url.searchParams.get('seller') === SELLER.claim) return reply(url, offer.listing);
    if (url.pathname === '/api/dacs/listings') return reply(url, { listings: offers.map(summaryOf) });
    return reply(url, { error: 'not_found' }, 404);
  }

  t.mock.method(globalThis, 'fetch', (input, init) => {
    const origin = new URL(input?.url ?? input).origin;
    if (origin === new URL(RPC_URL).origin) return nodeFetch(input, init);
    return nativeFetch(input, init);
  });

  const { keystorePath, address } = saved ?? await createBuyerKeystore(dir, nodeFetch, clock, join(keyDir, isDefaultKeystore ? 'wallet.keystore.json' : 'buyer.keystore'));
  const { sigs, logins } = await countWalletSignatures(t, onMessageSigned);
  Object.assign(sigs, saved?.sigs);
  Object.assign(logins, saved?.logins);
  const disconnect = new AbortController();
  const links = [...saved?.links ?? []], visits = [];
  const terminal = createApprovalTerminal({
    openSync: () => 9,
    writeSync(_fd, text) {
      const link = linkFromWrite(text);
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
      return Buffer.byteLength(text);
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
    ...(!isDefaultKeystore && !defaultPassword && { DEMOS_KEYSTORE: keystorePath }),
    ...password({ dir, stateDir }),
    DEMOS_RPC_URL: RPC_URL,
    DACS_DIRECTORY_ORIGIN: DIRECTORY_ORIGIN,
    ...settings,
  };
  const runtimeDeps = {
    fetchImpl: nodeFetch,
    now: clock.now,
    purchaseConfig: { trustedNode, approvalOrigin: APPROVAL_ORIGIN, ...purchase },
  };
  const { purchaseConfig: configured } = await createPurchaseRuntime(env, runtimeDeps);
  // Setting DEMOS_KEYSTORE disables the password default. Keep the resolved default and move only the fixture's wallet.
  const purchaseConfig = defaultPassword ? Object.freeze({ ...configured, keystorePath }) : configured;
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

  const network = { fetchImpl: ownerFetch, directoryFetchImpl: directoryFetch, chainFetchImpl: nodeFetch, clock }, portOf = settings => listingPortFor(settings, network);
  const seams = {
    ...network,
    stepFeeCeilings,
    terminal,
    disconnect,
    stopWithClient: stopFn,
    exit: () => assert.fail('unexpected exit'),
  };
  let current;
  function openFactory(settings, more) {
    current = createPurchaseFactory(settings, { ...seams, ...more });
    t.after(current.close);
    return current;
  }
  const factory = openFactory(purchaseConfig), port = portOf(purchaseConfig);
  async function reopen() {
    await current.close();
    const settings = Object.freeze({ ...purchaseConfig }), next = openFactory(settings);
    return { factory: next, port: portOf(settings), ...await next.get() };
  }
  /** A further factory over the same files, node and Directory, with a client that is there. The seller answers over its connection from now on. */
  async function anotherFactory() {
    const settings = Object.freeze({ ...purchaseConfig }), next = openFactory(settings, { disconnect: new AbortController() });
    world.seller = await openSeller(portOf(settings));
    return next;
  }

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
    return structuredClone({ dir, files, keystorePath, address, offset: Math.ceil(clock.now() - START) + 1, blocks, node: state, statusReads, sigs, logins, links, agreements: [...doubles.agreements] });
  }
  const budgetLedger = () => new SpendLedger(`${keystorePath}.purchase-budget`, 10_000n * DEM, () => new Date(clock.now()), stateDir);
  const world = { dir, stateDir, keystorePath, address, clock, node, sigs, logins, seller, offers, factory, network, port, reopen, disconnect, links, visits, request, env, purchaseConfig, budgetLedger, serverTools, inChild, anotherFactory, asked: () => asked, keep, advance(ms) { offset += ms; } };
  return world;
}

/** Once the seller has the recorded order, the node names no network fee. So the payment step stops before its page, and the purchase stays open. */
async function buyUpToPayment(w, buy = async () => (await w.factory.get()).adapter.buy(w.request)) {
  w.node.onMessage = message => { if (message === 'getNetworkParameters' && w.seller.requests.includes(DACS_SELLER_HTTP_PATHS.commitments)) throw new TypeError('fetch failed'); };
  try { return await buy(); } finally { w.node.onMessage = null; }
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
  assert.equal(archivedOf(w)[view.purchaseId].approvals[2].closed, true, 'the approval of a confirmed payment is closed');

  await w.factory.close();
  assert.equal(w.factory.built(), false);
  assert.equal(readdirSync(dirname(w.keystorePath)).includes('buyer.keystore.purchase-lock'), false);
});

function archivedOf(w, journal = journalOf(w)) {
  const text = readFileSync(`${w.keystorePath}.purchase-approvals.json`, 'utf8');
  assert.equal(sha256Hex(text), journal.approvalArchive);
  const { moved } = JSON.parse(text);
  for (const id of Object.keys(moved)) {
    assert.equal(journal.approvals?.[id], undefined);
    assert.equal(journal.useIntents?.[id], undefined);
  }
  return moved;
}

function claimsOf(w, paidId) {
  const journal = journalOf(w), moved = journal.approvalArchive ? archivedOf(w, journal) : {};
  if (paidId) assert.equal(moved[paidId].useIntents['1:anchor-create'].closed, true);
  const slots = [...Object.values(journal.useIntents ?? {}), ...Object.values(moved).map(record => record.useIntents)];
  return slots.map(row => row['1:anchor-create']?.writeState);
}
/**
 * Add a block right before each of these reads of the height, counted from the claim of the first order record. The wallet reads the height for
 * the bytes it signs, and the client reads it again before the key. When the two differ, the client takes a fresh height one more time.
 */
function addBlocksAt(w, ...reads) {
  let count = 0;
  w.node.onMessage = message => {
    if (message !== 'getLastBlockNumber' || claimsOf(w)[0] !== 'claimed' || !reads.includes(++count)) return;
    w.node.height++;
    if (count === reads.at(-1)) w.node.onMessage = null;
  };
}
for (const [when, read] of [['before the wallet reads', 1], ['after the wallet read', 2]]) {
  test(`one new block ${when} the height for an order record is taken, and the purchase is made once`, async t => {
    const w = await createFactoryWorld(t), { adapter } = await w.factory.get();
    addBlocksAt(w, read);
    const { code, value, message } = await settle(adapter.buy(w.request));
    await Promise.allSettled(w.visits);
    assert.deepEqual([code, value?.status, claimsOf(w, value?.purchaseId), w.node.onMessage], [null, 'settled_verified', ['issued'], null], message);
    assert.deepEqual([w.sigs.transactions, w.node.confirms, w.node.broadcasts], [2, 2, 2], 'one order record and one payment');
  });
}

test('a new block at both tries of an order record ends that purchase in the real factory, and the next one goes through', async t => {
  const w = await createFactoryWorld(t), { adapter } = await w.factory.get(), sent = () => [w.sigs.transactions, w.node.confirms, w.node.broadcasts];
  const claims = () => claimsOf(w);
  addBlocksAt(w, 2, 4);
  const first = await settle(adapter.buy(w.request));
  assert.deepEqual([first.code, first.value?.status, first.value?.next, claims(), sent(), w.node.onMessage], [null, 'agreement_rejected', 'none', ['unsent'], [0, 0, 0], null], first.message);
  const { purchaseId, diagnostics } = first.value, slot = journalOf(w).useIntents[purchaseId]['1:anchor-create'];
  assert.deepEqual(diagnostics, { ended: true, plan: 'retired', reservation: 'kept' });
  assert.deepEqual([slot.closed, slot.unsigned?.purchaseId, slot.unsigned?.originalRequestHash], [true, purchaseId, slot.originalRequestHash]);
  assert.ok(first.value.message.includes(' Its order record was not sent to the network. ') && first.value.message.endsWith(KEPT), first.value.message);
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
/** The saved end of the time of a purchase. */
function endOf(w, purchaseId) {
  const db = new DatabaseSync(`${w.keystorePath}.purchases.sqlite`, { readOnly: true });
  try { return db.prepare('SELECT expires_at FROM operations WHERE id = ?').get(purchaseId).expires_at; } finally { db.close(); }
}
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
  assert.equal(archivedOf(w)[purchaseId].approvals[2].closed, true, 'the approval of the payment is closed');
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
  const files = readdirSync(dirname(w.keystorePath));
  assert.ok(files.includes('buyer.keystore.purchases.sqlite'), 'purchase store opened');
  assert.ok(files.includes('buyer.keystore.wallet-journal.sqlite'), 'wallet journal opened');
  assert.equal(files.includes('buyer.keystore.purchase-lock'), false, 'no stray lock after get()');

  await w.factory.close();
  assert.equal(w.factory.built(), false);
  assert.equal(readdirSync(dirname(w.keystorePath)).includes('buyer.keystore.purchase-lock'), false);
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
  assert.equal(readdirSync(dirname(w.keystorePath)).includes('buyer.keystore.purchase-lock'), false);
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
    assert.deepEqual([answer.value?.outcome.code, answer.value?.message], ['wallet_signature_refused', unclaimedText(endOf(w, answer.value?.purchaseId))], inspect(answer));
  });
});

test('a lock file that is replaced during the last node read before a signature of a purchase stops that signature', async t => {
  const DELIVERY = DACS_SELLER_HTTP_PATHS.payments;
  // The client's node logins are counted apart, because the purchase has no check right before them.
  const signed = ({ sigs, logins }) => sigs.messages - logins.count + sigs.transactions;
  async function start(t, onRequest) {
    let w, requests = 0;
    w = await createFactoryWorld(t, { onNodeRequest(body) { if (w) onRequest(w, ++requests, body && JSON.parse(body).params[0].message); } });
    const { adapter } = await w.factory.get(), answer = await settle(adapter.buy(w.request));
    await Promise.allSettled(w.visits);
    return { w, answer };
  }
  // A whole purchase notes the last node request before each of its signatures: four messages and the CREATE, then the proof of the second
  // approval and the payment. The last one is before the seller is asked for the delivery, which the key of the seller session signs.
  const last = [];
  await t.test('with its own lock a purchase makes all seven signatures', async t => {
    const { w, answer } = await start(t, (world, number, message) => { if (!world.seller.requests.includes(DELIVERY)) last[signed(world)] = [number, message]; });
    assert.equal(answer.value?.status, 'settled_verified', inspect(answer));
    assert.deepEqual([w.sigs.messages - w.logins.count, w.sigs.transactions, w.node.broadcasts], [5, 2, 2]);
    assert.equal(w.seller.requests.at(-1), DELIVERY, 'the seller is asked for the delivery last');
  });
  // For each signature: what the node was sent before it, then the class and the code of the answer, the status and the client's node logins.
  const LOST = 'purchase_lane_owner_required', started = [0, 'unknown', LOST, 'agreement_pending', 0];
  const stops = [[0, 'refused', LOST, 'agreement_pending', 0], started, started, started, [0, 'unknown', LOST, 'agreement_rejected', 2],
    [1, 'unknown', LOST, 'awaiting_approval', 4], [1, 'unknown', LOST, 'payment_handoff', 6], [2, 'suspended', 'writes_stopped', 'settled_verified', 8]];
  for (const [count, [sent, ...shown]] of stops.entries()) await t.test(count < 7 ? `the lock file is replaced before signature ${count + 1}` : 'the lock file is replaced before the question about the delivery', async t => {
    let lock = null;
    const { w, answer } = await start(t, (world, number, message) => {
      if (number !== last[count][0]) return;
      assert.deepEqual([message, signed(world)], [last[count][1], count], 'this is the last read before the signature');
      lock = `${world.keystorePath}.purchase-lock`;
      rmSync(lock);
      putFile(lock, '{"pid":1}');
    });
    assert.ok(lock, 'the lock file was replaced');
    assert.equal(signed(w), count, inspect(answer));
    assert.deepEqual([w.node.confirms, w.node.broadcasts, w.seller.requests.includes(DELIVERY)], [sent, sent, false]);
    assert.equal(readFileSync(lock, 'utf8'), '{"pid":1}', 'the other lock file stays');
    const reserved = w.budgetLedger().keyedAll().filter(record => !record.released).map(record => record.stage).sort();
    assert.deepEqual(reserved, ['anchor', 'payment'], 'the amount stays reserved');
    // The answer is the view of the purchase. It says that the amount stays reserved, unless the payment is made.
    const { purchaseId, outcome, status, message } = answer.value ?? assert.fail(inspect(answer));
    assert.deepEqual([outcome.class, outcome.code, status, w.logins.count], shown, inspect(answer.value));
    // Before the fifth signature the order record is already claimed.
    assert.equal(message, count === 7 ? null : count === 4 ? unknownDispatchText(purchaseId) + ' ' + KEPT : status === 'agreement_pending' ? unclaimedText(endOf(w, purchaseId)) : KEPT);
    assert.match(purchaseId, /^pur_/);
  });
  // The cheap look at the names of the keystore: before a message, the CREATE and the payment.
  for (const [count, sent] of [[0, 0], [4, 0], [6, 1]]) await t.test(`the keystore gets a second name before signature ${count + 1}`, async t => {
    let second = null;
    const { w, answer } = await start(t, (world, number) => {
      if (number !== last[count][0]) return;
      linkSync(world.keystorePath, second = join(world.stateDir, 'second-name'));
    });
    assert.ok(second, 'the keystore has a second name');
    assert.deepEqual([signed(w), w.node.confirms, w.node.broadcasts], [count, sent, sent], inspect(answer));
    assert.deepEqual(w.budgetLedger().keyedAll().map(record => [record.stage, !!record.released]).sort(), [['anchor', false], ['payment', false]]);
    if (count === 4) {
      const { purchaseId, status, outcome, message } = answer.value;
      const slot = JSON.parse(readFileSync(`${w.keystorePath}.purchases.json`, 'utf8')).useIntents[purchaseId]['1:anchor-create'];
      assert.deepEqual([status, message, slot.writeState, slot.closed], ['agreement_rejected', unknownDispatchText(purchaseId) + ' ' + KEPT, 'claimed', false], inspect(answer));
      assert.deepEqual(outcome, { class: 'readback-only', code: 'agreement_rejected', retry: 'none', transportInvoked: null });
      assert.deepEqual(answer.value.diagnostics, { ended: false, plan: 'none', reservation: 'purchase_release_unproven' });
    } else {
      const { outcome, status, message } = answer.value;
      assert.deepEqual([outcome.class, outcome.code, status], ['suspended', 'writes_stopped', count === 0 ? 'agreement_pending' : 'payment_handoff']);
      assert.equal(message, count === 0 ? KEPT
        : 'Purchases are stopped. The payment status is unknown. All reserved amounts stay held.', inspect(answer));
    }
  });
});

/** The recorded CREATE settles once, with its full charge and the payment reservation still counted. */
function assertOrderSettled(w, purchaseId, before) {
  const [order, payment] = before;
  assert.deepEqual(before.map(row => [row.purchaseId, row.stage, row.released, row.settlements]),
    [[purchaseId, 'anchor', false, []], [purchaseId, 'payment', false, []]]);
  for (const row of before) assert.deepEqual(row.remaining, row.parts);
  const { entries, reservations, settlementIntents } = journalOf(w), [intent] = settlementIntents;
  const db = new DatabaseSync(`${w.keystorePath}.purchases.sqlite`, { readOnly: true });
  try {
    const { state } = db.prepare('SELECT state FROM operations WHERE id = ?').get(purchaseId);
    const { anchorWrite, agreement: { anchorReceipt: receipt } } = JSON.parse(state).protocol, [sent] = w.node.applied;
    assert.deepEqual(reservations.filter(row => row.key === order.key).map(row => row.binding),
      [{ operationId: purchaseId, reservedWriteId: anchorWrite.reservedWriteId }]);
    const tx = sent.response?.data?.transaction ?? sent;
    assert.deepEqual([receipt.state, receipt.transactionRef.value, receipt.nonce], ['finalized', tx.hash, String(tx.content.nonce)]);
  } finally { db.close(); }
  assert.equal(entries[purchaseId].agreementAnchor, 'done');
  const id = `${purchaseId}:anchor:${intent.historySeq}:executed`;
  assert.deepEqual(settlementIntents.map(row => [row.purchaseId, row.stage, row.key, row.settlementId, row.state, row.release]),
    [[purchaseId, 'anchor', order.key, id, 'done', true]]);
  assert.deepEqual(intent.retained, Object.fromEntries(Object.entries(order.parts).map(([key, amount]) => [key, String(amount)])));
  const revision = order.revision + 1, event = { id, revision, prior: order.parts, retained: order.parts, released: true };
  const expected = [{ ...order, revision, released: true, settlements: [event] }, payment], ledger = w.budgetLedger();
  assert.deepEqual(ledger.keyedAll(), expected);
  assert.equal(ledger.spentToday(), before.flatMap(row => Object.values(row.parts)).reduce((sum, amount) => sum + amount, 0n));
  return expected;
}

test('a lock file that is replaced during the last node read before a signature of a continued purchase stops that signature', async t => {
  const signed = ({ sigs, logins }) => sigs.messages - logins.count + sigs.transactions, FIRST = 5;
  /** Continue a purchase by its ID in the process that recorded its order. `onRequest` runs before each answer of the node from then on. */
  async function goOn(t, onRequest) {
    let isContinued = false, requests = 0;
    const w = await createFactoryWorld(t, { onNodeRequest(body) { if (isContinued) onRequest(w, ++requests, body && JSON.parse(body).params[0].message); } });
    const { purchaseId } = await buyUpToPayment(w), { adapter } = await w.factory.get();
    assert.deepEqual([signed(w), w.sigs.transactions, w.node.broadcasts], [FIRST, 1, 1], 'the order is recorded and nothing of the payment is signed');
    const before = w.budgetLedger().keyedAll();
    isContinued = true;
    const answer = await settle(adapter.resume({ purchaseId }));
    await Promise.allSettled(w.visits);
    return { w, purchaseId, answer, before };
  }
  // The proof of the second approval and the payment, each with the last node request before it.
  const last = {};
  await t.test('with its own lock it makes both signatures and pays once', async t => {
    const { w, answer } = await goOn(t, (world, number, message) => { last[signed(world)] = [number, message]; });
    assert.equal(answer.value?.status, 'settled_verified', inspect(answer));
    assert.deepEqual([signed(w), w.sigs.transactions, w.node.broadcasts], [FIRST + 2, 2, 2]);
  });
  for (const [name, count, status] of [['the proof of the second approval', FIRST, 'awaiting_approval'], ['the payment', FIRST + 1, 'payment_handoff']]) await t.test(`the lock file is replaced before ${name}`, async t => {
    let lock = null, atLock;
    const { w, purchaseId, answer, before } = await goOn(t, (world, number, message) => {
      if (number !== last[count][0]) return;
      assert.deepEqual([message, signed(world)], [last[count][1], count], 'this is the last read before the signature');
      atLock = world.budgetLedger().keyedAll();
      lock = `${world.keystorePath}.purchase-lock`;
      rmSync(lock);
      putFile(lock, '{"pid":1}');
    });
    assert.ok(lock, 'the lock file was replaced');
    assert.deepEqual([signed(w), w.node.confirms, w.node.broadcasts], [count, 1, 1], inspect(answer));
    assert.equal(readFileSync(lock, 'utf8'), '{"pid":1}', 'the other lock file stays');
    assert.deepEqual(atLock, assertOrderSettled(w, purchaseId, before), 'the debits stay unchanged after the lock is replaced');
    const view = answer.value ?? assert.fail(inspect(answer));
    assert.deepEqual([view.purchaseId, view.outcome.class, view.outcome.code, view.status, view.message], [purchaseId, 'unknown', 'purchase_lane_owner_required', status, KEPT], inspect(view));
  });
});

/** A purchase whose seller says that it is not ready, from the first request on. */
async function buyFromSellerThatStops(t) {
  const w = await createFactoryWorld(t);
  const isReadyFor = ready => w.seller.describe(issuedAt => ({ ready, expiresAt: issuedAt + 1_000 }));
  isReadyFor(true);
  w.seller.before('begin', () => { isReadyFor(false); w.advance(2_000); });
  const { adapter } = await w.factory.get(), answer = await settle(adapter.buy(w.request));
  await Promise.allSettled(w.visits);
  return { w, answer, isReadyFor };
}
const stagesOf = w => w.budgetLedger().keyedAll().map(({ stage, released }) => [stage, !!released]).sort();
const BOTH_KEPT = [['anchor', false], ['payment', false]];

test('a seller that is not ready any more after the first request frees nothing, and the answer names the reserved amount', async t => {
  const { w, answer } = await buyFromSellerThatStops(t), { outcome, status, message, next } = answer.value ?? assert.fail(inspect(answer));
  assert.deepEqual([outcome.class, outcome.code, status, next, message], ['unknown', 'seller_not_ready', 'agreement_pending', 'none', unclaimedText(endOf(w, answer.value.purchaseId))], inspect(answer));
  assert.deepEqual([w.seller.requests, w.sigs, w.node.confirms, w.node.broadcasts], [['begin'], { messages: 1, transactions: 0 }, 0, 0]);
  assert.deepEqual(stagesOf(w), BOTH_KEPT);
});

test('after a restart both amounts of a seller that is not ready any more stay reserved until the end that the signed request names', async t => {
  const { w, answer, isReadyFor } = await buyFromSellerThatStops(t), { purchaseId } = answer.value ?? assert.fail(inspect(answer)), signed = { ...w.sigs };
  const { readers } = await w.factory.get(), { expiresAt, state } = readers.operation(purchaseId), end = Date.parse(expiresAt);
  assert.equal(state.protocol.sessionBegin.body.scope.expiresAt, end, 'the signed request names the end of the purchase');
  // The purchase is asked for again by its Listing and then continued by its ID.
  const again = async () => {
    const { adapter } = await w.reopen(), answers = [await settle(adapter.buy(w.request)), await settle(adapter.resume({ purchaseId }))];
    await Promise.allSettled(w.visits);
    return answers;
  };
  for (const isReady of [false, true]) {
    isReadyFor(isReady);
    for (const { value: view } of await again()) assert.deepEqual([view?.purchaseId, view?.status, view?.message, view?.next], [purchaseId, 'agreement_pending', unclaimedText(end), 'none'], inspect(view));
    assert.deepEqual([stagesOf(w), w.seller.requests, w.sigs], [BOTH_KEPT, ['begin'], signed], 'nothing is freed, signed or sent');
  }
  w.advance(end - w.clock.now() + 1);
  await again();
  const rows = w.budgetLedger().keyedAll().filter(row => row.purchaseId === purchaseId);
  assert.deepEqual(rows.map(({ stage, released }) => [stage, !!released]).sort(), [['anchor', true], ['payment', true]], 'the end of the purchase frees both once');
});

test('dacs_buy says in a fixed text that the keystore has a second name or that the wallet is in use, and goes on once that is over', async t => {
  const w = await createFactoryWorld(t, { answer: () => 'deny' }), lock = `${w.keystorePath}.purchase-lock`, second = join(w.stateDir, 'second-name');
  const cases = [
    ['keystore_hard_linked', () => linkSync(w.keystorePath, second), () => rmSync(second), 'Your keystore file has more than one name (hard link), or the number of its names cannot be read. Stop both servers, keep the name that has the purchase files beside it, remove the other names, and check DEMOS_KEYSTORE. A set-up that was stopped can leave a second name that ends in .tmp. The refused step signed and sent nothing.'],
    ['journal_locked', () => putFile(lock, '{"pid":1}'), () => rmSync(lock), 'This wallet is in use, or a server stopped while using it. Try again when that server has finished. If this answer stays, stop both servers, check on the chain whether the last payment went out, then remove the file beside your keystore whose name ends in .purchase-lock. The refused step signed and sent nothing.'],
  ];
  const output = watchOutput(t), call = await w.serverTools();
  for (const [code, put, clear, message] of cases) {
    put();
    const before = readdirSync(w.dir, { recursive: true }).filter(name => /purchase-|second-name/.test(name)).sort(), written = output.stderr.length;
    expectResult(await call('dacs_buy', w.request), { code, message }, true);
    assert.equal(output.stderr.slice(written), `dacs-buyer dacs_buy: ${code} at call\n`);
    // The real server in a process of its own starts with this keystore and answers the same.
    const [[{ answer, links }]] = await w.inChild({ jobs: [{ calls: [['dacs_buy', w.request]] }] });
    expectResult(answer, { code, message }, true);
    assert.equal(links, 0);
    assert.deepEqual(readdirSync(w.dir, { recursive: true }).filter(name => /purchase-|second-name/.test(name)).sort(), before, 'no lock and no marker is made or removed');
    assert.deepEqual([w.links.length, w.sigs, w.node.confirms, w.node.broadcasts, w.seller.requests], [0, { messages: 0, transactions: 0 }, 0, 0, []], 'nobody was asked, and nothing was signed or sent');
    clear();
  }
  assert.equal((await call('dacs_buy', w.request)).structuredContent.outcome?.code, 'approval_declined', 'the same server goes on to its first page');
});

const FOLDER_REFUSAL = {
  code: 'funded_purchase_unavailable',
  message: 'A new purchase needs a separate wallet folder. Restoring this folder could also restore an old claim mark and let you pay twice. Before your first purchase, set DEMOS_KEYSTORE to a file in a private folder that does not contain DEMOS_STATE_DIR. Keep your current settings for saved purchases.',
};

test('with the mark beside the keystore a saved payment can still be read and reported once', async t => {
  const { w, purchaseId, sent } = await preparedWorld(t, sendUnconfirmed);
  copyPrivate(w.stateDir, dirname(w.keystorePath));
  w.env.DEMOS_STATE_DIR = dirname(w.keystorePath);
  const call = await w.serverTools(), pages = w.links.length;
  const saved = (await call('dacs_purchase_status', { purchaseId })).structuredContent;
  assert.equal(saved.purchaseId, purchaseId);
  assert.ok(UNKNOWN_PAYMENT.includes(saved.status), inspect(saved));
  expectResult(await call('dacs_buy', { ...w.request, new_purchase: true }), FOLDER_REFUSAL, true);
  assert.equal(paymentMarkOf(w, purchaseId), 'issued');
  w.node.include();
  for (const args of [w.request, { purchaseId }]) {
    const view = (await call('dacs_buy', args)).structuredContent;
    assert.deepEqual([view.purchaseId, view.status, paymentMarkOf(w, purchaseId)], [purchaseId, 'settled_verified', 'done'], inspect(view));
  }
  expectResult(await call('dacs_buy', { ...w.request, version: 2 }), FOLDER_REFUSAL, true);
  const rows = w.budgetLedger().keyedAll().filter(row => row.purchaseId === purchaseId && row.stage === 'payment');
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].settlements.length, rows[0].settlements[0].retained], [1, rows[0].parts]);
  assert.deepEqual([leftWallet(w), w.links.length], [sent, pages]);
});

test('a concurrent saved payment retry does not inherit the new purchase folder refusal', async t => {
  const { w, purchaseId, sent } = await preparedWorld(t, sendUnconfirmed);
  copyPrivate(w.stateDir, dirname(w.keystorePath));
  w.env.DEMOS_STATE_DIR = dirname(w.keystorePath);
  const call = await w.serverTools(), pages = w.links.length;
  w.node.include();
  const [fresh, retry] = await Promise.all([call('dacs_buy', { ...w.request, new_purchase: true }), call('dacs_buy', { purchaseId })]);
  expectResult(fresh, FOLDER_REFUSAL, true);
  const view = retry.structuredContent;
  assert.deepEqual([view.purchaseId, view.status, paymentMarkOf(w, purchaseId)], [purchaseId, 'settled_verified', 'done'], inspect(view));
  assert.deepEqual([leftWallet(w), w.links.length], [sent, pages]);
});

test('with the old folders the same listing ends an overdue explicit Start before the first approval', async t => {
  const w = await createFactoryWorld(t, { around: {
    createSourceDemoSellerTransport: (make, given) => make({ ...given, sessionPolicyFor() { throw new Error('interrupted'); } }),
  } });
  const { adapter, readers } = await w.factory.get();
  await settle(adapter.buy({ ...w.request, newPurchase: true }));
  const purchaseId = savedRows(t, w).lastId(), { status, expiresAt } = readers.operation(purchaseId);
  assert.deepEqual([status, w.links, stagesOf(w)], ['agreement_pending', [], []]);
  await w.factory.close();
  copyPrivate(w.stateDir, dirname(w.keystorePath));
  w.env.DEMOS_STATE_DIR = dirname(w.keystorePath);
  const call = await w.serverTools(), saved = async () => (await call('dacs_purchase_status', { purchaseId })).structuredContent;
  expectResult(await call('dacs_buy', w.request), FOLDER_REFUSAL, true);
  w.advance(Date.parse(expiresAt) - w.clock.now() + 1);
  expectResult(await call('dacs_buy', { ...w.request, new_purchase: true }), FOLDER_REFUSAL, true);
  expectResult(await call('dacs_buy', { ...w.request, version: 2 }), FOLDER_REFUSAL, true);
  assert.equal((await saved()).status, 'agreement_pending');
  expectResult(await call('dacs_buy', w.request), FOLDER_REFUSAL, true);
  assert.equal((await saved()).status, 'expired');
  assert.deepEqual([w.links, stagesOf(w), leftWallet(w), w.seller.requests], [[], [], [0, 0, 0, 0], []]);
});

test('with state inside the keystore folder a saved Start can still end on its proof', async t => {
  const { w, answer } = await buyFromSellerThatStops(t), { purchaseId } = answer.value, sent = leftWallet(w);
  const { readers } = await w.factory.get(), end = Date.parse(readers.operation(purchaseId).expiresAt);
  await w.factory.close();
  w.env.DEMOS_STATE_DIR = join(dirname(w.keystorePath), 'state');
  copyPrivate(w.stateDir, w.env.DEMOS_STATE_DIR);
  const call = await w.serverTools(), pages = w.links.length;
  const repeat = (await call('dacs_buy', w.request)).structuredContent;
  assert.deepEqual([repeat.purchaseId, repeat.status, stagesOf(w)], [purchaseId, 'agreement_pending', BOTH_KEPT], inspect(repeat));
  w.advance(end - w.clock.now() + 1);
  expectResult(await call('dacs_buy', { ...w.request, new_purchase: true }), FOLDER_REFUSAL, true);
  assert.deepEqual(stagesOf(w), BOTH_KEPT, 'the refused purchase ends nothing');
  const ended = (await call('dacs_buy', { purchaseId })).structuredContent;
  assert.equal(ended.purchaseId, purchaseId, inspect(ended));
  assert.deepEqual(stagesOf(w), [['anchor', true], ['payment', true]]);
  assert.deepEqual([leftWallet(w), w.links.length, w.seller.requests], [sent, pages, ['begin']]);
});

const named = { fileOf: ({ dir }) => join(dir, 'unlock'), settings: file => ({ DEMOS_KEYSTORE_PASSPHRASE_FILE: file }) };
for (const [name, { isDefaultKeystore = false, defaultPassword = false, fileOf, settings }] of Object.entries({
  'the file that is named': named,
  'the default file with the wallet in its own folder': { defaultPassword: true, fileOf: ({ stateDir }) => join(stateDir, 'wallet.passphrase'), settings: () => ({}) },
  'the default file beside the default keystore': { isDefaultKeystore: true, fileOf: ({ stateDir }) => join(stateDir, 'wallet.passphrase'), settings: () => ({}) },
})) {
  test(isDefaultKeystore ? 'the default keystore and password file refuse a new purchase before any signature' :
    `a purchase opens its wallet with the password that is in ${name} when the wallet opens`, async t => {
    const output = watchOutput(t), EARLIER = 'TEST-an-earlier-password', put = (file, text) => putFile(file, text + '\n');
    let file;
    const w = await createFactoryWorld(t, {
      isDefaultKeystore, defaultPassword,
      password(folders) { put(file = fileOf(folders), EARLIER); return settings(file); },
      // The checks before the first approval find another password, so a kept one would not open the wallet.
      answer({ kind }) { if (kind === 'start') put(file, PASSPHRASE); return 'approve'; },
    });
    if (defaultPassword) assert.deepEqual([w.purchaseConfig.keystorePassphraseFile, w.env.DEMOS_KEYSTORE_PASSPHRASE_FILE], [file, undefined]);
    if (isDefaultKeystore) {
      const call = await w.serverTools(), before = filesOf(w.dir);
      for (const args of [w.request, { ...w.request, new_purchase: true }]) expectResult(await call('dacs_buy', args), FOLDER_REFUSAL, true);
      assert.deepEqual([w.asked(), filesOf(w.dir)], [0, before], 'no node, directory or purchase files');
    }
    const { adapter } = await w.factory.get(), answer = await settle(adapter.buy(w.request));
    await Promise.allSettled(w.visits);
    if (isDefaultKeystore) {
      assert.equal(answer.code, FOLDER_REFUSAL.code, inspect(answer));
      assert.deepEqual([w.links, leftWallet(w), w.seller.requests, stagesOf(w)], [[], [0, 0, 0, 0], [], []]);
    } else {
      assert.equal(answer.code, null, answer.message);
      assert.equal(answer.value.status, 'settled_verified', JSON.stringify(answer.value));
      assert.deepEqual([w.sigs.transactions, w.node.broadcasts], [2, 2], 'the wallet opened for the CREATE and for the payment, and signed each once');
    }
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

test('a wrong password after the first approval ends the purchase with no signature or send, frees both amounts and lets the right password buy within the daily count', async t => {
  const WRONG = 'TEST-another-password';
  for (const [name, goOn] of Object.entries({
    'in the same program': w => w.factory,
    'in a program started anew': async w => { await w.factory.close(); return w.anotherFactory(); },
  })) await t.test(name, async t => {
    let file;
    const w = await createFactoryWorld(t, { password: folders => { putFile(file = named.fileOf(folders), WRONG); return named.settings(file); } });
    const folders = () => [w.dir, dirname(w.keystorePath)].map(path => readdirSync(path).sort());
    const output = watchOutput(t), call = await toolsOf(t, w), beside = folders(), limit = w.budgetLedger().remainingToday();
    const answer = await call('dacs_buy', w.request), view = answer.structuredContent;
    await Promise.allSettled(w.visits);
    assertEndedUnopened(w, { code: null, value: view }, 'keystore_unlock_failed');
    assert.deepEqual([w.links.length, leftWallet(w), w.seller.requests], [1, [0, 0, 0, 0], []], 'one approval, and nothing was signed, sent or asked');
    assert.equal(w.budgetLedger().remainingToday(), limit, 'the full daily amount is available again');
    assert.deepEqual(folders(), beside, 'no lock file and no other new file beside the keystore');
    assert.equal(view.message, 'The keystore password did not open the wallet, so this purchase has ended. Its order record was not sent to the network. Nothing was paid.');
    const shown = inspect(answer, { depth: Infinity }) + output.stdout + output.stderr;
    for (const hidden of [PASSPHRASE, WRONG]) assert.ok(!shown.includes(hidden), 'the password is nowhere');
    for (const path of [w.dir, file, w.keystorePath]) assert.ok(!shown.includes(path), 'no path is shown');

    putFile(file, PASSPHRASE);
    const bought = await settle((await (await goOn(w)).get()).adapter.buy({ ...w.request, newPurchase: true }));
    await Promise.allSettled(w.visits);
    assert.deepEqual([bought.code, bought.value?.status, w.sigs.transactions, w.node.broadcasts], [null, 'settled_verified', 2, 2], inspect(bought));
    assert.notEqual(bought.value.purchaseId, view.purchaseId);
    assert.ok(w.budgetLedger().remainingToday() < limit, 'the daily amount includes the purchase that was made');
    assert.equal(existsSync(`${w.keystorePath}.purchase-lock`), false);
  });
});

test('a purchase ended by a wrong password keeps the only place in the daily count', async t => {
  let file;
  const w = await createFactoryWorld(t, { password: folders => { putFile(file = named.fileOf(folders), 'TEST-another-password'); return named.settings(file); } });
  const limits = join(w.stateDir, 'limits.json'), amount = w.budgetLedger().remainingToday();
  writeFileSync(limits, JSON.stringify({ ...JSON.parse(readFileSync(limits, 'utf8')), dailyPurchases: 1 }) + '\n');
  const call = await toolsOf(t, w), first = await call('dacs_buy', w.request);
  await Promise.allSettled(w.visits);
  assertEndedUnopened(w, { code: null, value: first.structuredContent }, 'keystore_unlock_failed');
  assert.equal(w.budgetLedger().remainingToday(), amount);
  putFile(file, PASSPHRASE);
  const code = 'purchase_budget_cap_exceeded';
  expectResult(await call('dacs_buy', { ...w.request, new_purchase: true }), { code, message: OUTWARD_REFUSALS[code] }, true);
  assert.deepEqual([w.links.length, leftWallet(w), w.seller.requests], [1, [0, 0, 0, 0], []]);
  assert.equal(w.budgetLedger().remainingToday(), amount);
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
  /** The lock files and wallet journals among the opened files. The name of the test's own folder doesn't count. */
  const locksOf = opened => opened.filter(path => /lock|wallet-journal/.test(path.replace(w.dir, '')));
  const { verified, ...view } = (await (await w.serverTools())('dacs_purchase_status', { purchaseId })).structuredContent, done = effects();
  assert.deepEqual([verified, view.purchaseId, view.status, view.outcome.class, view.approvals, view.labels.verification], [false, purchaseId, 'awaiting_approval', 'unknown', { 1: 'approved', 2: 'open' }, 'Saved record only. Not verified.']);
  assert.doesNotMatch(JSON.stringify(view), /Nothing was signed/);
  const repeats = [w.request, { purchaseId }];

  await t.test('in a new process', async () => {
    // Vary only the limit. Each state directory needs the same proof for the wallet's saved order.
    const marks = readdirSync(w.stateDir).filter(name => /^purchase-claim-.*[.]json$/.test(name));
    assert.equal(marks.length, 1);
    const others = [{ ...w.request, version: 2 }, { purchaseId: 'pur_' + 'a'.repeat(16) }, { ...w.request, new_purchase: true }], cases = Object.entries(limits).map(([name, [code, text]]) => {
      const stateDir = join(w.dir, name);
      mkdirSync(stateDir, { mode: 0o700 });
      cpSync(join(w.stateDir, marks[0]), join(stateDir, marks[0]));
      put(join(stateDir, 'limits.json'), text);
      return [name, code, { DEMOS_STATE_DIR: stateDir }];
    });
    cases.push(['no limit setting', invalid, { DEMOS_DAILY_CAP_DEM: undefined }]);
    const before = files(), rows = await w.inChild({ jobs: cases.map(([, , settings]) => ({ env: { ...w.env, ...settings }, calls: [...repeats, ...others].map(args => ['dacs_buy', args]) })) });
    for (const [index, [name, code]] of cases.entries()) for (const [at, { answer, databases, requests, links, opened }] of rows[index].entries()) {
      const isRepeat = at < repeats.length, isNew = at === rows[index].length - 1, { purchaseId: number } = [...repeats, ...others][at];
      expectResult(answer, isRepeat ? view : number ? { code } : refusal(code), !isRepeat);
      assert.deepEqual([databases, requests, links], [isNew ? [] : [w.keystorePath + '.purchases.sqlite'], 0, 0], `${name} ${at}`);
      assert.deepEqual(locksOf(opened), [], `${name} ${at}`);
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
        seen = await afterStopLook(t, w, () => put(file, text), () => Promise.all([numbered, ...others].map(args => call('dacs_buy', args))), 4);
      } finally { put(file, kept); writeFileSync(journal, records); }
      const [alone, whole] = seen.value;
      // The text of this one code says nothing about a purchase.
      expectResult(alone, !isReadable && code === invalid ? refusal(code) : { code }, true);
      expectResult(whole, OUTWARD_REFUSALS[code] ? refusal(code) : { code }, true);
      assert.deepEqual([seen.looks, effects()], [4, done], `${name} ${isReadable}`);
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

  const reconciledEffects = () => [...done.slice(0, -1), assertOrderSettled(w, purchaseId, done.at(-1))];
  await t.test('in the server that has shown it before', async t => {
    const call = await w.serverTools(), shown = await call('dacs_buy', w.request), output = watchOutput(t);
    assert.deepEqual([shown.structuredContent.purchaseId, shown.structuredContent.status], [purchaseId, 'awaiting_approval']);
    // The first allowed call reads the order back before any limit changes.
    const reconciled = reconciledEffects();
    assert.deepEqual(effects(), reconciled);
    t.after(() => writeFileSync(limitsFile, saved));
    for (const [name, [code, text]] of Object.entries(limits)) for (const args of repeats) {
      put(limitsFile, text);
      const before = files(), written = output.stderr.length;
      expectResult(await call('dacs_buy', args), view);
      assert.equal(output.stderr.slice(written), `dacs-buyer dacs_buy: ${code} at call\n`);
      assert.deepEqual([files(), effects()], [before, reconciled], name);
    }
  });

  await t.test('also when the limit changes between the check of the server and the one of the factory', async t => {
    const reconciled = reconciledEffects();
    const foreign = saveForAnotherWallet(t, w, purchaseId), call = await w.serverTools(), output = watchOutput(t), before = files(), requests = w.asked();
    for (const [name, [code, file, text]] of Object.entries(faults)) for (const [args, expected] of asked(foreign)) {
      const kept = readFileSync(file, 'utf8'), written = output.stderr.length;
      let seen;
      try { seen = await afterStopLook(t, w, () => put(file, text), () => call('dacs_buy', args), 2); } finally { put(file, kept); }
      expectResult(seen.value, expected(code), !repeats.includes(args));
      assert.equal(output.stderr.slice(written), `dacs-buyer dacs_buy: ${code} at call\n`);
      assert.deepEqual([seen.looks, locksOf(seen.opened), files(), effects(), w.asked()], [2, [], before, reconciled, requests], name);
    }
    // With the limit as it was, the same server builds its factory and answers from it.
    const { value: { structuredContent: later }, looks } = await afterStopLook(t, w, () => {}, () => call('dacs_buy', w.request));
    assert.deepEqual([later.purchaseId, later.status, later.verified, later.labels.verification, looks > 1, w.asked() > requests], [purchaseId, 'awaiting_approval', undefined, undefined, true, true]);
    assert.deepEqual(effects(), reconciled);
    // From then on the call for a purchase ID shows that purchase, also when the limit changes behind the check of the server.
    for (const [name, [, file, text]] of Object.entries(faults)) {
      const kept = readFileSync(file, 'utf8'), written = output.stderr.length;
      let own;
      try { own = (await afterStopLook(t, w, () => put(file, text), () => call('dacs_buy', { purchaseId }), 2)).value; } finally { put(file, kept); }
      const { isError = false, structuredContent: { purchaseId: id, status, verified } } = own;
      assert.deepEqual([isError, id, status, verified, output.stderr.slice(written), effects()], [false, purchaseId, 'awaiting_approval', undefined, '', reconciled], name);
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

const MISMATCH = 'tp1_participant_profile_mismatch';
/** Buy once, up to the recorded Agreement and no further, and answer the saved purchase with its job. */
async function buyOnce(w) {
  const { readers } = await w.factory.get(), answer = await settle(buyUpToPayment(w));
  await Promise.allSettled(w.visits);
  assert.equal(answer.value?.status, 'awaiting_approval', inspect(answer));
  const { id, terms } = readers.operation(answer.value.purchaseId);
  return { id, jobId: terms.protocol.jobId };
}
/**
 * Writes the saved purchases beside the open factory. `copy(id, change)` saves a copy of one under its own ID and job, and `change(id, change)`
 * rewrites one and answers a function that puts it back. Both give `change` the row with its terms and its state read.
 */
function savedRows(t, w) {
  const db = new DatabaseSync(`${w.keystorePath}.purchases.sqlite`), read = id => db.prepare('SELECT * FROM operations WHERE id = ?').get(id);
  t.after(() => db.close());
  // Some rows are written while the node's answer is on its way, which has a time limit. So no write here waits for the disk.
  for (const pragma of ['busy_timeout = 5000', 'synchronous = OFF']) db.exec(`PRAGMA ${pragma}`);
  const changed = (row, change) => {
    const next = { ...row, terms: JSON.parse(row.terms), state: JSON.parse(row.state) };
    change(next);
    return { ...next, terms: JSON.stringify(next.terms), state: JSON.stringify(next.state) };
  };
  const update = ({ id, ...row }) => db.prepare(`UPDATE operations SET ${Object.keys(row).map(name => name + ' = ?')} WHERE id = ?`).run(...Object.values(row), id);
  let copies = 0;
  return {
    copy(id, change = () => {}) {
      const row = read(id);
      let end;
      // The IDs are random, so the letter may be the one that an ID ends with already.
      do end = 'ABCDEFGH'[copies++]; while (id.endsWith(end) || row.job_id.endsWith(end));
      const ids = { [id]: id.slice(0, -1) + end, [row.job_id]: row.job_id.slice(0, -1) + end };
      const renamed = JSON.parse(Object.entries(ids).reduce((json, [from, to]) => json.replaceAll(from, to), JSON.stringify(row)));
      const saved = changed({ ...renamed, idempotency_key: 'copy ' + end, handoff_token_hash: sha256Hex('copy ' + end) }, change), names = Object.keys(saved);
      db.prepare(`INSERT INTO operations (${names}) VALUES (${names.map(() => '?')})`).run(...Object.values(saved));
      return { id: saved.id, jobId: saved.job_id };
    },
    change(id, change) {
      const row = read(id);
      update(changed(row, change));
      return () => update(row);
    },
    addAccount(id) {
      const row = { ...db.prepare('SELECT * FROM accounts LIMIT 1').get(), id, auth_subject: id };
      db.prepare(`INSERT INTO accounts (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`).run(...Object.values(row));
      return id;
    },
    /** Saves an approval of a purchase, by its own wallet and of its own terms unless `change` says otherwise, and answers a function that takes it away. */
    addApproval(id, change) {
      const { terms, terms_hash } = read(id), row = { id: 'approval', operation_id: id, challenge_id: 'none', signer_address: JSON.parse(terms).buyer.wallet, terms_hash, signature: 'none', approved_at: 'none', ...change };
      db.exec('PRAGMA foreign_keys = OFF');
      db.prepare(`INSERT INTO approvals (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`).run(...Object.values(row));
      return () => db.prepare('DELETE FROM approvals WHERE id = ?').run(row.id);
    },
    lastId: () => db.prepare('SELECT id FROM operations ORDER BY rowid DESC LIMIT 1').get().id,
  };
}
/** Asks the factory's own reader whether this wallet and the seller may act in a job. Answers null, or the code of the refusal. */
async function jobAuthority(w, { port } = w) {
  const { binding, owner } = await port.ready(), own = 'did:demos:agent:' + w.address.slice(2);
  return async jobId => (await settle(assertTp1Authority(binding, owner.currentLocal(), [own, SELLER.claim], jobId))).code;
}
const all = (admit, jobs) => Promise.all(jobs.map(({ jobId }) => admit(jobId)));

test('a signed seller entry admits one open job for its Listing', async t => {
  let atProof = null;
  const w = await createFactoryWorld(t, { enroll: ({ listingPin }) => atProof?.(listingPin.listingId) });
  const job = await buyOnce(w), rows = savedRows(t, w), signed = { ...w.sigs }, asked = [...w.seller.requests], [, { listing, locator }] = w.offers;
  let admit = await jobAuthority(w);
  const pins = async work => { const from = w.node.proofs.length; await work(); return w.node.proofs.slice(from).map(({ listingPin }) => listingPin); };
  const firstPin = { listingId: LISTING_ID, version: 1, contentHash: contentHash(w.offers[0].listing) }, secondPin = { listingId: listing.listingId, version: 1, contentHash: contentHash(listing) };
  assert.deepEqual(await pins(async () => assert.equal(await admit(job.jobId), null)), [firstPin], 'one open job needs one signed entry for its own Listing');

  // Another Listing of the same seller. The job that is asked last is answered first.
  const elsewhere = rows.copy(job.id, ({ terms, state }) => {
    terms.listing = { ...secondPin, anchor: { kind: 'storage-program', locator } };
    state.protocol.listing = listing;
  }), answered = Promise.withResolvers();
  atProof = listingId => listingId === LISTING_ID ? answered.promise : undefined;
  assert.deepEqual(await pins(async () => {
    const slow = admit(job.jobId);
    assert.equal(await admit(elsewhere.jobId), null);
    answered.resolve();
    assert.equal(await slow, null);
  }).then(list => list.sort((a, b) => a.listingId < b.listingId ? -1 : 1)), [firstPin, secondPin]);

  // A second open job on the first Listing appears while the node's answer is on its way.
  let rival = null;
  atProof = listingId => { if (listingId === LISTING_ID) rival ??= rows.copy(job.id); };
  assert.deepEqual(await all(admit, [job, elsewhere]), [MISMATCH, null]);
  atProof = null;
  assert.deepEqual(await all(admit, [job, rival, elsewhere]), [MISMATCH, MISMATCH, null], 'an entry without a job says nothing about which of two it is for');
  admit = await jobAuthority(w, await w.reopen());
  assert.deepEqual(await all(admit, [job, rival, elsewhere]), [MISMATCH, MISMATCH, null], 'the same after a new start');

  // What the other purchase has to be so that it does not count, and what still counts.
  const ends = { stage: 'completed', bundle: { buyerCopyReadBack: true } }, stranger = 'did:demos:agent:' + '7'.repeat(64), account = rows.addAccount('local:0x' + '7'.repeat(64));
  const settled = protocol => row => { row.status = 'settled_verified'; Object.assign(row.state.protocol, protocol); };
  for (const [name, [answer, change]] of Object.entries({
    'a cancelled purchase': [null, row => { row.status = 'cancelled'; }],
    'a finished purchase': [null, settled(ends)],
    'a paid purchase whose last copy was not read back': [MISMATCH, settled({ ...ends, bundle: { buyerCopyReadBack: false } })],
    'a paid purchase that the seller has not finished': [MISMATCH, settled({ stage: 'payment-settled' })],
    'a purchase from another seller': [null, ({ terms, state }) => { terms.seller.claim = state.protocol.listing.seller.identity.presentedBy = stranger; }],
    'a purchase of another account': [null, row => { row.account_id = account; }],
    'a purchase of another Listing': [null, ({ terms }) => { terms.listing.listingId = 'fixture-third'; }],
    'a purchase of another version': [null, ({ terms }) => { terms.listing.version = 2; }],
    'a purchase of another content': [null, ({ terms }) => { terms.listing.contentHash = 'e'.repeat(64); }],
    'a purchase that cannot be checked': [MISMATCH, ({ state }) => { state.protocol.listing = null; }],
  })) {
    const undo = rows.change(rival.id, change);
    assert.equal(await admit(job.jobId), answer, name);
    undo();
  }
  assert.equal(await admit(job.jobId), MISMATCH, 'the other purchase is open again');
  assert.deepEqual([w.sigs, w.seller.requests, w.node.broadcasts], [signed, asked, 1], 'no answer signed, asked the seller or sent anything');
});

test('a job tag must match even when the seller and Listing agree', async t => {
  // The signed entries of the node name no job. Here each is given the job that a row names, after the real reader has checked it.
  let tags = [{}], afterRead = null, atProof = null;
  const w = await createFactoryWorld(t, { enroll: () => atProof?.(), around: {
    openStdioEnrollmentSource: (make, given) => ({ async openEnrollmentReader(...asked) {
      const reader = await make(given).openEnrollmentReader(...asked);
      return { close: () => reader.close(), entriesFor: async (...args) => (await reader.entriesFor(...args)).flatMap(entry => tags.map(tag => ({ ...entry, ...tag }))) };
    } }),
    createStdioAuthoritySources(make, given) {
      const { participantImplementations: { entriesFor }, ...sources } = make(given);
      return { ...sources, participantImplementations: { async entriesFor(...args) { const entries = await entriesFor(...args); afterRead?.(); return entries; } } };
    },
  } });
  const job = await buyOnce(w), rows = savedRows(t, w), rival = rows.copy(job.id), signed = { ...w.sigs }, asked = [...w.seller.requests], admit = await jobAuthority(w);
  const own = { jobId: job.jobId }, others = { jobId: rival.jobId };
  for (const [name, given, answers] of [
    ['an entry for each job', [own, others], [null, null]],
    ['the entry of the other job is revoked', [own, { ...others, revoked: true }], [null, MISMATCH]],
    ['only an entry for the other job', [others], [MISMATCH, null]],
    ['an entry for no job', [{ jobId: null }], [MISMATCH, MISMATCH]],
    ['two entries for one job', [own, own], [MISMATCH, MISMATCH]],
    ['no entry names a job', [{}], [MISMATCH, MISMATCH]],
  ]) {
    tags = given;
    assert.deepEqual(await all(admit, [job, rival]), answers, name);
  }
  const end = rows.change(rival.id, row => { row.status = 'cancelled'; });
  tags = [others];
  assert.equal(await admit(job.jobId), MISMATCH, 'an entry for another job is no entry, also when only one job is open');
  tags = [{}];
  assert.equal(await admit(job.jobId), null, 'the control: one open job and an entry without a job');

  // The saved purchase changes while its entry is read, and right after the read.
  const changes = { 'another content': ({ terms }) => { terms.listing.contentHash = 'e'.repeat(64); }, 'another seller': ({ terms }) => { terms.seller.claim = 'did:demos:agent:' + '7'.repeat(64); },
    'no such job': row => { row.job_id = null; } };
  for (const [name, change] of Object.entries({ ...changes, 'another state': ({ state }) => { state.protocol.revision += 1; } })) for (const when of ['during', 'after']) {
    let undo = null;
    const strike = () => { undo ??= rows.change(job.id, change); };
    if (when === 'during') atProof = strike; else afterRead = strike;
    assert.equal(await admit(job.jobId), when === 'during' && changes[name] ? 'authority_evidence_changed' : MISMATCH, `${name}, ${when} the read`);
    atProof = afterRead = null;
    undo();
    assert.equal(await admit(job.jobId), null, name + ': the control, with the purchase as it was');
  }
  end();
  assert.deepEqual([w.sigs, w.seller.requests, w.node.broadcasts], [signed, asked, 1], 'no answer signed, asked the seller or sent anything');

  // The factory closes while the entry is read.
  let closing = null;
  tags = [own];
  afterRead = () => { closing ??= w.factory.close(); };
  assert.equal(await admit(job.jobId), MISMATCH, 'a factory that closed admits nobody');
  await closing;
});

test('only a pinned operator list admits a seller on testnet', async t => {
  const entryFor = request => signEnrollmentAnswer({ request, block: ENROLL_BLOCK }).response.entries[0], other = 'did:demos:agent:' + '7'.repeat(64);
  let answer;
  const w = await createFactoryWorld(t, { enroll: request => answer(request) });
  await w.factory.get();
  const { verifier, binding, owner } = await w.port.ready();
  assert.equal((await verifier.verify({ ...w.request, fresh: true })).transactable, true, 'the Listing itself can be bought');
  /** Asks the factory's own reader whether the seller of the Listing that was just checked may be approached. */
  const discover = async () => (await settle(assertTp1Authority(binding, owner.currentLocal(), [SELLER.claim], DACS_SELLER_DISCOVERY_FORMAT))).code;
  for (const [name, [code, list]] of Object.entries({
    'a list without entries': [MISMATCH, () => ({ entries: [] })],
    'a revoked seller': [MISMATCH, request => ({ entries: [{ ...entryFor(request), revoked: true }] })],
    'an entry of another seller': ['enrollment_invalid', request => ({ entries: [{ ...entryFor(request), claim: other }] })],
    'a list under another key': ['enrollment_unverified', () => ({ wrongKey: true })],
  })) {
    answer = list;
    assert.equal(await discover(), code, name);
    answer = () => ({});
    assert.equal(await discover(), null, name + ': the control, with the seller on the list');
  }
  assert.deepEqual([w.sigs, w.seller.requests, w.links], [{ messages: 0, transactions: 0 }, [], []], 'no answer signed, asked the seller or opened a page');
});

const NOT_ADMITTED = { code: 'seller_not_admitted', message: 'This seller is not admitted on the test network yet, so no purchase can start. You were not asked to approve anything. Nothing was signed or paid.' };
const UNCHECKED = { code: 'seller_check_unavailable', message: 'The seller could not be checked, so no purchase was started. You can try again. You were not asked to approve anything. Nothing was signed or paid.' };
/** How often the keystore file is opened or read from now on, as `{count}`. */
function watchKeystore(t, { keystorePath }) {
  const seen = { count: 0 };
  for (const name of ['openSync', 'readFileSync']) {
    const { [name]: real } = fs, { mock } = t.mock.method(fs, name, (path, ...rest) => { if (String(path) === keystorePath) seen.count++; return Reflect.apply(real, fs, [path, ...rest]); });
    t.after(() => { mock.restore(); syncBuiltinESMExports(); });
  }
  syncBuiltinESMExports();
  return seen;
}
/** Everything that a purchase can leave behind, as counts. */
function tracesOf(w) {
  const db = new DatabaseSync(`${w.keystorePath}.purchases.sqlite`, { readOnly: true });
  try {
    return { pages: w.links.length, reservations: w.budgetLedger().keyedAll().length, purchases: db.prepare('SELECT count(*) AS n FROM operations').get().n, signatures: { ...w.sigs },
      sellerRequests: w.seller.requests.length, sent: w.node.confirms + w.node.broadcasts };
  } finally { db.close(); }
}
/** The registered tools over the open factory of this world. Its seller answers over the same connection. */
async function toolsOf(t, w) {
  const never = async () => assert.fail('this tool is not asked');
  return connectTools(t, createBuyerServer({ buyer: (await w.factory.get()).adapter, directoryClient: { search: never }, getListing: never, projectListing: never }));
}
const NO_TRACES = { pages: 0, reservations: 0, purchases: 0, signatures: { messages: 0, transactions: 0 }, sellerRequests: 0, sent: 0 };

/** The entry that the test node signs for the seller of a question, to be changed by a case. */
const entryOf = request => signEnrollmentAnswer({ request, block: ENROLL_BLOCK }).response.entries[0];
/** The questions about a seller that reached the node since `from`, without their nonces, in the order of their Listings. */
const askedOf = (w, from = 0) => w.node.proofs.slice(from).map(({ sellerClaim, participantClaim, listingPin }) => ({ sellerClaim, participantClaim, listingPin })).sort((a, b) => a.listingPin.listingId < b.listingPin.listingId ? -1 : 1);
const questionAbout = ({ listing }) => ({ sellerClaim: SELLER.claim, participantClaim: SELLER.claim, listingPin: { listingId: listing.listingId, version: 1, contentHash: contentHash(listing) } });

test('dacs_buy asks the signed operator list about the seller before the first page, and each answer but a yes has its own refusal', async t => {
  const other = 'did:demos:agent:' + '7'.repeat(64), silent = Promise.withResolvers();
  t.after(() => silent.resolve());
  for (const [name, [expected, list]] of Object.entries({
    'an empty list': [NOT_ADMITTED, () => ({ entries: [] })],
    'a revoked entry': [NOT_ADMITTED, entry => ({ entries: [{ ...entry, revoked: true }] })],
    'a revoked entry beside a current one': [NOT_ADMITTED, entry => ({ entries: [entry, { ...entry, revoked: true }] })],
    'two current entries': [NOT_ADMITTED, entry => ({ entries: [entry, { ...entry, evidence: 'operator row 2' }] })],
    'a list under a key that the pin does not name': [UNCHECKED, () => ({ wrongKey: true })],
    'an entry of another seller': [UNCHECKED, entry => ({ entries: [{ ...entry, claim: other }] })],
    'an entry of another network profile': [UNCHECKED, entry => ({ entries: [{ ...entry, profile: { ...entry.profile, chainIdentity: 'd'.repeat(64) } }] })],
    'an answer for another nonce': [UNCHECKED, (entry, request) => ({ request: { ...request, nonce: 'e'.repeat(64) } })],
    'an answer for another Listing': [UNCHECKED, (entry, request) => ({ request: { ...request, listingPin: { ...request.listingPin, version: 2 } } })],
    'an answer about another seller': [UNCHECKED, (entry, request) => ({ request: { ...request, sellerClaim: other } })],
    'an answer at a block that the node does not have': [UNCHECKED, () => ({ block: { height: ENROLL_BLOCK.height, blockHash: 'f'.repeat(64) } })],
    'a node that names another network after its answer': [UNCHECKED, (entry, request, node) => { node.chainIdentity = 'd'.repeat(64); return {}; }],
    'a node whose connection fails': [UNCHECKED, () => { throw new TypeError('fetch failed'); }],
    'a node that does not answer': [UNCHECKED, () => silent.promise],
  })) await t.test(name, async t => {
    let w;
    w = await createFactoryWorld(t, { enroll: request => list(entryOf(request), request, w.node) });
    // The purchase parts are open now, which has read the address from the keystore.
    const call = await toolsOf(t, w), keystore = watchKeystore(t, w), shown = await call('dacs_buy', w.request);
    assert.deepEqual(shown.structuredContent, expected);
    expectResult(shown, expected, true);
    assert.deepEqual([tracesOf(w), keystore.count], [NO_TRACES, 0]);
    assert.deepEqual(askedOf(w), [questionAbout(w.offers[0])], 'one question about the exact Listing');
  });
});

test('each new purchase asks the operator list again about its own Listing, and an admitted seller gets to the end of the Start', async t => {
  let answer = () => ({ entries: [] });
  const w = await createFactoryWorld(t, { enroll: () => answer() }), call = await toolsOf(t, w), keystore = watchKeystore(t, w);
  // Two Listings of the seller at once.
  for (const shown of await Promise.all(w.offers.map(({ listing: { listingId } }) => call('dacs_buy', { ...w.request, listingId })))) expectResult(shown, NOT_ADMITTED, true);
  assert.deepEqual(askedOf(w), w.offers.map(questionAbout).sort((a, b) => a.listingPin.listingId < b.listingPin.listingId ? -1 : 1));
  assert.deepEqual([tracesOf(w), keystore.count], [NO_TRACES, 0]);

  // The same server and the same request, once the list names the seller.
  const from = w.node.proofs.length;
  answer = () => ({});
  const { structuredContent: view } = await buyUpToPayment(w, () => call('dacs_buy', w.request));
  await Promise.allSettled(w.visits);
  assert.equal(view.status, 'awaiting_approval', inspect(view));
  assert.deepEqual(tracesOf(w), { pages: 2, reservations: 2, purchases: 1, signatures: { ...w.sigs, transactions: 1 }, sellerRequests: w.seller.requests.length, sent: 2 });
  assert.ok(w.seller.requests.includes(DACS_SELLER_HTTP_PATHS.commitments) && w.sigs.messages > 0 && keystore.count > 0, 'the counters see a purchase');
  assert.deepEqual(askedOf(w, from)[0], questionAbout(w.offers[0]));
  assert.equal(new Set(w.node.proofs.map(({ nonce }) => nonce)).size, w.node.proofs.length, 'each question has its own nonce');
});

test('a seller that leaves the operator list between the two checks keeps the purchase unknown with both amounts reserved', async t => {
  let w;
  w = await createFactoryWorld(t, { enroll: request => w.links.length ? { entries: [{ ...entryOf(request), revoked: true }] } : {} });
  const { structuredContent: view } = await (await toolsOf(t, w))('dacs_buy', w.request);
  await Promise.allSettled(w.visits);
  assert.deepEqual([view.outcome?.class, view.status, view.next, view.message], ['unknown', 'agreement_pending', 'none', unclaimedText(endOf(w, view.purchaseId))], inspect(view));
  assert.equal(view.outcome.code, 'buyer_operation_refused', inspect(view.outcome));
  assert.deepEqual([w.seller.requests, w.sigs, w.node.confirms, w.node.broadcasts, w.links.length], [['begin'], { messages: 1, transactions: 0 }, 0, 0, 1]);
  assert.deepEqual(stagesOf(w), BOTH_KEPT);
});

test('a repeat of a saved purchase is answered as before while the operator list cannot be read, and only a new purchase asks for it', async t => {
  const { w, view: { purchaseId } } = await preparedWorld(t, recordOrder), call = await w.serverTools(), asked = w.node.proofs.length;
  const { structuredContent: before } = await call('dacs_buy', w.request), traces = tracesOf(w);
  assert.deepEqual([before.purchaseId, before.status], [purchaseId, 'awaiting_approval'], inspect(before));
  w.node.onMessage = message => { if (message === 'getParticipantEnrollmentProof') { w.node.proofs.push('refused'); throw new TypeError('fetch failed'); } };
  expectResult(await call('dacs_buy', w.request), before);
  assert.equal(w.node.proofs.length, asked, 'a repeat asks nothing about the seller');
  expectResult(await call('dacs_buy', { ...w.request, new_purchase: true }), UNCHECKED, true);
  assert.deepEqual([w.node.proofs.length, tracesOf(w)], [asked + 1, traces]);
});

test('a stop, a client that leaves and a factory that closes end the question about the seller, each with its own code', async t => {
  const reached = [], late = Promise.withResolvers();
  t.after(() => late.resolve());
  const stopFile = w => join(w.stateDir, 'STOP');
  for (const [name, { end, isLate = true, code, reason }] of Object.entries({
    'a stop file while the node is silent': { end: w => writeFileSync(stopFile(w), ''), code: 'writes_stopped', reason: 'kill' },
    'a stop file right before the answer': { end: w => writeFileSync(stopFile(w), ''), isLate: false, code: 'writes_stopped', reason: 'kill' },
    'a client that leaves while the node is silent': { end: w => w.disconnect.abort(), code: 'writes_stopped', reason: 'client_disconnected' },
    'a factory that closes while the node is silent': { end: w => { reached.push(w.factory.close()); }, code: 'purchase_composition_closed' },
  })) await t.test(name, async t => {
    let w;
    w = await createFactoryWorld(t, { enroll() { end(w); return isLate ? late.promise : {}; } });
    const { adapter } = await w.factory.get(), began = performance.now(), { code: given, error } = await settle(adapter.buy(w.request));
    assert.deepEqual([given, error?.details?.reason], [code, reason], inspect(error));
    assert.ok(performance.now() - began < 8_000, 'the call does not wait for the time limit of the read');
    await Promise.all(reached.splice(0));
    assert.deepEqual(tracesOf(w), NO_TRACES);
  });
});

/** Everything the files of a world hold, as one text. `keep(name)` may leave files out. */
const textOf = ({ dir }, keep = () => true) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter(file => file.isFile() && keep(file.name)).map(file => readFileSync(join(file.parentPath, file.name), 'latin1')).join('\n');

test('a payee outside the allowed list is refused and both checks are the same function', async t => {
  // Every other test of this file buys without a list.
  const other = '0x' + 'c'.repeat(64);
  for (const [name, { list, setting, isAllowed }] of Object.entries({
    'a list with another payee': { list: [other], isAllowed: false },
    'an empty list': { list: [], isAllowed: false },
    'a setting with the payee in upper case and without its prefix': { setting: `${other},${SELLER.address.slice(2).toUpperCase()}`, isAllowed: true },
  })) await t.test(name, async t => {
    const w = await createFactoryWorld(t, { purchase: list ? { recipientAllowlist: list } : {}, password: () => ({ DEMOS_KEYSTORE_PASSPHRASE: PASSPHRASE, ...(setting && { DEMOS_RECIPIENT_ALLOWLIST: setting }) }) });
    const { adapter } = await w.factory.get(), checks = ['createApprovalGuard', 'createBuyerAdapter'].map(part => parts.made[part].given[0].assertPayeeAllowed);
    assert.ok(typeof checks[0] === 'function' && checks[0] === checks[1], 'the guard and the adapter ask the same function');
    // The list was read once. What its caller adds later changes nothing.
    list?.push(SELLER.address);
    const before = w.budgetLedger().remainingToday(), answer = await settle(isAllowed ? buyUpToPayment(w) : adapter.buy(w.request));
    await Promise.allSettled(w.visits);
    if (isAllowed) {
      assert.equal(answer.value?.status, 'awaiting_approval', inspect(answer));
      assert.deepEqual([w.sigs.transactions, w.node.broadcasts], [1, 1]);
    } else {
      assert.equal(answer.code, 'purchase_payee_not_allowed', inspect(answer));
      assert.deepEqual([w.sigs, w.node.confirms, w.node.broadcasts, w.seller.requests, w.links], [{ messages: 0, transactions: 0 }, 0, 0, [], []], 'nobody was asked, and nothing was signed or sent');
      assert.deepEqual([w.budgetLedger().remainingToday(), w.budgetLedger().keyedAll()], [before, []], 'nothing is reserved');
    }
    await w.factory.close();
    const files = textOf(w).toLowerCase();
    assert.ok(files.includes(w.address.slice(2)) && !files.includes(other.slice(2)), 'the files name the wallet, and no address of the list');
  });
});

test('the wallet exists only after its marker is saved and a failed save signs nothing', async t => {
  const names = ['savePurchase', 'getPurchase', 'listPurchases'], lockAndMarker = () => ['.purchase-lock', '.purchase-only'].map(end => existsSync(w.keystorePath + end));
  /** What the store that the wallet was given answers now. */
  const answers = async store => (await Promise.all(names.map(name => settle(store[name]())))).map(({ code }) => code);
  const unavailable = names.map(() => 'purchase_store_unavailable'), seen = [];
  const w = await createFactoryWorld(t, { around: { async createKeystoreWalletActions(make, options) {
    seen.push(await answers(options.purchaseStore));
    const wallet = await make(options);
    // The store is not open yet either.
    seen.push(lockAndMarker(), await answers(wallet.store));
    return wallet;
  } } });

  // The marker cannot be created.
  const { openSync: open } = fs;
  let isFull = true;
  const mocked = t.mock.method(fs, 'openSync', (path, ...rest) => { if (isFull && String(path).endsWith('.purchase-only')) throw Object.assign(Error('no space'), { code: 'ENOSPC' }); return open(path, ...rest); });
  syncBuiltinESMExports();
  t.after(() => { mocked.mock.restore(); syncBuiltinESMExports(); });
  assert.equal((await settle(w.factory.get())).code, 'ENOSPC');
  assert.deepEqual([w.factory.built(), lockAndMarker(), seen], [false, [false, false], [unavailable]], 'no wallet, no lock and no marker is left');
  assert.equal(existsSync(w.keystorePath + '.purchases.sqlite'), false, 'no purchase store was opened');
  assert.deepEqual([w.sigs, w.node.confirms, w.node.broadcasts, w.seller.requests, w.links, w.budgetLedger().keyedAll()], [{ messages: 0, transactions: 0 }, 0, 0, [], [], []], 'nothing was signed, sent or reserved');

  // The same factory builds once the marker can be saved.
  isFull = false;
  await w.factory.get();
  assert.deepEqual([w.factory.built(), seen], [true, [unavailable, unavailable, [false, true], unavailable]], 'the wallet is there after the marker and after the lock was given back');
  const wallet = await parts.made.createKeystoreWalletActions.value;
  assert.deepEqual(await wallet.store.listPurchases(), []);
  const { id } = await buyOnce(w);
  assert.deepEqual((await wallet.store.listPurchases()).map(({ purchaseId }) => purchaseId), [id], 'the wallet reads the purchases of the one open store');
  await w.factory.close();
  assert.deepEqual(await answers(wallet.store), unavailable, 'and none once the factory is closed');
});

/** Notes each Listing that the purchase verifier hands to the sources of the authority reader. */
function noteRegistrations(noted) {
  return { createStdioAuthoritySources(make, given) {
    const sources = make(given);
    return { ...sources, registerVerifiedListing(pin) { noted.push(structuredClone(pin)); return sources.registerVerifiedListing(pin); } };
  } };
}
const pinOf = ({ listing, locator }) => ({ listingId: listing.listingId, version: 1, seller: SELLER.claim, contentHash: contentHash(listing), anchor: { kind: 'storage-program', locator } });

test("the purchase verifier wrapper registers the verdict's own content hash and full anchor only for a fresh transactable exact tuple", async t => {
  const noted = [];
  let atNode = null;
  const w = await createFactoryWorld(t, { onNodeRequest: (body, url) => atNode?.(url), around: noteRegistrations(noted) });
  const [first, second] = w.offers, { verifier } = await w.port.ready(), check = (more = {}) => verifier.verify({ ...w.request, fresh: true, ...more });
  assert.equal((await check()).transactable, true);
  assert.deepEqual(noted, [], 'without a purchase factory a checked Listing is registered nowhere');

  await w.factory.get();
  const display = createDisplayListingVerifier(w.purchaseConfig, w.network);
  t.after(() => display.close());
  assert.equal((await (await display.ready()).verifier.verify({ ...w.request, fresh: true })).transactable, true);
  assert.equal((await check({ fresh: false })).transactable, true);
  assert.deepEqual(noted, [], 'neither the checker of shown Listings nor a check that may be old registers one');
  assert.equal((await check()).transactable, true);
  assert.deepEqual(noted.splice(0), [pinOf(first)], 'the control: a fresh check registers the exact Listing once');

  // Two Listings at once. The one that is asked first ends last.
  const gate = Promise.withResolvers(), reached = Promise.withResolvers();
  atNode = url => { if (url.endsWith('/storage-program/' + first.locator)) { reached.resolve(); return gate.promise; } };
  const slow = check();
  await reached.promise;
  assert.equal((await check({ listingId: second.listing.listingId })).contentHash, contentHash(second.listing));
  gate.resolve();
  assert.equal((await slow).contentHash, contentHash(first.listing));
  atNode = null;
  assert.deepEqual(noted.splice(0), [pinOf(second), pinOf(first)], 'each check registers its own Listing');

  // A Listing that cannot be bought: the Directory and the chain show the same title, which is not the signed one.
  const { listing } = first;
  first.listing = { ...listing, offering: { ...listing.offering, title: 'Another title' } };
  const verdict = await settle(check());
  assert.deepEqual(verdict.value?.checks.filter(({ ok }) => !ok).map(({ name }) => name), ['standard-reader-verified'], inspect(verdict));
  first.listing = listing;
  assert.deepEqual(noted, []);

  // The factory closes while a check waits for the node.
  const last = Promise.withResolvers(), asked = Promise.withResolvers();
  atNode = url => { if (url.endsWith('/storage-program/' + first.locator)) { asked.resolve(); return last.promise; } };
  const pending = settle(check());
  await asked.promise;
  const closing = w.factory.close();
  last.resolve();
  await Promise.all([pending, closing]);
  assert.deepEqual(noted, [], 'a check that ends after the factory closed registers nothing');
});

test('the new purchase check calls the same wrapped verifier instance the protocol factory was given, on every check', async t => {
  const noted = [], w = await createFactoryWorld(t, { around: noteRegistrations(noted) });
  await buyOnce(w);
  const { verifier } = await w.port.ready(), { createProtocolPurchases, createPurchaseService } = doubles.factories;
  assert.ok(typeof verifier.verify === 'function' && parts.made.createBuyerAdapter.given[0].verifier === verifier, 'the adapter');
  assert.ok(createProtocolPurchases.options.listingVerifier === verifier, 'the protocol');
  assert.ok(createPurchaseService.options.verifier === verifier, 'the purchase service');
  assert.deepEqual(createProtocolPurchases.options.service, { kind: 'fixed-text' });
  assert.ok(noted.length > 0);
  for (const pin of noted) assert.deepEqual(pin, pinOf(w.offers[0]));
});

test('each enrollment reader closes once', async t => {
  const opened = [];
  let atOpen = null, atRead = null, atProof = null, atClose = null;
  const w = await createFactoryWorld(t, { enroll: () => atProof?.(), around: { openStdioEnrollmentSource(make, given) {
    const source = make(given);
    return { async openEnrollmentReader(...asked) {
      const reader = await source.openEnrollmentReader(...asked), seen = { claim: asked[0], closed: 0 };
      opened.push(seen);
      await atOpen?.();
      return { async entriesFor(...args) { await atRead?.(); return reader.entriesFor(...args); }, close() { seen.closed++; atClose?.(); return reader.close(); } };
    } };
  } } });
  await w.factory.get();
  const { verifier, binding, owner } = await w.port.ready();
  await verifier.verify({ ...w.request, fresh: true });
  assert.deepEqual(opened, [], 'no reader is open without a question about a seller');
  const discover = async () => (await settle((async () => assertTp1Authority(binding, owner.currentLocal(), [SELLER.claim], DACS_SELLER_DISCOVERY_FORMAT))())).code;
  const closedOnce = (count, name) => assert.deepEqual(opened.splice(0), Array(count).fill({ claim: SELLER.claim, closed: 1 }), name);

  assert.deepEqual(await Promise.all([discover(), discover()]), [null, null]);
  closedOnce(2, 'a read that succeeds');
  atProof = () => ({ wrongKey: true });
  assert.equal(await discover(), 'enrollment_unverified');
  closedOnce(1, 'a proof that fails');

  // The factory closes while one reader is being opened and another one has a read that does not end. The first one arrives only once
  // the factory closes the second one.
  const gates = { open: Promise.withResolvers(), read: Promise.withResolvers() }, reached = { open: Promise.withResolvers(), read: Promise.withResolvers() };
  t.after(() => { gates.open.resolve(); gates.read.resolve(); });
  atProof = null;
  atRead = () => { reached.read.resolve(); return gates.read.promise; };
  const reading = discover();
  await reached.read.promise;
  atOpen = () => { reached.open.resolve(); return gates.open.promise; };
  const opening = discover();
  await reached.open.promise;
  atClose = () => gates.open.resolve();
  await w.factory.close();
  assert.deepEqual(opened.map(({ closed }) => closed), [1, 1], 'the close of the factory closes both, although neither read has ended');
  gates.read.resolve();
  assert.ok((await Promise.all([reading, opening])).every(code => code !== null), 'a factory that closes admits nobody');
  closedOnce(2, 'a read that ends after the close');
  assert.notEqual(await discover(), null);
  assert.deepEqual(opened, [], 'a closed factory opens no reader');
});

test('closing the factory cancels the active approval before returning', async t => {
  // The page itself ends only after `gate`, so until then only the handle of the open approval can end its link.
  const gate = Promise.withResolvers(), cancels = [];
  let ended = null;
  const w = await createFactoryWorld(t, {
    around: {
      createPageApproval(make, given) { const page = make(given); return { ...page, close: async () => { await gate.promise; return page.close(); } }; },
      trackPageApprovals: (make, page, closer) => make({ ...page, async prepare(input) {
        const handle = await page.prepare(input);
        return { ...handle, cancel() { cancels.push(input.card.headline); return handle.cancel(); } };
      } }, closer),
    },
    async answer({ link }) {
      const first = w.factory.close(), now = [...cancels], second = w.factory.close();
      const late = await nativeFetch(`${link}/approve`, { method: 'POST', headers: { origin: new URL(link).origin } }).then(({ status }) => status, () => null);
      gate.resolve();
      ended = { now, late, isOne: first === second, close: await settle(first) };
      return 'leave';
    },
  });
  const { adapter } = await w.factory.get(), answer = await settle(adapter.buy(w.request));
  await Promise.allSettled(w.visits);
  assert.equal(parts.made.trackPageApprovals.count, 1);
  assert.equal(parts.made.createBuyerAdapter.given[0].page, parts.made.trackPageApprovals.value, 'the adapter shows its pages through the closer');
  assert.deepEqual([ended.now.length, ended.isOne, ended.close.code], [1, true, null], 'the link ended in the turn of the call');
  assert.ok(answer.code, 'the purchase is refused');
  assert.notEqual(ended.late, 200, 'the old link accepts no yes');
  assert.deepEqual([w.sigs, w.node.confirms, w.node.broadcasts, w.seller.requests, w.budgetLedger().keyedAll()], [{ messages: 0, transactions: 0 }, 0, 0, [], []], 'nothing was signed, sent or reserved');
});

test('no buyer-held seller key, seed or handle is written anywhere after a scripted purchase and close', async t => {
  const w = await createFactoryWorld(t), { Demos } = await import('@kynesyslabs/demosdk/websdk'), proto = Object.getPrototypeOf(new Demos().crypto), { sign: signWithKey } = proto;
  let walletKey;
  t.mock.method(proto, 'sign', async function kept(...args) { walletKey ??= Buffer.from((await this.getIdentity('ed25519')).privateKey); return Reflect.apply(signWithKey, this, args); });
  const { jobId } = await buyOnce(w), session = w.seller.sessionSecrets(jobId), entropy = Buffer.alloc(32, 5);
  assert.equal(walletKey.subarray(-32).toString('hex'), w.address.slice(2), 'the key of the wallet that signed');
  const secrets = { "the session's key": session.seed, "the seller's key": SELLER.seed, "the wallet's key": walletKey.subarray(0, 32), "the wallet's entropy": entropy,
    "the wallet's phrase": Buffer.from(entropyToMnemonic(entropy, wordlist)), 'the password': Buffer.from(PASSPHRASE) };
  const formsOf = bytes => ['latin1', 'hex', 'base64', 'base64url'].map(form => bytes.toString(form).replace(/=+$/, ''));
  const found = (text, wanted) => Object.keys(wanted).filter(name => formsOf(wanted[name]).some(form => text.includes(form)));
  // Each secret is found in each form, so an empty answer means something.
  for (const [name, bytes] of Object.entries(secrets)) for (const form of formsOf(bytes)) assert.ok(found(`before ${form} after`, secrets).includes(name), name);

  const named = { 'the session': session.publicKey, 'the wallet': Buffer.from(w.address.slice(2), 'hex') }, capability = { 'the capability': Buffer.from(session.capability) };
  const read = () => ({ all: textOf(w), others: textOf(w, name => !name.includes('.purchases.sqlite')) }), open = read();
  await w.factory.close();
  for (const [when, { all, others }] of Object.entries({ open, closed: read() })) {
    assert.deepEqual(found(all, named), Object.keys(named), `${when}: the files name the public keys of the session and of the wallet`);
    assert.deepEqual(found(all, secrets), [], `${when}: and hold none of the secrets`);
    // The client keeps the session's capability in the row of its purchase, because the purchase may go on after a restart.
    assert.deepEqual([found(all, capability), found(others, capability)], [['the capability'], []], `${when}: the capability is in the purchase store alone`);
  }
});

test('seller commands use the delegated transport during the current step and the plugin holds no seller key', async t => {
  const { contextChallenge, context, state, proposals, commitments } = DACS_SELLER_HTTP_PATHS, commands = [contextChallenge, context, state, proposals, commitments];
  const transport = () => parts.made.createSourceDemoSellerTransport.given[0];
  /** Whether the boundary that the seller transport was given has a running pass here. Outside a pass it refuses before it looks at a request. */
  const isInPass = () => { try { transport().effectBoundary.signerFor(); } catch (error) { return error.code !== 'purchase_composition_invalid'; } return true; };
  await t.test('every command of a Start', async t => {
    const w = await createFactoryWorld(t), names = ['begin', 'bootstrap', 'identity', ...commands], inPass = [];
    for (const name of names) w.seller.before(name, () => { inPass.push(isInPass()); });
    await buyOnce(w);
    assert.deepEqual([...new Set(w.seller.requests)].sort(), names.sort(), 'the seller answered every command');
    // The state is only read, so it may be asked for again.
    assert.deepEqual([contextChallenge, context, proposals, commitments].map(name => w.seller.requests.filter(asked => asked === name).length), [1, 1, 1, 1]);
    assert.deepEqual(inPass, w.seller.requests.map(() => true), 'each request went out in the pass of its step');
    assert.equal(isInPass(), false, 'no pass is left');
    // The transport takes no key and no signer of the seller.
    assert.deepEqual(Object.keys(transport()).sort(), ['authority', 'binding', 'delegatedCommandsFor', 'effectBoundary', 'endpointProofFor', 'sessionPolicyFor']);
    assert.deepEqual(Object.keys(transport().effectBoundary).sort(), ['signerFor', 'withSession']);
    assert.throws(() => transport().endpointProofFor(), { code: 'endpoint_proof_unavailable' });
  });
  await t.test('a saved command after the factory closed', async t => {
    const w = await createFactoryWorld(t);
    w.seller.before(context, () => { throw new TypeError('fetch failed'); });
    const { adapter } = await w.factory.get(), answer = await settle(adapter.buy(w.request));
    await Promise.allSettled(w.visits);
    assert.equal(answer.value?.outcome.class, 'unknown', inspect(answer));
    const { service, readers } = parts.made.createBuyerAdapter.given[0], operationId = answer.value.purchaseId, given = { operationId, token: readers.token(operationId) }, asked = [...w.seller.requests], signed = { ...w.sigs };
    assert.equal(asked.at(-1), context, 'the command went out and has no answer');
    await w.factory.close();
    assert.equal((await settle(service.agreementContextAccept(given))).code, 'writes_stopped');
    assert.deepEqual([w.seller.requests, w.sigs], [asked, signed], 'nothing more was sent or signed');
  });
});

test('a seller request reads the current approval at each stop check', async t => {
  const { contextChallenge } = DACS_SELLER_HTTP_PATHS, transport = () => parts.made.createSourceDemoSellerTransport.given[0];
  const withdraw = row => { row.withdrawn_at = new Date(START).toISOString(); }, cancel = row => { row.status = 'cancelled'; };
  await t.test('what both readers answer', async t => {
    const w = await createFactoryWorld(t), { id } = await buyOnce(w), rows = savedRows(t, w), { readers } = await w.factory.get(), other = '0x' + 'c'.repeat(64);
    // The begin request is asked about only while the Agreement is pending.
    rows.change(id, row => { row.status = 'agreement_pending'; });
    const { approval } = transport().delegatedCommandsFor(readers.operation(id)), both = (asked = id) => [approval.readBeginState(asked), approval.read(asked)];
    const stopFile = join(w.stateDir, 'STOP'), isCurrent = name => assert.deepEqual(both().map(({ current }) => current), [true, true], name);
    isCurrent('the approval of this purchase');
    for (const [name, [code, begin]] of Object.entries({
      withdrawn: ['approval_withdrawn', () => rows.change(id, withdraw)],
      'withdrawn and cancelled': ['approval_withdrawn', () => rows.change(id, row => { withdraw(row); cancel(row); })],
      'withdrawn and of another wallet': ['approval_withdrawn', () => rows.change(id, row => { withdraw(row); row.terms.buyer.wallet = other; })],
      cancelled: ['approval_terminal', () => rows.change(id, cancel)],
      'of another account': ['approval_missing', () => rows.change(id, row => { row.account_id = rows.addAccount('local:' + other); })],
      'of another wallet': ['approval_unreadable', () => rows.change(id, row => { row.terms.buyer.wallet = other; })],
      'with an approval by another wallet': ['approval_unreadable', () => rows.addApproval(id, { signer_address: other })],
      'with an approval of other terms': ['approval_unreadable', () => rows.addApproval(id, { terms_hash: 'f'.repeat(64) })],
      'while a stop file is there': ['approval_unreadable', () => { writeFileSync(stopFile, ''); return () => rmSync(stopFile); }],
    })) {
      const end = begin();
      assert.deepEqual(both(), Array(2).fill({ current: false, code }), name);
      end();
      isCurrent(name + ', and no longer');
    }
    assert.deepEqual(both(id.slice(0, -1) + (id.endsWith('A') ? 'B' : 'A')), Array(2).fill({ current: false, code: 'approval_missing' }), 'another purchase');
    await w.factory.close();
    assert.deepEqual(both(), Array(2).fill({ current: false, code: 'approval_unreadable' }), 'a closed factory');
  });
  for (const [name, { change, code, isAtPage }] of Object.entries({
    'withdrawn before the first request': { change: withdraw, code: 'approval_withdrawn', isAtPage: true },
    'withdrawn between two commands': { change: withdraw, code: 'approval_withdrawn' },
    'cancelled between two commands': { change: cancel, code: 'cancelled_unpaid' },
  })) await t.test(name, async t => {
    const end = () => { const rows = savedRows(t, w); rows.change(rows.lastId(), change); };
    const w = await createFactoryWorld(t, { answer: () => { if (isAtPage) end(); return 'approve'; } });
    if (!isAtPage) w.seller.before(contextChallenge, end);
    const { adapter } = await w.factory.get(), answer = await settle(adapter.buy(w.request));
    await Promise.allSettled(w.visits);
    assert.equal(answer.value?.outcome.code, code, inspect(answer));
    assert.deepEqual(w.seller.requests, isAtPage ? [] : ['begin', 'bootstrap', 'identity', contextChallenge], 'nothing more is sent to the seller');
    assert.deepEqual([w.sigs, w.node.broadcasts], [{ messages: isAtPage ? 1 : 3, transactions: 0 }, 0], 'and nothing more is signed');
  });
});

test('the signed seller session ends when the purchase approval ends', async t => {
  /** A world whose session policy goes through `policy(own, operation)`. */
  const withPolicy = (t, policy, more = {}) => createFactoryWorld(t, { ...more, around: { createSourceDemoSellerTransport: (make, given) => make({ ...given, sessionPolicyFor: operation => policy(given.sessionPolicyFor, operation) }) } });
  const invalid = { code: 'seller_delegation_invalid' }, endAt = approvalExpiresAt => ({ terms: { approvalExpiresAt } }), iso = ms => new Date(ms).toISOString();
  await t.test('thirty minutes after the purchase was prepared', async t => {
    let P, asked = 0;
    const w = await withPolicy(t, (own, operation) => { asked++; return own(operation); }, { answer({ kind }) {
      // The purchase is prepared at P and approved four minutes later. A page stays open for five.
      if (kind === 'start') { w.clock.now = now; w.advance(P + 240_000 - now()); }
      return 'approve';
    } }), { now } = w.clock;
    P = now();
    w.clock.now = () => P;
    const { id } = await buyOnce(w), { readers } = await w.factory.get(), operation = readers.operation(id), { sessionBegin, sessionDelegation } = operation.state.protocol, end = P + 1_800_000;
    assert.ok(now() >= P + 240_000, 'the session began four minutes after P');
    assert.equal(operation.terms.approvalExpiresAt, iso(end));
    const signedProof = JSON.parse(sessionBegin.buyerProofMessage.slice(sessionBegin.buyerProofMessage.indexOf('{')));
    assert.deepEqual([sessionBegin.scope.expiresAt, sessionBegin.proofPayload.expiresAt, signedProof.expiresAt, sessionDelegation.payload.expiresAt], [end, end, end, end], 'the request, its signed proof and the signed delegation');
    assert.equal(asked, 1);

    // The policy itself, ten minutes after P.
    const T = P + 600_000, { sessionPolicyFor } = parts.made.createSourceDemoSellerTransport.given[0];
    w.clock.now = () => T;
    assert.deepEqual(sessionPolicyFor(operation), { expiresAt: end });
    assert.deepEqual(sessionPolicyFor(endAt(iso(T + 1))), { expiresAt: T + 1 }, 'any end after now');
    for (const wrong of [undefined, null, end, 'soon', '', iso(T), iso(T - 1)]) assert.throws(() => sessionPolicyFor(endAt(wrong)), invalid, String(wrong));
    for (const wrong of [undefined, {}]) assert.throws(() => sessionPolicyFor(wrong), invalid);
    for (const wrong of [NaN, -1, T + 0.5, Infinity, String(T)]) { w.clock.now = () => wrong; assert.throws(() => sessionPolicyFor(operation), invalid, `a clock that says ${wrong}`); }
    w.clock.now = now;
  });
  for (const [name, change] of Object.entries({
    'a clock without a time': (w, own, operation) => { const { now } = w.clock; w.clock.now = () => NaN; try { return own(operation); } finally { w.clock.now = now; } },
    'an approval that ends now': (w, own, operation) => { const { now } = w.clock, T = now(); w.clock.now = () => T; try { return own({ ...operation, ...endAt(iso(T)) }); } finally { w.clock.now = now; } },
  })) await t.test(name, async t => {
    const w = await withPolicy(t, (own, operation) => change(w, own, operation)), { adapter, readers } = await w.factory.get(), answer = await settle(adapter.buy(w.request));
    await Promise.allSettled(w.visits);
    assert.equal(answer.code ?? answer.value.outcome.code, 'seller_delegation_invalid', inspect(answer));
    assert.deepEqual([w.sigs, w.seller.requests, w.node.confirms, w.node.broadcasts], [{ messages: 0, transactions: 0 }, [], 0, 0], 'nothing was signed or sent');
    assert.equal(readers.operation(savedRows(t, w).lastId()).state.protocol.sessionBegin ?? null, null, 'and no request was saved');
  });
  await t.test('after a restart', async t => {
    let asked = 0;
    const w = await withPolicy(t, (own, operation) => { asked++; return own(operation); });
    w.seller.before('begin', () => { throw new TypeError('fetch failed'); });
    const { adapter, readers } = await w.factory.get(), answer = await settle(adapter.buy(w.request));
    await Promise.allSettled(w.visits);
    const id = savedRows(t, w).lastId(), { sessionBegin } = readers.operation(id).state.protocol, signed = { ...w.sigs };
    assert.deepEqual([answer.value?.outcome.class, asked, w.seller.requests, signed.messages], ['unknown', 1, ['begin'], 1], inspect(answer));
    w.advance(60_000);
    const next = await w.reopen(), { service } = parts.made.createBuyerAdapter.given[0];
    const { message } = await service.agreementBeginRequest({ operationId: id, token: next.readers.token(id), address: w.address });
    assert.equal(message, sessionBegin.buyerProofMessage);
    assert.deepEqual(next.readers.operation(id).state.protocol.sessionBegin, sessionBegin, 'the saved request and its end are the same');
    assert.deepEqual([asked, w.seller.requests, w.sigs], [1, ['begin'], signed], 'the policy was not asked again, and nothing was signed or sent');
  });
});

/**
 * Wraps the guard of a factory. `seen(name)` runs before the guard checks a request ('expect') and before each of the two node checks that it
 * makes right before a signature ('bind', 'beforeSignature'), and once both are answered ('answered'). `refused` gets the code of each refusal,
 * `owners` who held the lock at Approval 1.
 */
const aroundGuard = ({ seen = () => {}, refused = [], owners = [] }) => ({ createApprovalGuard(make, given) {
  const { bind, fences } = given.admission, before = (name, run) => async (...args) => { await seen(name); return run(...args); };
  const beforeSignature = async saved => { const answer = await before('beforeSignature', fences.beforeSignature)(saved); await seen('answered'); return answer; };
  const guard = make({ ...given, admission: { ...given.admission, bind: before('bind', bind), fences: { ...fences, beforeSignature } } });
  const noted = run => async (...args) => { try { return await run(...args); } catch (error) { refused.push(error.code); throw error; } };
  return { ...guard, expect: noted(before('expect', guard.expect)), approve: noted(guard.approve), recordApproval1(owner, approved) { owners.push(owner); return guard.recordApproval1(owner, approved); } };
} });
/** How many uses of an approval the saved purchase journal of a world holds. */
const usesOf = w => Object.values(journalOf(w).useIntents ?? {}).flatMap(Object.keys).length;

test('the composed guard uses the saved operation and page selection', async t => {
  await t.test('what the factory gives the guard', async t => {
    const w = await createFactoryWorld(t), { readers } = await w.factory.get(), [guard] = parts.made.createApprovalGuard.given, [transport] = parts.made.createSourceDemoSellerTransport.given;
    assert.ok(guard.readOperation === readers.operation, 'the reader of the saved purchases');
    assert.ok(guard.consumeApprovedSelection === consumeApprovedSelection, 'the function of the approval page');
    assert.deepEqual([guard.admission.bind, guard.admission.fences?.beforeSignature].map(check => typeof check), ['function', 'function'], 'the node checks');
    assert.ok(!('binding' in guard.admission) && guard.binding === transport.binding, 'and the binding on its own, which the client gets too');
  });
  await t.test('both node checks and one saved use before each signature', async t => {
    const log = [], w = await createFactoryWorld(t, { around: aroundGuard({ seen: name => { if (['bind', 'beforeSignature'].includes(name)) log.push([name, usesOf(w)]); } }), onMessageSigned: () => { log.push(['signed', usesOf(w)]); } });
    await buyOnce(w);
    assert.deepEqual(log.slice(0, 12), [0, 1, 2, 3].flatMap(used => [['bind', used], ['beforeSignature', used], ['signed', used + 1]]));
    assert.deepEqual([w.sigs.messages - w.logins.count, w.sigs.transactions], [4, 1]);
  });
  for (const [name, signed] of [['the first signature', 0], ['the third signature', 2]]) await t.test('another chain at the second check before ' + name, async t => {
    const refused = [], w = await createFactoryWorld(t, { around: aroundGuard({ refused, seen: check => { if (check === 'beforeSignature' && w.sigs.messages === signed) w.node.chainIdentity = 'f'.repeat(64); } }) });
    await settle((await w.factory.get()).adapter.buy(w.request));
    await Promise.allSettled(w.visits);
    assert.deepEqual([refused, usesOf(w)], [['identity_mismatch'], signed], 'the guard refused it and saved no use of the approval');
    assert.deepEqual([w.sigs, w.node.confirms, w.node.broadcasts], [{ messages: signed, transactions: 0 }, 0, 0], 'nothing more was signed or sent');
  });
  await t.test('a page selection is used once', async t => {
    const owners = [];
    let run = null;
    // The buyer is asked about the CREATE while the renewal is recorded, and declines it afterwards.
    const w = await createFactoryWorld(t, { around: aroundGuard({ owners }), answer({ kind }) { if (kind === 'start') return 'approve'; run = settle(renew()); return run.then(() => 'deny'); } });
    async function renew() {
      const { value: guard } = parts.made.createApprovalGuard, [{ page, readers }] = parts.made.createBuyerAdapter.given, id = savedRows(t, w).lastId(), { binding, owner } = await w.port.ready();
      const payload = { ...readers.operation(id).state.protocol.sessionDelegation.payload, sessionPublicKey: 'a'.repeat(64) };
      const renewal = { purchaseId: id, operationId: id, payload, message: (await sellerSessionDelegationSigningBytes(payload, binding, owner.currentLocal())).toString('utf8'), expiresAt: w.clock.now() + 60_000 };
      const link = await page.prepareReapproval({ ...renewal, stopped: () => false });
      link.activate();
      await nativeFetch(link.url + '/approve', { method: 'POST', headers: { origin: new URL(link.url).origin } });
      assert.equal(await link.decision, 'approved');
      const approvedSelection = link.takeSelection(), record = async selection => (await settle(guard.recordReapproval(owners.at(-1), { ...renewal, approvedSelection: selection }))).code, state = () => [journalOf(w), { ...w.sigs }, [...w.seller.requests]];
      const before = state(), forged = await record(Object.freeze({})), afterForged = state(), first = await record(approvedSelection), after = state();
      return { id, before, forged, afterForged, first, after, second: await record(approvedSelection), afterSecond: state() };
    }
    await settle((await w.factory.get()).adapter.buy(w.request));
    await Promise.allSettled(w.visits);
    const { error, value } = await run;
    assert.ifError(error);
    assert.deepEqual([value.forged, value.first, value.second], ['approval_selection_invalid', null, 'approval_selection_invalid'], 'one that no page gave, the one of the page, and the same again');
    assert.deepEqual([value.afterForged, value.afterSecond], [value.before, value.after], 'a refused selection saves, signs and sends nothing');
    const [[before, ...effects], [after, ...effectsAfter]] = [value.before, value.after];
    assert.deepEqual([after.revision, after.approvals[value.id].R.round, effectsAfter], [before.revision + 1, 1, effects], 'the selection of the page saves one revision');
    assert.deepEqual([w.sigs.transactions, w.node.broadcasts], [0, 0]);
  });
});

test("a signature inside the step's deadline goes through and one after it refuses unavailable", async t => {
  await t.test('a node that answers slowly', async t => {
    const w = await createFactoryWorld(t, { around: aroundGuard({ seen: () => delay(100) }) });
    assert.ok(Math.abs(w.clock.now() - performance.now()) > 1e12, 'the two clocks of the guard are far apart');
    await buyOnce(w);
    assert.equal(w.sigs.messages - w.logins.count, 4);
  });
  // The step ends thirty minutes after the purchase was prepared. `counted` moves the counter that no one can set.
  for (const [name, { ms, at, counted = 0, signed }] of Object.entries({
    'the calendar passes the deadline between two signatures': { ms: 31 * 60_000, at: 'expect', signed: 1 },
    'the calendar passes the deadline while the node answers': { ms: 31 * 60_000, at: 'answered', signed: 1 },
    'the calendar goes back between two signatures': { ms: -10_000, at: 'expect', signed: 1 },
    'the calendar stands still while the counter goes on': { ms: -6_000, at: 'expect', counted: 6_000, signed: 1 },
  })) await t.test(name, async t => {
    const refused = [], { now } = performance;
    let isMoved = false;
    t.mock.method(performance, 'now', () => now.call(performance) + (isMoved ? counted : 0));
    const w = await createFactoryWorld(t, { around: aroundGuard({ refused, seen(check) { if (check === at && w.sigs.messages === signed && !isMoved) { isMoved = true; w.advance(ms); } } }) });
    await settle((await w.factory.get()).adapter.buy(w.request));
    await Promise.allSettled(w.visits);
    assert.deepEqual([isMoved, refused], [true, ['unavailable']]);
    assert.deepEqual([w.sigs, usesOf(w), w.node.confirms, w.node.broadcasts], [{ messages: signed, transactions: 0 }, signed, 0, 0], 'the key was not used again');
  });
});

test('a status read answers from the saved purchase without waiting for the purchase setup', async t => {
  const during = [];
  let atNode = null;
  // The no on its second page ends the first purchase, so that another one may begin.
  const w = await createFactoryWorld(t, { onNodeRequest: () => atNode?.(), answer: ({ number }) => number === 1 ? 'approve' : 'deny' });
  const first = await settle((await w.factory.get()).adapter.buy(w.request)), id = first.value?.purchaseId;
  await Promise.allSettled(w.visits);
  await w.factory.close();
  const call = await w.serverTools(), files = () => readdirSync(w.dir, { recursive: true }).filter(name => !/-(wal|shm)$/.test(name)).sort();
  /** The view that the registered tool gives, or 'late', and the files that the read left behind. */
  const ask = async () => {
    const before = files(), answer = await Promise.race([call('dacs_purchase_status', { purchaseId: id }), delay(5_000, 'late', { ref: false })]);
    return { answer, left: files().filter(name => !before.includes(name)) };
  };
  const saved = await ask(), view = saved.answer.structuredContent;
  assert.deepEqual([view?.purchaseId, view?.status, saved.left], [id, 'cancelled', []], inspect([first, saved]));

  // The other purchase is the first call that needs the factory. The first node read of its setup waits until the status has answered.
  atNode = async () => {
    const asked = [];
    // Whatever reaches the node from here on comes from the status read.
    atNode = () => { asked.push('node'); };
    const { answer, left } = await ask();
    atNode = null;
    during.push({ answer, left, asked, pages: w.links.length });
  };
  const bought = await call('dacs_buy', { ...w.request, listingId: OTHER_LISTING_ID });
  await Promise.allSettled(w.visits);
  assert.deepEqual(during, [{ ...saved, asked: [], pages: 2 }], 'the saved view, before the other purchase had a page');
  assert.equal(w.links.length, 3, `the setup went on afterwards: ${inspect(bought)}`);
  assert.deepEqual(await ask(), saved);
});
