export const STAGES = Object.freeze(['dispatch', 'confirm', 'broadcast']);
const OUTCOME_PHASES = ['acknowledged', 'unknown', 'withheld'];
export const stageKinds = () => new Set(STAGES.flatMap((stage) => ['started', ...OUTCOME_PHASES].map((phase) => `${stage}-${phase}`)));
const STAGE_KINDS = stageKinds();
export const phaseOf = (record) => record.kind.slice(record.stage.length + 1);
export const isIntent = (record) => STAGE_KINDS.has(record.kind) && phaseOf(record) === 'started';

// The lane's `signed` record: its first record, or the second after a `signing-started`; undefined without one.
export const signedRecordOf = (laneRecords) => laneRecords.slice(0, laneRecords[0]?.kind === 'signing-started' ? 2 : 1).find(({ kind }) => kind === 'signed');

/**
 * Reads a lane's records (oldest first, as stored) and says what they prove about dispatch: `signed` (the lane has
 * its signed bytes), `neverDispatched` (no transmission-stage intent without its own pass's `-withheld`,
 * and no `observed`), `confirmation` (`none`, `acknowledged`, or `unknown` for any confirm intent without its own
 * `-acknowledged` or `-withheld`, or any `confirm-unknown`) and `mayBroadcast` (signed, confirmation acknowledged,
 * and no possible broadcast yet). Each intent is its own attempt, even under a reused pass id, and an outcome answers
 * only the intent before it. An outcome with no open intent counts as an unknown attempt of its stage, so the answer
 * refuses rather than allows. An unknown confirmation is never cleared by a later acknowledgement.
 */
export function deriveDispatchHistory(laneRecords) {
  // One entry per intent, so a pass id that starts a stage again cannot overwrite what its earlier intent left.
  const attempts = [];
  let observed = false;
  for (const record of laneRecords) {
    if (record.kind === 'observed') observed = true;
    else if (isIntent(record)) attempts.push({ passId: record.passId, stage: record.stage, phase: 'started' });
    else if (STAGE_KINDS.has(record.kind)) {
      const answered = attempts.findLast((attempt) => attempt.passId === record.passId && attempt.stage === record.stage && attempt.phase === 'started');
      if (answered !== undefined) answered.phase = phaseOf(record);
      else attempts.push({ passId: record.passId, stage: record.stage, phase: 'unknown' });
    }
  }
  const possiblySent = (stage) => attempts.some((attempt) => attempt.stage === stage && attempt.phase !== 'withheld');
  const confirmations = attempts.filter((attempt) => attempt.stage === 'confirm');
  const signed = signedRecordOf(laneRecords) !== undefined;
  let confirmation = 'none';
  if (confirmations.some((attempt) => attempt.phase === 'started' || attempt.phase === 'unknown')) confirmation = 'unknown';
  else if (confirmations.some((attempt) => attempt.phase === 'acknowledged')) confirmation = 'acknowledged';
  const neverDispatched = !observed && !possiblySent('dispatch') && !possiblySent('broadcast');
  return { signed, neverDispatched, confirmation, mayBroadcast: signed && confirmation === 'acknowledged' && neverDispatched };
}
