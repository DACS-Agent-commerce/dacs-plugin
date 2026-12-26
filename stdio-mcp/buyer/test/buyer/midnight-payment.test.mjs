// A day that changes after the payment was signed and before it was sent, through the real purchase factory. The bytes are not sent, not in that process
// and not after a restart. Both purchase switches are open in this file.
process.env.NODE_ENV = 'test';
const { dayChangeTests, READ, SAVED, SIGNED } = await import('../helpers/day-change.mjs');

dayChangeTests('the payment', { page: 4, number: 2, kind: 'native',
  stage: 'payment',
  ends: { [SIGNED]: ['payment_uncertain', [4, 12, 2, 1, 1]], [READ]: ['broadcast_reported', [4, 13, 2, 2, 1]], [SAVED]: ['broadcast_reported', [4, 13, 2, 2, 1]] } });
