/** The thirteen tools http-mcp registers. Kept apart from the checker's configuration, so that a tool dropped there is missed here. */
export const HTTP_TOOLS = [
  'cancel_wallet_handoff', 'get_account_status', 'get_identities', 'get_listing', 'get_profile', 'get_purchase_status', 'look_for_payment', 'prepare_purchase', 'search_agents', 'start_identity_action',
  'start_showcase', 'start_wallet_link', 'verify_deal',
];
/** The verdicts that rest on a finished scan: the final report's status and causes, and the checker status and exit code that support them. */
const VERDICTS = [
  { status: 'pass', causes: [null], checker: 'pass', exitCode: 0 },
  { status: 'fail', causes: ['checker-suite-failed', null], checker: 'violation', exitCode: 1 },
  { status: 'unverifiable', causes: ['checker-unverifiable'], checker: 'unverifiable', exitCode: 2 },
];

/**
 * What keeps http-mcp's final import-check report from showing a finished scan of the whole tool list; empty when nothing does.
 * A product violation or a finished scan with only unverifiable findings is no problem here: the findings stay in the report.
 */
export function realGraphProblems(report) {
  const verdict = VERDICTS.find(({ status, causes }) => report?.status === status && causes.includes(report.cause));
  if (!verdict) return [`the final report is ${report?.status} with cause ${report?.cause}`];
  const { report: checker, process: exit } = report.evidence ?? {};
  if (!checker || !exit) return ['the final report has no checker evidence'];
  const problems = [];
  if (checker.schemaVersion !== 1 || checker.status !== verdict.checker || checker.exitCode !== verdict.exitCode || exit.status !== verdict.exitCode || exit.signal !== null) {
    problems.push(`the checker evidence does not support ${verdict.status}`);
  }
  const names = checker.entries.map(({ name }) => name).sort();
  if (names.join() !== HTTP_TOOLS.join()) problems.push(`the scan lists ${names.join(', ')}`);
  if (!checker.modules.includes('src/app.mjs')) problems.push('src/app.mjs was not scanned');
  for (const { detail } of checker.violations.filter(({ rule }) => rule === 'missing-handler-registration')) problems.push(`no registration was found for ${detail}`);
  if (checker.unverifiable.some(({ rule }) => rule === 'invalid-config' || rule === 'configuration-or-check-failure')) problems.push('the checker refused its configuration');
  return problems;
}

/** True when `report` is a pass in which `realGraphProblems` finds nothing; false too when its evidence cannot be read. */
function passes(report) {
  try {
    return report?.status === 'pass' && realGraphProblems(report).length === 0;
  } catch {
    return false;
  }
}

/**
 * The three result lines of http-mcp's final import-check report; `report` is null when there is none or it is malformed.
 * One verdict covers the whole plugin, so the first two are equal. The tool list has no browser entries, so the third is fixed.
 */
export function resultLabels(report) {
  const result = passes(report) ? 'pass' : report?.status === 'fail' ? 'fail' : 'unverifiable';
  return [`server-import: ${result}`, `served-assets: ${result}`, 'browser: not met'];
}
