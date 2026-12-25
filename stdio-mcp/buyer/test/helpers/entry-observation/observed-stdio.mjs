import { StdioServerTransport as Real } from '@modelcontextprotocol/sdk/server/stdio.js';
import { armed, live, note, observation } from './state.mjs';

observation.redirects.stdio = true;
export * from '@modelcontextprotocol/sdk/server/stdio.js';

/** Notes the start and the end of each close. It closes nothing by itself. */
export class StdioServerTransport extends Real {
  constructor(...args) {
    super(...args);
    this.seen = { id: observation.transports.length, connected: false, closeCalls: 0, closeState: 'idle', mcpCloseCallbackCalls: 0 };
    observation.transports.push(this.seen);
    live.transport = this;
  }
  async close() {
    this.seen.closeCalls++;
    this.seen.closeState = 'pending';
    note('transport-close-start');
    await super.close();
    const isRefused = armed.transportClose === 'reject';
    this.seen.closeState = isRefused ? 'rejected' : 'resolved';
    note('transport-close-settled');
    if (isRefused) throw new Error('test close refused');
  }
}
