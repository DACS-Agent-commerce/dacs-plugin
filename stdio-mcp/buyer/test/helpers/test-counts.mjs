// Counts what the test hooks of one child process see and keeps the requests in order. The hooks write, a test reads.
// Each file is written whole under another name and then renamed, so a reader never meets half of one.
import {existsSync, readFileSync, renameSync, writeFileSync} from 'node:fs';

const MAX_EVENTS = 10_000;
const isText = value => typeof value === 'string' && value !== '', isFlag = value => typeof value === 'boolean';
const isCount = value => Number.isSafeInteger(value) && value >= 0;

/** True for a plain object with exactly the members of `checks`, each of which passes its check. */
function hasShape(value, checks) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join() === Object.keys(checks).sort().join()
    && Object.entries(checks).every(([name, check]) => check(value[name]));
}
const COUNTS = {artifactSignatures: isCount, rpcAuthenticatedRequests: isCount, dispatches: value => hasShape(value, {confirm: isCount, broadcast: isCount}),
  unexpectedRequests: value => Array.isArray(value) && value.every(isText)};
const EVENTS = {request: {channel: value => ['node', 'directory', 'seller'].includes(value), name: isText, authenticated: isFlag}, network: {target: isText}, staging: {tool: isText}};
const isEvent = (event, index) => Object.hasOwn(EVENTS, event?.kind) && hasShape(event, {seq: value => value === index + 1, kind: isText, ...EVENTS[event.kind]});
const LOG = {armed: value => hasShape(value, {network: isFlag, staging: isFlag, seller: isFlag}),
  events: value => Array.isArray(value) && value.length <= MAX_EVENTS && value.every(isEvent)};

function read(path, checks, what) {
  const value = JSON.parse(readFileSync(path, 'utf8'));
  if (!hasShape(value, checks)) throw new Error(`malformed ${what}`);
  return value;
}
/** Returns `{artifactSignatures, rpcAuthenticatedRequests, dispatches: {confirm, broadcast}, unexpectedRequests}`. Throws for a missing or malformed file. */
export const readBuyerTestCounts = countsPath => read(countsPath, COUNTS, 'test counts');
/** Returns `{armed: {network, staging, seller}, events}`. `armed` says which of them are recorded. Throws for a missing, malformed or gapped file. */
export const readBuyerTestEvents = countsPath => read(`${countsPath}.events`, LOG, 'test events');

const counts = {artifactSignatures: 0, rpcAuthenticatedRequests: 0, dispatches: {confirm: 0, broadcast: 0}, unexpectedRequests: []};
const log = {armed: {network: false, staging: false, seller: false}, events: []};
let path;

function save(target, value) {
  writeFileSync(`${target}.tmp`, JSON.stringify(value));
  renameSync(`${target}.tmp`, target);
}
function saveCounts() {
  if (path === undefined) throw new Error('test counts are not open');
  save(path, counts);
}

/** Writes the zero counts and the empty list once for all hooks of this process. A counts file or a request list that is there already belongs to another process and is refused. */
export function openBuyerTestCounts() {
  if (path !== undefined) return;
  const named = process.env.DACS_BUYER_TEST_COUNTS;
  if (process.env.NODE_ENV !== 'test' || !named || existsSync(named) || existsSync(`${named}.events`)) throw new Error('test counts refused');
  path = named;
  save(`${path}.events`, log);
  saveCounts();
}

/** Counts one ordinary message that the client's signing gate hands to a signer. */
export function countOrdinaryMessage() {
  counts.artifactSignatures++;
  saveCounts();
}

/** Counts one node request: with signed headers, as a `'confirm'` or `'broadcast'` of a transaction, as both or as neither. Any other stage is refused and counts nothing. */
export function countNodeRequest({authenticated, stage}) {
  if (stage !== undefined && !Object.hasOwn(counts.dispatches, stage)) throw new Error('unknown stage of a node request');
  if (authenticated) counts.rpcAuthenticatedRequests++;
  if (stage !== undefined) counts.dispatches[stage]++;
  saveCounts();
}

/** Records a request that no double answers. `name` holds no query, body, header or key. */
export function recordUnexpectedRequest(name) {
  counts.unexpectedRequests.push(name);
  saveCounts();
}

/** Says that `network`, `staging` or `seller` events are recorded from now on. */
export function armBuyerTestEvents(name) {
  if (path === undefined) throw new Error('test counts are not open');
  log.armed[name] = true;
  save(`${path}.events`, log);
}

/** Adds one event to the list under the next number. A list over its limit ends the process. */
export function recordBuyerTestEvent(event) {
  if (path === undefined) throw new Error('test counts are not open');
  log.events.push({seq: log.events.length + 1, ...event});
  if (!LOG.events(log.events)) {
    process.stderr.write('a test event is malformed or one too many\n');
    process.exit(1);
  }
  save(`${path}.events`, log);
}
