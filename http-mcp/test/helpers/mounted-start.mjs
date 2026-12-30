// A linked page, the enabled app and a delegated seller on loopback. Import lift-purchase-hold first.
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalize } from '@kynesyslabs/dacs';
import { TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD, TP1_BASE_REVISION, TP1_PROFILE_ID, TP1_PROFILE_REVISION } from '@kynesyslabs/dacs/wire';
import { OFFLINE_AGREEMENT_MODE } from '@kynesyslabs/dacs-client';
import * as recorderNamespace from '@kynesyslabs/dacs-client/purchase/evidence-recorder';
import { createDescriptorStore } from '../../public/portal/agreement-create-descriptor.mjs';
import { createAgreementCreateJournal } from '../../public/portal/agreement-create-journal.mjs';
import { boundedJson } from '../../public/portal/embedded-wallet/bounded-http.mjs';
import { checkSellerSessionDelegation, sameWireProfile, TP1_IDENTITY_RECORD } from '../../public/portal/seller-session-delegation.mjs';
import { sellerTextLine } from '../../public/portal/seller-text.mjs';
import { createStage5 } from '../../public/portal-intent/create-stage.mjs';
import { createIntentGate } from '../../public/portal-intent/gate.mjs';
import { runStart } from '../../public/portal-intent/start-flow.mjs';
import { applyIntentHooks } from '../../src/portal/intent-hooks.mjs';
import { createDelegatedSeller, createTp1NodeDouble } from './agreement-request-start.mjs';
import { tokenFrom } from './flows.mjs';
import { openSignedInPage } from './https-page-world.mjs';
import { createFakeIndexedDb } from './indexeddb-double.mjs';
import { startLoopbackHttpsProxy } from './loopback-https-proxy.mjs';
import { transport } from './portal-tp1.mjs';
import { serveSeller } from './seller-connection.mjs';
import { switchOnHarness } from './switch-on-world.mjs';
import './tp1-messages.mjs';
import { createFakeClock, createFakeLocks } from './wallet-fence-doubles.mjs';

const { Demos, validateMnemonic } = await import('../../public/portal/embedded-wallet/demos-runtime.mjs');

// Load the wallet module with the same source-phase checks the app serves for Start.
async function walletModule() {
  const portal = new URL('../../public/portal/', import.meta.url);
  const asset = 'embedded-wallet/sdk-provider.mjs';
  const provider = new URL(asset + '?start', portal).href;
  const loader = registerHooks({
    load(url, context, next) {
      if (url !== provider) return next(url, context);
      const { body } = applyIntentHooks(fileURLToPath(portal)).get(asset);
      return { format: 'module', source: body, shortCircuit: true };
    },
  });
  try { return await import('../../public/portal/embedded-wallet/sdk-provider.mjs?start'); }
  finally { loader.deregister(); }
}
const { createSdkWalletSession, EmbeddedWalletError } = await walletModule();

function enroll(t, claims) {
  const dir = mkdtempSync(join(tmpdir(), 'mounted-start-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  chmodSync(dir, 0o700);
  const { chainIdentity, pinVersion } = TP1_APPROVED_IDENTITY_RECORD;
  const profile = { id: TP1_PROFILE_ID, revision: TP1_PROFILE_REVISION, base: TP1_BASE_REVISION, chainIdentity, pinVersion };
  const entries = claims.map(claim => ({ claim, profile, modules: TESTNET_PROFILE_TP1.tuple, evidence: 'test enrollment', revoked: false }));
  writeFileSync(join(dir, 'participant-enrollment.json'), JSON.stringify({ format: 'dacs-participant-enrollment/v1', entries }), { mode: 0o600 });
  return dir;
}

async function request(path, body) {
  const reply = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: reply.status, body: await reply.json() };
}

export async function mountedStart(t) {
  const clock = { now: () => Date.now() }, node = createTp1NodeDouble(clock);
  let h, admission, intent, claimMessage, paidWriteFeeCeilingOs;
  const seller = createDelegatedSeller({ clock, node, getAdmission: () => admission });
  const peer = await serveSeller(t, seller.answer);
  const signer = new Demos(), mnemonic = signer.newMnemonic(256);
  await signer.connectWallet(mnemonic, { algorithm: 'ed25519' });
  const buyer = 'did:demos:agent:' + signer.getAddress().toLowerCase().slice(2);
  const dataDir = enroll(t, [buyer, seller.claim]);
  const stages = [], dialogs = [], messages = [], signingSteps = [], transactions = [], results = [], auth = [];
  const proxy = await startLoopbackHttpsProxy(() => h.origin, {
    async exchange({ path, headers, body }, forward) {
      if (headers.identity?.startsWith('ed25519:')) {
        // saveKey identifies the wallet by its relay capability before it calls the key.
        if (JSON.parse(body).method === 'saveKey') assert.equal(headers.timestamp, undefined);
        else auth.push({ identity: headers.identity, timestamp: headers.timestamp });
      }
      const reply = await forward();
      if (path.includes('/intent/')) stages.push(path.split('/').at(-1));
      if (path.endsWith('/intent/start') && reply.status === 200) {
        const started = JSON.parse(reply.body);
        intent = started.start.intent.id;
        paidWriteFeeCeilingOs = started.paidWriteFeeCeilingOs;
      }
      if (path.endsWith('/agreement-create/challenge')) claimMessage = JSON.parse(reply.body).message;
      if (path.endsWith('/agreement-create/result')) results.push(JSON.parse(reply.body));
      return reply;
    },
  });
  t.after(() => proxy.close());
  function listingVerifierFactory(options) {
    admission = options.admission;
    return { verify: async ({ seller: claim, listingId, version }) => (
      claim === seller.claim && listingId === seller.listing.listingId && version === seller.listing.listingVersion
        ? seller.verifiedOffer() : { transactable: false, disposition: 'not-found', checks: [{ name: 'directory-summary', ok: false }] }
    ) };
  }
  ({ h } = await switchOnHarness(t, {
    node, settings: { embeddedWallet: { writes: 'testnet-tp1' } },
    env: { DACS_DATA_DIR: dataDir, DACS_PUBLIC_ORIGIN: proxy.origin, DACS_INTENT_APPROVAL: 'on', DACS_TRUST_PROXY: '1' },
    appOptions: { now: clock.now, listingVerifierFactory, recorderNamespace },
  }));
  const { accountId, address } = await openSignedInPage(t, { h, proxy }, signer);
  const read = ({ id }) => h.app.services.ops.get(accountId, id);
  class PageDemos extends Demos {
    async connect(url) { this.rpc_url = url; }
    async signMessage(message, options) {
      signingSteps.push(stages.length);
      messages.push(String(message));
      return super.signMessage(message, options);
    }
    async sign(tx, options) {
      transactions.push(tx.content.type);
      return super.sign(tx, options);
    }
  }

  let choices, active;
  const gate = createIntentGate({
    checkDelegation: checkSellerSessionDelegation, sameWireProfile, tp1IdentityRecord: TP1_IDENTITY_RECORD, now: clock.now,
    async approve({ method, message, address: wallet }) {
      dialogs.push([method, messages.length, peer.requests.length]);
      const { terms, state } = read(active);
      const { sessionBegin: begin, sessionDelegation } = state.protocol;
      assert.equal(wallet, address);
      for (const field of [active.id, address, seller.claim, seller.listingPin.contentHash, begin.scope.jobId]) assert.ok(message.includes(field));
      if (method === 'approveSessionBeginProof') {
        assert.equal(begin.claim, undefined);
        assert.ok(message.includes('Scope: ' + canonicalize(begin.scope)));
        assert.ok(message.includes('Exact proof: ' + begin.buyerProofMessage));
        assert.ok(message.includes('Request ID: ' + begin.requestId));
      } else {
        assert.equal(method, 'approvePurchaseIntent');
        const { price, network, rail } = terms;
        const lines = message.split('\n');
        assert.deepEqual(lines.filter(line => /^(Seller|Price|Network): /.test(line)), [
          `Seller: ${terms.seller.payee}`,
          `Price: ${price.amount} DEM (${price.amountOs} OS), paid later in a separate approval`,
          `Network: ${network} · ${rail} · chain ${TP1_IDENTITY_RECORD.chainIdentity} (explicit independently supplied source pin; single node, finality not established)`,
        ]);
        assert.ok(lines.some(line => line.endsWith(`Limit for this whole purchase, the Agreement record and the payment together, with fees, gas and storage: ${Number(paidWriteFeeCeilingOs) / 1e9} DEM. The price is paid on top.`)));
        const { sessionPublicKey, notBefore, expiresAt } = sessionDelegation.payload;
        assert.equal(begin.claim, 'did:demos:agent:' + sessionPublicKey);
        assert.ok(message.includes(`App session key: ${sessionPublicKey}, for this seller, Listing and job only, from ${new Date(notBefore).toISOString()} until ${new Date(expiresAt).toISOString()}`));
      }
      assert.ok(choices.length, 'each dialog needs an explicit decision');
      return choices.shift();
    },
  });
  const indexedDB = createFakeIndexedDb();
  const session = createSdkWalletSession({ DemosCtor: gate.fenceSdk(PageDemos, EmbeddedWalletError), validateMnemonic,
    approve: gate.approve, transactionTransport: transport(proxy.origin), indexedDB, locks: createFakeLocks(), clock: createFakeClock() });
  t.after(() => session.lock());
  await session.importMnemonic(mnemonic);
  assert.equal(session.getPublicAccount().address, address);
  gate.attach(session);
  const stage5 = createStage5({
    descriptors: createDescriptorStore({ indexedDB }), makeJournal: createAgreementCreateJournal, boundedJson, now: clock.now,
    session: {
      request: (...args) => session.request(...args),
      setRelayAccess: capability => session.setRelayAccess(capability),
      bindCreateJournal(adapter, id) {
        const binding = session.bindCreateJournal(gate.fenceJournal(adapter, EmbeddedWalletError), id);
        try { adapter.useLane(binding.lane); } catch (error) { binding.unbind(); throw error; }
        return binding;
      },
    },
  });
  return {
    dialogs, stages, messages, signingSteps, node, results, gate, auth, address,
    get claimMessage() { return claimMessage; },
    get intent() { return intent; },
    get app() { return h.app; },
    includeCommitment: seller.includeCommitment,
    restart: () => h.restart(),
    protocol: order => read(order).state.protocol,
    async prepare(idempotencyKey) {
      const { operation, approvalUrl } = await h.app.services.purchases.prepare({
        accountId, walletAddress: address, idempotencyKey, protocol: OFFLINE_AGREEMENT_MODE,
        listingId: seller.listing.listingId, version: seller.listing.listingVersion, seller: seller.claim,
      });
      return { id: operation.id, token: tokenFrom(approvalUrl) };
    },
    replaceClaim(order, claim) {
      const { state } = read(order);
      state.protocol.sessionBegin.claim = claim;
      h.app.db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(state), order.id);
    },
    effects() {
      assert.deepEqual(peer.refused, []);
      assert.equal(peer.requests.length, seller.requests.length);
      return { signatures: messages.length, seller: seller.requests.map(({ route, path }) => route ?? path),
        transactions: [...transactions], confirms: node.confirms.length, broadcasts: node.broadcasts.length };
    },
    post: ({ id, token }, action, fields) => request(`/portal/api/purchase/${id}/${action}`, { token, ...fields }),
    async run(order, decisions, { signDelegation, loseContext = false } = {}) {
      active = order;
      choices = [...decisions];
      return runStart({ ...order, gate: signDelegation ? { ...gate, signDelegation } : gate, address, origin: proxy.origin, sdk: true,
        sellerTextLine, stage5,
        async boundedJson(path, options) {
          const reply = await boundedJson(path, options);
          if (loseContext && path.endsWith('/intent/context') && reply.status === 200) {
            throw Object.assign(new Error('context response timed out'), { code: 'bounded_timeout' });
          }
          return reply;
        },
        async api(path, body) {
          const reply = await request(path, body);
          assert.equal(reply.status, 200);
          return reply.body;
        } });
    },
  };
}

export async function pendingAfterJournal(t, committed = true) {
  const w = await mountedStart(t), order = await w.prepare('restart-create');
  assert.equal((await w.run(order, [true, true])).outcome, 'submitted');
  const [signed] = w.node.broadcasts;
  if (committed) {
    // The restarted process has the seller's signed pointer, not a verified commitment or approval.
    const { hash, content, signature } = w.includeCommitment(signed);
    const pointer = { [content.data[1].metadata.logicalAddress]: { hash, content, signature } };
    w.app.db.prepare("UPDATE operations SET state=json_set(state,'$.protocol.chainReadback',json(?)) WHERE id=?")
      .run(JSON.stringify(pointer), order.id);
  }
  const effects = w.effects(), original = w.protocol(order);
  const current = () => w.app.services.ops.getByHandoff(order.id, order.token);
  const held = () => w.app.services.purchases.status(current().accountId, order.id).recoveryHeld;
  const check = (resume = false) => w.post(order, 'protocol/recheck', resume ? { resume } : {});
  await w.restart();
  const read = await check();
  assert.equal(read.status, 200, read.body.error);
  assert.deepEqual(w.protocol(order), original);
  assert.equal(await held(), true);
  const entries = await w.app.services.clientJournal.entries();
  const [key, record] = entries.find(([k]) => k.startsWith('sr2/wallet/')) ?? [];
  const receipt = record?.anchorReceipt;
  assert.equal(receipt?.transactionRef.value, signed.hash, read.body.verification?.outcome);
  await w.restart();
  assert.deepEqual(w.protocol(order), original);
  return { w, order, effects, current, check, held, key, record, receipt, original };
}
