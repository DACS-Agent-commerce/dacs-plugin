import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditDeferredPasses } from '../scripts/audit-deferred-passes.mjs';
import { judge, readExpected } from '../scripts/run-test-files.mjs';

const path = name => fileURLToPath(new URL('../' + name, import.meta.url));
const read = name => JSON.parse(readFileSync(path(name)));
const fixture = 'test/fixtures/deferred-pass-allowlist.json';
const frozen = 'deferred-pass-allowlist-frozen.json';
const revisions = 'test/fixtures/deferred-pass-revisions.json';
const { rows } = read(fixture);
// These tests replay the states before the launcher's rows were retired, so those rows count as listed here.
const isRetired = entry => entry.kind === 'retired-row';
const retiredRows = read(revisions).revisions.filter(isRetired).map(entry => rows.find(row => row.file === entry.file && row.test === entry.test));
const committed = [...read('test/expected-until-card.json'), ...retiredRows];
const owners = new Map([
  ['test/agreement-create-delivery.test.mjs', 'the purchase delivery work'],
  ['test/composition-sdk.test.mjs', 'the composition work'],
  ['test/start-listing-verified.test.mjs', 'the listing start work'],
]);
const same = (a, b) => a.file === b.file && a.test === b.test;
const has = (list, row) => list.some(entry => same(entry, row));
const original = read('test/fixtures/' + frozen).rows.filter(row => owners.has(row.file));
const owned = rows.filter(row => has(original, row));
const delivery = owned.filter(row => row.file === 'test/agreement-create-delivery.test.mjs');
const [first, second, third, fourth] = delivery;
const start = owned.find(row => row.file === 'test/start-listing-verified.test.mjs');
const transition = rows.find(row => row.file === 'test/agreement-create-evidence.test.mjs');
const retirement = rows.find(row => row.file === first.file && !has(delivery, row));
const BROWSER_GROUP_1_KEYS = new Set([
  ['test/browser/embedded-wallet-portal.browser.test.mjs', 'opt-in: a deliberate embedded choice survives later extension discovery; real SDK import; payments stay unavailable and no live transaction is attempted [browser-real + sdk-real + SIMULATED extension]'],
  ['test/browser/overnight-core-identity.browser.test.mjs', 'P5 [browser-real, C1 wording] simulated profile: sign-in, wallet link, purchase approval and status pages are headed and labelled SIMULATED; nothing says testnet without "not"'],
  ['test/browser/overnight-core-identity.browser.test.mjs', 'D1 [browser-real, accepting control] default profile: the existing wording is unchanged'],
  ['test/browser/portal.browser.test.mjs', 'OAuth account linking through the portal with a simulated wallet'],
  ['test/browser/portal.browser.test.mjs', 'embedded wallet without writes: the payment refusal does not point to an installed extension, which cannot pay either'],
].map(pair => JSON.stringify(pair)));
const browserGroup1 = rows.filter(row => BROWSER_GROUP_1_KEYS.has(JSON.stringify([row.file, row.test])));
const browserHeld = rows.filter(row => row.file.startsWith('test/browser/') && !BROWSER_GROUP_1_KEYS.has(JSON.stringify([row.file, row.test])));

function checkLines(row, registry, text) {
  const name = '`' + row.file + '` — ' + row.test + ' — ';
  const lines = text.split('\n');
  const bullets = lines.filter(line => line.startsWith('- ' + name));
  const deferred = lines.filter(line => line.startsWith('Deferred: ' + name));
  const entry = registry.find(item => same(item, row));
  if (!entry) return assert.equal(bullets.length + deferred.length, 0, 'removed row: ' + row.test);
  assert.equal(bullets.length, 1, 'missing or repeated bullet: ' + row.test);
  assert.ok(deferred.length, 'missing title: ' + row.test);
  assert.equal(deferred.length, 1, 'duplicate line');
  const [line] = deferred;
  assert.ok(line.startsWith('Deferred: ' + name + 'fails with ' + entry.expect + ' — '), 'missing cause');
  assert.doesNotMatch(line.split(' — owned by ').at(-1), /\b[A-Z]+\d+[a-z0-9]*\b/, 'card code');
  assert.equal(line, 'Deferred: ' + name + 'fails with ' + entry.expect + ' — owned by ' + owners.get(row.file), 'missing owner');
}

test('a delivery or composition row that is still in the registry is named in the CI list with its exact title, its failure cause and its plain owner phrase, and a removed row has no such line', () => {
  const text = readFileSync(path('docs/CI.md'), 'utf8');
  assert.equal(owned.length, 8);
  for (const row of owned) checkLines(row, committed, text);
});

test('a deferred line that leaves out the exact title, the cause or the owner phrase, that carries a card code, or that names a row the registry no longer holds, is refused', () => {
  const name = '`' + first.file + '` — ' + first.test + ' — ';
  const owner = owners.get(first.file);
  const line = 'Deferred: ' + name + 'fails with ' + first.expect + ' — owned by ' + owner;
  const check = text => checkLines(first, [first], '- ' + name + 'listed\n' + text);
  check(line);
  assert.throws(() => check(line.replace(first.test, '')), /missing title/);
  assert.throws(() => check(line.replace(first.expect, '')), /missing cause/);
  assert.throws(() => check(line.replace(owner, '')), /missing owner/);
  assert.throws(() => check(line.replace(owner, first.card)), /card code/);
  assert.throws(() => checkLines(first, [], line), /removed row/);
  assert.throws(() => check(line + '\n' + line), /duplicate line/);
});

function checkTitle(row, source) {
  const calls = source.matchAll(/^\s*(?:t\.)?test\(\s*(['"`])(.+?)\1\s*,/gm);
  assert.equal([...calls].filter(match => match[2] === row.test).length, 1, row.test);
}

test("every removed row's exact title is the whole name of exactly one test in its file, and a longer test name that starts with it does not count", () => {
  for (const file of owners.keys()) {
    const source = readFileSync(path(file), 'utf8');
    for (const row of owned.filter(item => item.file === file)) checkTitle(row, source);
  }
  assert.throws(() => checkTitle(first, 'test("' + first.test + ' again", () => {});'), assert.AssertionError);
});

const fail = { pass: 0, fail: 1, skip: 0, todo: 0, cancel: 0 };
const pass = { ...fail, pass: 1, fail: 0 };
const identity = ({ file, test, card }) => ({ file, test, card });
const outcome = counts => counts && Object.keys(fail).every(key => counts[key] === fail[key]) ? 'failed' :
  counts && Object.keys(pass).every(key => counts[key] === pass[key]) ? 'passed' : 'unproved';

const replayRows = rows.filter(row => row.card === 'P41d4r');

function syntheticRegistry(passed) {
  const others = list => list.filter(row => !has(owned, row) && !has(browserGroup1, row) && !has(replayRows, row));
  const registry = committed.filter(row => !has(passed, row)).map(row => ({ ...row }));
  for (const row of browserGroup1) {
    assert.equal(has(committed, row), false, row.test);
    registry.push({ ...row });
  }
  for (const row of replayRows) {
    assert.equal(has(committed, row), false, row.test);
    if (!has(passed, row)) registry.push({ ...row });
  }
  for (const row of owned) if (!has(passed, row) && !has(registry, row)) registry.push({ ...row });
  assert.deepEqual(others(registry), others(committed));
  for (const row of rows) assert.equal(has(registry, row), !has(passed, row), row.test);
  return registry;
}

function example(t, passed) {
  const dir = mkdtempSync(join(tmpdir(), 'disposition-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  copyFileSync(path('test/fixtures/' + frozen), join(dir, frozen));
  const paths = { resultsPath: join(dir, 'events'), registryPath: join(dir, 'registry'),
    revisionsPath: join(dir, 'revisions'), fixturePath: join(dir, 'fixture') };
  const registry = syntheticRegistry(passed);
  const lines = new Map();
  for (const row of rows) {
    if (!lines.has(row.file)) lines.set(row.file, { file: row.file, exit: 0, events: {} });
    const line = lines.get(row.file);
    line.events[row.test] = has(passed, row) ? pass : fail;
    if (!has(passed, row)) line.exit = 1;
  }
  const current = read(fixture), log = read(revisions);
  log.revisions = log.revisions.filter(entry => !isRetired(entry));
  const audit = (overrides = {}) => {
    writeFileSync(paths.resultsPath, [...lines.values()].map(line => JSON.stringify(line)).join('\n') + '\n');
    writeFileSync(paths.registryPath, JSON.stringify(registry));
    writeFileSync(paths.fixturePath, JSON.stringify(current));
    writeFileSync(paths.revisionsPath, JSON.stringify(log));
    return auditDeferredPasses({ ...paths, ...overrides });
  };
  const accepted = state => assert.deepEqual(audit(), { state, absent: passed.map(identity), problems: [] });
  const refused = problem => {
    const result = audit();
    assert.equal(result.state, null);
    assert.ok(result.problems.includes(problem), result.problems.join('\n'));
  };
  return { registry, lines, line: lines.get(first.file), paths, current, log, audit, accepted, refused };
}

const missing = (row, kind = 'failure') => 'Expected one ' + kind + ' and a valid exit for ' + row.file + ': ' + row.test;
function setEvent(line, row, counts) {
  if (counts) line.events[row.test] = counts;
  else delete line.events[row.test];
}

test('the audit accepts removing a group when each test passes once and a listed failure explains the file exit, and rejects incomplete proof', t => {
  const full = () => example(t, delivery);
  const proof = full();
  proof.accepted('B');
  assert.equal(proof.line.exit, 1);
  assert.deepEqual(proof.line.events[retirement.test], fail);
  const partial = full();
  partial.registry.push(...delivery.slice(1));
  partial.refused(missing(second));
  for (const counts of [null, { ...fail, fail: 0, skip: 1 }, { ...pass, fail: 1 }, { ...pass, pass: 2 }]) {
    const w = full();
    setEvent(w.line, first, counts);
    w.refused(missing(first, 'pass'));
  }
  const unexplained = full();
  unexplained.line.events[retirement.test] = { ...fail, fail: 0 };
  unexplained.refused(missing(first, 'pass'));
  for (const row of [start, retirement]) {
    const w = full();
    w.registry.splice(w.registry.findIndex(item => same(item, row)), 1);
    if (row === start) delete w.lines.get(row.file).events[row.test];
    w.refused(missing(row, 'pass'));
  }
  for (const counts of [null, { ...fail, fail: 0, cancel: 1 }, { ...fail, fail: 2 }]) {
    const w = full();
    setEvent(w.lines.get(transition.file), transition, counts);
    w.refused(missing(transition));
  }
});

test('when every group fails at the pin, the audit of the unchanged registry is the all-rows-live state with nothing absent, and not the state of a removed group', t => {
  const disposition = result => result.absent.length ? 'removal' : 'no row proved';
  const live = example(t, []), group = example(t, delivery);
  live.accepted('A');
  group.accepted('B');
  assert.equal(disposition(live.audit()), 'no row proved');
  assert.equal(disposition(group.audit()), 'removal');
});

function classify({ line, registry }) {
  const failures = Object.entries(line.events).filter(([, counts]) => counts.fail || counts.cancel);
  if (line.exit !== (failures.length ? 1 : 0) || failures.some(([test]) => !has(registry, { file: line.file, test }))) return 'unexplained exit';
  return delivery.map(row => outcome(line.events[row.test]));
}

const mixed = [first, third];
test('when one row of a file passes and its sibling fails, the audit accepts the candidate that leaves out only the passed row and the failing row stays in the registry', t => {
  const proof = example(t, mixed);
  proof.accepted('B');
  assert.deepEqual(classify(proof), ['passed', 'failed', 'passed', 'failed']);
  for (const row of [second, fourth, retirement]) {
    assert.deepEqual(proof.registry.find(item => same(item, row)), row);
    assert.deepEqual(proof.line.events[row.test], fail);
  }
  for (const listed of [[third], mixed]) {
    const w = example(t, mixed);
    w.registry.push(...listed);
    w.refused(missing(third));
  }
  for (const change of [
    w => { w.registry.splice(w.registry.findIndex(item => same(item, second)), 1); },
    w => { w.line.events.unlisted = fail; },
    w => { w.line.exit = 2; },
    w => { delete w.line.exit; },
    ...[pass, null].map(counts => w => {
      for (const row of [second, fourth]) setEvent(w.line, row, counts);
      w.line.events[retirement.test] = { ...fail, fail: 0 };
    }),
  ]) {
    const w = example(t, mixed);
    change(w);
    assert.equal(classify(w), 'unexplained exit');
    w.refused(w.line.exit === undefined ? 'Invalid results line' : missing(first, 'pass'));
    if (!has(w.registry, second)) w.refused(missing(second, 'pass'));
  }
  proof.line.exit = 0;
  assert.equal(classify(proof), 'unexplained exit');
  proof.line.exit = 1;
  proof.line.events[first.test] = { ...fail, fail: 0, skip: 1 };
  assert.equal(classify(proof)[0], 'unproved');
});

function verdict(row, error, expected) {
  const failures = error ? [{ test: row.test, error }] : [];
  return judge(row.file, { seen: [row.test], failures, passing: [], exit: failures.length }, new Map(), expected);
}

test('a mixed file with a changed closed failure cause needs the matching expectation in all three candidate files', t => {
  const cause = second.expect.includes('tp1_connection_unverified') ? 'transport_closed' : 'tp1_connection_unverified';
  const message = 'profile_not_admitted: ' + cause + ' from @kynesyslabs/dacs-client@0.1.0-alpha.0';
  const w = example(t, mixed);
  const entry = w.registry.find(row => same(row, second));
  function check(expect, error) {
    writeFileSync(w.paths.registryPath, JSON.stringify(w.registry.map(row => row === entry ? { ...row, expect } : row)));
    const expected = readExpected(w.paths.registryPath);
    assert.deepEqual(verdict(second, error, expected).expectedUntilCard, [second.test]);
    assert.equal(expect, error);
  }
  assert.throws(() => check(cause, cause), /Invalid expected/);
  assert.throws(() => check(message, cause), assert.AssertionError);
  check(message, message);
  const current = w.current.rows.find(row => same(row, second));
  entry.expect = current.expect = message;
  const revision = { kind: 'expect-revision', ...identity(second), old: second.expect, new: message, reason: 'Observed submission refusal' };
  w.log.revisions.push(revision);
  w.accepted('B');
  for (const row of [entry, current]) {
    row.expect = second.expect;
    assert.equal(w.audit().state, null);
    row.expect = message;
  }
  w.log.revisions.pop();
  assert.equal(w.audit().state, null);
  for (const edit of [{ old: message }, { new: second.expect }, { test: first.test }]) {
    w.log.revisions.push({ ...revision, ...edit });
    assert.equal(w.audit().state, null);
    w.log.revisions.pop();
  }
  w.log.revisions.push(revision);
  for (const overrides of [{ fixturePath: path(fixture) }, { revisionsPath: path(revisions) }]) assert.equal(w.audit(overrides).state, null);
});

test('a browser row that was skipped, is todo, was cancelled, passed, ran twice, is missing or whose file did not exit is refused under its exact title, and a failure without its recorded cause is a new failure', t => {
  assert.deepEqual([browserGroup1.length, browserHeld.length], [5, 14]);
  const w = example(t, [fourth]);
  w.accepted('B');
  const expected = readExpected(w.paths.registryPath);
  for (const row of browserHeld) {
    const line = w.lines.get(row.file);
    for (const counts of [null, pass, { ...fail, fail: 2 }, ...['skip', 'todo', 'cancel'].map(key => ({ ...fail, fail: 0, [key]: 1 }))]) {
      setEvent(line, row, counts);
      w.refused(missing(row));
    }
    setEvent(line, row, fail);
    line.exit = null;
    w.refused(missing(row));
    line.exit = 1;
    assert.deepEqual(verdict(row, row.expect, expected).expectedUntilCard, [row.test]);
    assert.deepEqual(verdict(row, 'failed running before hook', expected).newFailures, [row.test]);
    assert.ok(verdict(row, null, expected).expectedNowPassing.includes(row.test));
  }
  for (const row of browserGroup1) {
    w.registry.splice(w.registry.findIndex(entry => same(entry, row)), 1);
    const line = w.lines.get(row.file);
    setEvent(line, row, pass);
    if (!Object.values(line.events).some(event => event.fail)) line.exit = 0;
  }
  assert.deepEqual(w.audit(), { state: 'B', absent: [fourth, ...browserGroup1].map(identity), problems: [] });
  for (const row of browserHeld) {
    w.registry.splice(w.registry.findIndex(entry => same(entry, row)), 1);
    const line = w.lines.get(row.file);
    setEvent(line, row, pass);
    line.exit = 0;
  }
  w.refused('Invalid removal from browser');
});

// The event counts do not say why a live test failed. Use the verdict from the same run.
function requireLiveCauses(live, verdicts, expected) {
  for (const row of live) {
    const matches = verdicts.filter(result => result.file === row.file);
    assert.equal(matches.length, 1, row.file);
    const [result] = matches;
    assert.equal(result.expectedUntilCard.filter(title => title === row.test).length, 1, row.test);
    const failures = result.failures.filter(failure => failure.test === row.test);
    const checked = judge(row.file, { failures, seen: [row.test], passing: [], exit: result.exit }, new Map(), expected);
    assert.deepEqual(checked.expectedUntilCard, [row.test]);
  }
}

test('removal requires one matching failure cause for every live fixture title even when its failure event is unchanged', t => {
  const w = example(t, [fourth]);
  w.accepted('B');
  const expected = readExpected(w.paths.registryPath);
  const live = rows.filter(row => has(w.registry, row));
  const results = [...w.lines.values()].map(({ file, exit }) => {
    const entries = live.filter(row => row.file === file);
    const failures = entries.map(({ test, expect }) => ({ test, error: expect }));
    const passing = file === fourth.file ? [fourth.test] : [];
    return { file, exit, failures, passing, seen: [...entries.map(row => row.test), ...passing] };
  });
  const judgeAll = () => results.map(result => ({ ...result, ...judge(result.file, result, new Map(), expected) }));
  requireLiveCauses(live, judgeAll(), expected);
  for (const row of [transition, retirement]) {
    const failure = results.find(result => result.file === row.file).failures.find(item => item.test === row.test);
    const stale = judgeAll();
    failure.error = 'a different refusal';
    assert.throws(() => requireLiveCauses(live, stale, expected), assert.AssertionError);
    assert.throws(() => requireLiveCauses(live, judgeAll(), expected), assert.AssertionError);
    w.accepted('B');
    failure.error = row.expect;
    const duplicate = judgeAll();
    duplicate.find(result => result.file === row.file).expectedUntilCard.push(row.test);
    assert.throws(() => requireLiveCauses(live, duplicate, expected), assert.AssertionError);
  }
});
