// Shows one real Start page through the terminal it was started on. It tells its parent the link that the terminal got, then the decision, and
// stays until the parent ends it, so a second press finds the page as the first one left it.
import {once} from 'node:events';
import {readSync} from 'node:fs';
import {createApprovalTerminal, withApprovalTerminal} from '../../src/approval-terminal.mjs';
import {approvalCard, createPageApproval} from '../../src/page.mjs';

const page = createPageApproval(), ended = once(process, 'message');
async function show() {
  const hold = await page.prepare({card: approvalCard(1, JSON.parse(process.argv[2])), expiresAt: Date.now() + 25_000});
  // The link is on the terminal by the time the page is activated.
  return {...hold, activate() {
    const bytes = Buffer.alloc(256), length = readSync(Number(process.env.DEMO_MASTER), bytes);
    hold.activate();
    process.send({link: bytes.toString('utf8', 0, length)});
  }};
}
process.send({decision: await withApprovalTerminal(createApprovalTerminal(), Object.assign(show, {signal: new AbortController().signal}))});
await ended;
await page.close();
process.disconnect();
