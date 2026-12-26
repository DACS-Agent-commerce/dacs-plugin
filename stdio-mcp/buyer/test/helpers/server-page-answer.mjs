import { OperationError } from '@kynesyslabs/dacs-client';
import { openServer } from './registered-server.mjs';

// The first check inside Start counts the call and ends it before the wallet opens.
export default async world => {
  const rows = [];
  for (const value of world.job.decisions) {
    let decisions = 0, starts = 0;
    const reconciliation = {
      heldStep: () => null,
      requireReconciled() { starts++; throw new OperationError('start_reached', 'start_reached'); },
    };
    const { buy, b, client } = await openServer(world, {
      ports: { reconciliation },
      wrapHandle: handle => ({ ...handle, decision: handle.decision.then(() => { decisions++; return value; }) }),
    });
    try {
      const { answer } = await buy({ new_purchase: true });
      rows.push({ decisions, starts, effects: b.effects(), code: answer.code ?? answer.outcome.code });
    } finally { await client.close(); }
  }
  return rows;
};
