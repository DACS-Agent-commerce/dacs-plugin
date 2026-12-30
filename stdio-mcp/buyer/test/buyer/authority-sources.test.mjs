// The authority sources over the real purchase store and the installed client: its Listing verifier, its enrollment reader and its
// authority reader, under the wire's own participant check. Only the Directory and the node are doubles.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {inspect} from 'node:util';
import {contentHash, encodeAddressSegment, sha256Hex} from '@kynesyslabs/dacs/canonical';
import {signEnrollmentAnswer, trustedNode} from '../helpers/enrollment-proof-fixture.mjs';
import {client, createWorld, DAY, HOUR, party, prepare, wallClock, wire} from './purchase-world.mjs';
import {FIXTURE_ENDPOINT} from './fixture-node.mjs';
import {bundle, CLAIM, MARKER, OTHER_CLAIM, OTHER_PRIV, PRIV, row, sign, signedListing} from './fixtures/listing.mjs';

// Loaded after the world, whose hooks must see the first import of the client.
const {createReadOnlyListingVerifier, ReadOnlyListingError} = await import('@kynesyslabs/dacs-client/listing/read-only');
const {createNodeAuthorityCapability, createNodeTransportOwner} = await import('@kynesyslabs/dacs-client/node-wallet');
const {createStdioAuthoritySources} = await import('../../src/authority-sources.mjs');
const {openStdioEnrollmentSource} = await import('../../src/enrollment-source.mjs');
const {createAuthorityJobLookup} = await import('../../src/purchase-store.mjs');

const RECORD = wire.TP1_APPROVED_IDENTITY_RECORD, DISCOVERY = wire.DACS_SELLER_DISCOVERY_FORMAT, DIRECTORY = 'https://directory.example.com';
const A = {claim: CLAIM, priv: PRIV}, B = {claim: OTHER_CLAIM, priv: OTHER_PRIV}, STARTED = wallClock();
const BLOCK = {height: 1200, blockHash: 'c'.repeat(64)}, NO_JOB = '7ZZZZZZZZZZZZZZZZZZZZZZZZZ', SECRET = 'text of the failed source';
const addressOf = ({claim}) => `0x${claim.slice(-64)}`, coded = code => ({code, message: code});
const mismatch = {code: 'tp1_participant_profile_mismatch'}, missing = coded('authority_evidence_missing'), changed = coded('authority_evidence_changed');
const notCurrent = coded('authority_listing_not_current'), failed = coded('authority_source_failed');
const reply = (url, body, status = 200) => Object.defineProperty(Response.json(body, {status}), 'url', {value: String(url)});
const accepted = response => ({result: 200, response, require_reply: false, extra: ''});

/** What the Directory lists and the chain holds. The purchase verifier admits every Listing as it is now. */
function createMarket() {
  const listed = new Map(), programs = new Map(), at = (seller, listingId) => `${seller}/${listingId}`;
  const anchorOf = ({locator}) => ({kind: 'storage-program', locator});
  return {
    programs,
    /** Lists one signed Listing in place of the one with its coordinates and answers its full pin. The same arguments give the same bytes. */
    publish(seller, listingId, {name = 'Fixture seller', place = 'first'} = {}) {
      const listing = signedListing({listingId, validity: {notBefore: STARTED - HOUR, notAfter: STARTED + 60 * DAY},
        seller: {identity: bundle(seller.claim, seller.priv), displayName: name, publicEndpoint: 'https://seller.example.com/'}}, seller);
      const found = {listing, locator: `stor-${sha256Hex(`${seller.claim} ${listingId} ${place}`).slice(0, 40)}`, more: {}};
      listed.set(at(seller.claim, listingId), found);
      programs.set(found.locator, {owner: addressOf(seller), data: listing});
      return {listingId, version: 1, seller: seller.claim, contentHash: contentHash(listing), anchor: anchorOf(found)};
    },
    revoke(seller, listingId) {
      const found = listed.get(at(seller.claim, listingId)), hash = contentHash(found.listing);
      const marker = {listingId, listingVersion: 1, listingContentHash: hash, revokedAt: STARTED - 1000, reason: 'withdrawn'};
      marker.signature = {algorithm: 'ed25519', signer: seller.claim, value: sign('dacs-revocation:v1:', contentHash(marker), seller.priv)};
      programs.set(MARKER, {owner: addressOf(seller), data: marker});
      found.more = {status: 'revoked', revocation: {sellerPrimaryClaim: seller.claim, listingId, listingVersion: 1, listingContentHash: hash,
        logicalAddress: `dacs1-revoked:${encodeAddressSegment(seller.claim)}:${listingId}:v1`, markerAnchor: {kind: 'storage-program', locator: MARKER},
        markerContentHash: contentHash(marker)}};
    },
    async fetch(input) {
      const url = new URL(input), [, listingId] = /^\/api\/dacs\/listings\/([^/]+)\/1$/.exec(url.pathname) ?? [];
      if (listingId) return reply(url, listed.get(at(url.searchParams.get('seller'), listingId)).listing);
      const own = [...listed].filter(([name]) => name.startsWith(`${url.searchParams.get('primaryClaim')}/`)).map(([, found]) => found);
      return reply(url, {listings: own.map(found => row(found.listing, {anchor: anchorOf(found), offering: {title: 'Report'}, pricing: {kind: 'fixed'},
        catalogObservedAt: wallClock() - HOUR, ...found.more}))});
    },
    purchaseVerifier: {async verify({listingId, seller}) {
      const found = listed.get(at(seller, listingId));
      return {transactable: true, contentHash: contentHash(found.listing), price: {amount: '1.5', currency: 'DEM', amountOs: '1500000000'},
        payee: addressOf({claim: seller}), listing: structuredClone(found.listing), anchor: anchorOf(found), checks: [], evidence: {chainMode: 'public-chain-read'}};
    }},
  };
}

/** One buyer with a purchase store, a market and a node. `start()` builds the sources on the open store, and `restart()` on the same file again. */
async function createStage(t) {
  const market = createMarket(), world = await createWorld(t, {options: {verifier: market.purchaseVerifier}}), own = world.wallet.claim;
  // `answers` holds another enrollment answer for a seller, and `pause` holds a read of the node until it resolves.
  const node = {proofs: [], answers: new Map(), pause: async () => {}, blockHash: BLOCK.blockHash, otherChain: false};
  async function nodeFetch(input, init) {
    const url = new URL(input), locator = url.pathname.split('/storage-program/')[1];
    if (locator) {
      await node.pause('program', locator);
      const found = market.programs.get(locator);
      return found ? reply(url, {success: true, ...found}) : reply(url, {}, 404);
    }
    const {message, data} = JSON.parse(init.body).params[0];
    if (message === 'getParticipantEnrollmentProof') {
      const {version, ...request} = data;
      assert.equal(version, 1);
      node.proofs.push(request);
      await node.pause('proof', request);
      init.signal?.throwIfAborted();
      const answer = node.answers.get(request.sellerClaim) ?? (() => signEnrollmentAnswer({request, block: BLOCK}));
      return reply(url, answer(request));
    }
    assert.equal(message, 'getBlockByNumber');
    if (data.blockNumber === BLOCK.height) return reply(url, accepted({number: BLOCK.height, hash: node.blockHash}));
    assert.equal(data.blockNumber, 0);
    return reply(url, accepted({number: 0, status: 'confirmed', hash: node.otherChain ? 'd'.repeat(64) : RECORD.chainIdentity}));
  }
  const owner = createNodeTransportOwner({endpoint: FIXTURE_ENDPOINT, transportAuthority: 'stdio-buyer', fetchImpl: nodeFetch});
  const authority = createNodeAuthorityCapability({owner, claim: () => own}), verifier = createReadOnlyListingVerifier({directoryOrigin: DIRECTORY,
    rpcUrl: FIXTURE_ENDPOINT, network: 'testnet', pinnedIdentity: RECORD.chainIdentity, directoryFetchImpl: market.fetch, chainFetchImpl: nodeFetch, now: () => world.clock.now()});
  const stage = {market, world, own, owner, node, verifier, opened: [], verified: [], callbacks: [], keepScope: true,
    /** Records every reader the sources open, with its pin, its calls and how often it was closed. */
    observed: source => ({async openEnrollmentReader(claim, pin) {
      const reader = await source.openEnrollmentReader(claim, pin), seen = {claim, pin, calls: [], closed: 0, reader};
      stage.opened.push(seen);
      return {entriesFor(...args) { seen.calls.push(args); return reader.entriesFor(...args); }, close() { seen.closed++; reader.close(); }};
    }}),
    async start() {
      await world.open();
      const {db} = world.store, {clock} = world;
      stage.lookup = createAuthorityJobLookup({db, accountId: world.accountId, ownClaim: own});
      stage.sources = createStdioAuthoritySources({store: stage.lookup, enrollments: stage.observed(openStdioEnrollmentSource({owner, trustedNode, clock})), clock,
        readOnlyVerifier: {verify(input) { stage.verified.push(input); return verifier.verify(input); }}});
      const {listings, purchases, participantImplementations: enrolled} = stage.sources;
      // The client passes only the claim, so each read's own scope is given to the sources here.
      const readAuthority = scope => client.createAuthorityReader({authority, identityRecord: RECORD, claim: () => own, listings, purchases,
        participantImplementations: {entriesFor(...args) {
          stage.callbacks.push({args, sessionId: scope.sessionId});
          return stage.keepScope ? enrolled.entriesFor(args[0], {sessionId: scope.sessionId}) : enrolled.entriesFor(args[0]);
        }}})(scope);
      stage.binding = await wire.bindTp1Profile({record: RECORD, local: owner.currentLocal(), readAuthority});
    },
    async restart() { world.close(); await stage.start(); },
    admit: (participants, sessionId) => wire.assertTp1Authority(stage.binding, owner.currentLocal(), participants, sessionId),
    entries: ({claim}, sessionId, more) => stage.sources.participantImplementations.entriesFor(claim, {sessionId, ...more}),
    /** Saves one purchase through the real service and answers its operation and job. */
    async buy(key, seller, listingId) {
      const {id, terms: {protocol: {jobId}}} = await prepare(world, key, {listingId, seller: seller.claim});
      return {id, jobId};
    },
    /** Rewrites the saved columns of one purchase and answers a function that puts them back. */
    damage(id, change) {
      const {db} = world.store, saved = db.prepare('SELECT * FROM operations WHERE id = ?').get(id);
      const write = ({kind, terms, state}) => db.prepare('UPDATE operations SET kind = ?, terms = ?, state = ? WHERE id = ?').run(kind, terms, state, id);
      const next = {kind: saved.kind, terms: JSON.parse(saved.terms), state: JSON.parse(saved.state)};
      change(next);
      write({kind: next.kind, terms: JSON.stringify(next.terms), state: JSON.stringify(next.state)});
      return () => write(saved);
    },
    /** Runs `work` and answers the readers it opened. Each must be closed once by then. */
    async opens(work) {
      const from = stage.opened.length;
      await work();
      const made = stage.opened.slice(from);
      assert.deepEqual(made.map(({closed}) => closed), made.map(() => 1));
      return made.map(({claim, pin}) => ({claim, pin}));
    },
  };
  t.after(() => owner.close());
  await stage.start();
  return stage;
}
const opening = ({listingId, version, seller, contentHash: hash}) => [{claim: seller, pin: {listingId, version, contentHash: hash}}];
const current = ({claim}) => ({claim, revoked: false, evidence: 'operator row 1'});
const shown = entries => entries.map(({claim, revoked, evidence}) => ({claim, revoked, evidence}));
/** Holds the node's reads that `match` until `release()`; `reached` resolves when the first one waits. */
function holdReads(node, match) {
  const arrived = Promise.withResolvers(), gate = Promise.withResolvers();
  node.pause = async (kind, detail) => { if (match(kind, detail)) { arrived.resolve(); await gate.promise; } };
  return {reached: arrived.promise, release() { node.pause = async () => {}; gate.resolve(); }};
}

test('discovery admits a seller only while the Listing that was registered is still the one on the Directory and the chain', async t => {
  const s = await createStage(t), {listings, registerVerifiedListing: register} = s.sources, discover = () => s.admit([A.claim], DISCOVERY);
  assert.deepEqual(s.callbacks, []);
  const first = s.market.publish(A, 'report');
  assert.equal(await listings.isRegistered(A.claim), false);
  assert.deepEqual(await s.opens(() => assert.rejects(discover(), mismatch)), []);
  assert.deepEqual(s.verified, []);

  const changes = {
    'other bytes': () => s.market.publish(A, 'report', {name: 'Another name'}),
    'another anchor': () => s.market.publish(A, 'report', {place: 'second'}),
    'revoked': () => { s.market.revoke(A, 'report'); },
  };
  for (const [name, change] of Object.entries(changes)) {
    s.market.publish(A, 'report');
    register(first);
    assert.equal(await listings.isRegistered(A.claim), true, name);
    assert.deepEqual(await s.opens(async () => assert.deepEqual(shown(await s.entries(A, DISCOVERY)), [current(A)])), opening(first), name);
    assert.deepEqual(await s.opens(discover), opening(first), name);
    assert.deepEqual(s.callbacks.at(-1), {args: [A.claim], sessionId: DISCOVERY});
    // A failed check ends the registration, on either way in. The old Listing coming back does not restore it.
    const next = change();
    assert.deepEqual(await s.opens(() => assert.rejects(s.entries(A, DISCOVERY), notCurrent, name)), [], name);
    s.market.publish(A, 'report');
    await assert.rejects(s.entries(A, DISCOVERY), missing, name);
    register(first);
    change();
    assert.equal(await listings.isRegistered(A.claim), false, name);
    s.market.publish(A, 'report');
    assert.equal(await listings.isRegistered(A.claim), false, name);
    assert.deepEqual(await s.opens(() => assert.rejects(discover(), mismatch, name)), [], name);
    if (!next) continue;
    change();
    register(next);
    assert.deepEqual(await s.opens(discover), opening(next), name);
  }
  assert.ok(s.verified.every(({fresh}) => fresh === true));
});

test('a saved job gives only its own purchase and its own Listing, before and after a restart', async t => {
  const s = await createStage(t), one = s.market.publish(A, 'one'), two = s.market.publish(B, 'two'), {own} = s;
  const jobs = [[await s.buy('one', A, 'one'), A, one], [await s.buy('two', B, 'two'), B, two]], [[{jobId: J1}], [{id, jobId: J2}]] = jobs;
  const refused = async (participants, sessionId, label) => assert.deepEqual(await s.opens(() => assert.rejects(s.admit(participants, sessionId), mismatch, label)), [], label);
  for (const phase of ['first', 'restarted']) {
    const {purchases} = s.sources, writes = () => s.world.store.db.prepare('SELECT total_changes() AS n').get().n, before = writes();
    for (const [job, seller, pin] of jobs) {
      const {accountId, status, expiresAt, terms, state} = s.world.readers.operation(job.id), {listingId, version, contentHash: hash, anchor} = pin;
      const found = purchases.findByJobId(job.jobId);
      assert.deepEqual(found, {id: job.id, accountId, status, expiresAt, terms, state}, phase);
      assert.deepEqual([found.terms.listing, found.terms.seller.claim], [{listingId, version, contentHash: hash, anchor}, seller.claim]);
      assert.deepEqual(await s.opens(async () => assert.deepEqual(shown(await s.entries(seller, job.jobId)), [current(seller)])), opening(pin), phase);
      assert.deepEqual(await s.opens(() => s.admit([own, seller.claim], job.jobId)), opening(pin), phase);
      assert.deepEqual(s.callbacks.at(-1), {args: [seller.claim], sessionId: job.jobId});
      assert.deepEqual(s.opened.at(-1).calls.at(-1), [seller.claim, {sessionId: job.jobId, signal: undefined}]);
    }
    // Another seller's claim gets nothing from this job, and the client does not even ask for it.
    const asked = s.callbacks.length;
    assert.deepEqual(await s.opens(() => assert.rejects(s.entries(A, J2), missing)), []);
    await refused([own, A.claim], J2, phase);
    await refused([own, A.claim], NO_JOB, phase);
    assert.equal(s.callbacks.length, asked);
    // A job registers nobody for discovery.
    await refused([A.claim], DISCOVERY, phase);
    assert.equal(writes(), before, 'a read wrote to the store');
    if (phase === 'first') await s.restart();
  }
  for (const sessionId of [undefined, null, '', 'dacs-seller-discovery/v2', J1.toLowerCase(), `${J1}\n`, NO_JOB]) {
    assert.equal(s.sources.purchases.findByJobId(sessionId), null, String(sessionId));
    await assert.rejects(s.entries(A, sessionId), missing, String(sessionId));
  }
  await assert.rejects(s.sources.participantImplementations.entriesFor(A.claim), missing);
  // No claim is nobody's evidence, with or without a saved purchase for the job.
  for (const claim of [undefined, null, '']) for (const sessionId of [NO_JOB, J1, DISCOVERY])
    await assert.rejects(s.sources.participantImplementations.entriesFor(claim, {sessionId}), missing, `${claim} ${sessionId}`);
  // Without the caller's scope no participant of a job is admitted.
  s.keepScope = false;
  await assert.rejects(s.admit([own, A.claim], J1), missing);
  s.keepScope = true;

  const lookup = more => createAuthorityJobLookup({db: s.world.store.db, accountId: s.world.accountId, ownClaim: own, ...more}).findByJobId(J2);
  assert.ok(lookup({}));
  assert.deepEqual([lookup({accountId: `local:${party('other').address}`}), lookup({ownClaim: party('other').claim})], [null, null]);
  const damaged = {
    'another kind': row => { row.kind = 'other'; },
    'another job': ({terms}) => { terms.protocol.jobId = J1; },
    'another buyer': ({terms}) => { terms.buyer.wallet = party('other').address; },
    'no buyer': ({terms}) => { delete terms.buyer; },
    'another seller in the terms': ({terms}) => { terms.seller.claim = A.claim; },
    'another seller in the Listing': ({state}) => { state.protocol.listing.seller.identity.presentedBy = A.claim; },
    'no seller in the Listing': ({state}) => { delete state.protocol.listing.seller; },
    'a malformed seller': ({terms, state}) => { terms.seller.claim = state.protocol.listing.seller.identity.presentedBy = B.claim.toUpperCase(); },
    'no Listing ID': ({terms}) => { delete terms.listing.listingId; },
    'no version': ({terms}) => { terms.listing.version = 0; },
    'a malformed hash': ({terms}) => { terms.listing.contentHash = 'x'.repeat(64); },
    'no anchor': ({terms}) => { delete terms.listing.anchor; },
    'an anchor of another kind': ({terms}) => { terms.listing.anchor.kind = 'other'; },
    'an anchor without a place': ({terms}) => { delete terms.listing.anchor.locator; },
  };
  for (const [name, change] of Object.entries(damaged)) {
    const restore = s.damage(id, change);
    assert.equal(s.sources.purchases.findByJobId(J2), null, name);
    await assert.rejects(s.entries(B, J2), missing, name);
    await refused([own, B.claim], J2, name);
    restore();
  }
  await s.admit([own, B.claim], J2);
});

test('two jobs for one Listing each read the same seller entry without a job id', async t => {
  const s = await createStage(t), pin = s.market.publish(A, 'one');
  const first = await s.buy('first', A, 'one'), second = await s.buy('second', A, 'one');
  assert.notEqual(first.jobId, second.jobId);
  for (const restart of [false, true]) {
    if (restart) await s.restart();
    for (const {jobId} of [first, second]) {
      assert.deepEqual(await s.opens(async () => {
        const entries = await s.entries(A, jobId);
        assert.deepEqual(shown(entries), [current(A)]);
        assert.equal(Object.hasOwn(entries[0], 'jobId'), false);
      }), opening(pin));
      assert.equal(s.opened.at(-1).calls.at(-1)[1].sessionId, jobId);
    }
  }
});

test('a prepared purchase with no saved job cannot read the seller entry using the job in its terms', async t => {
  const s = await createStage(t), pin = s.market.publish(A, 'one');
  const first = await s.buy('first', A, 'one');
  s.world.store.db.prepare('UPDATE operations SET job_id = NULL WHERE id = ?').run(first.id);
  const second = await s.buy('second', A, 'one');
  for (const restart of [false, true]) {
    if (restart) await s.restart();
    assert.equal(s.sources.purchases.findByJobId(first.jobId), null);
    assert.deepEqual(await s.opens(() => assert.rejects(s.entries(A, first.jobId), missing)), []);
    assert.deepEqual(await s.opens(() => s.admit([s.own, A.claim], second.jobId)), opening(pin));
  }
});

test("each read needs its own signed enrollment answer, and one seller's bad answer never reaches another", async t => {
  const s = await createStage(t), pins = [[A, s.market.publish(A, 'one')], [B, s.market.publish(B, 'two')]];
  for (const [, pin] of pins) s.sources.registerVerifiedListing(pin);
  const discover = ({claim}) => s.admit([claim], DISCOVERY), signed = more => request => signEnrollmentAnswer({request, block: BLOCK, ...more});
  const entry = (request, more) => ({...signEnrollmentAnswer({request, block: BLOCK}).response.entries[0], ...more});
  const list = entries => request => signed({entries: entries(request)})(request);
  const cases = {
    'nobody enrolled': {answer: list(() => []), entries: []},
    'enrolled twice': {answer: list(r => [entry(r), entry(r, {evidence: 'operator row 2'})]), entries: [current(A), {...current(A), evidence: 'operator row 2'}]},
    'revoked': {answer: list(r => [entry(r, {revoked: true})]), entries: [{...current(A), revoked: true}]},
    'another key': {answer: signed({wrongKey: true}), code: 'enrollment_unverified'},
    'an answer for another request': {answer: r => signed()({...r, nonce: 'e'.repeat(64)}), code: 'enrollment_unverified'},
    'another block': {node: {blockHash: 'f'.repeat(64)}, code: 'enrollment_unverified'},
    'another chain after the answer': {answer: r => { s.node.otherChain = true; return signed()(r); }, code: 'enrollment_connection_changed'},
    'no such method': {answer: () => ({result: 400, response: 'error', require_reply: false, extra: ''}), code: 'enrollment_unavailable'},
  };
  for (const [name, {answer, node, entries, code}] of Object.entries(cases)) {
    const reset = () => { s.node.answers.clear(); Object.assign(s.node, {blockHash: BLOCK.blockHash, otherChain: false}); };
    const spoil = () => { if (answer) s.node.answers.set(A.claim, answer); Object.assign(s.node, node); };
    spoil();
    assert.deepEqual(await s.opens(async () => {
      if (entries) assert.deepEqual(shown(await s.entries(A, DISCOVERY)), entries, name);
      else await assert.rejects(s.entries(A, DISCOVERY), coded(code), name);
      reset();
      spoil();
      await assert.rejects(discover(A), entries ? mismatch : coded(code), name);
    }), [...opening(pins[0][1]), ...opening(pins[0][1])], name);
    s.node.otherChain = false;
    if (!node) assert.deepEqual(await s.opens(() => discover(B)), opening(pins[1][1]), name);
    reset();
    assert.deepEqual(await s.opens(() => discover(A)), opening(pins[0][1]), name);
  }
  assert.equal(new Set(s.node.proofs.map(({nonce}) => nonce)).size, s.node.proofs.length);
  for (const {sellerClaim, participantClaim, listingPin} of s.node.proofs) {
    const [, {listingId, version, contentHash: hash}] = pins.find(([{claim}]) => claim === sellerClaim);
    assert.deepEqual([participantClaim, listingPin], [sellerClaim, {listingId, version, contentHash: hash}]);
  }

  // A reply that comes after the read was given up, or after its reader was closed, admits nobody.
  const stops = {enrollment_unavailable: caller => caller.abort(), enrollment_connection_changed: () => s.opened.at(-1).reader.close()};
  for (const [code, stop] of Object.entries(stops)) {
    const held = holdReads(s.node, kind => kind === 'proof'), caller = new AbortController();
    await s.opens(async () => {
      const read = assert.rejects(s.entries(A, DISCOVERY, {signal: caller.signal}), coded(code));
      await held.reached;
      stop(caller);
      held.release();
      await read;
    });
  }
  await discover(A);
});

test('isAdmitted answers for exactly the Listing it is given and never admits an entry that the authority reader refuses', async t => {
  const s = await createStage(t), one = s.market.publish(A, 'one'), two = s.market.publish(A, 'two'), {profile} = s.binding, {clock} = s.world;
  const [entry] = signEnrollmentAnswer({request: {participantClaim: A.claim}, block: BLOCK}).response.entries, authority = createNodeAuthorityCapability({owner: s.owner, claim: () => s.own});
  /** The sources over a reader that gives these entries, asked in both ways. */
  async function bothChecks(entries) {
    const made = createStdioAuthoritySources({readOnlyVerifier: s.verifier, store: s.lookup, clock, enrollments: {openEnrollmentReader: async () => ({entriesFor: async () => entries, close() {}})}});
    made.registerVerifiedListing(one);
    const {listings, purchases, participantImplementations: {entriesFor}} = made;
    const readAuthority = scope => client.createAuthorityReader({authority, identityRecord: RECORD, claim: () => s.own, listings, purchases,
      participantImplementations: {entriesFor: claim => entriesFor(claim, {sessionId: scope.sessionId})}})(scope);
    const binding = await wire.bindTp1Profile({record: RECORD, local: s.owner.currentLocal(), readAuthority});
    const later = await wire.assertTp1Authority(binding, s.owner.currentLocal(), [A.claim], DISCOVERY).then(() => true, error => { assert.equal(error.code, mismatch.code); return false; });
    return [await made.isAdmitted(one, {profile}), later];
  }
  assert.deepEqual(await bothChecks([entry]), [true, true], 'the control: one current entry of this seller');
  for (const [name, entries] of Object.entries({
    'no entry': [], 'two entries': [entry, {...entry, evidence: 'operator row 2'}], 'a revoked entry beside a current one': [entry, {...entry, revoked: true}],
    'a revoked entry': [{...entry, revoked: true}], 'an entry that does not say whether it is revoked': [{...entry, revoked: undefined}], 'an entry of another seller': [{...entry, claim: B.claim}],
    'an entry without evidence': [{...entry, evidence: ''}], 'an entry on another chain': [{...entry, profile: {...entry.profile, chainIdentity: 'd'.repeat(64)}}],
    'an entry of another revision': [{...entry, profile: {...entry.profile, revision: 'another'}}], 'an entry with other modules': [{...entry, modules: {...entry.modules, CORE: '0.0'}}],
  })) assert.deepEqual(await bothChecks(entries), [false, false], name);
  // An entry for one job says nothing about a purchase that has no job yet.
  assert.equal((await bothChecks([{...entry, jobId: NO_JOB}]))[0], false);
  for (const none of [{}, '', null]) await assert.rejects(bothChecks(none), failed, 'an answer that is no list is no answer');

  // Without any registration, over the real reader: one question about the given Listing, and its reader is closed.
  for (const pin of [two, one]) assert.deepEqual(await s.opens(async () => assert.equal(await s.sources.isAdmitted(pin, {profile}), true)), opening(pin));
  s.sources.registerVerifiedListing(one);
  assert.deepEqual(await s.opens(async () => assert.equal(await s.sources.isAdmitted(two, {profile}), true)), opening(two), 'a registration of another Listing changes nothing');
  assert.deepEqual(s.node.proofs.map(({sellerClaim, participantClaim, listingPin}) => [sellerClaim, participantClaim, listingPin.listingId]), ['two', 'one', 'two'].map(listingId => [A.claim, A.claim, listingId]));
  s.node.answers.set(A.claim, request => signEnrollmentAnswer({request, block: BLOCK, entries: [{...entry, revoked: true}]}));
  assert.equal(await s.sources.isAdmitted(one, {profile}), false);
  s.node.answers.set(A.claim, request => signEnrollmentAnswer({request, block: BLOCK, wrongKey: true}));
  assert.deepEqual(await s.opens(() => assert.rejects(s.sources.isAdmitted(one, {profile}), coded('enrollment_unverified'))), opening(one));
  // The caller gives the read up while the node is silent.
  s.node.answers.clear();
  const held = holdReads(s.node, kind => kind === 'proof'), caller = new AbortController();
  assert.deepEqual(await s.opens(async () => {
    const read = assert.rejects(s.sources.isAdmitted(one, {profile, signal: caller.signal}), coded('enrollment_unavailable'));
    await held.reached;
    caller.abort();
    await read;
    held.release();
  }), opening(one));
});

test('a source that fails refuses the read by a short code, without the text of the failure', async t => {
  const s = await createStage(t), pin = s.market.publish(A, 'one'), {jobId, id} = await s.buy('one', A, 'one'), {clock} = s.world, {db} = s.world.store;
  const fail = () => { throw new Error(SECRET); }, good = {readOnlyVerifier: s.verifier, store: s.lookup, clock,
    enrollments: s.observed(openStdioEnrollmentSource({owner: s.owner, trustedNode, clock}))};
  const withReader = more => ({openEnrollmentReader: async () => ({entriesFor: async () => [], close() {}, ...more})});
  const cases = {
    'the Listing verifier': {readOnlyVerifier: {verify: async () => fail()}},
    'opening the enrollment reader': {enrollments: {openEnrollmentReader: async () => fail()}},
    'reading the enrollment': {enrollments: withReader({entriesFor: async () => fail()})},
    'closing the enrollment reader': {enrollments: withReader({close: fail})},
  };
  const quiet = expected => error => { assert.deepEqual({code: error.code, message: error.message}, expected); assert.doesNotMatch(inspect(error), new RegExp(SECRET)); return true; };
  for (const [name, change] of Object.entries(cases)) {
    const made = createStdioAuthoritySources({...good, ...change});
    made.registerVerifiedListing(pin);
    for (const sessionId of [DISCOVERY, jobId]) await assert.rejects(made.participantImplementations.entriesFor(A.claim, {sessionId}), quiet(failed), name);
    if (change.readOnlyVerifier) await assert.rejects(made.listings.isRegistered(A.claim), quiet(failed), name);
  }
  // The job lookup itself: a failed read keeps its code and nothing else, and a refusal of the store keeps no cause either.
  const refusedRead = Object.assign(new Error('purchase_record_refused', {cause: new Error(SECRET)}), {code: 'purchase_record_refused'});
  for (const [thrown, expected] of [[new Error(SECRET), failed], [refusedRead, coded('purchase_record_refused')]]) {
    const {purchases, participantImplementations} = createStdioAuthoritySources({...good, store: {findByJobId() { throw thrown; }}});
    assert.throws(() => purchases.findByJobId(jobId), quiet(expected));
    await assert.rejects(participantImplementations.entriesFor(A.claim, {sessionId: jobId}), quiet(expected));
  }
  // The verifier's own refusal is an answer: the Listing cannot be shown to be current.
  const unread = createStdioAuthoritySources({...good, readOnlyVerifier: {verify: async () => { throw new ReadOnlyListingError('listing_read_timeout'); }}});
  unread.registerVerifiedListing(pin);
  assert.equal(await unread.listings.isRegistered(A.claim), false);
  await assert.rejects(unread.participantImplementations.entriesFor(A.claim, {sessionId: jobId}), notCurrent);
  // A revoked Listing keeps its pin. Only the disposition tells it from the current one.
  for (const [disposition, isCurrent] of [['revoked', false], ['verified', true]]) {
    const {listings, participantImplementations, registerVerifiedListing} = createStdioAuthoritySources({...good, readOnlyVerifier: {verify: async () => ({...pin, disposition})}});
    registerVerifiedListing(pin);
    for (const sessionId of [jobId, DISCOVERY]) {
      const read = participantImplementations.entriesFor(A.claim, {sessionId});
      if (isCurrent) assert.deepEqual(shown(await read), [current(A)]); else await assert.rejects(read, notCurrent);
    }
    registerVerifiedListing(pin);
    assert.equal(await listings.isRegistered(A.claim), isCurrent);
  }

  const terms = db.prepare('SELECT terms FROM operations WHERE id = ?').get(id);
  db.prepare('UPDATE operations SET terms = ? WHERE id = ?').run(`{"${SECRET}`, id);
  assert.throws(() => s.sources.purchases.findByJobId(jobId), quiet(coded('purchase_record_refused')));
  await assert.rejects(s.entries(A, jobId), quiet(coded('purchase_record_refused')));
  await assert.rejects(s.admit([s.own, A.claim], jobId), quiet(coded('purchase_record_refused')));
  db.prepare('UPDATE operations SET terms = ? WHERE id = ?').run(terms.terms, id);
  await s.admit([s.own, A.claim], jobId);

  // Without the index that keeps a job unique no lookup is made, and one made before finds no row that is there twice.
  const lookup = {db, accountId: s.world.accountId, ownClaim: s.own}, storeMissing = {code: 'purchase_store_missing_reconciliation_required'};
  db.exec('DROP INDEX operations_job_id_unique');
  assert.throws(() => createAuthorityJobLookup(lookup), storeMissing);
  db.exec('CREATE INDEX operations_job_id_unique ON operations(job_id)');
  assert.throws(() => createAuthorityJobLookup(lookup), storeMissing);
  const copy = db.prepare('SELECT * FROM operations WHERE id = ?').get(id);
  Object.assign(copy, {id: 'pur_copy000000000000', idempotency_key: 'copy', handoff_token_hash: 'copy'});
  db.prepare(`INSERT INTO operations (${Object.keys(copy)}) VALUES (${Object.keys(copy).map(() => '?')})`).run(...Object.values(copy));
  assert.equal(s.sources.purchases.findByJobId(jobId), null);
  await assert.rejects(s.entries(A, jobId), missing);
  s.world.close();
  assert.throws(() => s.sources.purchases.findByJobId(jobId), storeMissing);
  assert.throws(() => createAuthorityJobLookup(lookup), {code: 'purchase_store_option_invalid', option: 'db'});
});

test('an incomplete source or registration is refused, and a registration that was replaced ends the reads that began before it', async t => {
  const s = await createStage(t), pin = s.market.publish(A, 'one'), {clock} = s.world, {db} = s.world.store, never = () => { throw new Error('this must not be called'); };
  const good = {readOnlyVerifier: {verify: never}, store: {findByJobId: never}, enrollments: {openEnrollmentReader: never}, clock: {now: never}};
  assert.throws(() => createStdioAuthoritySources(), coded('authority_source_invalid'));
  for (const name of Object.keys(good)) for (const value of [undefined, null, {}]) {
    assert.throws(() => createStdioAuthoritySources({...good, [name]: value}), {...coded('authority_source_invalid'), option: name});
  }
  const lookup = {db, accountId: s.world.accountId, ownClaim: s.own};
  for (const [name, value] of [['db', undefined], ['db', {prepare: never}], ['accountId', ''], ['ownClaim', s.world.wallet.address], ['ownClaim', s.own.toUpperCase()]]) {
    assert.throws(() => createAuthorityJobLookup({...lookup, [name]: value}), {code: 'purchase_store_option_invalid', option: name});
  }
  const source = {owner: s.owner, trustedNode, clock}, requests = s.node.proofs.length;
  for (const name of ['owner', 'clock']) assert.throws(() => openStdioEnrollmentSource({...source, [name]: {}}), {...coded('authority_source_invalid'), option: name});
  for (const value of [undefined, {}, {...trustedNode, publicKey: 'short'}, {...trustedNode, more: 1}]) {
    assert.throws(() => openStdioEnrollmentSource({...source, trustedNode: value}), {code: 'enrollment_invalid'});
  }
  assert.throws(() => openStdioEnrollmentSource({...source, trustedNode: {...trustedNode, chainIdentity: 'a'.repeat(64)}}), {code: 'enrollment_unverified'});
  assert.equal(s.node.proofs.length, requests);

  const {listings, registerVerifiedListing: register} = s.sources, {listingId, version, seller, contentHash: hash, anchor} = pin;
  const malformed = [undefined, null, {listingId, version, seller}, {...pin, contentHash: undefined}, {...pin, contentHash: hash.toUpperCase()}, {...pin, anchor: undefined},
    {...pin, anchor: {kind: anchor.kind}}, {...pin, anchor: {...anchor, locator: ''}}, {...pin, anchor: {...anchor, kind: 'other'}}, {...pin, anchor: {...anchor, more: 1}},
    {...pin, seller: seller.toUpperCase()}, {...pin, version: '1'}, {...pin, listingId: '..'}];
  for (const value of malformed) {
    assert.throws(() => register(value), coded('authority_registration_invalid'), inspect(value));
    assert.equal(await listings.isRegistered(A.claim), false);
  }
  for (const claim of [undefined, null, '', A.claim.toUpperCase()]) assert.equal(await listings.isRegistered(claim), false);
  // The registration is a copy, so the caller cannot change it afterwards.
  const given = structuredClone(pin);
  register(given);
  given.anchor.locator = given.contentHash = 'x';
  assert.equal(await listings.isRegistered(A.claim), true);

  // The same Listing registered again counts as another registration.
  const isProgram = (kind, locator) => locator === anchor.locator, reads = {
    'the check of a registration': [isProgram, () => listings.isRegistered(A.claim), 0],
    'the check before an enrollment read': [isProgram, () => s.entries(A, DISCOVERY), 0],
    'the enrollment read': [kind => kind === 'proof', () => s.entries(A, DISCOVERY), 1],
  };
  for (const [name, [match, read, opens]] of Object.entries(reads)) {
    const held = holdReads(s.node, match);
    assert.equal((await s.opens(async () => {
      const late = assert.rejects(read(), changed, name);
      await held.reached;
      register(pin);
      held.release();
      await late;
    })).length, opens, name);
    assert.equal(await listings.isRegistered(A.claim), true, name);
  }
  // A reader that opens late is still closed, and it is not asked.
  const begun = Promise.withResolvers(), gate = Promise.withResolvers(), seen = {asked: 0, closed: 0};
  const late = createStdioAuthoritySources({...good, readOnlyVerifier: s.verifier, enrollments: {async openEnrollmentReader() {
    begun.resolve();
    await gate.promise;
    return {async entriesFor() { seen.asked++; return []; }, async close() { seen.closed++; }};
  }}});
  late.registerVerifiedListing(pin);
  const read = assert.rejects(late.participantImplementations.entriesFor(A.claim, {sessionId: DISCOVERY}), changed);
  await begun.promise;
  late.registerVerifiedListing(pin);
  gate.resolve();
  await read;
  assert.deepEqual(seen, {asked: 0, closed: 1});
  // A registration that comes while the reader closes also ends the read.
  const closing = createStdioAuthoritySources({...good, readOnlyVerifier: s.verifier, enrollments: {openEnrollmentReader: async () => ({
    async entriesFor() { seen.asked++; return []; }, async close() { seen.closed++; closing.registerVerifiedListing(pin); }})}});
  closing.registerVerifiedListing(pin);
  await assert.rejects(closing.participantImplementations.entriesFor(A.claim, {sessionId: DISCOVERY}), changed);
  assert.deepEqual(seen, {asked: 1, closed: 2});
});

test('a saved job is checked against its own Listing, whatever else its seller registered or sold', async t => {
  const s = await createStage(t), {own} = s, one = s.market.publish(A, 'one'), {id, jobId: J1} = await s.buy('one', A, 'one');
  const job = (jobId = J1) => s.admit([own, A.claim], jobId), discover = () => s.admit([A.claim], DISCOVERY);
  s.sources.registerVerifiedListing(one);
  assert.deepEqual(await s.opens(discover), opening(one));
  // The registration ends with the process. The saved job does not.
  await s.restart();
  assert.deepEqual(await s.opens(() => assert.rejects(discover(), mismatch)), []);
  assert.deepEqual(await s.opens(job), opening(one));
  const two = s.market.publish(A, 'two');
  s.sources.registerVerifiedListing(two);
  assert.deepEqual(await s.opens(discover), opening(two));
  assert.deepEqual(await s.opens(job), opening(one));
  // A read that does not say its scope gets neither the registration nor the job before it.
  assert.deepEqual(await s.opens(() => assert.rejects(s.sources.participantImplementations.entriesFor(A.claim), missing)), []);

  const changes = {
    'other bytes': () => s.market.publish(A, 'one', {name: 'Another name'}),
    'another anchor': () => s.market.publish(A, 'one', {place: 'second'}),
    'revoked': () => s.market.revoke(A, 'one'),
    'not on the chain': () => s.market.programs.delete(one.anchor.locator),
  };
  for (const [name, change] of Object.entries(changes)) {
    change();
    assert.deepEqual(await s.opens(() => assert.rejects(job(), notCurrent, name)), [], name);
    assert.deepEqual(await s.opens(discover), opening(two), name);
    s.market.publish(A, 'one');
    assert.deepEqual(await s.opens(job), opening(one), name);
  }

  // Two jobs of one seller at the same time, each finishing first once. With `changed` the first job's Listing changes meanwhile.
  const {jobId: J2} = await s.buy('two', A, 'two');
  for (const slow of [{jobId: J1, pin: one, other: J2, otherPin: two}, {jobId: J2, pin: two, other: J1, otherPin: one}]) for (const change of [false, true]) {
    const held = holdReads(s.node, (kind, detail) => detail === slow.pin.anchor.locator);
    const opened = await s.opens(async () => {
      const read = change ? assert.rejects(job(slow.jobId), notCurrent) : job(slow.jobId);
      await held.reached;
      await job(slow.other);
      if (change) s.market.programs.delete(slow.pin.anchor.locator);
      held.release();
      await read;
    });
    assert.deepEqual(opened, [...opening(slow.otherPin), ...(change ? [] : opening(slow.pin))]);
    s.market.publish(A, slow.pin.listingId);
  }

  // The purchase itself changes while the node is asked for the enrollment.
  const rows = {
    'another hash': ({terms}) => { terms.listing.contentHash = two.contentHash; },
    'another anchor': ({terms}) => { terms.listing.anchor.locator = two.anchor.locator; },
    'a malformed purchase': ({terms}) => { delete terms.listing; },
  };
  for (const [name, change] of Object.entries(rows)) for (const at of ['program', 'proof']) {
    const held = holdReads(s.node, (kind, detail) => kind === at && (at === 'proof' || detail === one.anchor.locator));
    let restore;
    assert.equal((await s.opens(async () => {
      const read = assert.rejects(job(), changed, name);
      await held.reached;
      restore = s.damage(id, change);
      held.release();
      await read;
    })).length, at === 'proof' ? 1 : 0, `${name} ${at}`);
    restore();
  }
  await job();
});
