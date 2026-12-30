// Check each replay file against the committed fixture, revisions and registry.
// All candidate registries and result files live in temporary directories.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditDeferredPasses } from '../scripts/audit-deferred-passes.mjs';

const fixturesDir = fileURLToPath(new URL('./fixtures/', import.meta.url));
const frozenFile = 'deferred-pass-allowlist-frozen.json';
const fixtureFile = 'deferred-pass-allowlist.json';
const revisionsFile = 'deferred-pass-revisions.json';
const registryPath = fileURLToPath(new URL('./expected-until-card.json', import.meta.url));
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const same = (a, b) => a.file === b.file && a.test === b.test;
const has = (list, row) => list.some((entry) => same(entry, row));
const identity = ({ file, test: name, card }) => ({ file, test: name, card });
const fail = { pass: 0, fail: 1, skip: 0, todo: 0, cancel: 0 };
const pass = { pass: 1, fail: 0, skip: 0, todo: 0, cancel: 0 };
const encode = (lines) => lines.map((line) => JSON.stringify(line)).join('\n') + '\n';
const E_STAGES = new Set(['r', 't27w', 'held']);
const EVIDENCE_FILE = 'test/agreement-create-evidence.test.mjs';

// The test of a retired row was removed, so no results file names it.
const retired = readJson(join(fixturesDir, revisionsFile)).revisions.filter((entry) => entry.kind === 'retired-row');

function buildResults(fixtureRows, liveRegistry) {
  const lines = new Map();
  for (const row of fixtureRows) {
    if (has(retired, row)) continue;
    if (!lines.has(row.file)) lines.set(row.file, { file: row.file, exit: 0, events: Object.create(null) });
    const line = lines.get(row.file);
    const live = has(liveRegistry, row);
    line.events[row.test] = live ? { ...fail } : { ...pass };
    if (live) line.exit = 1;
  }
  return lines;
}

const RETIRED_DH_TITLES = new Set([
  'the wallet-request seam records the delivery and returns outcome_unknown at once, and Agreement submission through the installed client resolves to the queued pending operation and its delivery id while every challenge and claim call is withheld',
  'after submission has resolved, the same delivery is claimed sequentially through the installed client, and a later explicit recheck reconciles it by readback with exactly one delivery',
  'a second buyer on one protocol object is refused by the client',
]);

function makeWorkspace(t, { includeT27w = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'deferred-removal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const frozenText = readFileSync(join(fixturesDir, frozenFile));
  const fixture = readJson(join(fixturesDir, fixtureFile));
  const log = readJson(join(fixturesDir, revisionsFile));
  const registry = readJson(registryPath);
  for (const row of fixture.rows) {
    if (!has(registry, row) && (row.card === 'P41d4r' || (row.card === 'P41d' && RETIRED_DH_TITLES.has(row.test)))) {
      registry.push({ ...row });
    }
  }
  const t27w = log.revisions.find((entry) => entry.kind === 'added-merged-row' && entry.stage === 't27w')?.new ?? null;
  if (!includeT27w && t27w) {
    fixture.rows = fixture.rows.filter((row) => !same(row, t27w));
    log.revisions = log.revisions.filter((entry) => !same(entry, t27w));
    const idx = registry.findIndex((row) => same(row, t27w));
    if (idx !== -1) registry.splice(idx, 1);
  }
  writeFileSync(join(dir, frozenFile), frozenText);
  const paths = {
    fixturePath: join(dir, fixtureFile),
    revisionsPath: join(dir, revisionsFile),
    registryPath: join(dir, 'expected-until-card.json'),
    resultsPath: join(dir, 'events.jsonl'),
  };
  const run = (candRegistry, lines, candFixture = fixture, candLog = log) => {
    writeFileSync(paths.fixturePath, JSON.stringify(candFixture));
    writeFileSync(paths.revisionsPath, JSON.stringify(candLog));
    writeFileSync(paths.registryPath, JSON.stringify(candRegistry));
    writeFileSync(paths.resultsPath, encode([...lines.values()]));
    return auditDeferredPasses(paths);
  };
  return { dir, paths, fixture, log, registry, t27w: includeT27w ? t27w : null, run };
}

test('registered replay rows leave the registry only on an exact pass of their own file', (t) => {
  const frozen = readJson(join(fixturesDir, frozenFile)).rows;
  const fixture = readJson(join(fixturesDir, fixtureFile)).rows;
  const revisions = readJson(join(fixturesDir, revisionsFile)).revisions;
  const committed = readJson(registryPath);

  const replayCard = frozen.find((row) => row.file === EVIDENCE_FILE).card;
  const deliveryCard = frozen.find((row) => row.file === 'test/agreement-create-delivery.test.mjs').card;
  assert.notEqual(replayCard, deliveryCard);
  const rRows = frozen.filter((row) => row.card === replayCard);
  assert.equal(rRows.length, 5, 'five replay rows in the frozen fixture');
  assert.ok(rRows.every((row) => row.file === EVIDENCE_FILE), 'all five replay rows live in the evidence test file');
  const addedE = revisions.filter((entry) => entry.kind === 'added-merged-row' && E_STAGES.has(entry.stage));
  const t27wEntries = addedE.filter((entry) => entry.stage === 't27w');
  assert.ok(t27wEntries.length <= 1, 'at most one registered t27w addition');
  const eCohort = [
    ...rRows.map((row) => fixture.find((item) => same(item, row))),
    ...addedE.map((entry) => fixture.find((item) => same(item, entry.new))),
  ];
  assert.ok(eCohort.every(Boolean), 'every registered replay identity appears in the current fixture');
  for (const row of eCohort) {
    const live = committed.find((entry) => same(entry, row));
    assert.equal(live, undefined, `replay row is retired from committed registry: ${row.test}`);
  }

  // Unchanged committed registry audits cleanly at state E with fails for the live browser rows and passes for retired rows.
  const baseResults = buildResults(fixture, committed);
  const preDir = mkdtempSync(join(tmpdir(), 'deferred-base-'));
  t.after(() => rmSync(preDir, { recursive: true, force: true }));
  const preResultsPath = join(preDir, 'events.jsonl');
  writeFileSync(preResultsPath, encode([...baseResults.values()]));
  const expectedBaseAbsent = fixture.filter((row) => !has(committed, row)).map(identity);
  assert.deepEqual(auditDeferredPasses({
    resultsPath: preResultsPath,
    fixturePath: join(fixturesDir, fixtureFile),
    revisionsPath: join(fixturesDir, revisionsFile),
    registryPath,
  }), { state: 'E', absent: expectedBaseAbsent, problems: [] });

  // Revised-expect leg: every revised live row carries its final expectation and a pre-revision expectation is refused.
  const revisedRows = eCohort.filter((row) => revisions.some((entry) => entry.kind === 'expect-revision' && same(entry, row)));
  assert.ok(revisedRows.length > 0, 'revised expectation entries exist for the replay');
  const firstRevision = revisions.find((entry) => entry.kind === 'expect-revision' && same(entry, revisedRows[0]));
  const staleWs = makeWorkspace(t);
  const staleRegistry = staleWs.registry.map((row) => (same(row, firstRevision) ? { ...row, expect: firstRevision.old } : row));
  const staleResult = staleWs.run(staleRegistry, buildResults(staleWs.fixture.rows, staleRegistry));
  assert.equal(staleResult.state, null);
  assert.ok(staleResult.problems.some((p) => p.includes('Unreviewed registry row') && p.includes(firstRevision.test)), staleResult.problems.join('\n'));

  // Candidate omitting the replay and the remaining D/H rows, both with and without T27w registered.
  const variants = t27wEntries.length ? [true, false] : [false];
  for (const includeT27w of variants) {
    const w = makeWorkspace(t, { includeT27w });
    const dhLive = w.fixture.rows.filter((row) => row.card === deliveryCard && has(w.registry, row));
    const eLive = w.fixture.rows.filter((row) => row.card === replayCard && has(w.registry, row));
    const toRemove = [...eLive, ...dhLive];
    const candidate = w.registry.filter((row) => !has(toRemove, row));
    const expectedAbsent = w.fixture.rows.filter((row) => !has(candidate, row)).map(identity);
    const lines = buildResults(w.fixture.rows, candidate);
    for (const row of eLive) assert.equal(lines.get(row.file).exit, 0, `exit 0 for E file ${row.file}`);
    assert.deepEqual(w.run(candidate, lines), { state: 'E', absent: expectedAbsent, problems: [] }, `state E (includeT27w=${includeT27w})`);

    // Cumulative-results leg: earlier pass lines combined with the candidate's E/DH passes and live fails.
    const priorAbsent = w.fixture.rows.filter((row) => !has(w.registry, row));
    const cumulative = buildResults(priorAbsent, []);
    for (const row of w.fixture.rows) {
      if (has(retired, row)) continue;
      if (!cumulative.has(row.file)) cumulative.set(row.file, { file: row.file, exit: 0, events: Object.create(null) });
      const line = cumulative.get(row.file);
      const live = has(candidate, row);
      line.events[row.test] = live ? { ...fail } : { ...pass };
      if (live) line.exit = 1;
    }
    assert.deepEqual(w.run(candidate, cumulative), { state: 'E', absent: expectedAbsent, problems: [] }, `cumulative state E (includeT27w=${includeT27w})`);

    if (variants.length > 1 && !includeT27w) continue;

    // Keeping a passing replay group live is refused.
    const keptR = [...candidate, ...eLive.filter((row) => row.file === EVIDENCE_FILE)];
    const keptRResult = w.run(keptR, lines);
    assert.equal(keptRResult.state, null);
    assert.ok(keptRResult.problems.some((p) => p.includes('Expected one failure') && p.includes(rRows[0].test)), keptRResult.problems.join('\n'));

    // Removing only part of an replay file group is refused.
    const partialR = [...candidate, ...eLive.filter((row) => row.file === EVIDENCE_FILE).slice(1)];
    const partialRResult = w.run(partialR, lines);
    assert.equal(partialRResult.state, null);
    assert.ok(partialRResult.problems.some((p) => p.includes(`Invalid removal from e:${EVIDENCE_FILE}`)), partialRResult.problems.join('\n'));

    // Invalid evidence on an absent replay row gives problems and no state E.
    const probeRows = [eLive.find((row) => row.file === EVIDENCE_FILE), ...(w.t27w ? [w.t27w] : [])];
    for (const row of probeRows) {
      const badEvents = [
        ['skip', { ...fail, fail: 0, skip: 1 }],
        ['todo', { ...fail, fail: 0, todo: 1 }],
        ['cancel', { ...fail, fail: 0, cancel: 1 }],
        ['duplicate pass', { ...pass, pass: 2 }],
        ['missing title', null],
      ];
      for (const [label, counts] of badEvents) {
        const badLines = buildResults(w.fixture.rows, candidate);
        if (counts) badLines.get(row.file).events[row.test] = counts;
        else delete badLines.get(row.file).events[row.test];
        const res = w.run(candidate, badLines);
        assert.equal(res.state, null, `${label} refused for ${row.test}`);
        assert.ok(res.problems.length > 0, `${label} reports problems`);
      }
      const nonzeroLines = buildResults(w.fixture.rows, candidate);
      nonzeroLines.get(row.file).exit = 1;
      const nonzeroRes = w.run(candidate, nonzeroLines);
      assert.equal(nonzeroRes.state, null, `nonzero exit refused for ${row.file}`);
      assert.ok(nonzeroRes.problems.length > 0);

      const missingFileLines = buildResults(w.fixture.rows, candidate);
      missingFileLines.delete(row.file);
      const missingFileRes = w.run(candidate, missingFileLines);
      assert.equal(missingFileRes.state, null, `missing file line refused for ${row.file}`);
      assert.ok(missingFileRes.problems.length > 0);

      const wrongCardRes = w.run([...candidate, { ...row, card: deliveryCard }], buildResults(w.fixture.rows, candidate));
      assert.equal(wrongCardRes.state, null, `wrong card refused for ${row.test}`);
      assert.ok(wrongCardRes.problems.some((p) => p.includes('Unreviewed registry row') && p.includes(row.test)), wrongCardRes.problems.join('\n'));
    }

    // Each remaining delivery or handoff row must precede removal of the replay rows.
    assert.equal(dhLive.length, 3, 'three remaining delivery and handoff rows');
    for (const dhRow of dhLive) {
      const stillLive = [...candidate, dhRow];
      const dhResult = w.run(stillLive, buildResults(w.fixture.rows, stillLive));
      assert.equal(dhResult.state, null, `refuses state E when ${dhRow.test} stays live`);
      assert.ok(dhResult.problems.includes('Delivery and handoff tests remain'), dhResult.problems.join('\n'));
    }
  }
});
