// The server side of a Start over a recorded seller exchange. Real: the portal router, the Start store, the operation store
// and its database. Stand-ins: the client's staged purchase steps, which save into the same purchase row in the client's own
// order, the buyer session selector, the nonce reader and the CREATE delivery. Nothing reaches a network or a wallet.
// Importing this file lifts the purchase hold and hands the private begin call of a world's own purchases to its recorder;
// any other purchases object still reaches the real one. Import it first and the modules under test after it.
import './lift-purchase-hold.mjs';
import { savedAgreement, requestFor } from './saved-agreement.mjs';
import assert from 'node:assert/strict';
import http from 'node:http';
import { registerHooks } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SWITCH_ON = new URL('../../src/sdk/switch-on.mjs', import.meta.url).href;
const begins = globalThis.testBuyerBegins = new WeakMap();
registerHooks({ resolve(specifier, context, nextResolve) {
  const found = nextResolve(specifier, context);
  if (found.url !== SWITCH_ON || !context.parentURL?.endsWith('/src/portal/start-intent.mjs')) return found;
  const source = `import * as actual from ${JSON.stringify(SWITCH_ON)};
    export const invokeBuyerBegin = async (purchases, request) => (globalThis.testBuyerBegins.get(purchases) ?? ((asked) => actual.invokeBuyerBegin(purchases, asked)))(request);`;
  return { url: `data:text/javascript,${encodeURIComponent(source)}`, format: 'module', shortCircuit: true };
} });

const express = (await import('express')).default;
const { canonicalize, contentHash } = await import('@kynesyslabs/dacs');
const { PAID_WRITE_FEE_CEILING_OS } = await import('@kynesyslabs/dacs-client');
const { createPortalRouter } = await import('../../src/portal/routes.mjs');
const { createStartIntents } = await import('../../src/portal/start-intent.mjs');
const { createOperationStore, OperationError } = await import('../../src/operations.mjs');
const { openDatabase } = await import('../../src/store/database.mjs');
const { PURCHASE_SERVICE_PASSIVE } = await import('../../src/sdk/activation-seams.mjs');
const { sha256Hex } = await import('../../src/util/ids.mjs');
const { createLogger } = await import('../../src/util/log.mjs');
const { tp1WireProfile } = await import('../../public/portal/tp1-profile.mjs');
const { createEphemeralWallet } = await import('../fixtures/wallet.mjs');
const { fixtureListing } = await import('../fixtures/listings.mjs');

export { createStartIntents, OperationError, PAID_WRITE_FEE_CEILING_OS };
export const HOUR = 3_600_000, MINUTE = 60_000;
export const NONCE = '7c'.repeat(32), SESSION_KEY = '5e'.repeat(32), JOB = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const SELLER = createEphemeralWallet();
/** What no answer may carry: the marks in the saved proof, body, capability, bundle signature and raw seller answers. */
export const SECRET = /TEST-secret|"presentation":|"signature":|buyerProof"|approvalSnapshot|capability/i;
/** The saved steps of an exchange in the order the client saves them. */
export const STEPS = ['begin', 'body', 'claim', 'draft', 'signed', 'challenge', 'bundle', 'capability', 'answer', 'resolved', 'planned', 'signatures'];
export const refusal = (code, message = `TEST ${code}`, details) => new OperationError(code, message, details);

/** Each saved step as the client writes it: from the protocol state so far to the members it adds. */
function clientSaves({ wallet, listing, at }) {
  const buyer = wallet.claim, seller = SELLER.claim, listingPin = { listingId: listing.listingId, version: 1, contentHash: contentHash(listing) };
  const challengeScope = { buyer, seller, jobId: JOB, listingPin, generatedAt: at }, contextScopeHash = sha256Hex(canonicalize(challengeScope)), expiresAt = at + 30 * MINUTE;
  const requestId = 'c0ffee00-0000-4000-8000-000000000001', scope = { buyer, seller, jobId: JOB, listingPin, contextScopeHash, agreementHash: null, route: '/dacs/v1/sessions/begin', expiresAt };
  const proofPayload = { requestId, jobId: JOB, buyer, seller, listingPin, scopeHash: sha256Hex(canonicalize(scope)), expiresAt };
  const payload = { version: '1', kind: 'seller-session-delegation', buyer, sessionPublicKey: SESSION_KEY, seller, listingPin, jobId: JOB, notBefore: at - 30_000, expiresAt, profile: tp1WireProfile() };
  const bundle = { bundleVersion: '1', presentedBy: buyer, presentedAt: at + 1, sessionNonce: NONCE, claims: [{ ref: buyer }] };
  const vet = (claim) => ({ anchor: { kind: 'storage-program', locator: `TEST-vet-${claim}` }, contentHash: sha256Hex(claim) });
  const begin = (p, more) => ({ sessionBegin: { ...p.sessionBegin, ...more } });
  return {
    begin: () => ({ sessionBegin: { requestId, scope, challengeScope, proofPayload, buyerProofMessage: `dacs-session-begin:v1:${canonicalize(proofPayload)}`,
      approvalSnapshot: { purchaseId: 'TEST-secret-snapshot' } }, contextScopeHash, challengeScope }),
    body: (p, signature = 'TEST-secret-proof') => begin(p, { body: { requestId, scope, challengeScope, buyerProof: { payload: proofPayload, signature } } }),
    claim: (p) => begin(p, { claim: `did:demos:agent:${SESSION_KEY}` }),
    draft: () => ({ sessionDelegation: { payload }, delegationMessage: `TEST-delegation:${canonicalize(payload)}` }),
    signed: (p, signature = 'TEST-secret-delegation') => ({ sessionDelegation: { ...p.sessionDelegation, signature } }),
    challenge: () => ({ challenge: { sessionNonce: NONCE, expiresAt: at + 5 * MINUTE },
      identity: { bundle, bundleHash: sha256Hex(canonicalize(bundle)), message: `TEST-identity:${sha256Hex(canonicalize(bundle))}` } }),
    bundle: (p, signature = 'TEST-secret-presentation') => ({ buyerBundle: { ...bundle, presentation: { kind: 'per-claim', signatures: [{ ref: buyer, signature }] } } }),
    capability: () => ({ sessionCommandCapability: { token: 'TEST-secret-capability', scope, generation: 1, expiresAt } }),
    answer: (p) => ({ contextChallenge: { ...p.contextChallenge, answer: { sessionNonce: NONCE, expiresAt: at + 5 * MINUTE } } }),
    resolved: (p) => ({ contextAcceptance: { ...p.contextAcceptance, requestId: 'TEST-context', answer: { raw: 'TEST-secret-answer' }, resolved: { disposition: 'present' } } }),
    planned: () => ({ stage: 'agreement-signing', revision: 12, planned: savedAgreement({ jobId: JOB, generatedAt: at,
      parties: { seller: { primaryClaim: seller, vetRecordRef: vet(seller) }, buyer: { primaryClaim: buyer, vetRecordRef: vet(buyer) } } }) }),
    signatures: (p, signature = 'TEST-secret-agreement') => ({ signatures: { agreement: signature } }),
  };
}

/** Lets requests and settled promises run until `done()` holds; fails after ten seconds, so a step that never comes ends the test. */
export async function until(done, what = 'the awaited step') {
  for (const end = Date.now() + 10_000; !done(); await new Promise(setImmediate)) assert.ok(Date.now() < end, `${what} never came`);
}

/** A gate: `take()` waits for `release()`, and `reached` resolves once something took it. */
function gateway(point) {
  const released = Promise.withResolvers();
  let taken = false;
  return { get reached() { return until(() => taken, point); }, release: released.resolve, take: () => { taken = true; return released.promise; } };
}

/**
 * Builds the world with one prepared purchase, `world.id`, of a linked wallet and serves it on loopback. Its store is in memory, or
 * with `stored` a file that outlives `world.restart()`. `options` go to
 * createStartIntents over the world's own, or are a function of the world that returns them; an option set to undefined is left out.
 * What it observed: `calls` (each staged client step with its arguments), `sends` (each message to the seller), `selected` (each
 * selector call), `nonces` (each nonce read), `reads` (timeline, stage row and passive result reads).
 * `points` runs a function at a named point of a step: `<step>:entry`, `<step>:end`, `saved:<step of STEPS>`, `selector`, `nonce`, and `read`
 * (synchronous) before each stage row read. `alters` maps a step to a function that answers in place of the step's own result.
 */
export async function stagedWorld(t, { stored = false, options = {}, routerOptions = {}, listing: more = {}, config = {} } = {}) {
  const directory = stored ? mkdtempSync(join(tmpdir(), 'staged-start-')) : null, clock = { at: Date.now() }, wallet = createEphemeralWallet(), accountId = 'acct_staged';
  const listing = { ...fixtureListing(SELLER, { now: clock.at }), ...more };
  const world = { clock, wallet, accountId, listing, listed: listing, nonce: 41, binding: Object.freeze({ state: 'admitted', wallet: wallet.address }), delivery: null, points: {}, alters: {},
    calls: [], sends: [], selected: [], nonces: [], timeline: [], reads: { timeline: 0, row: 0, passive: 0 }, logs: [], intent: null };
  const now = () => clock.at, saves = clientSaves({ wallet, listing, at: clock.at });
  const pass = async (point) => { await world.points[point]?.(); };
  let db, ops, server;

  const row = () => ops.get(accountId, world.id);
  world.row = row;
  world.protocol = () => row().state.protocol;
  world.rowText = () => JSON.stringify(db.prepare('SELECT * FROM operations WHERE id = ?').get(world.id));
  /** Writes columns of the purchase row; `protocol` members are merged into the saved state. */
  world.write = ({ protocol, ...columns }) => {
    const values = { ...columns, ...(protocol ? { state: JSON.stringify({ ...row().state, protocol: { ...row().state.protocol, ...protocol } }) } : {}) };
    db.prepare(`UPDATE operations SET ${Object.keys(values).map((name) => `${name} = ?`).join(', ')} WHERE id = ?`).run(...Object.values(values), world.id);
  };
  /** Saves every client step up to and including `last` that the row does not have yet, with no client call. */
  world.saveThrough = (last) => {
    const fresh = STEPS.indexOf(last);
    assert.ok(fresh >= 0, last);
    const protocol = Object.fromEntries(['sessionBegin', 'contextScopeHash', 'challengeScope', 'sessionDelegation', 'delegationMessage', 'challenge', 'identity', 'buyerBundle',
      'sessionCommandCapability', 'contextChallenge', 'contextAcceptance', 'planned', 'signatures', 'bootstrapEnd'].map((name) => [name, undefined]));
    // A previous cut can have reached signing. Rebuild the identity stage before replaying this one.
    Object.assign(protocol, { stage: 'identity', revision: undefined });
    for (const step of STEPS.slice(0, fresh + 1)) Object.assign(protocol, saves[step](protocol));
    world.write({ protocol });
  };
  const save = async (step, ...args) => {
    world.write({ protocol: saves[step](world.protocol(), ...args) });
    await pass(`saved:${step}`);
  };
  const end = (code, kind = 'failed-bootstrap') => { world.write({ protocol: { stage: 'bootstrap-failed', bootstrapEnd: { kind, code } }, status: 'agreement_rejected' }); throw refusal(code); };
  // A seller refusal is saved with the step it answers and thrown with the seller's status, as the client does, also on a repeat, with nothing sent.
  const refuse = (path, member) => {
    const answer = world.refuses?.[path];
    if (!answer) return;
    const [holder, name] = member, p = world.protocol();
    world.write({ protocol: { [holder]: { ...p[holder], [name]: { status: 403, error: answer, message: `seller says ${answer}` } } } });
    throw refusal(answer, `seller says ${answer}`, { status: 403 });
  };
  const again = (saved) => { if (saved) throw refusal(saved.error, saved.message, { status: saved.status }); };
  const signs = (message, signature) => { if (signature !== world.signature(message)) throw refusal('bad_signature'); };
  world.signature = (message) => Buffer.from(wallet.signBytes(message)).toString('base64url');

  const steps = {
    async agreementBeginRequest({ address }) {
      assert.equal(address, wallet.address);
      if (!world.protocol().sessionBegin) await save('begin');
      return { operation: row(), message: world.protocol().sessionBegin.buyerProofMessage };
    },
    async agreementBeginAccept({ buyerProofSignature }) {
      const { sessionBegin: begin } = world.protocol();
      if (begin.claim) return { operation: row(), claim: begin.claim };
      again(begin.refusal);
      if (!begin.body) { signs(begin.buyerProofMessage, buyerProofSignature); await save('body'); }
      world.sends.push('begin');
      refuse('begin', ['sessionBegin', 'refusal']);
      await save('claim');
      return { operation: row(), claim: world.protocol().sessionBegin.claim };
    },
    async agreementIdentity({ address }) {
      assert.equal(address, wallet.address);
      if (!world.protocol().sessionBegin?.claim) throw refusal('invalid_state', 'complete the begin exchange first');
      if (!world.protocol().delegationMessage) await save('draft');
      const { sessionDelegation: { payload }, delegationMessage: message } = world.protocol();
      return { operation: row(), delegation: { payload, message } };
    },
    async agreementDelegation({ delegationSignature }) {
      const p = world.protocol();
      if (p.identity) {
        if (!p.buyerBundle && now() >= p.challenge.expiresAt) end('context_challenge_expired');
        return { operation: row(), message: p.identity.message };
      }
      again(p.sessionDelegation.bootstrapRefusal);
      if (!p.sessionDelegation.signature) { signs(p.delegationMessage, delegationSignature); await save('signed'); }
      world.sends.push('bootstrap');
      refuse('bootstrap', ['sessionDelegation', 'bootstrapRefusal']);
      await save('challenge');
      return { operation: row(), message: world.protocol().identity.message };
    },
    async agreementIdentityAccept({ presentationSignature }) {
      const p = world.protocol();
      if (p.contextChallenge?.answer) return { operation: row() };
      again(p.sessionDelegation.identityRefusal);
      if (!p.sessionCommandCapability) {
        if (p.buyerBundle) assert.equal(presentationSignature, p.buyerBundle.presentation.signatures[0].signature, 'the retained presentation');
        else { signs(p.identity.message, presentationSignature); await save('bundle', presentationSignature); }
        world.sends.push('identity');
        refuse('identity', ['sessionDelegation', 'identityRefusal']);
        await save('capability');
      }
      world.sends.push('challenge');
      await save('answer');
      return { operation: row() };
    },
    async agreementContextAccept() {
      const p = world.protocol();
      if (p.contextAcceptance?.resolved) return { operation: row() };
      if (!p.contextChallenge?.answer || !p.buyerBundle) throw refusal('invalid_state');
      world.sends.push('context');
      await save('resolved');
      return { operation: row() };
    },
    async agreementPlan({ signature, intentGeneratedAt }) {
      const p = world.protocol();
      if (p.planned) return { operation: row(), request: requestFor(world.protocol().planned) };
      assert.equal(signature, p.buyerBundle.presentation.signatures[0].signature, 'the retained presentation');
      if (intentGeneratedAt !== p.challengeScope.generatedAt) throw refusal('agreement_time_mismatch');
      if (!p.contextAcceptance?.resolved) {
        const { requestId } = p.contextAcceptance ?? {}, asked = p.delegatedCommandHandoffs?.[requestId];
        if (asked?.stage !== 'answered' || asked.answerClass !== 'unknown') throw refusal('invalid_state', 'accept the seller context first');
        world.sends.push('context-again');
        await save('resolved');
      }
      await save('planned');
      return { operation: row(), request: requestFor(world.protocol().planned) };
    },
    async agreementSubmit({ agreementSignature }) {
      if (!world.protocol().signatures) {
        if (agreementSignature !== 'TEST-agreement') throw refusal('bad_signature');
        await save('signatures');
      }
      world.delivery ??= { id: 'TEST-delivery', state: 'issued', feeCeilingOs: '1' };
      return { operation: row() };
    },
  };
  const recorded = (action) => async (args) => {
    world.calls.push({ action, args });
    assert.deepEqual([args.operationId, args.token], [world.id, world.token], action);
    await pass(`${action}:entry`);
    const result = await steps[action](args);
    await pass(`${action}:end`);
    return world.alters[action]?.(result) ?? result;
  };
  world.actions = () => world.calls.map(({ action }) => action);
  /** Forgets what was observed so far. */
  world.forget = () => {
    for (const seen of [world.calls, world.sends, world.selected, world.nonces, world.timeline]) seen.length = 0;
    Object.assign(world.reads, { timeline: 0, row: 0, passive: 0 });
  };
  world.quiet = () => assert.deepEqual([world.actions(), world.sends, world.selected, world.nonces], [[], [], [], []], 'no client step, seller message, session or nonce read');
  /** Holds the named point until `release()`. */
  world.hold = (point) => { const gate = gateway(point); world.points[point] = gate.take; t.after(() => gate.release()); return gate; };
  world.fail = (point, error) => { world.points[point] = () => { delete world.points[point]; throw error; }; };

  async function open() {
    db = openDatabase(directory ? join(directory, 'app.sqlite') : ':memory:');
    ops = createOperationStore({ db, handoffSecret: 'TEST-only-staged'.repeat(3), now });
    Object.assign(world, { db, ops });
    world.accounts = { walletOwner: (address) => db.prepare('SELECT account_id FROM wallets WHERE address = ?').get(address)?.account_id };
    const read = (id, token) => ops.getByHandoff(id, token), proven = new WeakSet();
    const missing = () => { throw refusal('not_found', 'operation not found'); };
    const begin = Object.fromEntries(['agreementBeginRequest', 'agreementBeginAccept'].map((action) => [action, recorded(action)]));
    const staged = Object.fromEntries(Object.keys(steps).filter((action) => !begin[action]).map((action) => [action, recorded(action)]));
    world.purchases = Object.freeze({ ...Object.fromEntries(PURCHASE_SERVICE_PASSIVE.map((name) => [name, () => { world.reads.passive += 1; throw refusal('not_configured'); }])), ...staged,
      portalOperation(id, token) { world.reads.timeline += 1; return read(id, token) ?? missing(); } });
    begins.set(world.purchases, async ({ accountId: account, wallet: address, action, args }) => {
      assert.deepEqual([account, address], [accountId, wallet.address], 'the begin step of the purchase\'s own buyer');
      assert.ok(Object.hasOwn(begin, action), action);
      return begin[action](args);
    });
    world.inputs = {
      purchases: world.purchases, accounts: world.accounts, now, paidWriteFeeCeilingOs: PAID_WRITE_FEE_CEILING_OS,
      chain: { async getAddressNonce(address) { world.nonces.push(address); await pass('nonce'); return world.nonce; } },
      readPurchase(id, token) { world.reads.row += 1; world.points.read?.(); const operation = read(id, token); if (operation) proven.add(operation); return operation; },
      async admittedBindingFor(operation) { world.selected.push(operation); await pass('selector'); return proven.has(operation) ? world.binding : null; },
      ...(typeof options === 'function' ? options(world) : options),
    };
    world.starts = createStartIntents(world.inputs);
    const portal = createPortalRouter({ config: { publicOrigin: 'https://plugin.test', intentApproval: 'on', portalAutoAdvance: 'off', ...config }, db, accounts: world.accounts, purchases: world.purchases, now,
      logger: createLogger({ level: 'error', sink: (line) => world.logs.push(line) }), createDelivery: { forOperation: () => world.delivery }, startIntents: world.starts,
      timeline: { record: (entry) => world.timeline.push(entry) }, ...routerOptions });
    server = http.createServer(express().use(portal));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  }
  async function shut() {
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
    db.close();
  }
  t.after(async () => { try { await shut(); } finally { if (directory) rmSync(directory, { recursive: true, force: true }); } });
  await open();
  db.prepare("INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, 'wallet', ?, ?)").run(accountId, accountId, new Date(clock.at).toISOString());
  db.prepare("INSERT INTO wallets VALUES (?, ?, 'ed25519', ?, 'link-challenge')").run(wallet.address, accountId, new Date(clock.at).toISOString());
  const terms = { profile: 'TEST', network: 'demos-testnet', buyer: { accountId, wallet: wallet.address }, seller: { claim: SELLER.claim, payee: SELLER.address }, listing: { listingId: listing.listingId, version: 1 },
    protocol: { jobId: JOB, wireProfile: tp1WireProfile(), sellerTransport: { profile: 'dacs-seller-http/v1', delegation: 'dacs-seller-http:v1:delegation:' } } };
  const { operation, handoffToken } = ops.createIdempotent({ accountId, kind: 'purchase', idempotencyKey: 'staged', request: {}, status: 'agreement_pending', terms, termsHash: sha256Hex(canonicalize(terms)),
    jobId: JOB, state: { protocol: { stage: 'identity', listing } }, expiresAt: new Date(clock.at + 30 * MINUTE).toISOString() });
  Object.assign(world, { id: operation.id, token: handoffToken });

  /** Ends the process's memory: the app closes and a new one opens on the same store, which must be a `stored` one. */
  world.restart = async () => { assert.ok(stored, 'an in-memory store ends with its app'); await shut(); await open(); };
  world.unlink = () => db.prepare('DELETE FROM wallets WHERE address = ?').run(wallet.address);
  world.relink = (owner = accountId) => {
    db.prepare("INSERT OR IGNORE INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, 'wallet', ?, '')").run(owner, owner);
    db.prepare("INSERT OR REPLACE INTO wallets VALUES (?, ?, 'ed25519', '', 'link-challenge')").run(wallet.address, owner);
  };
  /** Posts `body` as it is (a string or bytes) or as JSON to a portal route of the purchase; one connection per request. */
  world.send = (route, body, { id = world.id, chunked = false } = {}) => new Promise((resolve, reject) => {
    const bytes = Buffer.from(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    const request = http.request({ host: '127.0.0.1', port: server.address().port, path: `/portal/api/purchase/${id}/${route}`, method: 'POST', agent: false,
      headers: { 'content-type': 'application/json', ...(chunked ? { 'transfer-encoding': 'chunked' } : { 'content-length': bytes.length }) } }, (response) => {
      const parts = [];
      response.on('data', (part) => parts.push(part));
      response.on('end', () => {
        const text = Buffer.concat(parts).toString(), json = /^application\/json/.test(response.headers['content-type'] ?? '');
        resolve({ status: response.statusCode, text, body: json ? JSON.parse(text) : {} });
      });
    });
    request.on('error', reject);
    request.end(bytes);
  });
  /** Starts the purchase; a successful answer's record id is the one later steps use. */
  world.start = async (extra = {}) => {
    const answer = await world.send('intent/start', { token: world.token, address: wallet.address, ...extra });
    if (answer.status === 200) world.intent = answer.body.start.intent.id;
    return answer;
  };
  world.stage = (action, extra = {}, intent = world.intent) => world.send(`intent/${action}`, { token: world.token, intent, ...extra });
  /** The one wallet signature each step takes, over the message the row holds. */
  world.signed = {
    begin: () => ({ buyerProofSignature: world.signature(world.protocol().sessionBegin.buyerProofMessage) }),
    delegation: () => ({ delegationSignature: world.signature(world.protocol().delegationMessage) }),
    presentation: () => ({ signature: world.signature(world.protocol().identity.message) }),
    context: () => ({}),
    sign: () => ({ agreementSignature: 'TEST-agreement' }),
  };
  /** Runs a new Start and the steps up to and including `last` with their signatures; resolves the last answer. */
  world.drive = async (last) => {
    let answer = await world.start();
    assert.equal(answer.status, 200, answer.text);
    for (const action of ['begin', 'delegation', 'presentation', 'context', 'sign']) {
      if (last === 'start') break;
      answer = await world.stage(action, world.signed[action]());
      assert.equal(answer.status, 200, `${action}: ${answer.text}`);
      if (action === last) break;
    }
    return answer;
  };
  /** Makes `stage` the open one: a Start in this process, the client's saves up to there, and a second Start that resumes them. */
  world.openStage = async (stage) => {
    assert.equal((await world.start()).status, 200);
    const last = { begin: 'begin', delegation: 'draft', presentation: 'challenge', context: 'answer', sign: 'planned' }[stage];
    if (stage === 'presentation') {
      world.saveThrough('draft');
      assert.equal((await world.start()).status, 200);
      assert.equal((await world.stage('delegation', world.signed.delegation())).status, 200);
    } else if (stage !== 'begin') {
      world.saveThrough(last);
      assert.equal((await world.start()).status, 200);
    }
    world.forget();
    return world.starts.current(world.id);
  };
  world.record = () => world.starts.current(world.id);
  return world;
}

/** The code and message of a refused answer. */
export const refused = ({ status, body }) => [status, body.error];
