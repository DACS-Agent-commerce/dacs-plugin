// The purchase page's Start module over the app's real routes, a real wallet session and a scripted node: one click makes one
// Agreement CREATE, saves it with the purchase, and returns the stage's outcome. The journal is bound per purchase and only after
// the claim was saved.
import { createEffect } from './helpers/wallet-check.mjs';
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDirectDriver } from './helpers/create-journal-driver.mjs';
import { openServedPage, signedAnswers, start } from './helpers/served-start.mjs';

const { createDescriptorStore } = await import('../public/portal/agreement-create-descriptor.mjs');
const { DEVNET_AGREEMENT_KIND } = await import('@kynesyslabs/dacs-client');
const step = (path) => path.split('/').at(-1);
const createPosts = (d, id) => d.purchaseRequests.filter(({ path }) => path.startsWith(`/portal/api/purchase/${id}/`)).map(({ path, status }) => [step(path), status]);
const saved = (d, id) => createDescriptorStore({ indexedDB: d.indexedDB }).read(id);

test('one click claims, saves, signs and sends one Agreement CREATE, reports it, and a second click only reads the purchase', async (t) => {
  const d = await createDirectDriver(t), w = await openServedPage(t, d), p = await d.seedPurchase();
  assert.equal(start.covers({ provider: { isDacsEmbeddedWallet: true, isLocked: () => false }, terms: p.input.view.terms }), true);
  const result = await w.click(p);
  assert.deepEqual([result.kind, result.outcome, result.code, Object.isFrozen(result)], ['create', 'submitted', null, true]);
  assert.deepEqual([result.view.id, result.view.termsHash], [p.id, p.input.view.termsHash]);
  assert.deepEqual([d.signEvents.length, d.node.confirms.length, d.node.broadcasts.length, w.dialogs.length], [1, 1, 1, 1]);
  // The page alone saved the record: the issued one before the broadcast, the accepted one after it.
  const names = createPosts(d, p.id).map(([name]) => name);
  assert.deepEqual(names.filter((name) => name !== 'journal'), [
    'challenge', ...Array(6).fill('wallet-check'), 'claim', 'wallet-check', 'wallet-check', 'result', 'view',
  ]);
  const checks = d.purchaseRequests.filter(({ path }) => step(path) === 'wallet-check');
  assert.deepEqual(checks.map(({ body }) => JSON.parse(body).signature.step), [...Array(6).fill('createClaim'), 'agreementCreate', 'agreementCreate']);
  assert.ok(createPosts(d, p.id).every(([, status]) => status === 200), JSON.stringify(createPosts(d, p.id)));
  const record = await saved(d, p.id), [transaction] = d.node.broadcasts, puts = d.journalRequests.filter(({ op }) => op === 'put');
  assert.deepEqual(puts.map(({ body }) => JSON.parse(body).record.stage), ['broadcast-started', 'broadcast-accepted']);
  assert.ok(d.journalRequests.every(({ headers, path }) => headers['x-dacs-create-journal'] === record.journalCapability && path === `/portal/api/purchase/${p.id}/agreement-create/journal`));
  assert.equal(record.agreementHash, p.plan.agreementHash);
  const wrote = d.relayRequests.filter(({ body }) => body && ['bind', 'signature', 'broadcast'].includes(JSON.parse(body).phase));
  assert.deepEqual(wrote.map(({ body, headers }) => [JSON.parse(body).phase, headers['x-dacs-relay-access'] === record.relayCapabilities[0].capability]), [['bind', true], ['signature', true], ['broadcast', true]]);
  const report = d.purchaseRequests.find(({ path }) => path.endsWith('/agreement-create/result'));
  assert.deepEqual([JSON.parse(report.answer), JSON.parse(report.body)], [{ recorded: true, count: 1 }, { token: p.token, hash: transaction.hash, nonce: transaction.content.nonce, state: 'submitted' }]);
  assert.equal(report.headers['x-dacs-create-journal'], record.journalCapability);

  const before = d.purchaseRequests.length, again = await w.click(p);
  assert.deepEqual([again.outcome, again.code, again.view.id], ['readback_only', 'claim_already_made', p.id]);
  assert.deepEqual(d.purchaseRequests.slice(before).map(({ path }) => step(path)), ['view']);
  assert.deepEqual([d.signEvents.length, d.node.broadcasts.length], [1, 1]);
  assert.deepEqual(await saved(d, p.id), record);
});

test('a report without the purchase\'s journal capability is refused and records nothing', async (t) => {
  const d = await createDirectDriver(t), w = await openServedPage(t, d), p = await d.seedPurchase();
  await w.click(p);
  const { path, body } = d.purchaseRequests.find((r) => r.path.endsWith('/agreement-create/result'));
  const without = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  assert.deepEqual([without.status, (await without.json()).error], [404, 'not_found']);
  const repeated = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-dacs-create-journal': (await saved(d, p.id)).journalCapability }, body });
  assert.deepEqual(await repeated.json(), { recorded: true, count: 1 });
  assert.deepEqual([d.claimRequests.length, d.signEvents.length, d.node.broadcasts.length], [1, 1, 1]);
});

test('the session has no journal at unlock, binds each purchase\'s own one after its claim was saved, and two purchases share no path or capability', async (t) => {
  const d = await createDirectDriver(t), events = [], refuse = { relay: null };
  const w = await openServedPage(t, d, { onSession: (session) => ({ ...session,
    bindCreateJournal(journal, id) {
      const binding = session.bindCreateJournal(journal, id);
      events.push(['bind', id]);
      assert.throws(() => session.bindCreateJournal(journal, id), { code: 'journal_bound' });
      return { lane: binding.lane, unbind() { events.push(['unbind', id]); binding.unbind(); } };
    },
    setRelayAccess(capability) { const code = refuse.relay; refuse.relay = null; if (code) throw Object.assign(new Error('refused'), { code }); session.setRelayAccess(capability); },
    async request(args, options) { if (args.method === 'sendTransaction') events.push(['request', args.effect.operationId]); return session.request(args, options); } }) });
  const a = await d.seedPurchase(), kind = { kind: DEVNET_AGREEMENT_KIND, jobId: a.input.view.terms.protocol.jobId };
  const unbound = await w.session.request({ method: 'sendTransaction', params: [kind], effect: createEffect(a.id, d.ports.delivery) }, { feeCeilingOs: a.feeCeilingOs });
  assert.deepEqual([unbound.success, unbound.error.code], [false, 'not_configured']);
  events.length = 0;

  // A binds, and then its relay access is refused: it is unbound once before the one read, and nothing is armed, signed or sent.
  refuse.relay = 'invalid_params';
  const first = await w.click(a), kept = await saved(d, a.id);
  assert.deepEqual([first.outcome, first.code, first.view.id], ['readback_only', 'invalid_params', a.id]);
  assert.deepEqual(events, [['bind', a.id], ['unbind', a.id]]);
  assert.deepEqual([d.journalRequests.length, d.signEvents.length, d.node.broadcasts.length], [0, 0, 0]);
  assert.equal(createPosts(d, a.id).filter(([name]) => name === 'view').length, 1);

  // The same unlocked session then serves B with B's own path and capability.
  events.length = 0;
  const b = await d.seedPurchase({ jobId: a.input.view.terms.protocol.jobId.replace(/.$/, (last) => (last === '0' ? '1' : '0')) });
  const second = await w.click(b), other = await saved(d, b.id);
  assert.equal(second.outcome, 'submitted', JSON.stringify([second, d.relayRequests.at(-1)?.errorBody, d.journalRequests.at(-1)?.status]));
  assert.deepEqual(events, [['bind', b.id], ['request', b.id], ['unbind', b.id]]);
  assert.ok(d.journalRequests.length > 0 && d.journalRequests.every(({ path, headers }) => path.includes(`/${b.id}/`) && headers['x-dacs-create-journal'] === other.journalCapability));
  assert.notEqual(other.journalCapability, kept.journalCapability);
  assert.notEqual(other.relayCapabilities[0].capability, kept.relayCapabilities[0].capability);
  assert.deepEqual(await saved(d, a.id), kept);
  assert.deepEqual([d.claimRequests.length, d.signEvents.length, d.node.broadcasts.length], [2, 1, 1]);
});

test('a journal whose lane cannot be set is unbound, and the next purchase binds', async (t) => {
  const d = await createDirectDriver(t), events = [];
  let broken = true;
  const w = await openServedPage(t, d, { onSession: (session) => ({ ...session, bindCreateJournal(journal, id) {
    const binding = session.bindCreateJournal(journal, id);
    events.push('bind');
    return { lane: broken ? '' : binding.lane, unbind() { events.push('unbind'); binding.unbind(); } };
  } }) });
  const a = await d.seedPurchase(), first = await w.click(a);
  assert.deepEqual([first.outcome, first.code], ['readback_only', 'journal_lane']);
  assert.deepEqual(events, ['bind', 'unbind']);
  assert.deepEqual([d.signEvents.length, d.journalRequests.length], [0, 0]);
  broken = false;
  const b = await d.seedPurchase({ jobId: a.input.view.terms.protocol.jobId.replace(/.$/, (last) => (last === '0' ? '1' : '0')) });
  assert.equal((await w.click(b)).outcome, 'submitted');
  assert.deepEqual(events, ['bind', 'unbind', 'bind', 'unbind']);
  assert.deepEqual([d.claimRequests.length, d.signEvents.length, d.node.broadcasts.length], [2, 1, 1]);
});

test('a Start that ends right before the signed record is saved saves nothing and sends nothing', async (t) => {
  const d = await createDirectDriver(t);
  const w = await openServedPage(t, d, { onSession: (session) => ({ ...session,
    bindCreateJournal: (journal, id) => session.bindCreateJournal({ ...journal, put(...args) { w.drop(); return journal.put(...args); } }, id) }) });
  const p = await d.seedPurchase(), result = await w.click(p);
  assert.deepEqual([result.kind, result.outcome], ['create', 'unknown']);
  assert.equal(d.signEvents.length, 1);
  assert.deepEqual([d.journalRequests.filter(({ op }) => op === 'put').length, d.node.broadcasts.length], [0, 0]);
  const [report] = d.purchaseRequests.filter(({ path }) => path.endsWith('/result'));
  assert.equal(JSON.parse(report.body).state, 'unknown');
  assert.equal(d.claimRequests.length, 1);
});

test('a lost claim answer leaves the delivery claimed, and neither that click nor the next one claims, signs or sends again', async (t) => {
  const d = await createDirectDriver(t), w = await openServedPage(t, d), p = await d.seedPurchase(), pageFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const response = await pageFetch(input, init);
    if (String(input).endsWith('/agreement-create/claim')) throw new TypeError('the answer is lost');
    return response;
  };
  const lost = await w.click(p);
  assert.deepEqual([lost.outcome, lost.code, lost.view.id], ['readback_only', 'claim_answer_missing', p.id]);
  globalThis.fetch = pageFetch;
  assert.equal(await saved(d, p.id), null);
  const delivery = d.ports.delivery.forOperation(p.id);
  assert.equal(delivery.state, 'claimed');
  await assert.rejects(w.click(p), (error) => error.outcomeUnknown === true && error.field === 'claim');
  assert.deepEqual([d.claimRequests.length, d.signEvents.length, d.node.broadcasts.length, d.journalRequests.length], [1, 0, 0, 0]);
  assert.deepEqual(d.ports.delivery.forOperation(p.id), delivery);
});

test('two tabs that start the same purchase at once receive the request once, and make one signature and one send', async (t) => {
  // The tabs share the wallet and each receives its own challenge under the same Start.
  const { BroadcastChannel } = globalThis;
  delete globalThis.BroadcastChannel;
  const module = await import('../public/portal-intent/start.mjs?tab=2').finally(() => { globalThis.BroadcastChannel = BroadcastChannel; });
  const d = await createDirectDriver(t), p = await d.seedPurchase();
  const first = await openServedPage(t, d), second = await openServedPage(t, d, { module });
  // Let the server issue both challenges before either tab asks about its signature.
  const pageFetch = globalThis.fetch, both = Promise.withResolvers();
  let received = 0;
  globalThis.fetch = async (input, init) => {
    const response = await pageFetch(input, init);
    if (String(input instanceof Request ? input.url : input).endsWith('/agreement-create/challenge')) {
      if (++received === 2) both.resolve();
      await both.promise;
    }
    return response;
  };
  const click = tab => tab.click(p).finally(both.resolve);
  const settled = await Promise.allSettled([click(first), click(second)]), told = JSON.stringify(settled);
  globalThis.fetch = pageFetch;
  const challenges = d.h.app.db.prepare("SELECT id FROM challenges WHERE json_extract(binding, '$.operation') = ? ORDER BY rowid").all(p.id);
  assert.equal(received, 2);
  const checks = d.purchaseRequests.filter(({ path }) => step(path) === 'wallet-check');
  const refused = checks.filter(({ status }) => status !== 200);
  assert.deepEqual(refused.map(({ status, body, answer }) => [status, JSON.parse(body).signature.step, JSON.parse(answer).error]), [[409, 'createClaim', 'invalid_state']]);
  const claims = d.purchaseRequests.filter(({ path }) => path.endsWith('/agreement-create/claim'));
  assert.deepEqual(claims.map(({ answer }) => Object.keys(JSON.parse(answer)).sort().join()), ['delivery,journalCapability,relayAccess,request'], told);
  const current = JSON.parse(claims[0].body).challengeId;
  assert.deepEqual([JSON.parse(refused[0].body).signature.challengeId, current], challenges.map(({ id }) => id));
  assert.deepEqual(checks.filter(({ status }) => status === 200).map(({ body }) => JSON.parse(body).signature.challengeId), [...Array(6).fill(current), undefined, undefined]);
  assert.deepEqual([settled.filter(({ value }) => value?.outcome === 'submitted').length, d.signEvents.length, d.node.broadcasts.length], [1, 1, 1], told);
  const { value, reason } = settled.find((r) => r.value?.outcome !== 'submitted');
  assert.deepEqual([value, reason?.code, reason?.notAsked, reason?.viewRead, reason?.view?.id], [undefined, 'invalid_state', true, true, p.id], told);
  assert.equal(reason.message, 'The saved step, purchase or wallet link changed or expired. Your wallet was not asked to sign. Check the saved purchase. The signature claim stays held. Do not repeat this request. Check the saved purchase before a new Start.');
  const later = await first.click(p);
  assert.deepEqual([later.outcome, later.code], ['readback_only', 'claim_already_made']);
  assert.deepEqual([d.purchaseRequests.filter(({ path }) => path.endsWith('/agreement-create/claim')).length, d.signEvents.length, d.node.broadcasts.length], [1, 1, 1]);
});

test('a claimed purchase without a saved claim opens the information dialog only, and returns the recovery answer', async (t) => {
  const d = await createDirectDriver(t), w = await openServedPage(t, d), p = await d.seedPurchase(), answers = signedAnswers(p, { id: 'del_1', state: 'claimed' });
  answers.start.start = { ...answers.start.start, delegation: null, resume: { kind: 'create-recovery', delivery: { id: 'del_1', state: 'claimed' } } };
  const before = d.purchaseRequests.length, relayed = d.relayRequests.length, result = await w.click(p, { answers });
  assert.deepEqual(result, { kind: 'recovery', answer: 'readback_only', code: 'descriptor_missing', scope: null, recheck: false });
  assert.ok(Object.isFrozen(result));
  assert.deepEqual(w.dialogs.map(({ method, informationOnly }) => [method, informationOnly]), [['showRecoveryReadback', true]]);
  assert.deepEqual([d.purchaseRequests.length - before, d.signEvents.length, d.relayRequests.length - relayed], [0, 0, 0]);
});
