import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditDeferredPasses } from '../scripts/audit-deferred-passes.mjs';

const script = fileURLToPath(new URL('../scripts/audit-deferred-passes.mjs', import.meta.url));
const frozenFile = 'deferred-pass-allowlist-frozen.json';
const frozen = readFileSync(new URL('./fixtures/' + frozenFile, import.meta.url));
const read = path => JSON.parse(readFileSync(new URL(path, import.meta.url)));
const baseline = JSON.parse(frozen).rows;
const delivery = baseline.filter(row => row.card === 'P41d');
const transitions = baseline.filter(row => row.file === 'test/agreement-create-evidence.test.mjs');
const browser = baseline.filter(row => row.card === 'P42aa2b');
const BROWSER_GROUP_1_KEYS = new Set([
  ['test/browser/embedded-wallet-portal.browser.test.mjs', 'opt-in: a deliberate embedded choice survives later extension discovery; real SDK import; payments stay unavailable and no live transaction is attempted [browser-real + sdk-real + SIMULATED extension]'],
  ['test/browser/overnight-core-identity.browser.test.mjs', 'P5 [browser-real, C1 wording] simulated profile: sign-in, wallet link, purchase approval and status pages are headed and labelled SIMULATED; nothing says testnet without "not"'],
  ['test/browser/overnight-core-identity.browser.test.mjs', 'D1 [browser-real, accepting control] default profile: the existing wording is unchanged'],
  ['test/browser/portal.browser.test.mjs', 'OAuth account linking through the portal with a simulated wallet'],
  ['test/browser/portal.browser.test.mjs', 'embedded wallet without writes: the payment refusal does not point to an installed extension, which cannot pay either'],
].map(pair => JSON.stringify(pair)));
const browserGroup1 = browser.filter(row => BROWSER_GROUP_1_KEYS.has(JSON.stringify([row.file, row.test])));
const browserHeld = browser.filter(row => !BROWSER_GROUP_1_KEYS.has(JSON.stringify([row.file, row.test])));
const fail = { pass: 0, fail: 1, skip: 0, todo: 0, cancel: 0 };
const pass = { ...fail, pass: 1, fail: 0 };
const identity = ({ file, test, card }) => ({ file, test, card });
const same = (a, b) => a.file === b.file && a.test === b.test;
const isRetired = entry => entry.kind === 'retired-row';
const encode = lines => lines.map(line => JSON.stringify(line)).join('\n') + '\n';

function setup(t, { later = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'deferred-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const paths = { resultsPath: join(dir, 'events'), fixturePath: join(dir, 'fixture'),
    registryPath: join(dir, 'registry'), revisionsPath: join(dir, 'revisions') };
  const frozenPath = join(dir, frozenFile);
  writeFileSync(frozenPath, frozen);
  const fixture = read('./fixtures/deferred-pass-allowlist.json');
  const log = read('./fixtures/deferred-pass-revisions.json');
  const registry = read('./expected-until-card.json');
  // These tests replay the states before the launcher's rows were retired; the retirement has a test of its own.
  const retired = log.revisions.filter(isRetired);
  assert.equal(retired.length, 10);
  log.revisions = log.revisions.filter(entry => !isRetired(entry));
  const missing = fixture.rows.filter(row => !registry.some(item => same(item, row)));
  const expectedMissing = fixture.rows.filter(row => row.card !== 'P42aa2b' || BROWSER_GROUP_1_KEYS.has(JSON.stringify([row.file, row.test])) || retired.some(item => same(item, row)));
  assert.deepEqual(missing.map(identity), expectedMissing.map(identity));
  registry.push(...missing.map(row => ({ ...row })));
  const added = log.revisions.find(entry => entry.stage === 't27w');
  if (!later && added) {
    for (const rows of [registry, fixture.rows, log.revisions]) {
      for (const row of rows.filter(row => same(row, added))) rows.splice(rows.indexOf(row), 1);
    }
  }
  const lines = new Map();
  function include(row) {
    if (!lines.has(row.file)) lines.set(row.file, { file: row.file, exit: 1, events: Object.create(null) });
    lines.get(row.file).events[row.test] = { ...fail };
  }
  fixture.rows.forEach(include);
  function add(stage, file, title) {
    const row = { ...transitions[0], file, test: title };
    log.revisions.push({ kind: 'added-merged-row', stage, ...identity(row), old: null, new: row, reason: 'New test in the registry' });
    fixture.rows.push(row);
    registry.push({ ...row });
    include(row);
    return row;
  }
  function remove(...rows) {
    for (const row of rows) {
      const index = registry.findIndex(item => same(item, row));
      assert.notEqual(index, -1);
      registry.splice(index, 1);
      const line = lines.get(row.file);
      line.events[row.test] = { ...pass };
      if (!Object.values(line.events).some(event => event.fail)) line.exit = 0;
    }
  }
  function save() {
    writeFileSync(paths.fixturePath, JSON.stringify(fixture));
    writeFileSync(paths.registryPath, JSON.stringify(registry));
    writeFileSync(paths.revisionsPath, JSON.stringify(log));
    writeFileSync(paths.resultsPath, encode([...lines.values()]));
  }
  function audit() {
    save();
    return auditDeferredPasses(paths);
  }
  function accepted(state, removed = []) {
    const absent = fixture.rows.filter(row => removed.some(item => same(row, item))).map(identity);
    assert.deepEqual(audit(), { state, absent, problems: [] });
  }
  function refused(row) {
    const result = audit();
    assert.equal(result.state, null);
    assert.ok(result.problems.length);
    if (row) assert.ok(result.problems.some(text => text.includes(row.file) && text.includes(row.test)), result.problems.join('\n'));
  }
  return { paths, dir, frozenPath, lines, registry, fixture, log, add, remove, save, accepted, refused, wallet: added?.new };
}

test('the frozen fixture holds exactly 32 six-field rows with unique identities, five of them client-transition rows, and hashes to its recorded digest', t => {
  assert.deepEqual([baseline.length, delivery.length, transitions.length, browser.length], [32, 8, 5, 19]);
  assert.equal(new Set(baseline.map(row => JSON.stringify([row.file, row.test]))).size, 32);
  for (const row of baseline) {
    assert.deepEqual(Object.keys(row), ['file', 'test', 'expect', 'card', 'issue', 'reason']);
    assert.ok(Object.values(row).every(value => typeof value === 'string'));
  }
  assert.equal(createHash('sha256').update(frozen).digest('hex'), 'dfb9254115c5ad0ebaae92bea8ba7f0703b3fc154bba3d6258ef4f8b6e9c3a80');
  const w = setup(t);
  writeFileSync(w.frozenPath, frozen + ' ');
  w.refused();
});

test('a retired browser row is accepted only while it is neither listed nor run, and only with its exact card and recorded cause', t => {
  const retire = row => ({ kind: 'retired-row', ...identity(row), old: row.expect, new: null, reason: 'The feature was removed' });
  const [row, other] = browserHeld;
  function retiredSetup(entry = retire(row)) {
    const w = setup(t);
    w.log.revisions.push(entry);
    w.registry.splice(w.registry.findIndex(item => same(item, row)), 1);
    delete w.lines.get(row.file).events[row.test];
    return w;
  }
  const good = retiredSetup();
  good.accepted('A', [row]);
  good.lines.get(row.file).events[row.test] = { ...pass };
  good.refused(row);
  const listed = retiredSetup();
  listed.registry.push({ ...row });
  listed.refused(row);
  const more = retiredSetup();
  more.registry.splice(more.registry.findIndex(item => same(item, other)), 1);
  more.refused(other);
  for (const change of [{ card: 'P41d' }, { old: row.expect + ' ' }, { new: row.expect }, { test: 'unknown' }]) retiredSetup({ ...retire(row), ...change }).refused();
  const twice = retiredSetup();
  twice.log.revisions.push(retire(row));
  twice.refused();
  const outside = setup(t);
  outside.log.revisions.push(retire(outside.fixture.rows.find(item => item.file === delivery[0].file && item.test === delivery[0].test)));
  outside.refused();
});

test('state A: every fixture row live with one exact failure and a non-null file exit is accepted', t => {
  const w = setup(t);
  w.accepted('A');
  w.remove(browserHeld[0]);
  w.refused();
  const g1 = setup(t);
  g1.remove(browserGroup1[0]);
  g1.refused();
  g1.remove(...browserGroup1.slice(1));
  g1.accepted('A', browserGroup1);
});

test('state B: any mix of the eight D and H rows absent by one exact pass each is accepted, with its failed siblings live, and a pass on a live sibling is refused', t => {
  const [first, second, third] = delivery;
  const w = setup(t);
  w.remove(first);
  w.accepted('B', [first]);
  const { events } = w.lines.get(first.file);
  events[second.test] = pass;
  w.refused(second);
  events[second.test] = fail;
  delete events[first.test];
  w.refused(first);
  events[first.test] = pass;
  w.remove(third);
  w.accepted('B', [first, third]);
  w.remove(second, ...delivery.slice(3, 7));
  w.accepted('B', delivery.slice(0, 7));
});

test('state C: all eight D and H rows absent is accepted, and state D needs the H5 row absent when one is registered', t => {
  const w = setup(t);
  w.remove(...delivery);
  w.accepted('C', delivery);
  const extra = w.add('h5', 'test/extra.test.mjs', 'additional recovery');
  w.accepted('C', delivery);
  w.remove(extra);
  w.accepted('D', [...delivery, extra]);
  const early = setup(t);
  early.remove(early.add('h5', extra.file, extra.test));
  early.refused();
});

test('state E: the R-row groups and the T27w row removed after state C are accepted, with or without a T27w row registered, and before state C they are refused', t => {
  for (const later of [false, true]) {
    const w = setup(t, { later });
    w.remove(...transitions);
    w.refused();
    w.remove(...delivery);
    w.accepted('E', [...delivery, ...transitions]);
    if (later) {
      w.remove(w.wallet);
      w.accepted('E', [...delivery, ...transitions, w.wallet]);
    }
  }
  const w = setup(t);
  const extra = w.add('h5', 'test/extra.test.mjs', 'other recovery');
  w.remove(...delivery, ...transitions);
  w.refused();
  w.remove(extra);
  w.accepted('E', [...delivery, ...transitions, extra]);
});

test('registered replay rows leave the registry only on an exact pass of their own file', t => {
  // Recreate the intermediate state B with four delivery rows still present.
  // setup restores the frozen rows even after the live registry moves on.
  const prior = [...delivery.slice(3, 7), ...browserGroup1];
  const pending = delivery.filter(row => !prior.includes(row));
  assert.equal(pending.length, 4);
  const original = setup(t);
  original.remove(...prior);
  original.accepted('B', prior);

  for (const keep of pending) {
    const w = setup(t);
    w.remove(...prior, ...pending.filter(row => row !== keep), ...transitions, w.wallet);
    w.save();
    const result = auditDeferredPasses(w.paths);
    assert.equal(result.state, null);
    assert.ok(result.problems.includes('Delivery and handoff tests remain'), keep.test);
  }

  const w = setup(t);
  const replay = [...transitions, w.wallet];
  const candidate = [...prior, ...pending, ...replay];
  w.remove(...candidate);
  w.accepted('E', candidate);
  for (const row of replay) {
    const line = w.lines.get(row.file);
    assert.equal(line.exit, 0);
    for (const change of [{ pass: 2 }, { skip: 1 }, { todo: 1 }, { cancel: 1 }, { fail: 1 }]) {
      line.events[row.test] = { ...pass, ...change };
      w.refused(row);
    }
    delete line.events[row.test];
    w.refused(row);
    line.events[row.test] = { ...pass };
    line.exit = 1;
    w.refused(row);
    line.exit = 0;
    w.lines.delete(row.file);
    w.refused(row);
    w.lines.set(row.file, line);
  }
  w.accepted('E', candidate);
});

function checkEvidence(w, row, expected, state, removed) {
  const line = w.lines.get(row.file);
  const { events, exit } = line;
  const nonResults = ['skip', 'todo', 'cancel'].map(key => ({ ...pass, pass: 0, [key]: 1 }));
  for (const event of [fail, pass, ...nonResults, ...Object.keys(pass).map(key => ({ ...expected, [key]: expected[key] + 1 }))]) {
    if (event === expected) continue;
    events[row.test] = event;
    w.refused(row);
  }
  delete events[row.test];
  w.refused(row);
  events[row.test + ' extended'] = expected;
  w.refused(row);
  delete events[row.test + ' extended'];
  events[row.test] = expected;
  line.exit = null;
  w.refused(row);
  line.exit = exit;
  w.lines.delete(row.file);
  w.refused(row);
  w.lines.set(row.file, line);
  w.accepted(state, removed);
}

test('a live row needs one exact failure, a file line and a non-null exit', t => {
  const w = setup(t);
  checkEvidence(w, delivery[0], fail, 'A', []);
});

test('a removed row without exactly one pass, or with a fail, skip, todo or cancel event, a duplicate pass, a missing title, a prefix-titled neighbour, a missing file line or, for an E-cohort or H5 row, a nonzero exit is refused', t => {
  const w = setup(t);
  w.remove(...delivery);
  checkEvidence(w, delivery[0], pass, 'C', delivery);
  const extra = w.add('h5', 'test/extra.test.mjs', 'recovery');
  w.remove(extra, ...transitions);
  for (const row of [extra, transitions[0]]) {
    w.lines.get(row.file).exit = 1;
    w.refused(row);
    w.lines.get(row.file).exit = 0;
  }
});

test('a row dropped from both the fixture and the registry, or edited in both, is refused', t => {
  const w = setup(t);
  const row = w.fixture.rows[0];
  const index = w.registry.findIndex(item => same(item, row));
  const { file, ...rest } = row;
  w.registry[index] = { ...rest, file };
  w.refused();
  w.registry[index] = { ...row };
  const live = w.registry.find(item => same(item, row));
  row.reason = live.reason = 'Reworded in both';
  w.refused();
  w.fixture.rows.shift();
  w.registry.splice(w.registry.indexOf(live), 1);
  w.refused();
});

function revise(w) {
  const row = w.fixture.rows[0];
  const entry = { kind: 'expect-revision', ...identity(row), old: row.expect,
    new: 'another refusal in test/fixture.mjs', reason: 'Different refusal' };
  w.log.revisions.push(entry);
  row.expect = w.registry.find(item => same(item, row)).expect = entry.new;
  return entry;
}

test('a revision entry passes only with its matching row: an added merged row and an expect-only revision, each refused without its entry or with a changed old value', t => {
  const w = setup(t);
  w.add('r', transitions[0].file, 'a new transition');
  w.accepted('A');
  const add = w.log.revisions.pop();
  w.refused();
  w.log.revisions.push(add);
  add.old = 'unexpected';
  w.refused();
  add.old = null;
  const revision = revise(w);
  w.accepted('A');
  w.log.revisions.pop();
  w.refused();
  w.log.revisions.push(revision);
  revision.old = 'wrong';
  w.refused();
});

test('a coordinated deletion after an expect revision is rebuilt from the frozen copy and refused', t => {
  const w = setup(t);
  const entry = revise(w);
  w.accepted('A');
  w.remove(entry);
  w.fixture.rows.shift();
  w.refused();
});

test('the T27w row is added by a revision with the identity its producer merged, refused while it passes and is still live, and removed on its exact pass in state E', t => {
  const w = setup(t);
  const row = w.wallet;
  assert.equal(row.card, 'P41d4r');
  const live = w.registry.find(item => same(item, row));
  const entry = w.log.revisions.find(item => item.stage === 't27w');
  const current = w.fixture.rows.find(item => same(item, row));
  assert.deepEqual(identity(live), identity(row));
  entry.card = row.card = current.card = live.card = 'P41d';
  w.refused();
  entry.card = row.card = current.card = live.card = 'P41d4r';
  live.card = 'P41d';
  w.refused();
  live.card = row.card;
  w.lines.get(row.file).events[row.test] = pass;
  w.refused(row);
  w.remove(row);
  w.refused();
  w.remove(...delivery);
  w.accepted('E', [...delivery, row]);
});

test('the audit ignores unrelated live rows and refuses a moved cohort row', t => {
  const w = setup(t);
  const other = { ...delivery[0], card: 'P46', test: 'unrelated' };
  w.registry.push(other);
  w.accepted('A');
  other.card = 'P41d';
  w.refused();
  w.registry.pop();
  w.remove(delivery[0]);
  w.registry.push({ ...delivery[0], card: 'P46' });
  w.refused();
});

test('a results file with extra keys, a repeated file line, a partial last line or an oversized size is refused', t => {
  const w = setup(t);
  const { resultsPath, registryPath, fixturePath, revisionsPath } = w.paths;
  const lines = [...w.lines.values()];
  const first = lines[0];
  const invalid = () => {
    const result = auditDeferredPasses(w.paths);
    assert.equal(result.state, null);
    assert.ok(result.problems.length);
  };
  w.save();
  for (const text of [encode([...lines, first]), encode(lines) + '{"file":', encode(lines) + '\n',
    encode([{ ...first, extra: true }, ...lines.slice(1)]), ' '.repeat(8 * 1024 ** 2) + encode(lines),
    encode([...lines, ...Array.from({ length: 5001 - lines.length }, (_, i) => ({ file: 'more/' + i, exit: 0, events: {} }))])]) {
    writeFileSync(resultsPath, text);
    invalid();
  }
  for (const path of [resultsPath, fixturePath, registryPath, revisionsPath, w.frozenPath]) {
    w.save();
    truncateSync(path, (path === resultsPath ? 64 : 1) * 1024 ** 2 + 1);
    invalid();
  }
  const clean = setup(t);
  const line = clean.lines.get(delivery[0].file);
  line.events['__proto__'] = pass;
  clean.accepted('A');
  for (const value of [{ ...pass, extra: 0 }, { ...pass, skip: -1 }, { ...pass, fail: 0.1 }, null]) {
    line.events['__proto__'] = value;
    clean.refused();
  }
  delete line.events['__proto__'];
  for (const file of ['../outside', '/absolute', 'x/../y', './x', '.', 'a/', 'x\\b', 'C:/x', 'x\0y', '']) {
    clean.lines.set('extra', { file, exit: 0, events: {} });
    clean.refused();
  }
});

test('the command audits the committed files, prints the state and exits 1 on a problem', t => {
  const w = setup(t);
  const allRetired = w.fixture.rows.filter(row => row.card !== 'P42aa2b' || BROWSER_GROUP_1_KEYS.has(JSON.stringify([row.file, row.test])));
  w.remove(...allRetired);
  // The command reads the committed revisions, and the tests of the retired rows no longer run.
  for (const entry of read('./fixtures/deferred-pass-revisions.json').revisions.filter(isRetired)) delete w.lines.get(entry.file).events[entry.test];
  w.save();
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: w.dir, encoding: 'utf8' });
  const path = w.paths.resultsPath, before = readFileSync(path);
  const result = run(path);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\bE\b/);
  assert.equal(run(path).stdout, result.stdout);
  assert.deepEqual(readFileSync(path), before);
  delete w.lines.get(delivery[0].file).events[delivery[0].test];
  w.save();
  const bad = run(path);
  assert.equal(bad.status, 1);
  assert.ok((bad.stderr + bad.stdout).includes(delivery[0].test));
  assert.equal(run().status, 2);
});

test('an absent D or H row whose file exits 1 is accepted only when every failing title is a registry row still live in that file, and a process failure, an unlisted failing title, no failing title or another exit is refused', t => {
  const w = setup(t, { later: false });
  const [first, , third] = delivery;
  const line = w.lines.get(first.file);
  w.remove(first, third);
  w.accepted('B', [first, third]);
  for (const exit of [2, null]) {
    line.exit = exit;
    w.refused(first);
  }
  line.exit = 1;
  for (const title of ['[process failure]', 'unlisted']) {
    line.events[title] = fail;
    w.refused(first);
    line.events[title] = { ...pass, pass: 0, cancel: 1 };
    w.refused(first);
    delete line.events[title];
  }
  w.remove(delivery[1], delivery[3]);
  line.exit = 1;
  w.refused(first);
  line.events[third.test] = fail;
  w.refused(first);
});

test('the five removed browser rows are refused while a file of theirs exits 1 with an unlisted failure, or exits 2', t => {
  const w = setup(t);
  w.remove(...browserGroup1);
  w.accepted('A', browserGroup1);
  const row = browserGroup1.find(item => item.file === 'test/browser/portal.browser.test.mjs');
  const line = w.lines.get(row.file);
  assert.equal(line.exit, 1);
  line.events.unlisted = fail;
  w.refused(row);
  delete line.events.unlisted;
  line.exit = 2;
  w.refused(row);
});

test('a held-stage row is added by revision, grouped with the E-cohort and removed with its file group in state E, and a stage outside the three listed is refused', t => {
  const w = setup(t);
  const held = w.add('held', transitions[0].file, 'a pending hold');
  w.accepted('A');
  w.remove(...delivery, ...transitions);
  w.refused();
  w.remove(held);
  w.accepted('E', [...delivery, ...transitions, held]);
  const entry = w.log.revisions.at(-1);
  entry.stage = 'x';
  w.refused();
  delete entry.stage;
  w.refused();
});
