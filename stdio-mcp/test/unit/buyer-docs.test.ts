/**
 * The buyer documents: their links and headings resolve, in a checkout and in the packed
 * archive, their tool table equals the registered tools, and every MCP host example starts an
 * existing server file directly. A package runner prints its own lines to stdout, which breaks stdio MCP.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { TOOL_NAMES } from '../../buyer/src/server.mjs';

const PACKAGE_ROOT = path.join(import.meta.dirname, '../..');
const GUIDE = 'BUYER.md';
const DESIGN_NOTE = 'BUYER-DESIGN.md';
const CHECKER_GUIDE = 'docs/thin-plugin.md';
const BUYER_SERVER = 'buyer/src/server.mjs';
const SEAM_HEADING = 'The signing and transmission seam';
const PACKAGE_RUNNERS = new Set(['npm', 'npx', 'pnpm', 'yarn', 'bunx']);

interface McpServer { command?: string; args?: string[] }

const read = (file: string): string => fs.readFileSync(path.join(PACKAGE_ROOT, file), 'utf8');
const packageFiles = (): string[] => JSON.parse(read('package.json')).files;

/** The targets of the relative Markdown links in a text, with any `#fragment` kept. */
const relativeLinks = (markdown: string): string[] =>
  [...markdown.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]!).filter((target) => !/^[a-z]+:/i.test(target));

const headings = (markdown: string): string[] => [...markdown.matchAll(/^## (.+)$/gm)].map((m) => m[1]!);
const allHeadings = (markdown: string): string[] => [...markdown.matchAll(/^#{1,6} (.+)$/gm)].map((m) => m[1]!);

/** The fragment that GitHub gives a heading. */
const fragment = (heading: string): string => heading.toLowerCase().replace(/[^\w\s-]/g, '').replace(/\s/g, '-');

/** Resolve a relative Markdown link target against `sourceFile` and verify file and heading exist. */
function assertRelativeLinkResolves(sourceFile: string, target: string): string {
  const [rawPath = '', rawHash] = target.split('#');
  const resolved = rawPath === ''
    ? sourceFile
    : path.posix.normalize(path.posix.join(path.posix.dirname(sourceFile), rawPath));
  assert.ok(!resolved.startsWith('..'), `${sourceFile}: link escapes package root: ${target}`);
  const full = path.join(PACKAGE_ROOT, resolved);
  assert.ok(fs.existsSync(full) && fs.statSync(full).isFile(), `${sourceFile}: broken link target ${target}`);
  if (rawHash !== undefined) {
    const targetHeadings = allHeadings(read(resolved)).map(fragment);
    assert.ok(targetHeadings.includes(rawHash), `${sourceFile}: missing heading #${rawHash} in ${resolved}`);
  }
  return resolved;
}

/** The MCP servers in a JSON file, or in every fenced block of a Markdown file that configures some. */
function mcpServers(file: string, text: string): McpServer[] {
  const blocks = file.endsWith('.json') ? [text] : [...text.matchAll(/^\s*```.*\n([\s\S]*?)^\s*```\s*$/gm)].map((m) => m[1]!);
  return blocks.filter((block) => block.includes('"mcpServers"')).flatMap((block) => Object.values<McpServer>(JSON.parse(block).mcpServers));
}

/** The package runners that a server's command or arguments name, also inside a shell string. */
const packageRunners = ({ command = '', args = [] }: McpServer): string[] =>
  [command, ...args].flatMap((part) => part.split(/[\s;&|]+/))
    .filter((word) => PACKAGE_RUNNERS.has(path.basename(word).replace(/\.(cmd|exe)$/i, '').toLowerCase()));

/** True if the example runs Node on an absolute path to the existing buyer server file. */
function launchesBuyerServer({ command, args = [] }: McpServer): boolean {
  const entry = args[0] ?? '';
  const marker = '/stdio-mcp/';
  const index = entry.indexOf(marker);
  if (command !== 'node' || !path.posix.isAbsolute(entry) || index < 0) return false;
  const rel = entry.slice(index + marker.length);
  return rel === BUYER_SERVER && fs.existsSync(path.join(PACKAGE_ROOT, rel));
}

/** A host example that starts the buyer through its npm script. */
const NPM_SCRIPT_EXAMPLE = '```json\n{ "mcpServers": { "buyer": { "command": "npm", "args": ["run", "start:buyer"] } } }\n```\n';

test('buyer guide and design note are linked from the stdio README and all links resolve', () => {
  const readmeLinks = relativeLinks(read('README.md'));
  for (const file of [GUIDE, DESIGN_NOTE]) {
    assert.ok(readmeLinks.includes(file), `README.md does not link to ${file}`);
    assert.ok(fs.statSync(path.join(PACKAGE_ROOT, file)).isFile());
    assert.ok(packageFiles().includes(file), `${file} is not packed`);
  }
  for (const link of readmeLinks.filter((t) => t.startsWith(GUIDE) || t.startsWith(DESIGN_NOTE))) {
    assertRelativeLinkResolves('README.md', link);
  }
  for (const doc of [GUIDE, DESIGN_NOTE, CHECKER_GUIDE]) {
    for (const link of relativeLinks(read(doc))) assertRelativeLinkResolves(doc, link);
  }
});

test('buyer guide status precedes install and start instructions and keeps wallet sections', () => {
  const found = headings(read(GUIDE));
  assert.equal(found[0], 'Status');
  assert.ok(found.indexOf('Install') > 0);
  assert.ok(found.indexOf('Start the server') > found.indexOf('Install'));
  for (const section of ['Settings', 'Limits and cost', 'Locks', 'The marker', 'Saved purchases']) {
    assert.ok(found.includes(section), `${GUIDE} is missing section "${section}"`);
  }
});

test('buyer signing seam is present in the checker document and design note and linked files are packed', () => {
  assert.ok(headings(read(CHECKER_GUIDE)).includes(SEAM_HEADING));
  assert.ok(headings(read(DESIGN_NOTE)).includes(SEAM_HEADING));
  assert.ok(relativeLinks(read(DESIGN_NOTE)).includes(`${CHECKER_GUIDE}#${fragment(SEAM_HEADING)}`));

  const report = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: PACKAGE_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  });
  const packed = new Set(JSON.parse(report)[0].files.map((file: { path: string }) => file.path));
  const linked = new Set<string>([GUIDE, DESIGN_NOTE, CHECKER_GUIDE]);
  for (const doc of [GUIDE, DESIGN_NOTE, CHECKER_GUIDE]) {
    for (const link of relativeLinks(read(doc))) linked.add(assertRelativeLinkResolves(doc, link));
  }
  for (const file of linked) assert.ok(packed.has(file), `${file} is not in the packed archive`);
});

test('MCP server examples never use a package runner as the transport command', () => {
  assert.ok(mcpServers(GUIDE, read(GUIDE)).length > 0, `${GUIDE} has no MCP host example`);
  const tracked = execFileSync('git', ['ls-files', '-z', '--', '*.md', '*.json'], { cwd: PACKAGE_ROOT, encoding: 'utf8' }).split('\0').filter(Boolean);
  for (const file of new Set([GUIDE, ...tracked])) {
    for (const server of mcpServers(file, read(file))) assert.deepEqual(packageRunners(server), [], file);
  }

  assert.deepEqual(mcpServers('example.md', NPM_SCRIPT_EXAMPLE).flatMap(packageRunners), ['npm']);
  assert.deepEqual(packageRunners({ command: 'sh', args: ['-c', 'cd /srv && /usr/bin/npx demos-mcp'] }), ['/usr/bin/npx']);
});

test('buyer MCP examples launch the existing Node server file directly', () => {
  assert.ok(fs.existsSync(path.join(PACKAGE_ROOT, BUYER_SERVER)));
  const servers = mcpServers(GUIDE, read(GUIDE));
  assert.ok(servers.length > 0, `${GUIDE} has no MCP host example`);
  for (const server of servers) assert.ok(launchesBuyerServer(server), JSON.stringify(server));

  assert.deepEqual(mcpServers('example.md', NPM_SCRIPT_EXAMPLE).map(launchesBuyerServer), [false]);
  assert.equal(launchesBuyerServer({ command: 'node', args: ['/abs/stdio-mcp/buyer/src/missing.mjs'] }), false);
});

test('buyer documentation tool table equals the registered buyer tools', () => {
  const guide = read(GUIDE);
  const table = [...guide.matchAll(/^\| `(\w+)` \|/gm)].map((m) => m[1]!).filter((name) => name.startsWith('dacs_'));
  assert.deepEqual(table.sort(), [...TOOL_NAMES].sort());
  for (const [name] of `${guide}\n${read(DESIGN_NOTE)}`.matchAll(/\bdacs_\w+/g)) {
    assert.ok(TOOL_NAMES.includes(name), `${name} is not a buyer tool`);
  }
});

test('buyer guide SDK and wallet library versions match package.json', () => {
  const guide = read(GUIDE);
  const stdioDeps: Record<string, string> = JSON.parse(read('package.json')).dependencies;
  const buyerDeps: Record<string, string> = JSON.parse(read('buyer/package.json')).dependencies;
  const dacsPin = guide.match(
    /`@kynesyslabs\/dacs`, `@kynesyslabs\/dacs-client`, and `@kynesyslabs\/dacs-node` to\s+`([^`]+)`/,
  );
  assert.ok(dacsPin?.[1], `${GUIDE} does not state the pinned @kynesyslabs/dacs* version`);
  for (const pkg of ['@kynesyslabs/dacs', '@kynesyslabs/dacs-client', '@kynesyslabs/dacs-node']) {
    assert.ok(stdioDeps[pkg], `package.json is missing ${pkg}`);
    assert.equal(dacsPin[1], stdioDeps[pkg], `${GUIDE} disagrees with package.json on ${pkg}`);
    assert.equal(dacsPin[1], buyerDeps[pkg], `${GUIDE} disagrees with buyer/package.json on ${pkg}`);
  }
  const demosdkPin = guide.match(/`@kynesyslabs\/demosdk` to\s+`([^`]+)`/);
  assert.ok(demosdkPin?.[1], `${GUIDE} does not state the pinned @kynesyslabs/demosdk version`);
  assert.ok(stdioDeps['@kynesyslabs/demosdk'], 'package.json is missing @kynesyslabs/demosdk');
  assert.equal(demosdkPin[1], stdioDeps['@kynesyslabs/demosdk'], `${GUIDE} disagrees with package.json on @kynesyslabs/demosdk`);
});

/** Extract the body of one level-two section from Markdown, or null when absent. */
function sectionBody(markdown: string, heading: string): string | null {
  const sections = markdown.split(/^## /m).slice(1);
  for (const part of sections) {
    const end = part.indexOf('\n');
    const title = end < 0 ? part : part.slice(0, end);
    if (title === heading) return end < 0 ? '' : part.slice(end + 1).trim();
  }
  return null;
}

const REPEAT_HEADING = 'Repeat purchases and the seller receipt';

test('buyer guide places Repeat purchases and the seller receipt directly after Start the server', () => {
  const found = headings(read(GUIDE));
  const startIndex = found.indexOf('Start the server');
  const repeatIndex = found.indexOf(REPEAT_HEADING);
  const toolsIndex = found.indexOf('Tools');
  assert.ok(startIndex > 0, `${GUIDE} is missing "Start the server"`);
  assert.ok(repeatIndex > 0, `${GUIDE} is missing "${REPEAT_HEADING}"`);
  assert.equal(repeatIndex, startIndex + 1, `"${REPEAT_HEADING}" must appear directly after "Start the server"`);
  assert.ok(toolsIndex > repeatIndex, `"${REPEAT_HEADING}" must precede "Tools"`);
});

test('buyer guide states the repeat-purchase rule, explicit new_purchase cases, and read-only status', () => {
  const rawSection = sectionBody(read(GUIDE), REPEAT_HEADING);
  assert.ok(rawSection, `${GUIDE} is missing "${REPEAT_HEADING}"`);
  const section = rawSection.replace(/\s+/g, ' ');
  assert.match(section, /returns the first purchase and its `purchaseId` without creating a second purchase/i);
  assert.match(section, /`purchase_in_progress`/);
  assert.match(section, /after a restart,.*first `purchaseId`.*status read back.*does not continue/i);
  assert.match(section, /only explicit `new_purchase: true` starts another purchase/i);
  assert.match(section, /declined or expired first approval/i);
  assert.match(section, /Start that ended before it was saved for payment/i);
  assert.match(section, /bootstrap definitely failed/i);
  assert.match(section, /`dacs_purchase_status` only reads/i);

  const adapter = read('buyer/src/buyer-adapter.mjs');
  if (/async resume\(\)\s*\{\s*refuse\('resume_unbuilt'\);\s*\}/.test(adapter)) {
    assert.match(section, /`resume_unbuilt`/);
    assert.match(section, /`dacs_buy` does not accept `purchaseId`/);
  }
});

test('buyer guide states the seller receipt range rule, single Start reservation, and no obsolete claims or second spending cap', () => {
  const guide = read(GUIDE);
  const rawSection = sectionBody(guide, REPEAT_HEADING);
  assert.ok(rawSection, `${GUIDE} is missing "${REPEAT_HEADING}"`);
  const section = rawSection.replace(/\s+/g, ' ');

  assert.match(section, /Start makes the single reservation/i);
  assert.match(section, /Pay makes no reservation call/i);
  assert.match(section, /missing,\s*malformed,\s*differently bound,\s*too small/i);
  assert.match(section, /below the price plus the payment's network fee/i);
  assert.match(section, /too large \(above the price plus both fee ceilings\)/i);
  assert.match(section, /over-daily-limit/i);
  assert.match(section, /stops Pay before Approval 2, any payment payload or any wallet signature/i);
  assert.match(section, /reservation Start made stays held under the existing rules/i);
  assert.match(section, /anchor fee already spent stays spent/i);

  assert.doesNotMatch(guide, /\bbuyerMandateCapOs\b/);
  assert.doesNotMatch(guide, /\bsimulated-only\b|\b3 DEM\b.*\bprototype\b|\bprototype\b.*\b3 DEM\b/i);
});
