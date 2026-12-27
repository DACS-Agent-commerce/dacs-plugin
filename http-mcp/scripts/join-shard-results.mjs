// Usage: node scripts/join-shard-results.mjs <folder> <count>
// Joins the results that the web test shards 1 to <count> left in <folder>/http-mcp-shard-<index> into the files that one
// whole run writes here, and judges them as a whole: every test file ran exactly once, and every list entry names a test that ran.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SENTINELS, dealOf, discover, readExpected, readKnown, report, reportProblem } from './run-test-files.mjs';

const [RUNNER, RESULTS, EVENTS] = ['test-results.runner.txt', 'test-results.jsonl', 'test-events.jsonl'];
const TAPS = `${RESULTS}.failures`;

const [folder, countArg] = process.argv.slice(2);
if (!folder || !/^[1-9]\d*$/.test(countArg ?? '') || process.argv.length !== 4) throw new Error('Usage: join-shard-results.mjs <folder> <count>');
const count = Number(countArg);
const all = discover('.', 'test', true).sort();
const problems = [], rows = [], events = [], runner = [];

for (let index = 1; index <= count; index++) {
  const shard = `Shard ${index}/${count}`, path = (name) => join(folder, `http-mcp-shard-${index}`, name);
  // The lines of one results file, each with its text; a line that a killed run left unfinished is a problem.
  const read = (name) => (existsSync(path(name)) ? readFileSync(path(name), 'utf8') : '').split('\n').filter(Boolean).flatMap((text) => {
    try { return [{ text, value: JSON.parse(text) }]; } catch { problems.push(`${shard} left an unreadable line in ${name}`); return []; }
  });
  const [ran, seen] = [read(RESULTS), read(EVENTS)];
  const files = ran.map(({ value }) => value.file), share = dealOf(all, { index, count });
  if (!files.length) problems.push(`${shard} ran no test file`);
  if (JSON.stringify(files) !== JSON.stringify(share)) {
    problems.push(`${shard} did not run exactly its share; missing: ${share.filter((file) => !files.includes(file)).join(', ') || 'none'}; not its own: ${files.filter((file) => !share.includes(file)).join(', ') || 'none'}`);
  }
  if (JSON.stringify(files) !== JSON.stringify(seen.map(({ value }) => value.file))) problems.push(`${shard} has other files in ${EVENTS} than in ${RESULTS}`);
  rows.push(...ran);
  events.push(...seen);
  if (existsSync(path(RUNNER))) runner.push(...readFileSync(path(RUNNER), 'utf8').split('\n').filter(Boolean));
  else problems.push(`${shard} left no ${RUNNER}`);
  if (existsSync(path(TAPS))) {
    mkdirSync(TAPS, { recursive: true });
    for (const name of readdirSync(path(TAPS))) copyFileSync(join(path(TAPS), name), join(TAPS, name));
  }
}

// One whole run goes through the sorted list, so the joined lines have that order too.
for (const lines of [rows, events]) lines.sort((first, second) => (first.value.file < second.value.file ? -1 : first.value.file > second.value.file ? 1 : 0));
const write = (name, lines) => writeFileSync(name, lines.map((line) => `${line}\n`).join(''));
write(RESULTS, rows.map(({ text }) => text));
write(EVENTS, events.map(({ text }) => text));
// The shards share the container, so most of these lines are the same; a line that differs, such as another host image, is kept beside the first.
write(RUNNER, [...new Set(runner)]);

const results = rows.map(({ value }) => value);
if (!all.length || JSON.stringify(results.map(({ file }) => file)) !== JSON.stringify(all)) problems.push('The shards together did not run every test file exactly once');

const titles = new Map(events.map(({ value }) => [value.file, value.events]));
const complete = new Map(results.map(({ file, failing }) => [file, !failing.some((test) => SENTINELS.includes(test))]));
// As in one whole run: an entry is stale when no shard ran its file, or when the file ran to its end without the test.
const stale = (entries) => [...entries.values()].filter(({ file, test }) => !complete.has(file) ||
  complete.get(file) && !SENTINELS.includes(test) && !Object.hasOwn(titles.get(file) ?? {}, test)).map(({ file, test }) => ({ file, test }));
const listed = (field) => results.flatMap((result) => result[field].map((test) => ({ file: result.file, test })));
const known = readKnown('test/known-failures.json');
const lists = {
  newFailures: listed('newFailures'),
  recovered: listed('knownNowPassing'),
  stale: stale(known),
  expectedRecovered: listed('expectedNowPassing'),
  expectedStale: stale(readExpected('test/expected-until-card.json', known)),
};
for (const problem of problems) reportProblem('Shards: ', problem);
for (const [what, entries] of [['New failure', lists.newFailures], ['Known failure now passes; remove its entry', lists.recovered], ['Known failure matches no test', lists.stale],
  ['Expected-until-card test no longer fails (passed, skipped or todo); remove its entry', lists.expectedRecovered], ['Expected-until-card entry matches no test', lists.expectedStale]]) {
  for (const { file, test } of entries) reportProblem('', `${what}: ${file}: ${test}`);
}
process.exitCode = report(results, lists) || problems.length ? 1 : 0;
