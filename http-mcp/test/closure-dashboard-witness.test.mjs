// Closure (dashboard D1): wrong-implementation witnesses for the
// dashboard's pure public rules. One contract check (dashboardViolations)
// runs against the shipped bin/offline-fixtures/tester-dashboard.mjs, where
// it must find nothing, and against disposable mutated copies written to a
// temporary directory, where it must name the broken rule. The candidate is
// never modified. The stateful rules (one Add press gives a new action after
// a closed one) are witnessed by closure-dashboard-recovery.test.mjs, whose
// regression cases fail on the pre-repair dashboard (see the core evidence). Not a security review.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as shipped from '../bin/offline-fixtures/tester-dashboard.mjs';

const SOURCE = new URL('../bin/offline-fixtures/tester-dashboard.mjs', import.meta.url);
const ORIGINAL = readFileSync(SOURCE, 'utf8');
const BARE = ['@modelcontextprotocol/client'];

const MUTANTS = [
  {
    name: 'pre-repair identity set: failed_before_send and cancelled not finished',
    find: "'rejected_before_send', 'failed_before_send', 'cancelled', 'expired']);",
    replace: "'rejected_before_send', 'expired']);",
    expect: ['closed identity actions are not unfinished'],
  },
  {
    name: 'an open identity action is not reported as unfinished',
    find: 'if (op?.operationId && !IDENTITY_FINISHED.has(op.status)) out.push(',
    replace: 'if (false) out.push(',
    expect: ['an open identity action is unfinished'],
  },
  {
    name: 'evidence copies an identity action verbatim (key and portal link leak)',
    find: 'add: state.identity.add ? { status: state.identity.add.status,',
    replace: 'add: state.identity.add ? { ...state.identity.add, status: state.identity.add.status,',
    expect: ['evidence carries no key or portal link'],
  },
];

let dir;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'dacs-closure-dashboard-witness-'));
});
after(() => rmSync(dir, { recursive: true, force: true }));

async function loadCopy(label, mutant) {
  let text = ORIGINAL;
  if (mutant) {
    assert.equal(text.split(mutant.find).length, 2, `mutation anchor appears exactly once: ${mutant.name}`);
    text = text.replace(mutant.find, () => mutant.replace);
  }
  for (const spec of BARE) text = text.replace(`from '${spec}'`, () => `from '${import.meta.resolve(spec)}'`);
  const file = join(dir, `tester-dashboard-${label}.mjs`);
  writeFileSync(file, text);
  return import(pathToFileURL(file).href);
}

// A dashboard state with the given GitHub add status and closed identity
// actions in every other slot.
function stateFixture(addStatus = 'failed_before_send') {
  const op = (status) => ({ idempotencyKey: 'tester-add-KEY', operationId: `idn_${status}`, action: 'add', username: 'h', status, statusHelp: null, portalUrl: 'http://127.0.0.1:1/portal/identity/x#t=CAP' });
  return {
    signIn: { status: 'signed_in', wallets: [`0x${'a'.repeat(64)}`], authorizationUrl: null, error: null },
    listing: { discovery: null, verification: null, search: null, error: null },
    identity: { add: op(addStatus), remove: op('cancelled'), twitter: { add: op('failed_before_send'), remove: op('cancelled') }, observed: null, error: null },
    checklist: {},
    earlier: { buyer: [] },
    activity: [],
  };
}

// The D1 public rules, from the tester guide, not from
// the module's own output.
async function dashboardViolations(mod) {
  const broken = [];
  const rule = (name, ok) => {
    if (!ok) broken.push(name);
  };
  const s = stateFixture();
  const unfinished = mod.unfinishedSteps(s).map((u) => u.step);
  rule('closed identity actions are not unfinished', !unfinished.some((step) => step.startsWith('identity')));
  rule('an open identity action is unfinished', mod.unfinishedSteps(stateFixture('prepared')).some((u) => u.step === 'identity-add'));
  const e = mod.buildEvidenceExport(s, {});
  rule('evidence carries no key or portal link', !/#t=|tester-add-|idempotency|portalUrl/i.test(JSON.stringify(e)));
  return broken;
}

test('accepting control: the shipped dashboard and its unmutated copy satisfy every rule', async () => {
  assert.deepEqual(await dashboardViolations(shipped), []);
  assert.deepEqual(await dashboardViolations(await loadCopy('unmutated')), [], 'the copy loader itself changes nothing');
});

for (const [i, mutant] of MUTANTS.entries()) {
  test(`witness: "${mutant.name}" is caught`, async () => {
    const broken = await dashboardViolations(await loadCopy(`m${i}`, mutant));
    for (const name of mutant.expect) assert.ok(broken.includes(name), `expected "${name}" in ${JSON.stringify(broken)}`);
  });
}
