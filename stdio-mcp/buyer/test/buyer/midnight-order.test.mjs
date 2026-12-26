// A day that changes after the order record was signed and before it was sent, through the real purchase factory. The bytes are not sent, not in that
// process and not after a restart. Both purchase switches are open in this file.
process.env.NODE_ENV = 'test';
const { dayChangeTests, READ, SAVED, SIGNED } = await import('../helpers/day-change.mjs');

dayChangeTests('the order record', { page: 2, number: 1, kind: 'create',
  stage: 'anchor',
  ends: { [SIGNED]: ['agreement_rejected', [2, 7, 1, 0, 0]], [READ]: ['agreement_pending', [2, 8, 1, 1, 0]], [SAVED]: ['agreement_pending', [2, 8, 1, 1, 0]] } });
