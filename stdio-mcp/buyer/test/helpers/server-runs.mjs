// How a test file runs the roles of server-scenario.mjs: the real server, buyer, store, journal, page and terminal lease in child processes
// with a test activation, with every tool called through an MCP client. A role answers what would sign, send or reach a seller as `effects`.
import { createScenarioFixture, resultOf } from './scenario-fixture.mjs';
import { MANY } from './buyer-world.mjs';

const scenario = new URL('./server-scenario.mjs', import.meta.url).href;
/** Files of one test wallet that go with the test, with `run(role, job)` for each child on them. */
export async function openFiles(t) {
  const fixture = await createScenarioFixture();
  t.after(() => fixture.dispose());
  return { fixture, run: (role, job = {}) => resultOf(fixture, scenario, { role, purchaseLimits: MANY, ...job }) };
}
/** One role on files of its own. */
export const runRole = async (t, role, job) => (await openFiles(t)).run(role, job);
/** One role that several tests of a file read. It runs once, for the first of them. */
export function sharedRole(role, job) {
  let answer;
  return async () => answer ??= (async () => {
    const fixture = await createScenarioFixture();
    try { return await resultOf(fixture, scenario, { role, purchaseLimits: MANY, ...job }); } finally { await fixture.dispose(); }
  })();
}

/** A refusal of a purchase tool, as registered-server.mjs reads it. */
export const refusal = (code, more) => ({ code, ...more, isError: true });
/** What a buy answers after the first approval: the unbuilt seam code is hidden behind the closed refusal. */
export const SEAM = refusal('buyer_operation_refused');
/** The order in which one shown page and its terminal are used. */
export const PAGE = ['acquire', 'prepare', 'prepared', 'write', 'activate', 'cancel', 'close'];
