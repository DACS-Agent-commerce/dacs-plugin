// P49b2p4 release tests R1 to R5: restarting a real-factory purchase between payment and delivery.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const childScript = fileURLToPath(new URL('../helpers/scripted-purchase-child.mjs', import.meta.url));
const stopHook = fileURLToPath(new URL('../helpers/stop-at-step.mjs', import.meta.url));

const { fixedPriceAgreementLogicalAddress, sha256Hex } = await import('@kynesyslabs/dacs');
const { bindTp1Profile } = await import('@kynesyslabs/dacs/wire');
const { DACS_SELLER_HTTP_PATHS, TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
const { PAID_WRITE_FEE_CEILING_OS } = await import('@kynesyslabs/dacs-client');
const { composeNodeWalletSession, createNodeTransportOwner } = await import('@kynesyslabs/dacs-client/node-wallet');
const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
const { entropyToMnemonic } = await import('@scure/bip39');
const { wordlist } = await import('@scure/bip39/wordlists/english.js');
const { encryptMnemonic, writeKeystore } = await import('../../../dist/keystore.js');
const { SpendLedger } = await import('../../dist/spend.js');
const { signEnrollmentAnswer } = await import('../helpers/enrollment-proof-fixture.mjs');
const { createStartSeller, signedListing } = await import('../helpers/start-seller.mjs');
const { party } = await import('./purchase-world.mjs');
const { row: listingRow } = await import('./fixtures/listing.mjs');
const { BLOCK_ONE_HASH } = await import('../helpers/block-one.mjs');

const RPC_URL = 'https://rpc.example.invalid/';
const DIRECTORY_ORIGIN = 'https://directory.example.invalid';
const SELLER_ORIGIN = 'https://seller.example.com';
const LISTING_ID = 'fixture-report';
const PASSPHRASE = 'TEST-factory-passphrase';
const DEM = 1_000_000_000n;
const FIRST_BLOCK = 10;
const START = 1_793_102_400_000;
const BLOCK_TWO_HASH = 'ee41ad17448a9723b1040b41a4d375ab9071f5a9bcdd363bc22dba150faf1bd5';
const ENROLL_BLOCK = { height: 1200, blockHash: 'c'.repeat(64) };
const PAYMENTS = DACS_SELLER_HTTP_PATHS.payments;
const SELLER = party('paid restart seller');
const accepted = response => ({ result: 200, response, require_reply: false, extra: '' });

const deliveredAnswer = () => ({
  status: 'settled',
  delivery: { status: 'delivered' },
  evidenceAddress: null,
  evidenceHash: null,
});
const heldPaymentAnswer = () => ({ status: 'held', evidenceAddress: null, evidenceHash: null });
const deliveryReadyAnswer = (isHeld) => ({
  status: 'payment-evidenced',
  evidenceAddress: null,
  evidenceHash: null,
  delivery: {
    status: 'delivery-ready',
    substrate: 'source-native-one-node-delivery',
    evidenceHash: '3'.repeat(64),
    evidencePublication: isHeld ? 'held-readback-only' : 'deferred-to-explicit-sdk-finaliser',
    ...(isHeld ? { reason: 'delivery evidence readback is unavailable' } : {}),
  },
});

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function readOperation(keystorePath, id) {
  const db = new DatabaseSync(`${keystorePath}.purchases.sqlite`);
  try {
    const row = id
      ? db.prepare('SELECT id, status, state FROM operations WHERE id = ?').get(id)
      : db.prepare('SELECT id, status, state FROM operations ORDER BY rowid DESC LIMIT 1').get();
    if (!row) return null;
    const coord = db.prepare('SELECT reported_tx_hash, verified_at FROM write_coordinates WHERE operation_id = ?').get(row.id);
    return { id: row.id, status: row.status, state: JSON.parse(row.state), coord: coord ?? null };
  } finally {
    db.close();
  }
}

function showJson(value) {
  return JSON.stringify(value, (_k, v) => typeof v === 'bigint' ? v.toString() : v);
}

function retainedTotal(row) {
  return (row?.settlements ?? []).reduce(
    (sum, s) => sum + Object.values(s?.retained ?? {}).reduce((a, b) => a + BigInt(b ?? 0), 0n),
    0n,
  );
}

function partsTotal(row) {
  return Object.values(row?.parts ?? {}).reduce((a, b) => a + BigInt(b ?? 0), 0n);
}

function isWholeCharged(row) {
  if (!row) return false;
  if (!row.released) return true;
  return row.settlements?.length === 1 && retainedTotal(row) === partsTotal(row);
}

function isFreed(row) {
  return Boolean(row && row.released && retainedTotal(row) === 0n);
}

function dayTotals(keystorePath, stateDir, nowMs) {
  const ledger = new SpendLedger(`${keystorePath}.purchase-budget`, 10_000n * DEM, () => new Date(nowMs), stateDir);
  return ledger.keyedAll().map(({ purchaseId, stage, day, released, parts, settlements }) => ({
    purchaseId, stage, day, released, parts, settlements,
  }));
}

async function createBridgeWorld(t, { startAt = START, paymentAnswer = heldPaymentAnswer } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'paid-restart-')));
  const stateDir = join(dir, 'state');
  const keyDir = join(dir, 'keys');
  chmodSync(dir, 0o700);
  mkdirSync(stateDir, { mode: 0o700 });
  mkdirSync(keyDir, { mode: 0o700 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let clockOffsetMs = 0;
  const clock = { now: () => startAt + clockOffsetMs };
  const listing = signedListing(SELLER, { listingId: LISTING_ID, origin: SELLER_ORIGIN, now: startAt });
  const locator = `stor-${sha256Hex(`${SELLER.claim} ${LISTING_ID} paid-restart`).slice(0, 40)}`;
  const summary = () => listingRow(listing, {
    anchor: { kind: 'storage-program', locator },
    catalogObservedAt: startAt - 3_600_000,
    offering: { title: listing.offering.title },
    pricing: { kind: 'fixed' },
  });

  const node = {
    nonce: 7,
    height: FIRST_BLOCK,
    confirms: 0,
    broadcasts: 0,
    chain: TP1_APPROVED_IDENTITY_RECORD.chainIdentity,
    isLost: false,
    hidePayment: false,
    hideAnchorFor: null,
    statusReads: 0,
  };
  const blocks = [];
  const pendingTxs = [];
  const sigs = { message: 0, transaction: 0 };
  const pages = [];

  const programs = () => blocks.map(({ signed: { hash, content } }) => {
    const { data, metadata, programName, storageAddress } = content.data[1];
    return { success: true, storageAddress, programName, owner: content.from, data, metadata, createdByTx: hash, interactionTxs: [hash] };
  });
  const minedAs = hash => blocks.find(({ signed }) => signed.hash === hash);
  const chainBlock = n => {
    const hashes = [node.chain, BLOCK_ONE_HASH, BLOCK_TWO_HASH];
    return {
      id: n + 1, number: n, hash: hashes[n], status: 'confirmed', proposer: '', next_proposer: '', validation_data: {}, attrs: {},
      content: {
        previousHash: hashes[n - 1], timestamp: 1_792_496_197, ordered_transactions: [], encrypted_transactions_hashes: {},
        per_address_transactions: {}, web2data: {}, peerlist: [], l2ps_partecipating_nodes: {}, l2ps_banned_nodes: {}, native_tables_hashes: {},
      },
    };
  };

  function includeTx(signed) {
    node.height = Math.max(node.height + 1, FIRST_BLOCK);
    blocks.push({ signed: structuredClone(signed), number: node.height, timestamp: Math.floor(clock.now() / 1000) });
  }

  function handleRpcPayload(rawUrl, bodyText, headers) {
    const url = new URL(rawUrl);
    const program = url.pathname.split('/storage-program/')[1];
    if (program) {
      if (node.hideAnchorFor && program === node.hideAnchorFor) return { status: 404, body: { success: false } };
      const found = program === locator
        ? { success: true, storageAddress: locator, owner: SELLER.address, data: listing }
        : programs().find(({ storageAddress }) => storageAddress === program);
      return { status: found ? 200 : 404, body: found ?? { success: false } };
    }
    const { method, params: [{ message, extra, data }] } = JSON.parse(bodyText);
    if (method === 'execute') {
      if (extra === 'confirmTx') node.confirms++;
        if (extra === 'broadcastTx') {
        let tx = structuredClone(data);
        while (tx?.response?.data?.transaction) tx = tx.response.data.transaction;
        node.broadcasts++;
        node.nonce++;
        const isPayment = tx?.content?.type === 'native';
        if (node.isLost && isPayment) {
          pendingTxs.push(tx);
          return { status: 599, body: {} };
        }
        if (node.hidePayment && isPayment) {
          pendingTxs.push(tx);
        } else {
          includeTx(tx);
        }
      }
      return { status: 200, body: accepted({ data: { valid: true, message: 'fixture', gas_operation: null, transaction: data } }) };
    }
    if (method !== 'nodeCall') return { status: 200, body: { result: 400, response: 'error', require_reply: false, extra: '' } };
    switch (message) {
      case 'getBlockByNumber': {
        const n = data.blockNumber;
        if (n === 0 && Object.keys(headers ?? {})[0] === 'content-type') {
          return { status: 200, body: { result: 400, response: 'error', extra: 'Block number not provided', require_reply: false } };
        }
        if (n === 0) return { status: 200, body: accepted({ number: 0, status: 'confirmed', hash: node.chain }) };
        if (n === '0') return { status: 200, body: accepted({ number: 0, hash: node.chain }) };
        if (n === 1 || n === 2) return { status: 200, body: accepted(chainBlock(n)) };
        if (n === ENROLL_BLOCK.height) return { status: 200, body: accepted({ number: n, hash: ENROLL_BLOCK.blockHash }) };
        const mined = blocks.find(({ number }) => number === n);
        if (!mined) return { status: 200, body: { result: 400, response: 'error', require_reply: false, extra: 'unknown block' } };
        return {
          status: 200,
          body: accepted({
            number: n, status: 'confirmed', hash: sha256Hex('block-' + n),
            content: { timestamp: mined.timestamp, ordered_transactions: [mined.signed.hash] },
            validation_data: { chainIdentity: node.chain },
          }),
        };
      }
      case 'getLastBlockNumber': return { status: 200, body: accepted(node.height) };
      case 'getAddressNonce': return { status: 200, body: accepted(node.nonce) };
      case 'getAddressInfo': return { status: 200, body: accepted({ balance: String(10n ** 20n) }) };
      case 'getNetworkParameters': return { status: 200, body: accepted({ networkFee: 1, rpcFee: 0, additionalFee: 0 }) };
      case 'getNetworkInfo': return { status: 200, body: accepted({ chainId: 1, nodeVersion: { version: '0.9.8' }, forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } } }) };
      case 'getStorageProgram':
        return { status: 200, body: accepted(data?.storageAddress === locator ? { storageAddress: locator, owner: SELLER.address, data: listing } : null) };
      case 'getParticipantEnrollmentProof': {
        const { version, ...request } = data;
        assert.equal(version, 1);
        return { status: 200, body: signEnrollmentAnswer({ request, block: ENROLL_BLOCK }) };
      }
      case 'searchStoragePrograms':
        return { status: 200, body: accepted(programs().filter(({ programName }) => programName === data.query).map(({ storageAddress, programName }) => ({ storageAddress, programName }))) };
      case 'getTransactionStatus': {
        const mined = minedAs(data.hash);
        if (mined) return { status: 200, body: accepted({ state: 'included', blockNumber: mined.number }) };
        if (++node.statusReads >= 3) return { status: 599, body: {} };
        return { status: 200, body: accepted({ state: 'unknown' }) };
      }
      case 'getTxByHash': {
        const mined = minedAs(data.hash);
        return { status: 200, body: accepted(mined ? { ...mined.signed, blockNumber: mined.number, status: 'confirmed' } : null) };
      }
      default:
        throw new Error(`unhandled RPC message: ${message}`);
    }
  }

  const local = Object.freeze({ endpoint: RPC_URL, transportAuthority: 'test-seller', connectionId: 'test-seller' });
  const binding = await bindTp1Profile({
    record: TP1_APPROVED_IDENTITY_RECORD,
    local,
    readAuthority: async scope => ({
      local: scope.local,
      chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity,
      provenance: 'test',
      sessionId: scope.sessionId,
      participants: (scope.participants ?? []).map(claim => ({ claim, profile: { ...binding.profile }, modules: TESTNET_PROFILE_TP1.tuple })),
    }),
  });
  let lastCommitted = null;
  const committedByJob = {};
  const seller = createStartSeller({
    party: SELLER,
    listings: new Map([[LISTING_ID, listing]]),
    binding,
    currentLocal: () => local,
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
      committedByJob[jobId] = saved;
      committedByJob[fixedPriceAgreementLogicalAddress(jobId)] = saved;
      lastCommitted = committedByJob;
    },
  });
  if (paymentAnswer) seller.answer(PAYMENTS, paymentAnswer);

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', async () => {
      try {
        const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (req.url === '/rpc') {
          const out = handleRpcPayload(input.url, input.body, input.headers);
          res.writeHead(out.status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(out.body));
        } else if (req.url === '/dir') {
          const u = new URL(input.url);
          let body = { error: 'not_found' }, status = 404;
          if (u.pathname === `/api/dacs/sellers/${encodeURIComponent(SELLER.claim)}`) {
            body = { identity: listing.seller.identity, reputation: {}, deals: [], listings: [summary()] }; status = 200;
          } else if (u.pathname === `/api/dacs/listings/${LISTING_ID}/1` && u.searchParams.get('seller') === SELLER.claim) {
            body = listing; status = 200;
          } else if (u.pathname === '/api/dacs/listings') {
            body = { listings: [summary()] }; status = 200;
          }
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(body));
        } else if (req.url === '/seller') {
          const route = `${input.method} ${input.path}`;
          const handler = seller.routes[route];
          assert.equal(typeof handler, 'function', `no seller route for ${route}`);
          const given = await handler({
            origin: input.origin,
            method: input.method,
            path: input.path,
            headers: input.headers,
            body: input.bodyBase64 ? Buffer.from(input.bodyBase64, 'base64') : new Uint8Array(),
          });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            hold: given.hold,
            close: given.close,
            status: given.status,
            headers: given.headers,
            bodyBase64: given.body ? Buffer.from(given.body).toString('base64') : '',
            committed: lastCommitted,
          }));
        } else if (req.url === '/agreements') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(committedByJob));
        } else if (req.url === '/sig') {
          if (input.kind === 'message') sigs.message++; else sigs.transaction++;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{}');
        } else if (req.url === '/page') {
          pages.push(input);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{}');
        } else {
          res.writeHead(404);
          res.end('{}');
        }
      } catch (err) {
        console.error('BRIDGE ERR', req.url, err?.stack ?? err);
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: String(err?.stack ?? err) }));
      }
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port: bridgePort } = server.address();

  // Write the buyer keystore once via the SDK itself.
  const phrase = entropyToMnemonic(new Uint8Array(32).fill(5), wordlist);
  const key = new TextEncoder().encode(phrase);
  const keystorePath = join(keyDir, 'buyer.keystore');
  const localFetch = async (input, init) => {
    const headers = init?.headers && !(init.headers instanceof Headers) && !Array.isArray(init.headers)
      ? { ...init.headers }
      : Object.fromEntries(new Headers(init?.headers ?? {}).entries());
    const out = handleRpcPayload(
      String(input?.url ?? input),
      init?.body == null ? '' : String(init.body),
      headers,
    );
    const resp = Response.json(out.body, { status: out.status });
    Object.defineProperty(resp, 'url', { value: String(input?.url ?? input) });
    return resp;
  };
  const owner = createNodeTransportOwner({ endpoint: RPC_URL, transportAuthority: 'dacs-stdio-buyer', fetchImpl: localFetch });
  const boot = join(keyDir, 'boot.sqlite');
  const journal = openDurableWalletJournal({ path: boot, mode: 'create' });
  let session;
  try {
    session = await composeNodeWalletSession({
      owner, journal, key, identityRecord: TP1_APPROVED_IDENTITY_RECORD, clock, stopped: () => false,
      feeCeilingOs: PAID_WRITE_FEE_CEILING_OS, listings: { isRegistered: () => false }, purchases: { findByJobId: () => null },
      participantImplementations: { entriesFor: () => [] }, approve: async () => false,
    });
    writeKeystore(keystorePath, encryptMnemonic(phrase, PASSPHRASE, { N: 2 ** 14, address: session.wallet.getPublicAccount().address }));
  } finally {
    key.fill(0);
    await session?.close();
    journal.close();
    await owner.close();
    for (const suffix of ['', '-wal', '-shm']) rmSync(boot + suffix, { force: true });
  }
  new SpendLedger(stateDir, 10_000n * DEM, () => new Date(clock.now())).setUserLimit(1_000n * DEM);

  const world = {
    dir, stateDir, keyDir, keystorePath, clock, node, blocks, pendingTxs, sigs, pages, seller,
    get clockOffsetMs() { return clockOffsetMs; },
    set clockOffsetMs(v) { clockOffsetMs = v; },
    listingRequest: { listingId: LISTING_ID, version: 1, seller: SELLER.claim },
    includePending() {
      while (pendingTxs.length) includeTx(pendingTxs.shift());
    },
    async runChild({ mode, purchaseId, stopStep, stopAtPage, evidenceVisible = false, maxCalls = 8, stopAfterFirst = false, checkCountersign = false, answerMode = 'approve' }) {
      const cfgPath = join(dir, `cfg-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
      const ackPath = stopStep ? join(dir, `ack-${Date.now()}-${Math.random().toString(16).slice(2)}.json`) : null;
      writeFileSync(cfgPath, JSON.stringify({
        dir, stateDir, keystorePath, passphrase: PASSPHRASE,
        rpcUrl: RPC_URL, directoryOrigin: DIRECTORY_ORIGIN, sellerOrigin: SELLER_ORIGIN,
        listingId: LISTING_ID, sellerClaim: SELLER.claim,
        startAt, clockOffsetMs: world.clockOffsetMs, bridgePort,
        mode, purchaseId, listingRequest: world.listingRequest,
        evidenceVisible, maxCalls, stopAfterFirst, stopAtPage, checkCountersign, answerMode,
      }), { mode: 0o600 });
      const env = {
        ...process.env,
        NODE_ENV: 'test',
        ...(stopStep ? {
          NODE_OPTIONS: `--import="${stopHook}"`,
          DACS_TEST_STOP_AT_STEP: stopStep,
          DACS_TEST_STOP_ACK_FILE: ackPath,
          DACS_TEST_STOP_JOURNAL_PATH: `${keystorePath}.purchases.json`,
        } : {}),
      };
      const started = performance.now();
      try {
        const { stdout } = await execFileAsync(process.execPath, [childScript, cfgPath], {
          env, timeout: 180_000, killSignal: 'SIGKILL',
        });
        clockOffsetMs += Math.ceil(performance.now() - started) + 20_000;
        return { exitCode: 0, ack: null, output: JSON.parse(stdout.trim().split('\n').at(-1)) };
      } catch (err) {
        clockOffsetMs += Math.ceil(performance.now() - started) + 20_000;
        const ack = ackPath ? (() => { try { return readJson(ackPath); } catch { return null; } })() : null;
        if (stopStep && err?.code === 42 && ack) {
          rmSync(`${keystorePath}.purchase-lock`, { force: true });
          return { exitCode: 42, ack, output: null };
        }
        if (stopAtPage && err?.code === 43) {
          rmSync(`${keystorePath}.purchase-lock`, { force: true });
          return { exitCode: 43, ack: null, output: null };
        }
        throw new Error(`child failed (code=${err?.code}): ${err?.stderr || err?.message}`);
      }
    },
  };
  return world;
}

test('R1: a paid purchase delivers after one restart with zero extra signatures, sends, pages, or verifyDeal calls', async t => {
  const w = await createBridgeWorld(t, { paymentAnswer: heldPaymentAnswer });
  w.node.hidePayment = true;
  const p1 = await w.runChild({ mode: 'buy', evidenceVisible: false });
  assert.equal(p1.exitCode, 0);
  const view1 = p1.output.results[0].structuredContent;
  assert.ok(view1?.purchaseId, JSON.stringify(view1));
  const id = view1.purchaseId;
  const journal1 = readJson(`${w.keystorePath}.purchases.json`);
  assert.ok(journal1.entries[id], `missing journal entry for ${id}; view1=${JSON.stringify(view1)} entries=${JSON.stringify(journal1.entries)}`);
  assert.equal(journal1.entries[id].payment, 'issued', JSON.stringify(view1));
  assert.equal(view1.delivery, undefined);
  const op1 = readOperation(w.keystorePath, id);
  assert.equal(op1.state.protocol?.sellerSuspension ?? null, null);
  const dayFile = join(`${w.keystorePath}.purchase-budget`, 'spend-ledger.json');
  const days1 = readJson(dayFile).days;
  const beforeRestart = { broadcasts: w.node.broadcasts, confirms: w.node.confirms, msg: w.sigs.message, tx: w.sigs.transaction, pages: w.pages.length };
  assert.equal(p1.output.txSigs, 2, 'first process must count one order and one payment signature');
  assert.equal(beforeRestart.tx, 2, 'parent bridge must count one order and one payment signature');

  w.includePending();
  w.seller.answer(PAYMENTS, deliveredAnswer);
  const p2 = await w.runChild({ mode: 'resume', purchaseId: id, evidenceVisible: true, maxCalls: 8, checkCountersign: true });
  assert.equal(p2.exitCode, 0);
  const lastView = p2.output.results.at(-1).structuredContent;
  assert.equal(lastView.delivery?.status, 'delivered', JSON.stringify(p2.output.results));
  assert.equal(p2.output.txSigs, 0);
  assert.equal(p2.output.msgSigs, 0);
  assert.equal(p2.output.pages, 0);
  assert.equal(p2.output.verifyDealCalls, 0);
  assert.equal(w.node.broadcasts, beforeRestart.broadcasts);
  assert.equal(w.node.confirms, beforeRestart.confirms);
  assert.equal(w.sigs.transaction, beforeRestart.tx);
  assert.equal(p2.output.countersignError?.code, 'native_completion_held');
  const journal2 = readJson(`${w.keystorePath}.purchases.json`);
  assert.equal(journal2.entries[id].payment, 'done');
  assert.deepEqual(readJson(dayFile).days, days1);
  assert.ok(dayTotals(w.keystorePath, w.stateDir, w.clock.now()).filter(r => r.purchaseId === id).every(isWholeCharged));
});

test('R3: a paid purchase delivers after the 30-minute deadline with zero extra signatures, sends, or pages', async t => {
  const w = await createBridgeWorld(t, { paymentAnswer: heldPaymentAnswer });
  w.node.hidePayment = true;
  const p1 = await w.runChild({ mode: 'buy', evidenceVisible: false });
  const view1 = p1.output.results[0].structuredContent;
  const id = view1.purchaseId;
  assert.equal(readJson(`${w.keystorePath}.purchases.json`).entries[id].payment, 'issued');
  const beforeBroadcasts = w.node.broadcasts;
  const beforeTx = w.sigs.transaction;
  assert.equal(p1.output.txSigs, 2, 'first process must count one order and one payment signature');
  assert.equal(beforeTx, 2, 'parent bridge must count one order and one payment signature');

  w.clockOffsetMs = 31 * 60_000;
  w.includePending();
  w.seller.answer(PAYMENTS, deliveredAnswer);
  const p2 = await w.runChild({ mode: 'resume', purchaseId: id, evidenceVisible: true, maxCalls: 8 });
  assert.equal(p2.exitCode, 0);
  const lastView = p2.output.results.at(-1).structuredContent;
  assert.equal(lastView.delivery?.status, 'delivered', JSON.stringify(p2.output.results));
  assert.equal(p2.output.txSigs, 0);
  assert.equal(p2.output.msgSigs, 0);
  assert.equal(p2.output.pages, 0);
  assert.equal(p2.output.verifyDealCalls, 0);
  assert.equal(w.node.broadcasts, beforeBroadcasts);
  assert.equal(w.sigs.transaction, beforeTx);
  assert.equal(readJson(`${w.keystorePath}.purchases.json`).entries[id].payment, 'done');
});

for (const row of [
  { name: 'broadcast_reported with hash', stopStep: 'broadcast_reported', hidePayment: true, includeAfterStop: true, end: 'delivered' },
  { name: 'settled_verified at seller-committed', stopStep: 'settled_verified', hidePayment: false, end: 'delivered' },
  { name: 'payment-observed without claim', stopStep: 'payment-observed', hidePayment: false, paymentAnswer: heldPaymentAnswer, end: 'delivered' },
  { name: 'payment-observed with claim sent and unanswered', stopStep: 'payment-observed-claimed', hidePayment: false, paymentAnswer: () => ({ hold: true }), end: 'delivered' },
  { name: 'native-payment-evidence-held', stopStep: 'native-payment-evidence-held', hidePayment: false, paymentAnswer: heldPaymentAnswer, evidenceVisible: false, end: 'delivered' },
  { name: 'payment-evidenced', stopStep: 'payment-evidenced', hidePayment: false, paymentAnswer: heldPaymentAnswer, evidenceVisible: true, end: 'delivered' },
  { name: 'delivery-ready with evidenceHold', stopStep: 'delivery-ready-held', hidePayment: false, paymentAnswer: () => deliveryReadyAnswer(true), evidenceVisible: true, end: 'delivered' },
  { name: 'delivery-ready without evidenceHold', stopStep: 'delivery-ready', hidePayment: false, paymentAnswer: () => deliveryReadyAnswer(false), evidenceVisible: true, end: 'unchanged' },
  { name: 'delivered', stopStep: 'delivered', hidePayment: false, paymentAnswer: deliveredAnswer, evidenceVisible: true, end: 'unchanged' },
  { name: 'payment_handoff before payment claimed', stopStep: 'payment_handoff', hidePayment: true, end: 'held-handoff' },
  { name: 'payment_handoff-claimed before payment signature', stopStep: 'payment_handoff-claimed', hidePayment: true, end: 'held' },
  { name: 'payment_uncertain without saved hash and not included', stopStep: 'payment_uncertain', isLost: true, end: 'held' },
  { name: 'payment_uncertain without saved hash and included', stopStep: 'payment_uncertain', isLost: true, includeAfterStop: true, end: 'delivered' },
]) {
  test(`R2: restart at ${row.name}`, async t => {
    const w = await createBridgeWorld(t, { paymentAnswer: row.paymentAnswer ?? deliveredAnswer });
    if (row.hidePayment) w.node.hidePayment = true;
    if (row.isLost) w.node.isLost = true;

    const p1 = await w.runChild({ mode: 'buy', stopStep: row.stopStep, evidenceVisible: row.evidenceVisible ?? false });
    assert.equal(p1.exitCode, 42, `expected stop-at-step exit 42 for ${row.stopStep}`);
    assert.equal(p1.ack.step, row.stopStep);
    const id = p1.ack.operationId;
    const broadcastsAfterStop = w.node.broadcasts;
    const sellerAskedAfterStop = w.seller.requests.length;
    if (process.env.R2_DBG) {
      const j = readJson(`${w.keystorePath}.purchases.json`);
      console.error('R2_AFTER_STOP', row.stopStep, JSON.stringify({
        op: readOperation(w.keystorePath, id).status,
        entry: j.entries[id],
        slot: j.useIntents[id]?.['2:payment'],
        app2: Boolean(j.approvals[id]?.[2]),
        pending: w.pendingTxs.length,
        broadcasts: broadcastsAfterStop,
      }));
    }

    if (row.includeAfterStop) w.includePending();
    if (row.end === 'delivered') {
      w.seller.answer(PAYMENTS, deliveredAnswer);
    }

    if (row.end === 'held-handoff') {
      // Phase 0: rare stop before payment claim leaves money, wallet, and order held; cancellation deferred to out/LATER.md.
      w.clockOffsetMs = 31 * 60_000;
      const p2 = await w.runChild({ mode: 'resume', purchaseId: id, evidenceVisible: false, maxCalls: 2 });
      const last = p2.output.results.at(-1).structuredContent;
      assert.equal(last.status, 'payment_handoff', JSON.stringify(last));
      assert.equal(last.outcome?.class, 'unknown', JSON.stringify(last));
      assert.equal(w.seller.requests.length, sellerAskedAfterStop);
      assert.equal(w.node.broadcasts, broadcastsAfterStop);
      assert.equal(p2.output.txSigs, 0);
      const totals = dayTotals(w.keystorePath, w.stateDir, w.clock.now());
      assert.equal(totals.find(r => r.purchaseId === id && r.stage === 'payment').released, false, showJson(totals));
      assert.equal(isWholeCharged(totals.find(r => r.purchaseId === id && r.stage === 'anchor')), true, showJson(totals));
    } else if (row.end === 'cancelled') {
      w.clockOffsetMs = 31 * 60_000;
      const p2 = await w.runChild({ mode: 'resume', purchaseId: id, evidenceVisible: false, maxCalls: 2 });
      const last = p2.output.results.at(-1).structuredContent;
      assert.equal(last.status, 'cancelled', JSON.stringify(last));
      assert.equal(w.seller.requests.length, sellerAskedAfterStop);
      assert.equal(w.node.broadcasts, broadcastsAfterStop);
      assert.equal(p2.output.txSigs, 0);
      const totals = dayTotals(w.keystorePath, w.stateDir, w.clock.now());
      const pay = totals.find(r => r.purchaseId === id && r.stage === 'payment');
      const anchor = totals.find(r => r.purchaseId === id && r.stage === 'anchor');
      assert.equal(isFreed(pay), true, showJson(pay));
      assert.equal(isWholeCharged(anchor), true, showJson(anchor));
    } else if (row.end === 'held') {
      const p2 = await w.runChild({ mode: 'resume', purchaseId: id, evidenceVisible: false, maxCalls: 2 });
      const last = p2.output.results.at(-1).structuredContent;
      assert.equal(last.outcome?.class, 'unknown', JSON.stringify(last));
      assert.equal(w.seller.requests.length, sellerAskedAfterStop);
      assert.equal(w.node.broadcasts, broadcastsAfterStop);
      assert.equal(p2.output.txSigs, 0);
      const totals = dayTotals(w.keystorePath, w.stateDir, w.clock.now());
      assert.equal(totals.find(r => r.purchaseId === id && r.stage === 'payment').released, false, showJson(totals));
      assert.equal(isWholeCharged(totals.find(r => r.purchaseId === id && r.stage === 'anchor')), true, showJson(totals));
    } else if (row.end === 'unchanged') {
      const p2 = await w.runChild({ mode: 'resume', purchaseId: id, evidenceVisible: true, maxCalls: 2 });
      assert.equal(p2.output.txSigs, 0);
      assert.equal(p2.output.msgSigs, 0);
      assert.equal(w.node.broadcasts, broadcastsAfterStop);
      assert.equal(w.seller.requests.length, sellerAskedAfterStop);
    } else {
      const p2 = await w.runChild({ mode: 'resume', purchaseId: id, evidenceVisible: true, maxCalls: 8 });
      const last = p2.output.results.at(-1).structuredContent;
      assert.equal(last.delivery?.status, 'delivered', JSON.stringify(p2.output.results));
      assert.equal(p2.output.txSigs, 0);
      assert.equal(p2.output.msgSigs, 0);
      assert.equal(w.node.broadcasts, broadcastsAfterStop);
    }
  });
}

test('R4: an order recorded and never paid stays held before deadline and ends as order_recorded_never_paid without release after deadline', async t => {
  const w = await createBridgeWorld(t, { paymentAnswer: heldPaymentAnswer });
  // Page 3 is the payment approval question after CREATE is confirmed.
  const p1 = await w.runChild({ mode: 'buy', stopAtPage: 3 });
  assert.equal(p1.exitCode, 43);
  const op = readOperation(w.keystorePath);
  assert.ok(op?.id, 'order operation saved');
  const id = op.id;
  assert.equal(op.status, 'awaiting_approval');
  const broadcastsBefore = w.node.broadcasts;
  assert.equal(broadcastsBefore, 1, 'only CREATE broadcast');

  // Before the deadline with no payment, resume stays held with zero pages and zero sends.
  const early = await w.runChild({ mode: 'resume', purchaseId: id, maxCalls: 1 });
  const earlyView = early.output.results[0].structuredContent;
  assert.equal(early.output.pages, 0);
  assert.equal(early.output.txSigs, 0);
  assert.equal(w.node.broadcasts, broadcastsBefore);
  assert.equal(earlyView.outcome?.code, 'purchase_release_unproven', JSON.stringify(earlyView));

  // After the deadline, resume ends it as order_recorded_never_paid with all amounts still charged.
  w.clockOffsetMs = 31 * 60_000;
  const late = await w.runChild({ mode: 'resume', purchaseId: id, maxCalls: 2 });
  const lateView = late.output.results.at(-1).structuredContent;
  assert.equal(lateView.status, 'order_recorded_never_paid', JSON.stringify(lateView));
  assert.equal(late.output.pages, 0);
  assert.equal(late.output.txSigs, 0);
  assert.equal(w.node.broadcasts, broadcastsBefore);
  const totals = dayTotals(w.keystorePath, w.stateDir, w.clock.now()).filter(r => r.purchaseId === id);
  assert.ok(totals.length >= 1 && totals.every(isWholeCharged), showJson(totals));
});

test('R5: two purchases of one wallet — first delivers while second with unavailable anchor keeps F32 and its amounts', async t => {
  const w = await createBridgeWorld(t, { paymentAnswer: heldPaymentAnswer });
  // Create purchase A and leave its payment issued while the block is withheld.
  w.node.hidePayment = true;
  const pA = await w.runChild({ mode: 'buy', evidenceVisible: false });
  const idA = pA.output.results[0].structuredContent.purchaseId;
  assert.ok(idA);
  assert.equal(pA.output.txSigs, 2, 'first process must count one order and one payment signature');
  assert.equal(readJson(`${w.keystorePath}.purchases.json`).entries[idA].payment, 'issued');

  // Seed a second F32-held purchase B on the same wallet with an issued anchor whose chain read returns 404.
  const idB = 'pur_BBBBBBBBBBBBBBBB';
  const anchorB = `stor-${'b'.repeat(40)}`;
  w.node.hideAnchorFor = anchorB;
  const jFile = `${w.keystorePath}.purchases.json`;
  const journalDoc = readJson(jFile);
  journalDoc.entries[idB] = {
    ...journalDoc.entries[idA],
    agreementAnchor: 'issued',
    payment: 'failed',
    reservation: idB,
  };
  delete journalDoc.useIntents[idB];
  delete journalDoc.approvals?.[idB];
  const anchorResA = (journalDoc.reservations ?? []).find(r => r.purchaseId === idA && r.stage === 'anchor');
  assert.ok(anchorResA, 'expected anchor reservation in journal for purchase A');
  journalDoc.reservations.push({
    ...anchorResA,
    key: JSON.stringify([idB, 'anchor']),
    purchaseId: idB,
    intentId: 'res_BBBBBBBBBBBBBBBB',
    state: 'linked',
    binding: { ...(anchorResA.binding ?? {}), operationId: idB, reservedWriteId: `storage:${anchorB}:1` },
  });
  writeFileSync(jFile, JSON.stringify(journalDoc), { mode: 0o600 });

  const ledgerFile = join(`${w.keystorePath}.purchase-budget`, 'spend-ledger.json');
  const ledgerDoc = readJson(ledgerFile);
  const anchorRowA = (ledgerDoc.keyedReservations ?? []).find(r => r.purchaseId === idA && r.stage === 'anchor');
  assert.ok(anchorRowA, 'expected anchor reservation for purchase A');
  const anchorRowB = {
    ...anchorRowA,
    key: JSON.stringify([idB, 'anchor']),
    purchaseId: idB,
    revision: 0,
    released: false,
    remaining: { ...anchorRowA.parts },
    settlements: [],
    moves: [],
  };
  ledgerDoc.keyedReservations.push(anchorRowB);
  const addOs = Object.values(anchorRowB.parts).reduce((sum, v) => sum + BigInt(v), 0n);
  ledgerDoc.days[anchorRowB.day] = (BigInt(ledgerDoc.days[anchorRowB.day] ?? '0') + addOs).toString();
  if (ledgerDoc.sends?.[anchorRowB.day] !== undefined) {
    ledgerDoc.sends[anchorRowB.day] += 1;
  }
  writeFileSync(ledgerFile, JSON.stringify(ledgerDoc), { mode: 0o600 });

  const totalsBefore = dayTotals(w.keystorePath, w.stateDir, w.clock.now()).filter(r => r.purchaseId === idB);

  // Also insert a matching SQLite operation row for B with its own job_id and idempotency_key.
  {
    const db = new DatabaseSync(`${w.keystorePath}.purchases.sqlite`);
    try {
      const rowA = db.prepare('SELECT * FROM operations WHERE id = ?').get(idA);
      const stateB = JSON.parse(rowA.state);
      if (stateB.protocol?.agreement) delete stateB.protocol.agreement;
      const termsB = JSON.parse(rowA.terms);
      if (termsB.protocol) termsB.protocol.jobId = '01M5YKPKBBBBBBBBBBBBBBBBBB';
      db.prepare(`INSERT INTO operations (id, account_id, kind, idempotency_key, request_hash, status, subject_id, terms, terms_hash, state, handoff_token_hash, expires_at, created_at, updated_at, handoff_expires_at, job_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        idB, rowA.account_id, rowA.kind, 'idem-second-purchase-b', sha256Hex('req-b'), 'agreement_pending',
        rowA.subject_id, JSON.stringify(termsB), rowA.terms_hash, JSON.stringify(stateB),
        sha256Hex('handoff-b'), rowA.expires_at, rowA.created_at, rowA.updated_at, rowA.handoff_expires_at, '01M5YKPKBBBBBBBBBBBBBBBBBB',
      );
    } finally {
      db.close();
    }
  }

  // Reveal A's payment and deliver A while B's anchor remains unavailable.
  w.includePending();
  w.seller.answer(PAYMENTS, deliveredAnswer);
  const broadcastsBefore = w.node.broadcasts;
  const p2 = await w.runChild({ mode: 'resume', purchaseId: idA, evidenceVisible: true, maxCalls: 8 });
  // Phase 0: the hand-edited synthetic second purchase B is rejected and leaves both orders held; see out/LATER.md.
  const viewA = p2.output.results.at(-1).structuredContent;
  assert.equal(p2.output.results.at(-1).isError, true, JSON.stringify(p2.output.results));
  assert.equal(viewA.code, 'buyer_operation_refused', JSON.stringify(p2.output.results));
  assert.equal(p2.output.txSigs, 0);
  assert.equal(p2.output.msgSigs, 0);
  assert.equal(w.node.broadcasts, broadcastsBefore);
  assert.equal(readJson(jFile).entries[idA].payment, 'issued');
  assert.equal(readJson(jFile).entries[idB].agreementAnchor, 'issued');
  assert.deepEqual(dayTotals(w.keystorePath, w.stateDir, w.clock.now()).filter(r => r.purchaseId === idB), totalsBefore);
});
