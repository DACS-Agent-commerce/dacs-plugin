// The buyer server of registered-server.mjs over stdio, with the real controlling terminal of its process. pty-child.test.mjs starts it with
// the activation hook and the client hold hook. Each step of the page and the terminal is one line of the events file, and never the link.
import { appendFileSync } from 'node:fs';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createApprovalTerminal } from '../../src/approval-terminal.mjs';
import { openAdmittedService } from './admitted-service.mjs';
import { serveBuyer } from './registered-server.mjs';

const { BUYER_EVENTS: file, BUYER_CASE } = process.env, job = JSON.parse(BUYER_CASE), left = Promise.withResolvers(), answers = [];
const note = name => appendFileSync(file, name + '\n');
const { scenario: world, close } = await openAdmittedService(job), device = createApprovalTerminal();
const terminal = { acquire() {
  const lease = device.acquire();
  note('acquire');
  return { write(link) { lease.write(link); note('write'); }, close() { lease.close(); note('close'); } };
} };
const spy = buyer => ({ status: id => buyer.status(id), resume: args => buyer.resume(args), buy(args) { const answer = buyer.buy(args); answers.push(answer.catch(() => {})); return answer; } });
const { b, server } = serveBuyer(world, { spy, ports: { terminal }, async beforePage() { if (job.delay) { note('waiting'); await left.promise; } } });
b.events.push = (...names) => names.forEach(note);

const transport = new StdioServerTransport();
transport.onclose = () => left.resolve();
process.stdin.once('end', () => { note('eof'); void transport.close(); });
await server.connect(transport);
await left.promise;
await Promise.all(answers);
note(JSON.stringify({ operations: b.operations(), effects: b.effects() }));
await close();
