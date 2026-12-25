// Observes the entry's approval terminal without changing its behavior. Reports a count after each write, never the link.
import * as real from '../../../src/approval-terminal.mjs';
import { observation, send } from './state.mjs';

observation.redirects.terminal = true;
export * from '../../../src/approval-terminal.mjs';

let written = 0;

/** Wraps the real terminal and emits a numeric marker after each completed write. */
export function createApprovalTerminal(options) {
  const terminal = real.createApprovalTerminal(options);
  return {
    acquire() {
      const lease = terminal.acquire();
      return {
        write(text) {
          lease.write(text);
          send('entry-observation-link-written', { count: ++written });
        },
        close: () => lease.close(),
      };
    },
  };
}
