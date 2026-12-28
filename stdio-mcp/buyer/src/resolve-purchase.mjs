// Lets a person at a terminal repair the records of one part of a purchase whose journal and spending file disagree. It shows what the
// records, the wallet's own history and the chain say, asks for the purchase ID, reads all of it again and then calls the reservation lane
// once. Which part, which repair and which amounts follow from the records alone. Nothing here signs, sends, reserves or raises anything,
// and an answer that is missing, changed or unclear repairs nothing.
import * as fs from 'node:fs';
import * as tty from 'node:tty';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {classifyDispatchHistory} from '@kynesyslabs/dacs-client/wallet/effect-history';
import {osToDem} from '../dist/amount.js';
import {reservationKey} from '../dist/spend.js';
import {createApprovalTerminal} from './approval-terminal.mjs';
import {createColdStatus} from './cold-status.mjs';
import {isLimitRefusal} from './daily-limit.mjs';
import {stepFeeCeilings} from './fee-ceilings.mjs';
import {endingOf} from './outcomes.mjs';
import {isPurchaseId} from './purchase-id.mjs';
import {paymentIssued} from './purchase-store.mjs';
import {UNSENT} from './reservation-lane.mjs';
import {createPurchaseFactory, createPurchaseRuntime, resolutionPortsOf} from './runtime.mjs';

const UNAVAILABLE = 'approval_terminal_unavailable', UNMATCHED = 'unmatched-reservation', SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'], STOP_MS = 30_000;
const LINE_BYTES = 256, LINE_END = 10, NAME_LENGTH = 128, CONTROLS = /[\x00-\x1f\x7f-\x9f]/;
/** The parts of a purchase in the order in which they are looked at. */
const PARTS = {anchor: 'Order record', payment: 'Payment to the seller'};
const ABANDON = 'abandoned-no-write', LINK = 'link-ledger-only', REPLAY = 'replay-settlement';
const ZERO = {priceOs: 0n, networkFeeOs: 0n, storageFeeOs: 0n};
const TEXT = {
  noTerminal: 'This command needs a person at a terminal. Nothing was read or changed.',
  terminalFailed: 'The terminal could not be read or written. This command made no repair.',
  argument: 'Give exactly one purchase ID. Nothing was read or changed.',
  settings: 'The settings of this command are missing or not accepted. Nothing was opened.',
  status: 'The saved purchase cannot be read. Nothing was opened.',
  notice: 'Opening runs the same checks as starting the app. It can finish work already proved for any purchase, including recording a payment or freeing a reserved amount. '
    + 'Stopping does not undo that work. Your confirmation covers only the part shown below.',
  limit: 'The daily limit check stopped this command. No records were opened for repair.',
  notYet: 'This version cannot open the wallet yet. Nothing was changed.',
  opening: 'Opening stopped. Earlier work may have completed. Close the app and check the records again.',
  notHeld: 'The opening check found no mismatch hold for this purchase. This command made no repair.',
  heldElsewhere: 'This purchase is held for another reason, which this command cannot end.',
  moved: 'The saved purchase changed while its records were opened. Start the command again.',
  unclear: 'The records give no clear answer. I cannot offer a repair.',
  cannot: 'This command cannot repair these records. Keep all files and ask for help.',
  askName: 'Type your name for the record. Press Enter to stop.',
  noName: 'No name was given. This command made no repair.',
  askId: 'To confirm exactly this, type the purchase ID. Press Enter to stop.',
  noId: 'The purchase ID was not typed. This command made no repair.',
  changed: 'Something changed or could not be read again. I did not apply this repair. Start the command again.',
  unconfirmed: 'I cannot confirm the result. Check the records again before another attempt.',
  stopping: 'Stopping after this step.',
  interrupted: 'I cannot confirm the result of this repair. You can safely start this command again: it reads the records first.',
  cut: 'This step did not end in time, and I cannot confirm its result. The wallet lock may be left behind. Follow "Locks" in BUYER.md before you start again.',
};
const SAYS = {
  [REPLAY]: 'A settlement was started for this part, but the spending file does not show it.',
  [ABANDON]: "A reservation was started for this part, but the spending file shows no amount for it. The wallet's own record shows that ",
  [LINK]: 'An amount is reserved in the spending file, but the purchase file has no entry for it.',
};
/** What that record shows for a started reservation of each part. */
const NOTHING_SENT = {anchor: 'nothing was sent for this purchase.', payment: 'this payment was never sent.'};
/** What the first look at a purchase calls each ending that `endingOf` can prove. */
const ENDINGS = ['order_recorded_never_paid', 'ended_record_unknown', 'cancelled_unpaid', 'expired_unpaid'];

/** Ends a run with one of the fixed texts and the answer of the command. */
class Ending extends Error {
  constructor(text, answer = 'stopped') { super(text); this.answer = answer; }
}
/** The text with the error's code when that is one of the short codes. The words of an error are never shown. */
const withCode = (text, error) => typeof error?.code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(error.code) ? `${text} (${error.code})` : text;
/** Resolves what `work` does. A failure ends the run with this text, or with the text that `work` chose itself. */
async function orEnd(work, text, answer) {
  try { return await work(); } catch (error) { throw error instanceof Ending ? error : new Ending(withCode(text, error), answer); }
}

function atTerminal(work) {
  try { return work(); } catch (cause) { throw Object.assign(new Error(UNAVAILABLE, {cause}), {code: UNAVAILABLE}); }
}
/**
 * Drops everything currently waiting at the controlling terminal without waiting, taking it briefly out of line mode so partial lines
 * without Enter are also discarded, and restores the former terminal mode before returning or throwing. Throws approval_terminal_unavailable
 * if the terminal cannot be switched, drained, restored or closed.
 */
export function discardTerminalInput({
  openSync = fs.openSync, readSync = fs.readSync, closeSync = fs.closeSync,
  isatty = tty.isatty, createReadStream = fd => new tty.ReadStream(fd),
} = {}) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);
  const fd = atTerminal(() => openSync('/dev/tty', flags));
  let stream = null, raw = false;
  try {
    atTerminal(() => {
      if (!isatty(fd)) throw Error('not a tty');
      stream = createReadStream(fd);
      stream.setRawMode(true);
      raw = true;
      const bytes = Buffer.alloc(1024);
      for (;;) {
        try { if (readSync(fd, bytes, 0, bytes.length, null) === 0) break; } catch (error) {
          if (error?.code === 'EINTR') continue;
          if (error?.code === 'EAGAIN' || error?.code === 'EWOULDBLOCK') break;
          throw error;
        }
      }
    });
  } finally {
    let failed;
    if (raw) try { stream.setRawMode(false); } catch (error) { failed = error; }
    if (stream) try { stream.destroy(); } catch (error) { failed ??= error; }
    try { closeSync(fd); } catch (error) { failed ??= error; }
    if (failed) atTerminal(() => { throw failed; });
  }
}

/**
 * Reads one line that a person types at the controlling terminal and returns it without its end, or null for a line that is no answer: over
 * 256 bytes, ended by the end of the input, not UTF-8 or with a control character. It takes no byte after the line. Terminal I/O that fails
 * throws approval_terminal_unavailable.
 */
export function readTerminalLine({openSync = fs.openSync, readSync = fs.readSync, closeSync = fs.closeSync} = {}) {
  const fd = atTerminal(() => openSync('/dev/tty', 'r')), bytes = Buffer.alloc(LINE_BYTES + 1);
  let length = 0, isWhole = false;
  try {
    atTerminal(() => {
      while (!isWhole && length <= LINE_BYTES && readSync(fd, bytes, length, 1, null) === 1) if (bytes[length] === LINE_END) isWhole = true; else length++;
    });
  } finally { atTerminal(() => closeSync(fd)); }
  if (!isWhole) return null;
  try {
    const line = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes.subarray(0, length));
    return CONTROLS.test(line) ? null : line;
  } catch { return null; }
}

/** Whether the saved text amounts are exactly these. */
const sameAmounts = (saved, amounts) => Object.entries(amounts).every(([name, amount]) => saved?.[name] === String(amount));
const asAmounts = saved => Object.fromEntries(Object.keys(ZERO).map(name => [name, BigInt(saved[name])]));
const total = amounts => Object.values(amounts).reduce((sum, amount) => sum + amount, 0n);

/**
 * What the records of one stage allow: `{kind, stage, key, row, settlement, audit, record}`, or null when no repair fits them. Rows that
 * contradict each other end the run, so a doubtful part is never passed over for the next one.
 */
function repairOf(view, records, purchaseId, stage) {
  const key = reservationKey(purchaseId, stage), own = ({purchaseId: id, stage: its}) => id === purchaseId && its === stage;
  const [rows, settlements, audits, debits] = [view.reservations, view.settlementIntents, view.resolutionAudit, records].map(all => {
    const found = all.filter(row => own(row) || row.key === key);
    if (!found.every(row => own(row) && row.key === key)) throw new Ending(TEXT.cannot);
    return found;
  });
  const active = rows.filter(({state}) => state === 'open' || state === 'linked'), started = settlements.filter(({state}) => state === 'open'), pending = audits.filter(({state}) => state === 'pending');
  const [row = null] = active, [settlement = null] = started, [audit = null] = pending, [record = null] = debits, found = {stage, key, row, settlement, audit, record};
  if ([active, started, pending, debits].some(({length}) => length > 1) || (row && record && !sameAmounts(row.parts, record.parts))) throw new Ending(TEXT.cannot);

  if (settlement) {
    const isExact = row?.state === 'linked' && row.binding && record && !record.released && settlement.release === true && !record.settlements.some(({id}) => id === settlement.settlementId)
      && (!audit || (audit.kind === REPLAY && audit.target?.settlementId === settlement.settlementId));
    if (!isExact) throw new Ending(TEXT.cannot);
    return {kind: REPLAY, ...found};
  }
  if (audit) throw new Ending(TEXT.cannot);
  // Neither of the other two repairs fits a stage that was moved to another day or settled before.
  if (view.moves.some(move => move.key === key) || settlements.some(({state}) => state !== 'closed-refused')) return null;
  if (row && !record) return row.state === 'open' && !row.binding ? {kind: ABANDON, ...found} : null;
  if (!row && record) return record.settlements.length === 0 && record.moves.length === 0 && !record.released ? {kind: LINK, ...found} : null;
  return null;
}

/**
 * Whether the client or the journal says that a write left, which the wallet's history may not show. The order record is written before the
 * payment, so a payment counts against both parts and the order record only against itself.
 */
function saysSent(journal, owner, purchaseId, stage, operation, history) {
  const {entries} = journal.liveView(), {payment, agreementAnchor} = entries[purchaseId] ?? {}, slots = journal.approvalView(owner).useIntents[purchaseId] ?? {};
  const isOut = (state, slot) => state === 'issued' || state === 'done' || (Object.hasOwn(slots, slot) && slots[slot].writeState !== 'approved');
  return paymentIssued(operation, history) || isOut(payment, '2:payment')
    || (stage === 'anchor' && (operation.state?.protocol?.walletAnchorClaimed === true || isOut(agreementAnchor, '1:anchor-create')));
}

/** Ends the run unless the checked history shows for every signed artifact that it was never sent. For the payment, a CREATE does not count. */
async function requireNothingSent(readChecked, stage) {
  const records = await readChecked(), own = Array.isArray(records) ? records.filter(({kind}) => stage === 'anchor' || kind !== 'create') : null;
  if (!own || Object.values(Object.groupBy(own, ({artifactHash}) => artifactHash)).some(group => classifyDispatchHistory(group).status !== 'never-transmitted')) throw new Ending(TEXT.unclear);
}

/** The outcome that this wallet's evidence registers now for a started settlement. Without a decisive answer the run ends. */
async function provenOutcome({settlementEvidence, readers}, {stage, settlement}, binding, readChecked) {
  let outcome, transaction;
  // The name of a settlement ends with the kind of outcome that it was started for. No other kind can finish it.
  const expected = /:(executed|revoked)$/.exec(settlement.settlementId)?.[1];
  if (expected === 'revoked') {
    const records = await readChecked();
    outcome = settlementEvidence.acceptRevocation(binding, {records});
  } else if (expected) {
    const before = await readChecked(), answer = await readers.passiveVerification(binding.purchaseId, stage), latest = await readChecked();
    // Only the answer about this very part is one. That another transaction used the nonce says nothing about it.
    if (!isDeepStrictEqual(latest, before) || answer?.status !== 'verified' || answer.stage !== stage || answer.operationId !== binding.operationId) throw new Ending(TEXT.unclear);
    outcome = settlementEvidence.acceptPassiveResult(answer, binding);
    transaction = answer.evidence;
  }
  if (!expected || outcome.kind !== expected || settlementEvidence.isVerifiedEvidence(outcome, binding) !== true) throw new Ending(TEXT.unclear);
  return {outcome, transaction};
}

/**
 * Reads under the live owner what the records say now, and runs `use(reading, outcome)` while the scopes that prove it are open. The reading
 * is a copy of every fact that the person is shown or that the repair depends on. No repair and no proof end the run.
 */
async function readRepair(ports, owner, purchaseId, use) {
  const {heldStep, journal, ledger, readers, withSettlementHistory} = ports, step = heldStep(purchaseId);
  if (step !== UNMATCHED) throw new Ending(step === null ? TEXT.notHeld : TEXT.heldElsewhere);
  const operation = readers.operation(purchaseId), history = readers.history(purchaseId), view = journal.liveView(), records = ledger.keyedAll();
  if (operation?.id !== purchaseId || !Array.isArray(view.resolutionAudit)) throw new Ending(TEXT.unclear);

  const stages = Object.keys(PARTS), keys = stages.map(stage => reservationKey(purchaseId, stage));
  // A move or the release of an unsent Start that is not finished belongs to the resume of this purchase, whichever part it is about.
  if (view.moves.some(({key, state}) => state === 'open' && keys.includes(key)) || view.settlementIntents.some(({purchaseId: id, state, intentId, settlementId}) =>
    id === purchaseId && state === 'open' && [intentId, settlementId].some(name => name.startsWith(UNSENT)))) throw new Ending(TEXT.cannot);
  let repair = null;
  for (const stage of stages) repair ??= repairOf(view, records, purchaseId, stage);
  if (!repair) throw new Ending(TEXT.cannot);

  const {kind, stage, row, settlement, record} = repair, ending = endingOf(operation, history);
  // As in the view of a purchase: an order that was recorded and never paid is shown under that name.
  const saved = {status: ending?.code === 'order_recorded_never_paid' ? ending.code : operation.status, stage: operation.state?.protocol?.stage ?? null, ending: ending?.code ?? null};
  const reading = more => structuredClone({purchaseId, status: operation.status, saved, ...repair, ...more});
  if (kind === LINK) return use(reading());
  return withSettlementHistory(owner, purchaseId, stage, async ({readChecked}) => {
    if (kind === ABANDON) {
      if (saysSent(journal, owner, purchaseId, stage, operation, history)) throw new Ending(TEXT.unclear);
      await requireNothingSent(readChecked, stage);
      return use(reading());
    }
    const binding = {purchaseId, operationId: row.binding.operationId, stage, reservedWriteId: row.binding.reservedWriteId}, {outcome, transaction} = await provenOutcome(ports, repair, binding, readChecked);
    const retained = outcome.kind === 'revoked' ? ZERO : {...record.remaining, networkFeeOs: outcome.feeOs};
    if (!sameAmounts(settlement.retained, retained) || Object.keys(ZERO).some(name => retained[name] > record.remaining[name])) throw new Ending(TEXT.unclear);
    return use(reading({binding, outcome, retained, transaction}), outcome);
  });
}

/** Everything that the person confirms, as the lines of the screen. */
function screenOf({purchaseId, saved, kind, stage, row, record, audit, outcome, retained}) {
  const {priceOs, networkFeeOs, storageFeeOs} = record?.remaining ?? asAmounts(row.parts), dem = amount => `${osToDem(amount)} DEM`;
  const amounts = `price ${dem(priceOs)}, network fee ${dem(networkFeeOs)}, storage ${dem(storageFeeOs)}.`;
  const lines = [`Purchase: ${purchaseId}`, `Saved status: ${saved.status}`, `Part: ${PARTS[stage]}`,
    record ? `Reserved for this part: ${amounts} It counts on ${record.day}.` : `Planned for this part, charged on no day: ${amounts}`,
    kind === ABANDON ? SAYS[kind] + NOTHING_SENT[stage] : SAYS[kind]];
  if (kind === REPLAY) {
    lines.push(outcome.kind === 'revoked' ? "The wallet's own record shows that this was never sent, and the order was cancelled."
      : `The chain shows that this ${stage === 'payment' ? 'payment was made' : 'order record was written'}.`);
    if (audit) lines.push(`An earlier try by ${audit.operatorId} at ${audit.assertedAt} was not finished. This run finishes it under that name and time.`);
  }
  lines.push('If you confirm:', kind === ABANDON ? 'The started reservation is marked as given up. No amount changes.' : kind === LINK ? 'The missing entry is added. The amount stays reserved on its day.'
    : `${dem(total(retained))} stays counted on ${record.day}, and ${dem(total(record.remaining) - total(retained))} is freed.`, 'This command signs nothing and sends nothing.');
  return lines.join('\n');
}

/** What the lane is asked for: the reading, the person's assertion and, for a settlement, the outcome that is registered now. */
function requestOf({purchaseId, kind, stage, key, row, record, settlement, retained}, {operatorId, assertedAt}, outcome) {
  const proof = {operatorId, assertedAt, key, stage}, more = {[ABANDON]: () => ({intentId: row.intentId, noDispatch: true}), [LINK]: () => ({parts: record.parts, ledgerRevision: record.revision}),
    [REPLAY]: () => ({settlementId: settlement.settlementId, retained, evidence: outcome})};
  return {purchaseId, kind, proof: {...proof, ...more[kind]()}};
}

/**
 * Runs the command once for the one purchase ID in `args`. Resolves 'resolved' after one repair, 'stopped' when the lane was not asked for
 * one, and 'check-again' when a result, the opening or the closing of the records is not certain. It never rejects.
 * - terminal: `acquire()` answers the write lease, `readTerminalLine()` one typed line or null. It is taken before anything else.
 * - loadSettings() is awaited once. Its answer goes unchanged to createColdStatus(config, heldStep), which reads the saved purchase and
 *   creates no file, and to openPorts(config), which opens the records and runs the ordinary reconciliation.
 * - openPorts answers `{heldStep, journal, ledger, lane, settlementEvidence, readers, withSettlementHistory, close}`, all of one wallet. When it
 *   rejects it has closed what it opened.
 * The questions are asked with no lock held. What the person read is read again under a new lock, and only the same facts are repaired.
 * A signal during the opening or a locked pass lets that step end and starts nothing new. If the command has not ended `stopMs` after the
 * first signal, the process ends with code 1, and like a killed one it leaves the locks it holds. Only tests give `stopMs`.
 */
export async function resolvePurchase({args, terminal, clock, loadSettings, createColdStatus, openPorts, stopMs = STOP_MS}) {
  let lease, ports, answer, cutTimer, hasCalled = false, interrupted = false;
  try { lease = terminal.acquire(); } catch { console.error(`${UNAVAILABLE}: ${TEXT.noTerminal}`); return 'stopped'; }
  const say = text => lease.write(text + '\n'), ask = async question => {
    try { await terminal.discardTerminalInput(); } catch (cause) {
      throw cause?.code === UNAVAILABLE ? cause : Object.assign(new Error(UNAVAILABLE, {cause}), {code: UNAVAILABLE});
    }
    say(question);
    return terminal.readTerminalLine();
  };
  // Outside the steps nothing catches what a closed window throws.
  const trySay = text => { try { say(text); } catch {} };
  // One key press can arrive twice, so a later signal changes nothing.
  function onSignal() {
    if (interrupted) return;
    interrupted = true;
    cutTimer = setTimeout(() => { trySay(TEXT.cut); process.exit(1); }, stopMs).unref();
    trySay(TEXT.stopping);
  }
  async function deferSignals(work) {
    for (const signal of SIGNALS) process.on(signal, onSignal);
    try { return await work(); } finally {
      // Node delivers a signal between two turns. One that came during the last turn of the step still counts.
      for (let turn = 0; turn < 2; turn++) await new Promise(setImmediate);
      for (const signal of SIGNALS) process.off(signal, onSignal);
    }
  }

  async function steps() {
    if (args?.length !== 1 || !isPurchaseId(args[0])) throw new Ending(`purchase_id_invalid: ${TEXT.argument}`);
    const [purchaseId] = args, config = await orEnd(loadSettings, TEXT.settings), cold = await orEnd(() => createColdStatus(config, () => null)(purchaseId), TEXT.status);
    say(TEXT.notice);
    ports = await orEnd(() => deferSignals(() => openPorts(config)).catch(error => {
      if (isLimitRefusal(error)) throw new Ending(withCode(TEXT.limit, error));
      // The factory names a missing setting before it opens anything, and no setting of this version gives these two.
      const field = error?.code === 'purchase_composition_invalid' && error.details?.field;
      throw ['approvalOrigin', 'trustedNode'].includes(field) && config[field] === undefined ? new Ending(withCode(TEXT.notYet, error)) : error;
    }), TEXT.opening, 'check-again');
    if (interrupted) return 'stopped';
    const shown = await orEnd(() => deferSignals(() => ports.journal.withLock(owner => readRepair(ports, owner, purchaseId, reading => reading))), TEXT.unclear), {saved, audit} = shown;
    if (interrupted) return 'stopped';
    if (cold?.purchaseId !== purchaseId || cold.status !== saved.status || cold.stage !== saved.stage
      || (ENDINGS.includes(cold.outcome?.code) ? cold.outcome.code : null) !== saved.ending) throw new Ending(TEXT.moved);

    say(screenOf(shown));
    const name = audit ? audit.operatorId : await ask(TEXT.askName);
    if (typeof name !== 'string' || !name || name.length > NAME_LENGTH || CONTROLS.test(name)) throw new Ending(TEXT.noName);
    if (await ask(TEXT.askId) !== purchaseId) throw new Ending(TEXT.noId);
    const assertion = {operatorId: name, assertedAt: audit ? audit.assertedAt : new Date(clock.now()).toISOString()};
    try {
      await deferSignals(() => ports.journal.withLock(owner => readRepair(ports, owner, purchaseId, async (reading, outcome) => {
        if (interrupted) return;
        if (!isDeepStrictEqual(reading, shown)) throw new Ending(TEXT.changed);
        hasCalled = true;
        await ports.lane.resolveMismatch(owner, requestOf(reading, assertion, outcome));
      })));
    } catch (error) {
      if (hasCalled) throw new Ending(withCode(interrupted ? TEXT.interrupted : TEXT.unconfirmed, error), 'check-again');
      if (interrupted) return 'stopped';
      throw new Ending(withCode(TEXT.changed, error));
    }
    if (interrupted && hasCalled) throw new Ending(TEXT.interrupted, 'check-again');
    if (interrupted) return 'stopped';
    say(`Repaired ${PARTS[shown.stage]} for ${purchaseId}. Restart the app to check the whole purchase and any remaining hold.`);
    return 'resolved';
  }

  // Each of these runs whatever happened before it. What fails here could not be told to the person, or was left open.
  const failures = [], attempt = async work => { try { await work(); } catch (error) { failures.push(error); } };
  await attempt(async () => {
    try { answer = await steps(); } catch (error) {
      if (!(error instanceof Ending)) throw error;
      ({answer} = error);
      if (!interrupted || hasCalled) say(error.message);
    }
  });
  const untold = failures.length;
  await attempt(() => ports?.close());
  const isUncertain = hasCalled || answer === 'check-again' || failures.length > untold;
  await attempt(() => lease.close());
  clearTimeout(cutTimer);
  if (!failures.length) return answer;
  const {code} = failures[0], text = isUncertain ? TEXT.unconfirmed : TEXT.terminalFailed;
  console.error(code === UNAVAILABLE ? `${code}: ${text}` : text);
  return isUncertain ? 'check-again' : 'stopped';
}

const REQUIRED_SETTINGS = ['DACS_BUYER_WALLET_MODE', 'DEMOS_WALLET_MODE', 'DEMOS_NETWORK', 'DEMOS_STATE_DIR', 'DEMOS_KEYSTORE',
  'DEMOS_MCP_ENABLE_WRITES', 'DEMOS_DAILY_CAP_DEM', 'DACS_DIRECTORY_ORIGIN', 'DEMOS_RPC_URL'];
const PUBLIC_REFUSAL_SETTINGS = ['DEMOS_ALLOW_MAINNET', 'DEMOS_MNEMONIC_FILE', 'DEMOS_RECIPIENT_ALLOWLIST', 'DACS_DIRECTORY_URL'];
const isUnset = value => typeof value !== 'string' || value.trim() === '' || value.trim().startsWith('${');
const refused = code => Object.assign(new Error(code), {code});

/** Builds one checked purchase config from named public settings only, excluding passphrase and secret inputs before parsing. */
async function loadProductionSettings(source) {
  if (Object.hasOwn(source, 'DACS_BUYER_FIXTURE_ORIGIN')) throw refused('fixture_origin_refused');
  if (source.DACS_BUYER_NETWORK && source.DACS_BUYER_NETWORK !== 'demos-testnet') throw refused('non_testnet_refused');
  const snapshot = Object.create(null);
  for (const name of REQUIRED_SETTINGS) {
    const value = source[name];
    if (isUnset(value)) throw refused('purchase_configuration_refused');
    snapshot[name] = value;
  }
  for (const name of PUBLIC_REFUSAL_SETTINGS) if (Object.hasOwn(source, name)) snapshot[name] = source[name];
  const runtime = await createPurchaseRuntime(snapshot);
  if (!isUnset(snapshot.DACS_DIRECTORY_URL) && runtime.config.directoryUrl !== runtime.directoryOrigin) throw refused('directory_origin_refused');
  if (runtime.purchaseConfig.writesEnabled !== true) throw refused('purchase_configuration_refused');
  if (runtime.purchaseConfig.keystorePassphrase !== undefined || runtime.config.keystorePassphraseFile !== undefined) throw refused('purchase_configuration_refused');
  return runtime.purchaseConfig;
}

/** Opens the wallet's own recovery and lane ports over the purchase factory, closing any partial attempt on failure. */
async function openFactoryPorts(config, clock) {
  // No client and no page belong to this command, and it opens no wallet that would need the password.
  const factory = createPurchaseFactory(config, {stepFeeCeilings, clock, recordsOnly: true, disconnect: new AbortController(), stopWithClient: page => page});
  try {
    const published = await factory.get();
    return Object.freeze({...resolutionPortsOf(published), heldStep: factory.heldStep, close: factory.close});
  } catch (error) {
    await factory.close().catch(() => {});
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const clock = {now: Date.now};
  const answer = await resolvePurchase({
    args: process.argv.slice(2),
    terminal: {...createApprovalTerminal(), discardTerminalInput, readTerminalLine},
    clock,
    loadSettings: () => loadProductionSettings(process.env),
    createColdStatus,
    openPorts: config => openFactoryPorts(config, clock),
  });
  process.exitCode = answer === 'resolved' ? 0 : 1;
}
