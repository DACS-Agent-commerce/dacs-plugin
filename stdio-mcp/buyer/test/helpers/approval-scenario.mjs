// What the children of the approval tests do. `job.role` picks one. The checks run here, next to the real page and terminal, and each
// scenario answers plain data.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { CREATE_STORAGE_RESERVE_OS, networkIdentityLabel, PAID_WRITE_FEE_CEILING_OS } from '@kynesyslabs/dacs-client';
import { createPurchaseTools, showDecisionPage } from '../../src/buyer-adapter.mjs';
import { paidWriteLines } from '../../src/page.mjs';
import { DEM, MINUTE, newest, openBuyer, person, settle, statusOf, textOf } from './buyer-world.mjs';

const more = { newPurchase: true }, card = Object.freeze({ headline: 'START the second step', digest: 'd'.repeat(64), rows: [['Second card', 'yes']] });
const only = (counts, names) => Object.fromEntries(names.map(name => [name, counts[name]]));
/** Readers that change the saved purchase once, right after it was prepared. */
export function afterPrepare({ readers }, change) {
  let isDone = false;
  return { ...readers, operation(id) { if (!isDone) { isDone = true; change(id); } return readers.operation(id); } };
}
/** Run one call on the bound page function itself, as a later step does. */
const boundTo = ({ inputs: { page, terminal, guards, clock } }) => showDecisionPage.bind({ page, terminal, guards, clock });

const roles = {
  async order(world) {
    const states = [], b = openBuyer(world, { answer: async link => { states.push({ status: await statusOf(link), effects: b.effects() }); return person.approve(link); },
      wrapHandle: handle => ({ ...handle, decision: handle.decision.then(value => { states.push({ value }); return value; }) }) });
    const { code } = await settle(b.buyer.buy(b.request)), [{ reply }] = await Promise.all(b.visits);
    assert.equal(reply, 200);
    assert.equal(b.links.length, 1);
    assert.match(b.links[0], /^http:\/\/127\.0\.0\.1:\d+\/a\/[A-Za-z0-9_-]{43}$/);
    return { code, events: b.events, states, effects: b.effects(), after: await statusOf(b.links[0]) };
  },
  /** The bound function gives the page's own yes as the word 'approved', and never a boolean. */
  async words(world) {
    const b = openBuyer(world), show = boundTo(b), { clock } = b.inputs;
    return { approved: await show({ card, expiresAt: clock.now() + MINUTE }), args: { isInteger: Number.isSafeInteger(b.cards[0].expiresAt), isSameCard: b.cards[0].card === card } };
  },
  async terminalFaults(world) {
    const rows = [];
    for (const terminalFault of ['open', 'throw', 'short']) {
      const b = openBuyer(world, { terminalFault }), before = b.operations(), { code } = await settle(b.buyer.buy({ ...b.request, ...more })), saved = b.operations() > before ? newest(world) : null;
      const again = openBuyer(world);
      rows.push({ terminalFault, code, events: b.events, links: await Promise.all(b.links.map(statusOf)), effects: b.effects(), ended: b.touched().ended, status: saved?.status ?? null,
        view: saved && (await again.buyer.status(saved.id)).outcome.code });
    }
    return rows;
  },
  /** The same purchase after its page could not be shown. After a failed write the repeat finds it in progress; without a terminal nothing was saved, so the repeat asks. */
  async terminalRepeat(world) {
    const { terminalFault } = world.job, b = openBuyer(world, { terminalFault }), { code } = await settle(b.buyer.buy(b.request)), saved = b.operations();
    const again = openBuyer(world), repeat = await settle(again.buyer.buy(b.request));
    return { code, saved, repeat: repeat.code ?? repeat.value.outcome.code, isSame: repeat.value?.purchaseId === newest(world).id, cards: again.cards.length, operations: b.operations() };
  },
  async deadline(world) {
    const b = openBuyer(world), first = await settle(b.buyer.buy(b.request)), { expiresAt } = newest(world);
    assert.equal(first.code, 'start_reached');
    assert.equal(b.cards[0].expiresAt, Date.parse(expiresAt));
    assert.ok(Number.isSafeInteger(b.cards[0].expiresAt));
    const rows = [];
    // The saved end of the time to answer is changed in the store right after the preparation.
    for (const [name, saved] of [['elapsed', new Date(world.fixture.clock.now()).toISOString()], ['past', new Date(world.fixture.clock.now() - 1).toISOString()], ['word', 'soon'], ['empty', ''], ['beyond', '+275760-09-13T00:00:00.001Z']]) {
      const readers = afterPrepare(world, id => world.db.prepare('UPDATE operations SET expires_at = ? WHERE id = ?').run(saved, id)), c = openBuyer(world, { ports: { readers } }), before = c.touched();
      const { code, value } = await settle(c.buyer.buy({ ...b.request, ...more })), { id, status } = newest(world), view = await c.buyer.status(id);
      rows.push({ name, code: code ?? value?.outcome.code ?? null, events: c.events, effects: c.effects(), prompts: c.touched().prompts - before.prompts, status, isReadable: view.purchaseId === id });
    }
    return rows;
  },
  async outcomes(world) {
    const { clock } = world.fixture, rows = {};
    const run = async (name, options) => {
      const b = openBuyer(world, options), before = b.touched().ended, { code, value } = await settle(b.buyer.buy({ ...b.request, ...more }));
      await Promise.allSettled(b.visits);
      assert.equal(b.effects(), 0, name);
      assert.equal(b.events.filter(event => event === 'cancel').length, b.events.includes('prepared') ? 1 : 0, name);
      assert.equal(b.events.filter(event => event === 'close').length, 1, name);
      for (const link of b.links) assert.notEqual(await statusOf(link), 200, name);
      rows[name] = { code: code ?? value?.outcome.code ?? null, retry: value?.outcome.retry ?? null, ended: b.touched().ended - before, status: newest(world).status };
    };
    const wrapDecision = decision => ({ wrapHandle: handle => ({ ...handle, decision: decision(handle) }), answer: person.leave });
    await run('approved', {});
    await run('declined', { answer: person.deny });
    await run('page expired', { answer: async link => { const seen = await person.leave(link); clock.advance(5 * MINUTE + 1); return seen; } });
    await run('all time over', { answer: async link => { const seen = await person.leave(link); clock.advance(31 * MINUTE); return seen; } });
    const stop = { reason: null };
    await run('stopped', { stop, answer: async link => { const seen = await person.leave(link); stop.reason = 'kill'; return seen; } });
    await run('cancelled', { wrapHandle: handle => ({ ...handle, activate() { handle.activate(); queueMicrotask(handle.cancel); }, cancel() {} }), answer: person.leave });
    await run('rejected', wrapDecision(() => Promise.reject(Error('something else'))));
    for (const [name, value] of [['word', 'approved'], ['one', 1], ['null', null], ['object', { approved: true }]]) await run(name, wrapDecision(() => Promise.resolve(value)));
    await run('invalid deadline', { beforePage() { throw Error('approval_expiry_invalid'); } });
    await run('failed page', { beforePage() { throw Error('no port'); } });
    await run('failed activation', { wrapHandle: handle => ({ ...handle, activate() { throw Error('cannot'); } }) });
    // The page can run out of time by its own clock while the purchase has not. That ends the purchase, like a page that nobody answered.
    await run('late page', { pageNow: () => clock.now() + 40 * MINUTE });
    return rows;
  },
  async second(world) {
    const runs = [];
    for (const [answer, expected] of [[person.approve, 'approved'], [person.deny, 'declined'], [person.leave, 'expired']]) {
      let allow;
      const { clock } = world.fixture, isAllowed = new Promise(resolve => { allow = resolve; }), later = async link => { await isAllowed; return answer(link); };
      const answers = [person.approve, later], b = openBuyer(world, { answer: (link, n) => answers[n - 1](link) });
      assert.equal((await settle(b.buyer.buy({ ...b.request, ...more }))).code, 'start_reached');
      const first = b.events.splice(0), { operations, prompts, ended } = b.touched(), expiresAt = clock.now() + MINUTE;
      let isSettled = false;
      const asked = boundTo(b)({ card, expiresAt }).finally(() => { isSettled = true; });
      while (b.visits.length < 2 && !isSettled) await new Promise(resolve => { setTimeout(resolve, 5); });
      // The person answers only once `allow` is called. Until then the page is open and nothing may have settled the question.
      assert.equal(await statusOf(b.links[1]), 200, 'the second page closed before the person answered');
      const isPending = !isSettled;
      allow();
      const page = await b.visits[1];
      if (expected === 'expired') clock.advance(MINUTE);
      assert.equal(await asked, expected);
      assert.equal(new Set(b.links).size, 2);
      assert.equal(b.cards[1].card, card);
      assert.equal(b.cards[1].expiresAt, expiresAt);
      assert.equal(b.cards[1].stopped(), false);
      assert.match(textOf(page.html), /START the second step/);
      assert.deepEqual(only(b.touched(), ['operations', 'prompts', 'ended']), { operations, prompts, ended }, 'the second card changed the purchase');
      assert.equal(b.effects(), 0);
      runs.push({ expected, first, second: b.events, isPending, links: await Promise.all(b.links.map(statusOf)) });
    }
    return runs;
  },
  async secondFaults(world) {
    const rows = {}, { clock } = world.fixture, b = openBuyer(world);
    assert.equal((await settle(b.buyer.buy(b.request))).code, 'start_reached');
    const { ended } = b.touched();
    const leave = { answer: person.leave }, decision = make => ({ ...leave, wrapHandle: handle => ({ ...handle, decision: make() }) });
    for (const [name, options, at = MINUTE] of [
      ['open', { terminalFault: 'open' }], ['throw', { terminalFault: 'throw' }], ['short', { terminalFault: 'short' }],
      ['prepare', { beforePage() { throw Error('no port'); } }], ['prepare expired', { pageNow: () => clock.now() + 2 * MINUTE }], ['prepare invalid', { beforePage() { throw Error('approval_expiry_invalid'); } }],
      ['activate', { wrapHandle: handle => ({ ...handle, activate() { throw Error('cannot'); } }) }], ['rejected', decision(() => Promise.reject(Error('x')))], ['value', decision(() => Promise.resolve('approved'))],
      ['cancel fails', { wrapHandle: handle => ({ ...handle, cancel() { handle.cancel(); throw Error('cancel failed'); } }) }], ['close fails', { terminalFault: 'close' }],
      ['earlier error kept', { beforePage() { throw Error('approval_expiry_invalid'); }, terminalFault: 'close' }],
    ]) {
      const c = openBuyer(world, options), { code, value } = await settle(boundTo(c)({ card, expiresAt: clock.now() + at }));
      await Promise.allSettled(c.visits);
      for (const link of c.links) assert.notEqual(await statusOf(link), 200, name);
      rows[name] = { code: code ?? value ?? null, events: c.events };
    }
    assert.equal(b.touched().ended, ended, 'a page failure ended a purchase');
    // On the first page of a purchase, a page without time left ends that purchase, before its link is made and before it works.
    const viaBuy = [];
    for (const options of [{ pageNow: () => clock.now() + 40 * MINUTE }, { wrapHandle: handle => ({ ...handle, activate() { throw Error('Approval expired; run prepare again'); } }) }]) {
      const c = openBuyer(world, options), { value } = await settle(c.buyer.buy({ ...c.request, ...more })), { id, status } = newest(world);
      viaBuy.push({ code: value?.outcome.code ?? null, isNumbered: value?.purchaseId === id, ended: c.touched().ended - ended, status, effects: c.effects() });
    }
    return { rows, viaBuy };
  },
  async guarded(world) {
    const b = openBuyer(world), show = boundTo(b), { clock } = world.fixture, now = clock.now(), later = now + MINUTE, codes = {};
    const refusedAs = async (name, request) => { codes[name] = (await settle(show(request))).code; };
    await refusedAs('none', undefined);
    await refusedAs('null', null);
    for (const [name, expiresAt] of [['omitted'], ['null deadline', null], ['text', new Date(later).toISOString()], ['negative', -1], ['fraction', later + 0.5], ['nan', NaN], ['infinite', Infinity], ['unsafe', 2 ** 53], ['zero', 0], ['now', now], ['past', now - 1]]) await refusedAs(name, { card, expiresAt });
    for (const [name, broken] of [['no card'], ['headline', { ...card, headline: 7 }], ['digest', { ...card, digest: undefined }], ['rows', { ...card, rows: [['one']] }], ['row value', { ...card, rows: [['one', 2]] }],
      ['no rows', { ...card, rows: undefined }], ['untrusted', { ...card, untrusted: [['a', 'b', 'c']] }], ['untrusted null', { ...card, untrusted: null }]]) await refusedAs(name, { card: broken, expiresAt: later });
    assert.deepEqual([b.events, b.effects(), b.links], [[], 0, []]);
    assert.equal(await show({ card, expiresAt: later }), 'approved');
    return codes;
  },
  async wholeText(world) {
    const b = openBuyer(world), { code } = await settle(b.buyer.buy(b.request)), operation = newest(world), { terms, state } = operation, [{ html }] = await Promise.all(b.visits), text = textOf(html);
    const { message } = await world.service.agreementBeginRequest({ operationId: operation.id, token: world.readers.token(operation.id), address: terms.buyer.wallet });
    assert.equal(message, state.protocol.sessionBegin.buyerProofMessage);
    const lines = message.split('\n').filter(line => line.trim() !== ''), hash = createHash('sha256').update(message).digest('hex');
    for (const line of lines) assert.ok(text.includes(line), `the page leaves out: ${line}`);
    const rows = b.cards[0].card.rows, value = label => rows.find(([name]) => name === label)?.[1];
    assert.ok(text.includes(hash));
    assert.equal(b.cards[0].card.digest, hash);
    // The rows of the text, put together again, are the text itself. Its hash is the last row.
    assert.equal(rows.filter(([name]) => name.startsWith('Text your wallet will sign')).slice(0, -1).map(([, line]) => line).join('\n'), message);
    assert.deepEqual(rows.at(-1), ['Text your wallet will sign, SHA-256 of the whole text', hash]);
    assert.deepEqual([value('Seller'), value('Listing'), value('Price'), value('Payee'), value('Network'), value('Purchase expires')],
      [terms.seller.claim, `${b.request.listingId} v${b.request.version}`, `${terms.price.amount} DEM`, terms.seller.payee, networkIdentityLabel(terms.domain), operation.expiresAt]);
    const answerBefore = text.match(/Answer before ([0-9T:.Z-]+)\. This page closes then\./);
    assert.ok(answerBefore, 'Start page does not show its own deadline');
    assert.ok(Date.parse(answerBefore[1]) <= Date.parse(operation.expiresAt));
    assert.ok(Date.parse(answerBefore[1]) <= world.fixture.clock.now() + 300_000);
    for (const line of paidWriteLines(PAID_WRITE_FEE_CEILING_OS)) assert.ok(text.includes(line), line);
    for (const [name, shown] of rows) assert.ok(text.includes(name) && text.includes(shown), name);
    return { code, last: world.readers.history(operation.id).at(-1).type, isSigned: state.protocol.sessionBegin.body !== undefined, length: message.length, effects: b.effects() };
  },
  /** A text to sign that the page cannot show as it is, and one that the client does not give. */
  async unshowable(world) {
    const first = openBuyer(world);
    assert.equal((await settle(first.buyer.buy(first.request))).code, 'start_reached');
    const { sessionBegin } = newest(world).state.protocol, { chainState } = world.fixture, read = 'SELECT state FROM operations WHERE id = ?';
    const save = id => { const state = JSON.parse(world.db.prepare(read).get(id).state); state.protocol.sessionBegin = { ...sessionBegin, buyerProofMessage: sessionBegin.buyerProofMessage + '\u202e' }; world.db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(state), id); };
    const run = async readers => { const b = openBuyer(world, { ports: { readers } }), { code, message } = await settle(b.buyer.buy({ ...b.request, ...more })); return { code, message, events: b.events, status: newest(world).status }; };
    return { marked: await run(afterPrepare(world, save)), refused: await run(afterPrepare(world, () => { chainState.isAccessClosed = true; })) };
  },
  async hostile(world) {
    const b = openBuyer(world), { code } = await settle(b.buyer.buy(b.request)), { terms, state: { protocol: { listing } } } = newest(world), [{ html }] = await Promise.all(b.visits), { rows, untrusted, headline } = b.cards[0].card;
    const [facts, seller] = html.split('Text from the seller'), whole = part => untrusted.filter(([label]) => label.startsWith(part)).map(([, text]) => text).join('');
    assert.ok(seller, 'the seller text has no block of its own');
    const texts = [['Title', listing.offering.title], ['Description', listing.offering.description], ['Seller name', listing.seller.displayName]];
    for (const [label, text] of texts) {
      // The text comes back whole. A character that changes the reading order is shown by its number.
      assert.equal(whole(label).replaceAll('[U+202E]', '\u202e'), text, label);
      assert.ok(!textOf(facts).includes(text.slice(0, 12)) && !headline.includes(text.slice(0, 12)), label);
    }
    assert.ok(!html.includes('\u202e'));
    assert.doesNotMatch(html, /<(script|img|a |button class="ok" x)/i);
    assert.equal(html.match(/<form /g).length, 2);
    const value = label => rows.find(([name]) => name === label)[1];
    assert.deepEqual([value('Payee'), value('Price')], [terms.seller.payee, '2.5 DEM']);
    return { code, blocks: untrusted.length, texts: untrusted.map(([, text]) => text.slice(0, 20)) };
  },
  async changedText(world) {
    const change = async link => {
      const { id } = newest(world), row = world.db.prepare('SELECT state FROM operations WHERE id = ?').get(id), state = JSON.parse(row.state), text = state.protocol.sessionBegin.buyerProofMessage;
      state.protocol.sessionBegin.buyerProofMessage = text.slice(0, -1) + (text.endsWith('a') ? 'b' : 'a');
      world.db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(state), id);
      return person.approve(link);
    };
    const b = openBuyer(world, { answer: change }), { code, message } = await settle(b.buyer.buy({ ...b.request, ...more })), [{ reply }] = await Promise.all(b.visits), control = openBuyer(world);
    return { code, message, reply, effects: b.effects(), control: (await settle(control.buyer.buy({ ...b.request, ...more }))).code };
  },
  /** A stop check that throws once the page is open, for the first card and for a later one. The page server goes on answering. */
  async throwingStop(world) {
    const runs = [];
    for (const which of ['first', 'second']) {
      let isBroken = false;
      const guards = { effectsStopped() { if (isBroken) throw Error('the stop file cannot be read'); return false; }, effectsStoppedReason: () => null };
      const b = openBuyer(world, { ports: { guards }, answer: async link => { const seen = await person.leave(link); isBroken = true; return seen; } });
      // Another page of the same server is open meanwhile.
      const other = await b.realPage.prepare({ card, expiresAt: world.fixture.clock.now() + MINUTE });
      other.activate();
      const { code } = await settle(which === 'first' ? b.buyer.buy({ ...b.request, ...more }) : boundTo(b)({ card, expiresAt: world.fixture.clock.now() + MINUTE }));
      runs.push({ which, code, link: await statusOf(b.links[0]), next: await statusOf(other.url), effects: b.effects() });
      other.cancel();
    }
    return runs;
  },
  /** The daily limit of the wallet, read before a purchase is saved and again right before the first card. `tool` is the answer of the tool call. */
  async limits(world) {
    const need = 2_500_000_000n + 2n * BigInt(PAID_WRITE_FEE_CEILING_OS) + BigInt(CREATE_STORAGE_RESERVE_OS), rows = [], put = text => file => writeFileSync(file, text), limit = { version: 1, dailyCapOs: '1', setAt: '2026-01-01T00:00:00.000Z' };
    const spent = (file, { totalsFile }) => { mkdirSync(dirname(totalsFile), { recursive: true }); writeFileSync(totalsFile, '{"version":1'); };
    for (const [name, limitOs, change] of [['missing', DEM, file => rmSync(file)], ['malformed', DEM, put('{"version":1')], ['another version', DEM, put(JSON.stringify({ ...limit, version: 2 }))], ['an unknown member', DEM, put(JSON.stringify({ ...limit, more: 1 }))],
      ['too large', DEM, put(JSON.stringify(limit) + ' '.repeat(5000))], ['a folder', DEM, file => { rmSync(file); mkdirSync(file); }], ['exceeded', need - 1n], ['nothing left', 0n], ['enough', need], ['damaged record', need, spent]]) {
      const b = openBuyer(world, { limitOs }), tools = createPurchaseTools(b.buyer);
      change?.(b.limitFile, b);
      const before = b.totals(), { prompts, operations, listing } = b.touched(), { code, message } = await settle(b.buyer.buy({ ...b.request, ...more })), touched = b.touched();
      rows.push({ name, code, message, ...only(touched, ['cards', 'terminals']), prompts: touched.prompts - prompts, operations: touched.operations - operations, listing: touched.listing - listing, effects: b.effects(), isUnchanged: b.totals() === before,
        tool: name === 'enough' ? null : await tools.buy({ ...b.request, new_purchase: true }) });
      // Leave nothing in the way of the next limit.
      rmSync(b.limitFile, { recursive: true, force: true });
      rmSync(b.totalsFile, { force: true });
    }
    return { rows, storeDir: world.job.storeDir };
  },
  /** The wallet's real ledger, on which every method that is not named here as a reader writes its name down and throws, also when the ledger itself calls it. */
  async readsOnly(world) {
    const reads = ['constructor', 'capOs', 'configuredCapOs', 'requireConfigCap', 'userLimitOs', 'day', 'read', 'checkReservations', 'spentToday', 'remainingToday', 'check', 'checkPurchase', 'checkDay', 'spentOn', 'requiredLimitOs', 'stillWithinLimits', 'checkCombined', 'budgetDirs', 'parseList', 'badList', 'requiredLimit',
      'savedLimit', 'checkCap', 'keyed', 'keyedAll', 'requireStepDay', 'egressSnapshot', 'covered', 'stillCovers'], first = openBuyer(world), { ledger } = first.inputs, writes = [], asked = [];
    const guarded = Object.getOwnPropertyNames(Object.getPrototypeOf(ledger)).filter(name => !reads.includes(name)), { checkPurchase } = ledger;
    for (const name of guarded) ledger[name] = () => { writes.push(name); throw Error(`${name} writes`); };
    ledger.checkPurchase = (...args) => { asked.push(args.map(String)); return checkPurchase.apply(ledger, args); };
    const files = () => JSON.stringify([first.limitFile, first.totalsFile].map(file => [existsSync(dirname(file)) && readdirSync(dirname(file)), existsSync(file) && readFileSync(file, 'utf8')])), codes = [];
    for (const [answer, request] of [[person.approve, more], [person.deny, {}], [person.leave, {}]]) {
      const b = openBuyer(world, { answer, ports: { ledger } }), before = files(), { code, value } = await settle(b.buyer.buy({ ...b.request, ...request }));
      if (value) await b.buyer.status(value.purchaseId);
      b.buyer.diagnostics();
      codes.push([code ?? value.outcome.code, files() === before, b.effects()]);
    }
    return { codes, writes, asked, guarded };
  },
};
export default world => roles[world.job.role](world);
