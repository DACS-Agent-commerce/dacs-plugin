/**
 * Daily spend cap (amount + fee, in OS), enforced BEFORE signing (on the
 * requested amount plus a fee allowance) and re-checked with the node-confirmed
 * fee immediately before broadcast. The ledger is persisted so a restart does
 * not reset the cap; an unreadable ledger blocks writes (fail closed).
 * Days are UTC.
 *
 * Each reservation tracks its own parts and charged day. A purchase stage can
 * move to a later day while open. Closing it keeps any actual spend charged.
 *
 * A day takes no new debit once a stage has moved off it or its total was removed.
 * A clock that steps back onto such a day gets a try-later refusal. A stage still charged to such a day can move off it.
 *
 * Every ledger that shares a state folder counts against one daily limit: the server's own and those of
 * the purchase wallets listed there. Each debit compares their sum under the lock of that folder.
 */
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync, existsSync, fstatSync, lstatSync, openSync, closeSync, fsyncSync, rmSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { OS_PER_DEM, osToDem } from './amount.js';

/** The parts of one reservation, in OS. Together they are the approved maximum. */
export interface ReservationParts {
  priceOs: bigint;
  networkFeeOs: bigint;
  storageFeeOs: bigint;
}

const PART_KEYS = ['priceOs', 'networkFeeOs', 'storageFeeOs'] as const;
const DECIMAL = /^[0-9]+$/;
const UTC_DAY = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
// Leave room for the submit reminder within the server's 800 UTF-16 code units.
const LOCK_MESSAGE_LIMIT = 700;
const LIMIT_MAX_BYTES = 4096;
const LIST_MAX_BYTES = 65_536;
/** What one UTC day allows at most on testnet once a purchase wallet is involved. A configured limit can only lower it. */
const DAILY_PURCHASES = 40, DAILY_OS = 4_000n * OS_PER_DEM;

/** An open reservation as stored: its parts are decimal strings. */
interface ReservationRecord {
  id: string;
  day: string;
  priceOs: string;
  networkFeeOs: string;
  storageFeeOs: string;
}

/** Parts charged to each purchase stage, including its own network fee. */
export const STAGE_PARTS = { anchor: ['storageFeeOs', 'networkFeeOs'], payment: ['priceOs', 'networkFeeOs'] } as const;
/** A separately reserved purchase write. */
export type ReservationStage = keyof typeof STAGE_PARTS;
type Parts<T> = Record<keyof ReservationParts, T>;
interface StageRecord<T> {
  key: string;
  purchaseId: string;
  stage: ReservationStage;
  day: string;
  parts: Parts<T>;
  remaining: Parts<T>;
  revision: number;
  released: boolean;
  settlements: { id: string; revision: number; prior: Parts<T>; retained: Parts<T>; released: boolean }[];
  moves: { id: string; revision: number; fromDay: string; toDay: string; amountOs: T }[];
}

/** A stage's current debit and event history, with amounts in OS. */
export type KeyedReservation = StageRecord<bigint>;

interface LedgerFile<T = bigint> {
  /** 2 once the file records a closed day, so a reader that knows only version 1 refuses it. Never set back to 1. */
  version: 1 | 2;
  days: Record<string, string>;
  /** The latest day whose total was removed. */
  prunedThrough?: string;
  reservations?: ReservationRecord[];
  keyedReservations?: StageRecord<T>[];
  /** How many reservations without a key each day has seen. Closing one does not lower it. */
  sends?: Record<string, number>;
}

const partsOf = (r: Parts<string>): ReservationParts => ({ priceOs: BigInt(r.priceOs), networkFeeOs: BigInt(r.networkFeeOs), storageFeeOs: BigInt(r.storageFeeOs) });
const totalOs = (p: ReservationParts): bigint => p.priceOs + p.networkFeeOs + p.storageFeeOs;
const clampOs = (v: bigint, max: bigint): bigint => (v < 0n ? 0n : v > max ? max : v);

const isDecimal = (v: unknown): boolean => typeof v === 'string' && DECIMAL.test(v);

function isReservationRecord(r: unknown): r is ReservationRecord {
  if (typeof r !== 'object' || r === null) return false;
  const id: unknown = Reflect.get(r, 'id');
  const day: unknown = Reflect.get(r, 'day');
  return typeof id === 'string' && id !== '' && isDay(day) && PART_KEYS.every((k) => isDecimal(Reflect.get(r, k)));
}

export class SpendCapError extends Error {
  /** `step` stands only on the refusal for a counted spend file that is there and cannot be used. */
  constructor(message: string, readonly code?: string, options?: ErrorOptions, readonly step?: 'spend-ledger',
    readonly limitCode?: 'purchase_limit_missing' | 'purchase_limit_damaged') {
    super(message, options);
    this.name = 'SpendCapError';
  }
}

function reconcile(message = 'spend ledger is corrupted; writes are blocked', options?: ErrorOptions): never {
  throw new SpendCapError(message, 'purchase_budget_reconciliation_required', options, 'spend-ledger');
}

function refuse(code = 'purchase_reservation_invalid'): never {
  throw new SpendCapError(code.replaceAll('_', ' '), code);
}

function retryLater(day: string): never {
  throw new SpendCapError(`the clock reads ${day}, but this spend ledger has already moved past that day; try again once the clock has caught up`,
    'purchase_budget_clock_behind_retry_later');
}

function overBudget(message: string, options?: ErrorOptions): never {
  throw new SpendCapError(message, 'purchase_budget_cap_exceeded', options);
}

/** Save a file's bytes, or a folder's entries, to disk. */
function syncPath(path: string): void { const fd = openSync(path, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); } }
/** Save a file that is already in place, and its entry in the folder, once more. */
const syncFile = (path: string): void => [path, dirname(path)].forEach(syncPath);

/** Replace a private file whole and save it. A failed save removes only its own temporary file. */
function saveFile(path: string, text: string): void {
  const tmp = `${path}.${randomUUID()}.tmp`;
  // A file that is not there yet may stand in a new folder, even when an earlier call made it and then failed.
  if (!existsSync(path)) syncPath(dirname(dirname(path)));
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, path);
  } finally { rmSync(tmp, { force: true }); }
  // A failure here leaves the new file in place: it may already be on disk.
  syncPath(dirname(path));
}

/** The real path of a folder, or the path as given while nothing is there. */
function realPath(dir: string): string {
  try { return realpathSync(dir); } catch { return dir; }
}

/** Whether `dir` is written as the real path of a purchase wallet's budget folder, and is one if it is there. */
function isBudgetDir(dir: unknown): dir is string {
  if (typeof dir !== 'string' || !isAbsolute(dir) || normalize(dir) !== dir || !dir.endsWith('.purchase-budget')) return false;
  try {
    const entry = lstatSync(dir, { throwIfNoEntry: false });
    return !entry || (entry.isDirectory() && realpathSync(dir) === dir);
  } catch { return true; } // it cannot be looked up, and reading its ledger says so
}

// Keep the debit refusal and identify the limit file problem separately.
function limitFault(message: string, options?: ErrorOptions, code: SpendCapError['limitCode'] = 'purchase_limit_damaged'): never {
  throw new SpendCapError(message, 'purchase_budget_cap_exceeded', options, undefined, code);
}

function limitEntry(path: string) {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  // A missing child of a symlink can also mean the directory itself cannot be resolved.
  if (!entry && lstatSync(dirname(path), { throwIfNoEntry: false })?.isSymbolicLink()) realpathSync(dirname(path));
  return entry;
}

/** The size of the regular file at `path`, or undefined if nothing is there. Anything else refuses. */
function fileSize(path: string): number | undefined {
  let entry;
  try { entry = limitEntry(path); } catch (cause) { limitFault(`${path} cannot be read; purchases are blocked`, { cause }); }
  if (entry && !entry.isFile()) limitFault(`${path} is not a regular file; purchases are blocked`);
  return entry?.size;
}

const isIsoTime = (v: unknown) => typeof v === 'string' && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const isDay = (day: unknown): day is string => typeof day === 'string' && UTC_DAY.test(day) && isIsoTime(`${day}T00:00:00.000Z`);
const nonempty = (id: unknown) => typeof id === 'string' && id !== '';
const isStage = (stage: unknown): stage is ReservationStage => stage === 'anchor' || stage === 'payment';
const equalParts = (a: ReservationParts, b: ReservationParts) => PART_KEYS.every(k => a[k] === b[k]);
const increases = (a: ReservationParts, b: ReservationParts) => PART_KEYS.some(k => a[k] > b[k]);

/** Encode the opaque purchase ID and stage, throwing SpendCapError for invalid inputs. */
export function reservationKey(purchaseId: string, stage: ReservationStage): string {
  if (!nonempty(purchaseId) || !isStage(stage)) refuse();
  return JSON.stringify([purchaseId, stage]);
}

function decodeKey(key: string): { purchaseId: string; stage: ReservationStage } {
  let pair: unknown;
  try { pair = JSON.parse(key); } catch { refuse(); }
  if (!Array.isArray(pair) || reservationKey(pair[0], pair[1]) !== key) refuse();
  return { purchaseId: pair[0], stage: pair[1] };
}

function validParts(p: ReservationParts, stage: ReservationStage): boolean {
  return !!p && Object.keys(p).length === PART_KEYS.length && PART_KEYS.every(k =>
    typeof p[k] === 'bigint' && p[k] >= 0n && (p[k] === 0n || STAGE_PARTS[stage].some(part => part === k)));
}

function storedParts(p: Parts<string>): ReservationParts {
  if (!p || Object.keys(p).length !== PART_KEYS.length || !PART_KEYS.every(k => isDecimal(p[k]))) reconcile();
  return partsOf(p);
}

function readStage(r: StageRecord<string>, days: LedgerFile['days']): KeyedReservation {
  const charged = (day: string) => isDay(day) && days[day] !== undefined;
  if (!r || !nonempty(r.purchaseId) || !isStage(r.stage) || reservationKey(r.purchaseId, r.stage) !== r.key ||
      !charged(r.day) || !Array.isArray(r.settlements) || !Array.isArray(r.moves)) reconcile();
  const parts = storedParts(r.parts), remaining = storedParts(r.remaining);
  if (!validParts(parts, r.stage) || totalOs(parts) === 0n) reconcile();
  const settlements = r.settlements.map(s => {
    if (!s || typeof s.released !== 'boolean' || 'amountOs' in s) reconcile();
    return { ...s, prior: storedParts(s.prior), retained: storedParts(s.retained) };
  });
  const moves = r.moves.map(m => {
    if (!m || !isDecimal(m.amountOs) || !charged(m.fromDay) || !charged(m.toDay)) reconcile();
    return { ...m, amountOs: BigInt(m.amountOs) };
  });
  // Replay both histories together so a move is checked against the debit at that revision.
  const events = [...settlements, ...moves];
  if (!events.every(event => Number.isSafeInteger(event.revision))) reconcile();
  events.sort((a, b) => a.revision - b.revision);
  const ids = new Set<string>();
  let held = parts, day: string | undefined, released = false;
  for (const event of events) {
    if (released || !nonempty(event.id) || ids.has(event.id) || event.revision !== ids.size + 1) reconcile();
    ids.add(event.id);
    if ('amountOs' in event) {
      if ((day && event.fromDay !== day) || event.toDay <= event.fromDay || event.amountOs !== totalOs(held)) reconcile();
      day = event.toDay;
    } else {
      if (!equalParts(event.prior, held) || increases(event.retained, held) ||
          (!event.released && !equalParts(event.retained, held))) reconcile();
      held = event.retained;
      released = event.released;
    }
  }
  if (r.revision !== events.length || r.released !== released || !equalParts(remaining, held) || (day && day !== r.day)) reconcile();
  return { ...r, parts, remaining, settlements, moves };
}

function requiredStage(f: LedgerFile, key: string): KeyedReservation {
  const record = f.keyedReservations?.find(row => row.key === key);
  if (record) return record;
  decodeKey(key);
  refuse('purchase_reservation_missing');
}

/**
 * The last day closed to new debits, or '' if none is. A stage takes its whole debit along when it moves,
 * so the total of the day it left may no longer show what was sent that day.
 */
function closedThrough(f: LedgerFile): string {
  let last = f.prunedThrough ?? '';
  for (const r of f.keyedReservations ?? []) for (const m of r.moves) if (m.fromDay > last) last = m.fromDay;
  return last;
}

/** The purchases whose stages stand on `day` or moved onto or off it, closed ones included. */
const purchasesOn = (f: LedgerFile, day: string): string[] => (f.keyedReservations ?? [])
  .filter(r => r.day === day || r.moves.some(m => m.fromDay === day || m.toDay === day)).map(r => r.purchaseId);

/** The day's count of reservations without a key, or undefined if an older version debited some without counting them. */
function sendsOn(f: LedgerFile, day: string): number | undefined {
  const keyedOs = (f.keyedReservations ?? []).reduce((sum, r) => r.day === day ? sum + totalOs(r.remaining) : sum, 0n);
  return f.sends?.[day] ?? (BigInt(f.days[day] ?? '0') > keyedOs ? undefined : 0);
}

function validSends(sends: unknown): boolean {
  return typeof sends === 'object' && sends !== null && !Array.isArray(sends) && Object.entries(sends).every(([day, count]) =>
    isDay(day) && Number.isSafeInteger(count) && count > 0);
}

export class SpendLedger {
  private readonly path: string;
  private readonly onboarding?: SpendLedger;
  /** Only a purchase wallet passes `onboardingDir`: the absolute directory of the onboarding limit and the other server's ledger. */
  constructor(stateDir: string, private readonly configCapOs: bigint | null, private readonly now: () => Date = () => new Date(), onboardingDir?: string) {
    if (onboardingDir !== undefined) {
      if (typeof onboardingDir !== 'string' || !isAbsolute(onboardingDir)) refuse();
      this.onboarding = new SpendLedger(onboardingDir, configCapOs, now);
    }
    this.path = join(stateDir, 'spend-ledger.json');
    this.limitPath = join(stateDir, 'limits.json');
    this.listPath = join(stateDir, 'purchase-budgets.json');
  }
  private readonly limitPath: string;
  /** The budget folders of the purchase wallets that share this state folder. */
  private readonly listPath: string;

  /**
   * Effective daily cap: the configured cap, lowered by the human's own spending limit
   * (set on the approval page during onboarding). The limit can never raise the cap.
   */
  private requireConfigCap(): bigint {
    if (this.configCapOs === null) throw new SpendCapError('purchase_limit_invalid: DEMOS_DAILY_CAP_DEM is not a valid amount; spending is refused', 'purchase_limit_invalid');
    return this.configCapOs;
  }

  get capOs(): bigint {
    const cap = this.requireConfigCap();
    const l = this.userLimitOs();
    return l !== null && l < cap ? l : cap;
  }

  get configuredCapOs(): bigint {
    return this.requireConfigCap();
  }

  userLimitOs(): bigint | null {
    try {
      if (!limitEntry(this.limitPath)) return null;
      const j = JSON.parse(readFileSync(this.limitPath, 'utf8')) as { dailyCapOs?: string };
      if (typeof j.dailyCapOs === 'string' && /^[0-9]+$/.test(j.dailyCapOs)) return BigInt(j.dailyCapOs);
    } catch {
      /* fall through */
    }
    return 0n; // unreadable limit file: fail closed (no spending)
  }

  /** Set the daily amount and keep a daily count that is there. Throws SpendCapError and leaves a damaged file as it is. */
  setUserLimit(os: bigint): void {
    if (os < 0n) throw new SpendCapError('limit must be >= 0');
    const dailyPurchases = this.savedLimit()?.dailyPurchases;
    mkdirSync(dirname(this.limitPath), { recursive: true, mode: 0o700 });
    saveFile(this.limitPath, JSON.stringify({ version: 1, dailyCapOs: os.toString(), setAt: this.now().toISOString(), dailyPurchases }) + '\n');
  }

  private day(): string {
    return this.now().toISOString().slice(0, 10);
  }

  private read(): LedgerFile {
    let parsed: unknown;
    try {
      const entry = lstatSync(this.path, { throwIfNoEntry: false });
      if (!entry) return { version: 1, days: {} };
      if (!entry.isFile()) throw new Error('not a regular file');
      parsed = JSON.parse(readFileSync(this.path, 'utf8'));
    } catch (cause) {
      reconcile(`spend ledger ${this.path} is unreadable; writes are blocked until it is repaired; do not remove it`, { cause });
    }
    const f = parsed as LedgerFile<string>;
    if ((f?.version !== 1 && f?.version !== 2) || typeof f.days !== 'object' || f.days === null || Array.isArray(f.days)) {
      reconcile(`spend ledger ${this.path} has an unknown format; writes are blocked`);
    }
    for (const [day, v] of Object.entries(f.days)) {
      if (!isDay(day) || !isDecimal(v)) reconcile();
    }
    if (f.prunedThrough !== undefined && !isDay(f.prunedThrough)) reconcile();
    if (f.sends !== undefined && !validSends(f.sends)) reconcile();
    if (f.keyedReservations !== undefined && !Array.isArray(f.keyedReservations)) reconcile();
    const ledger = { ...f, keyedReservations: f.keyedReservations?.map(r => readStage(r, f.days)) };
    this.checkReservations(ledger);
    return ledger;
  }

  /**
   * Open reservations and all retained stage debits share the same daily total.
   * A total above their sum is older debit and stays charged. Nothing is rewritten.
   */
  private checkReservations(f: LedgerFile): void {
    const records: unknown = f.reservations === undefined ? [] : f.reservations;
    if (!Array.isArray(records)) reconcile();
    const ids = new Set<string>();
    const openOsByDay = new Map<string, bigint>();
    for (const r of records) {
      if (!isReservationRecord(r) || ids.has(r.id)) reconcile();
      ids.add(r.id);
      openOsByDay.set(r.day, (openOsByDay.get(r.day) ?? 0n) + totalOs(partsOf(r)));
    }
    const keys = new Set<string>();
    for (const r of f.keyedReservations ?? []) {
      if (keys.has(r.key)) reconcile();
      keys.add(r.key);
      openOsByDay.set(r.day, (openOsByDay.get(r.day) ?? 0n) + totalOs(r.remaining));
    }
    for (const [day, openOs] of openOsByDay) {
      if (openOs > BigInt(f.days[day] ?? '0')) {
        reconcile(`spend ledger: the open reservations charged to ${day} add up to more than that day's total; ${day} needs reconciliation by the human; writes are blocked`);
      }
    }
  }

  spentToday(): bigint {
    return BigInt(this.read().days[this.day()] ?? '0');
  }

  remainingToday(): bigint {
    const r = this.capOs - this.spentToday();
    return r > 0n ? r : 0n;
  }

  /**
   * Throws SpendCapError if spending `os` would exceed the day's limits or the day is closed to new debits.
   * Reads only, without a lock, so it is a preview: each debit compares again. The day is today, or `stepDay`, the day
   * the caller read for its whole step. For a purchase wallet the clock must not reach another day during the check.
   * `purchaseId` names the purchase that spends: one that already counts on the day takes no second place, as in its debit.
   */
  check(os: bigint, what: string, stepDay?: string, purchaseId?: string): void {
    if (os < 0n) throw new SpendCapError('negative spend');
    const today = this.day();
    this.checkCombined(stepDay ?? today, this.read(), os, what, purchaseId);
    if (this.onboarding && this.day() !== today) overBudget('the UTC day changed during the budget check; check again');
  }

  /**
   * The same check for a purchase wallet. The onboarding limit must exist and be well formed. An absent ledger counts
   * zero and is not created. The daily count is compared only if something is added.
   */
  checkPurchase(os: bigint, what: 'purchase', stepDay?: string, purchaseId?: string): void {
    if (!this.onboarding || typeof os !== 'bigint' || os < 0n || what !== 'purchase') refuse();
    this.check(os, what, stepDay, purchaseId);
  }

  /**
   * Throws SpendCapError unless the limits still cover the day an open reservation is charged to. Call it right before
   * its signed bytes leave. Reads only, and an ID that is not open refuses.
   */
  stillWithinLimits(reservationId: string): void {
    const f = this.read(), open = f.reservations?.find(r => r.id === reservationId);
    if (!open) refuse('purchase_reservation_missing');
    this.checkCombined(open.day, f, 0n, 'this write', undefined, true);
  }

  /**
   * Compare `day` with its limits over every ledger that shares the state folder, `own` as this ledger's snapshot.
   * Alone, a server without a purchase wallet has only its own cap. `purchaseId` marks a purchase of this ledger:
   * one that already counts on the day takes no second place. Nothing is written, and a debit calls this under the lock.
   */
  private checkCombined(day: string, own: LedgerFile, os: bigint, what: string, purchaseId?: string, counted = os > 0n): void {
    const ownCap = this.capOs;
    const common = this.onboarding ?? this, self = realPath(dirname(this.path)), dirs = common.budgetDirs();
    const peers = dirs.filter(dir => dir !== self).map(dir => new SpendLedger(dir, this.configCapOs, this.now));
    const files = [own, ...(this.onboarding ? [this.onboarding, ...peers] : peers).map(ledger => ledger.read())];
    // Only a new debit asks for an open day: the total of a closed one may no longer show all that was sent.
    if (os > 0n && files.some(f => day <= closedThrough(f))) retryLater(day);
    const spent = files.reduce((sum, f) => sum + BigInt(f.days[day] ?? '0'), 0n);
    const limit = this.onboarding || dirs.length ? common.requiredLimit() : undefined;
    const limited = limit !== undefined || purchaseId !== undefined;
    this.checkCap(spent, os, what, [ownCap, ...(limited ? [DAILY_OS] : []), ...(limit ? [limit.dailyCapOs] : [])].reduce((a, b) => a < b ? a : b));
    if (!limited || !counted) return;
    const ids = new Set(files.flatMap(f => purchasesOn(f, day))), sends = files.map(f => sendsOn(f, day));
    // A ledger without a shared state folder counts the purchases it knows.
    if (limit && sends.includes(undefined)) overBudget(`${what} is refused: how many purchases ${day} already holds is unknown, so no more are allowed until the next UTC day`);
    const most = Math.min(DAILY_PURCHASES, limit?.dailyPurchases ?? DAILY_PURCHASES);
    const count = sends.reduce<number>((sum, n) => sum + (n ?? 0), ids.size);
    if (count + (os > 0n && !ids.has(purchaseId ?? '') ? 1 : 0) > most) {
      overBudget(`${what} is refused: ${day} already counts ${count} purchases and the limit is ${most} a day`);
    }
  }

  /** The budget folders of the purchase wallets that share this state folder. Only a list that is not there means none. */
  private budgetDirs(): string[] {
    let text: string;
    try {
      const entry = lstatSync(this.listPath, { throwIfNoEntry: false });
      if (!entry) return [];
      if (!entry.isFile() || entry.size > LIST_MAX_BYTES) return this.badList();
      text = readFileSync(this.listPath, 'utf8');
    } catch (cause) { return this.badList(cause); }
    return this.parseList(text);
  }

  private parseList(text: string): string[] {
    let list: { version?: unknown; directories?: unknown } | null = null;
    try { list = JSON.parse(text); } catch (cause) { this.badList(cause); }
    const dirs: unknown = list?.directories, state = realPath(dirname(this.path));
    if (Buffer.byteLength(text) > LIST_MAX_BYTES || list?.version !== 1 || Object.keys(list).length !== 2 || !Array.isArray(dirs) ||
        new Set(dirs).size !== dirs.length || !dirs.every(dir => isBudgetDir(dir) && dir !== state)) return this.badList();
    return dirs;
  }

  /** Not the damaged spend file's refusal: this one carries no step. */
  private badList(cause?: unknown): never {
    throw new SpendCapError(`the list of purchase ledgers ${this.listPath} cannot be used; writes are blocked until a person has looked at it`,
      'purchase_budget_reconciliation_required', { cause });
  }

  /** Put a purchase wallet's folder on the list before its first debit. The caller holds this folder's lock. */
  private registerBudget(dir: string): void {
    const dirs = this.budgetDirs();
    // An entry that is there may be from a call that failed to save it.
    if (dirs.includes(dir)) return syncFile(this.listPath);
    const text = JSON.stringify({ version: 1, directories: [...dirs, dir] });
    this.parseList(text);
    saveFile(this.listPath, text);
  }

  /** The limits saved during onboarding. Unlike `userLimitOs`, a missing file refuses and each fault is named. */
  private requiredLimit(): { dailyCapOs: bigint; dailyPurchases?: number } {
    return this.savedLimit() ?? limitFault(`daily limit file ${this.limitPath} does not exist; purchases are blocked`, undefined, 'purchase_limit_missing');
  }

  private savedLimit(): { dailyCapOs: bigint; dailyPurchases?: number } | undefined {
    const path = this.limitPath, size = fileSize(path);
    const bad = (fault: string, options?: ErrorOptions): never => limitFault(`daily limit file ${path} ${fault}; purchases are blocked`, options);
    if (size === undefined) return undefined;
    if (size > LIMIT_MAX_BYTES) return bad(`is larger than ${LIMIT_MAX_BYTES} bytes`);
    let text: string, limit: unknown;
    try { text = readFileSync(path, 'utf8'); } catch (cause) { return bad('cannot be read', { cause }); }
    try { limit = JSON.parse(text); } catch { return bad('is not valid JSON'); }
    if (typeof limit !== 'object' || limit === null) return bad('is not a version 1 limit');
    const { version, setAt, dailyCapOs, dailyPurchases, ...rest } = limit as Record<string, unknown>;
    if (version !== 1 || !isIsoTime(setAt) || typeof dailyCapOs !== 'string' || !/^(0|[1-9][0-9]*)$/.test(dailyCapOs) || Object.keys(rest).length ||
        ('dailyPurchases' in limit && !(Number.isSafeInteger(dailyPurchases) && Number(dailyPurchases) >= 0))) return bad('is not a version 1 limit');
    return { dailyCapOs: BigInt(dailyCapOs), dailyPurchases: dailyPurchases as number | undefined };
  }

  private checkCap(spent: bigint, os: bigint, what: string, cap: bigint): void {
    if (spent + os > cap) {
      throw new SpendCapError(
        `${what} needs ${osToDem(os)} DEM but only ${osToDem(cap > spent ? cap - spent : 0n)} DEM of today's ${osToDem(cap)} DEM cap remains (DEMOS_DAILY_CAP_DEM)`,
        'purchase_budget_cap_exceeded',
      );
    }
  }

  /**
   * Exclusive lock across processes sharing the state dir (O_EXCL lock file). A held lock is
   * never removed because of its age; one left behind by a crashed process is removed by the human.
   */
  private withLock<T>(fn: () => T, until = Date.now() + 5_000): T {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const lock = `${this.path}.lock`;
    let fd: number | null = null;
    while (fd === null) {
      try {
        fd = openSync(lock, 'wx', 0o600);
      } catch (cause) {
        const errCode = (cause as NodeJS.ErrnoException)?.code;
        if (errCode !== 'EEXIST') {
          const kind =
            errCode === 'EACCES' || errCode === 'EPERM' ? 'no permission' :
            errCode === 'EROFS' ? 'read-only file system' :
            errCode === 'ENOSPC' || errCode === 'EDQUOT' ? 'disk full' :
            'failed to open';
          const detail = errCode ? `${kind} (${errCode})` : kind;
          throw new SpendCapError(
            `could not create spend ledger lock file ${basename(lock)}: ${detail}`,
            'purchase_budget_locked_reconcile_before_retry',
            { cause },
          );
        }
        if (Date.now() > until) {
          const warning =
            'spend ledger is locked by another process. If it stays locked, ask the person running the server to check ' +
            'that no other process uses the state directory and only then to remove the lock file themselves. ' +
            'For safety, do not delete it yourself.';
          const details = ` Server state directory ${dirname(this.path)} (lock file ${lock}).`;
          const message = warning + details;
          throw new SpendCapError(
            message.length <= LOCK_MESSAGE_LIMIT ? message : `${warning} The lock file is ${basename(lock)}.`,
            'purchase_budget_locked_reconcile_before_retry',
          );
        }
        const t = Date.now() + 25;
        while (Date.now() < t) {
          /* short spin; reserve is rare and quick */
        }
      }
    }
    try {
      return fn();
    } finally {
      try {
        const mine = fstatSync(fd);
        const named = lstatSync(lock);
        if (mine.ino === named.ino && mine.dev === named.dev) unlinkSync(lock);
      } catch {
        /* already gone or replaced */
      } finally {
        closeSync(fd);
      }
    }
  }

  /**
   * Run a debit under the lock of the state folder and then this ledger's own, with one deadline for both.
   * Every writer of that folder takes them in this order. A change that only lowers a total needs its own lock alone.
   */
  private withDebitLock<T>(fn: () => T): T {
    const until = Date.now() + 5_000, own = () => this.withLock(fn, until);
    return this.onboarding ? this.onboarding.withLock(own, until) : own();
  }

  /**
   * Check the daily limits and record the reservation atomically, under the cross-process lock
   * (call immediately before broadcast). Returns the reservation's id for `release`.
   * Throws SpendCapError when a limit is exceeded or a counted ledger is unreadable or inconsistent.
   */
  reserve(parts: ReservationParts, what: string): string {
    return this.withDebitLock(() => this.reserveLocked(parts, what));
  }

  /**
   * Close a reservation and free its parts except `kept`: the debit that stays charged,
   * each part limited to what that reservation holds. Frees only this reservation's own
   * remaining parts from the day it was made on. An id that is not open frees nothing.
   * While the clock is behind that day, throws a try-later SpendCapError and the reservation stays open.
   */
  release(id: string, kept: Partial<ReservationParts> = {}): void {
    this.withLock(() => {
      const f = this.read();
      const open = f.reservations ?? [];
      const record = open.find((r) => r.id === id);
      if (!record) return;
      const today = this.day();
      if (record.day > today) retryLater(today);
      const held = partsOf(record);
      const keptOs = PART_KEYS.reduce((sum, k) => sum + clampOs(kept[k] ?? 0n, held[k]), 0n);
      f.days[record.day] = (BigInt(f.days[record.day] ?? '0') - (totalOs(held) - keptOs)).toString();
      f.reservations = open.filter((r) => r !== record);
      this.write(f, today);
    });
  }

  /** Read a stage or return undefined if absent. Inconsistent ledgers throw SpendCapError. */
  keyed(key: string): KeyedReservation | undefined {
    return this.keyedAll().find(r => r.key === key);
  }

  /** Return all stages, including closed ones. Inconsistent ledgers throw SpendCapError. */
  keyedAll(): KeyedReservation[] {
    return this.read().keyedReservations ?? [];
  }

  /** Add a debit to the snapshot. Every debit is compared here, with the day, the ledgers and the limits as they are now. */
  private debit(f: LedgerFile, day: string, amount: bigint, what: string, purchaseId?: string): void {
    this.checkCombined(day, f, amount, what, purchaseId);
    this.onboarding?.registerBudget(realPath(dirname(this.path)));
    f.days[day] = (BigInt(f.days[day] ?? '0') + amount).toString();
  }

  /** Save the ledger as it stands once more, before a journal calls a recorded change done. Throws if it cannot be saved. */
  saveAgain(): void {
    this.withLock(() => syncFile(this.path));
  }

  /** Take and release the debit lock once without charging or writing. Throws SpendCapError if a lock is held. */
  checkDebitLock(): void {
    this.withDebitLock(() => undefined);
  }

  /**
   * Refuse with `purchase_reservation_day_changed` if the clock no longer shows `day`, the day a step checked.
   * A debit after midnight still joins the purchase's other stage on `day`, so one step charges one day.
   */
  private requireStepDay(f: LedgerFile, day: string, { key, purchaseId }: { key: string; purchaseId: string }): void {
    const other = f.keyedReservations?.some(r => r.purchaseId === purchaseId && r.key !== key && r.day === day);
    if (!other && this.day() !== day) refuse('purchase_reservation_day_changed');
  }

  /**
   * Reserve a stage once. Return its current record on replay or throw SpendCapError on conflict or refusal.
   * With `stepDay`, the day the caller checked, the debit is charged to that day or nothing is written.
   */
  reserveKeyed(key: string, parts: ReservationParts, what: string, stepDay?: string): KeyedReservation {
    return this.withDebitLock(() => {
      const f = this.read();
      const { purchaseId, stage } = decodeKey(key);
      if (!validParts(parts, stage) || totalOs(parts) === 0n) refuse();
      const records = f.keyedReservations ??= [];
      const previous = records.find(r => r.key === key);
      if (previous) {
        if (!equalParts(previous.parts, parts)) refuse('purchase_reservation_key_conflict');
        // The call that wrote this debit may have failed to save it. The same holds for a repeated settlement or move below.
        syncFile(this.path);
        return previous;
      }
      const day = stepDay ?? this.day();
      if (stepDay !== undefined) this.requireStepDay(f, day, { key, purchaseId });
      this.debit(f, day, totalOs(parts), what, purchaseId);
      const record: KeyedReservation = {
        key, purchaseId, stage, day, parts: { ...parts }, remaining: { ...parts },
        revision: 0, released: false, settlements: [], moves: [],
      };
      records.push(record);
      this.write(f, day);
      return record;
    });
  }

  /**
   * Set absolute retained amounts and return the stage. Invalid reductions or conflicting events throw SpendCapError,
   * and so does a new settlement while the clock is behind the charged day. A recorded one returns the stage again.
   */
  settle(key: string, settlementId: string, retained: ReservationParts, options: { release?: boolean }): KeyedReservation {
    return this.withLock(() => {
      const f = this.read();
      const r = requiredStage(f, key);
      if (!nonempty(settlementId) || !validParts(retained, r.stage) || !options) refuse();
      const { release = false } = options;
      if (typeof release !== 'boolean') refuse();
      const previous = r.settlements.find(s => s.id === settlementId);
      if (previous && equalParts(previous.retained, retained) && previous.released === release) {
        syncFile(this.path);
        return r;
      }
      if (previous || r.moves.some(m => m.id === settlementId)) refuse('purchase_reservation_id_conflict');
      if (r.released) refuse('purchase_reservation_released');
      const prior = r.remaining;
      if (increases(retained, prior) || (!release && !equalParts(retained, prior))) refuse('purchase_reservation_invalid_retention');
      const today = this.day();
      if (r.day > today) retryLater(today);
      const difference = totalOs(prior) - totalOs(retained);
      f.days[r.day] = (BigInt(f.days[r.day] ?? '0') - difference).toString();
      r.remaining = { ...retained };
      r.released = release;
      r.settlements.push({ id: settlementId, revision: ++r.revision, prior, retained: r.remaining, released: release });
      this.write(f, today);
      return r;
    });
  }

  /**
   * Move an open debit to today once. Return the stage or throw SpendCapError if the move is refused.
   * With `stepDay`, the day the caller checked, the debit moves to that day or nothing is written. A clock behind it refuses.
   */
  rollover(key: string, moveId: string, stepDay?: string): KeyedReservation {
    return this.withDebitLock(() => {
      const f = this.read();
      const r = requiredStage(f, key);
      if (!nonempty(moveId)) refuse();
      if (r.released) refuse('purchase_reservation_released');
      if (r.settlements.some(s => s.id === moveId)) refuse('purchase_reservation_id_conflict');
      const toDay = stepDay ?? this.day(), fromDay = r.day;
      if (r.moves.some(m => m.id === moveId) || toDay === fromDay) {
        syncFile(this.path);
        return r;
      }
      if (stepDay !== undefined) {
        const today = this.day();
        if (today < toDay) retryLater(today);
        this.requireStepDay(f, toDay, r);
      }
      if (toDay < fromDay) refuse();
      const amountOs = totalOs(r.remaining);
      this.debit(f, toDay, amountOs, 'rollover', r.purchaseId);
      f.days[fromDay] = (BigInt(f.days[fromDay] ?? '0') - amountOs).toString();
      r.moves.push({ id: moveId, revision: ++r.revision, fromDay, toDay, amountOs });
      r.day = toDay;
      this.write(f, toDay);
      return r;
    });
  }

  /** Return today's covered revision or throw SpendCapError without acquiring the writer lock. */
  egressSnapshot(key: string, stage: ReservationStage): { day: string; revision: number } {
    return this.covered(this.read(), key, stage);
  }

  private covered(f: LedgerFile, key: string, stage: ReservationStage): { day: string; revision: number } {
    const r = f.keyedReservations?.find(row => row.key === key);
    if (!r || r.stage !== stage) refuse();
    const today = this.day();
    if (r.day > today) retryLater(today);
    if (r.day < today) refuse('purchase_reservation_day_changed');
    if (r.released || !equalParts(r.remaining, r.parts) || totalOs(r.remaining) === 0n) refuse();
    return { day: r.day, revision: r.revision };
  }

  /** Reread coverage synchronously and throw SpendCapError if the step's snapshot is stale or a limit no longer covers its day. */
  stillCovers(key: string, stage: ReservationStage, snapshot: { day: string; revision: number }): void {
    const f = this.read(), current = this.covered(f, key, stage);
    if (current.day !== snapshot.day) refuse('purchase_reservation_day_changed');
    if (current.revision !== snapshot.revision) refuse();
    this.checkCombined(current.day, f, 0n, stage, decodeKey(key).purchaseId, true);
  }

  /**
   * Persist the ledger, retaining yesterday for small backward clock steps across UTC midnight.
   * Removing an older total closes its day. A file that records a closed day is written as version 2.
   */
  private write(f: LedgerFile, today: string): void {
    const yesterday = new Date(`${today}T00:00:00.000Z`);
    yesterday.setUTCDate(yesterday.getUTCDate() - 1);
    const oldestSettledDay = yesterday.toISOString().slice(0, 10);
    const openDays = new Set((f.reservations ?? []).map((r) => r.day));
    for (const r of f.keyedReservations ?? []) {
      openDays.add(r.day);
      for (const move of r.moves) openDays.add(move.fromDay);
    }
    for (const d of Object.keys(f.days)) {
      if (d >= oldestSettledDay || openDays.has(d)) continue;
      delete f.days[d];
      if (d > (f.prunedThrough ?? '')) f.prunedThrough = d;
    }
    for (const d of Object.keys(f.sends ?? {})) if (f.days[d] === undefined) delete f.sends?.[d];
    if (closedThrough(f)) f.version = 2;
    saveFile(this.path, JSON.stringify(f, (_, v: unknown) => typeof v === 'bigint' ? v.toString() : v, 2));
  }

  private reserveLocked(parts: ReservationParts, what: string, repeat = false): string {
    if (PART_KEYS.some((k) => parts[k] < 0n)) throw new SpendCapError('negative spend');
    const f = this.read();
    const day = this.day();
    const sent = sendsOn(f, day);
    this.debit(f, day, totalOs(parts), what);
    if (this.onboarding && what === 'purchase') {
      // A purchase is charged to the day it was compared with. On a new day no debit is written and all is checked again, once.
      this.checkPurchase(totalOs(parts), what, day);
      if (this.day() !== day) {
        if (repeat) refuse('purchase_reservation_day_changed');
        return this.reserveLocked(parts, what, true);
      }
    }
    // A day whose count is unknown stays unknown: starting at one would hide what an older version debited.
    if (sent !== undefined) f.sends = { ...f.sends, [day]: sent + 1 };
    const id = randomUUID();
    f.reservations = [...(f.reservations ?? []), { id, day, priceOs: parts.priceOs.toString(), networkFeeOs: parts.networkFeeOs.toString(), storageFeeOs: parts.storageFeeOs.toString() }];
    this.write(f, day);
    return id;
  }
}
