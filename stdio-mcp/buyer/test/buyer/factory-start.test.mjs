// Real-factory purchase start tests: createPurchaseFactory -> factory.get() -> adapter.buy() through Approval 1,
// the authenticated seller exchange, the CREATE approval page, broadcast/readback and seller commitment, with every
// member of dacsProtocol built by the factory itself. Also covers client disconnect and stopWithClient wiring.
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import { chmodSync, closeSync, constants, mkdirSync, mkdtempSync, openSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inspect } from 'node:util';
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
const { DEC16_BLOCK_ONE_HASH } = await import('../../src/admission.mjs');
const { stepFeeCeilings } = await import('../../src/fee-ceilings.mjs');
const { createPurchaseFactory, createPurchaseRuntime, listingPortFor } = await import('../../src/runtime.mjs');
const { createPurchaseTools } = await import('../../src/buyer-adapter.mjs');
const { noteRefusal, toToolResult } = await import('../../src/seller-output.mjs');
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
const LISTING_ID = 'fixture-report';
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
 * the server looks for it when `DEMOS_KEYSTORE` is unset.
 */
async function createFactoryWorld(t, {
  password = () => ({ DEMOS_KEYSTORE_PASSPHRASE: PASSPHRASE }),
  isDefaultKeystore = false,
  answer = () => 'approve',
  onPagePrepared = null,
  onBroadcast = null,
  onMessageSigned = null,
  wrapStopWithClient = null,
  nodeMode = 'answer',
} = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'factory-start-')));
  chmodSync(dir, 0o700);
  const stateDir = join(dir, 'state');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const began = performance.now();
  let offset = 0;
  // Clock moves at real pace with performance.now() so the approval guard's two-clock check stays aligned.
  const clock = { now: () => Math.floor(START + (performance.now() - began) + offset) };
  t.mock.method(Date, 'now', clock.now);
  new SpendLedger(stateDir, 10_000n * DEM, () => new Date(clock.now())).setUserLimit(1_000n * DEM);

  const listing = signedListing(SELLER, { listingId: LISTING_ID, origin: SELLER_ORIGIN, now: START });
  const locator = `stor-${sha256Hex(`${SELLER.claim} ${LISTING_ID} factory`).slice(0, 40)}`;
  const listingAnchor = { kind: 'storage-program', locator };
  const listings = new Map([[LISTING_ID, listing]]);
  const blocks = [];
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
  };

  const broadcastOf = data => data?.response?.data?.transaction ?? data;
  const programOf = ({ signed: { hash, content } }) => {
    const { data, metadata, programName, storageAddress } = content.data[1];
    return { success: true, storageAddress, programName, owner: content.from, data, metadata, createdByTx: hash, interactionTxs: [hash] };
  };
  let statusReads = 0;

  async function nodeFetch(input, init) {
    const url = new URL(input?.url ?? input);
    const progLocator = url.pathname.split('/storage-program/')[1];
    if (progLocator) {
      if (progLocator === locator) return reply(url, { success: true, storageAddress: locator, owner: SELLER.address, data: listing });
      const prog = blocks.map(programOf).find(({ storageAddress }) => storageAddress === progLocator);
      return reply(url, prog ?? { success: false }, prog ? 200 : 404);
    }
    const { method, params: [{ message, extra, data }] } = JSON.parse(init.body);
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
        const hashes = [TP1_APPROVED_IDENTITY_RECORD.chainIdentity, DEC16_BLOCK_ONE_HASH, BLOCK_TWO_HASH];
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
      if (data?.storageAddress === locator) return reply(url, accepted({ storageAddress: locator, owner: SELLER.address, data: listing }));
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

  /** The same node over the connection that carries the wallet's own reads. Its answers are marked while `isMarked`. */
  const ownerFetch = async (input, init) => {
    const answer = await nodeFetch(input, init);
    if (node.isMarked) answer.headers.set('x-dacs-simulation', 'fixture');
    return answer;
  };

  async function directoryFetch(input) {
    const url = new URL(input?.url ?? input);
    if (url.pathname === `/api/dacs/sellers/${encodeURIComponent(SELLER.claim)}`) {
      const summary = listingRow(listing, {
        anchor: listingAnchor,
        catalogObservedAt: START - 3_600_000,
        offering: { title: listing.offering.title },
        pricing: { kind: 'fixed' },
      });
      return reply(url, { identity: listing.seller.identity, reputation: {}, deals: [], listings: [summary] });
    }
    if (url.pathname === `/api/dacs/listings/${LISTING_ID}/1` && url.searchParams.get('seller') === SELLER.claim) {
      return reply(url, listing);
    }
    if (url.pathname === '/api/dacs/listings') {
      const summary = listingRow(listing, {
        anchor: listingAnchor,
        catalogObservedAt: START - 3_600_000,
        offering: { title: listing.offering.title },
        pricing: { kind: 'fixed' },
      });
      return reply(url, { listings: [summary] });
    }
    return reply(url, { error: 'not_found' }, 404);
  }

  t.mock.method(globalThis, 'fetch', (input, init) => {
    const origin = new URL(input?.url ?? input).origin;
    if (origin === new URL(RPC_URL).origin) return nodeFetch(input, init);
    return nativeFetch(input, init);
  });

  const { keystorePath, address } = await createBuyerKeystore(dir, nodeFetch, clock, isDefaultKeystore ? join(stateDir, 'wallet.keystore.json') : join(dir, 'buyer.keystore'));
  const sigs = await countWalletSignatures(t, onMessageSigned);
  const disconnect = new AbortController();
  const links = [], visits = [];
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
  };
  const runtimeDeps = {
    fetchImpl: nodeFetch,
    now: clock.now,
    purchaseConfig: { trustedNode, approvalOrigin: APPROVAL_ORIGIN },
  };
  const { purchaseConfig } = await createPurchaseRuntime(env, runtimeDeps);
  /** The tools of the real server over the same files, node and Directory. */
  const serverTools = async () => connectTools(t, await createBuyerServerFromEnv(env, { terminal, clock: clock.now, runtimeDeps: { ...runtimeDeps,
    fetchImpl: (input, init) => new URL(input?.url ?? input).origin === DIRECTORY_ORIGIN ? directoryFetch(input) : nodeFetch(input, init) } }));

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

  const factory = createPurchaseFactory(purchaseConfig, {
    fetchImpl: ownerFetch,
    directoryFetchImpl: directoryFetch,
    chainFetchImpl: nodeFetch,
    clock,
    stepFeeCeilings,
    terminal,
    disconnect,
    stopWithClient: stopFn,
    exit: () => assert.fail('unexpected exit'),
  });
  t.after(() => factory.close());

  const port = listingPortFor(purchaseConfig, { fetchImpl: ownerFetch, directoryFetchImpl: directoryFetch, chainFetchImpl: nodeFetch, clock });
  const { binding, owner: transportOwner } = await port.ready();

  const seller = createStartSeller({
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
  doubles.sellers.set(SELLER_ORIGIN, seller);
  t.after(() => {
    doubles.sellers.delete(SELLER_ORIGIN);
    doubles.agreements.clear();
  });

  const request = { listingId: LISTING_ID, version: 1, seller: SELLER.claim };
  const budgetLedger = () => new SpendLedger(`${keystorePath}.purchase-budget`, 10_000n * DEM, () => new Date(clock.now()), stateDir);
  return { dir, stateDir, keystorePath, address, clock, node, sigs, seller, factory, port, disconnect, links, visits, request, purchaseConfig, budgetLedger, serverTools };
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

  await w.factory.close();
  assert.equal(w.factory.built(), false);
  assert.equal(readdirSync(w.dir).includes('buyer.keystore.purchase-lock'), false);
});

for (const [name, change] of Object.entries({
  'the node takes and never shows': node => { node.mode = 'hidden'; },
  'is sent without an answer of the node': node => { node.mode = 'lost'; },
  'the node shows only in answers marked as simulated': node => { node.isMarked = true; },
})) {
  test(`a payment that ${name} stays unknown, keeps its whole amount and refuses the next purchase`, async t => {
    // The fourth page asks about the exact payment, right before it is sent.
    const w = await createFactoryWorld(t, { answer({ number, node }) { if (number === 4) change(node); return 'approve'; } });
    const { adapter } = await w.factory.get(), { code, value: view } = await settle(adapter.buy(w.request));
    await Promise.allSettled(w.visits);
    assert.equal(code, null);
    assert.ok(['broadcast_reported', 'payment_uncertain'].includes(view.status), JSON.stringify(view));
    assert.deepEqual([view.outcome.class, view.outcome.retry, view.next], ['unknown', 'none', 'none'], JSON.stringify(view));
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
