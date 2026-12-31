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

test('buyer guide says that an app without a terminal cannot buy, and which page sets the daily limit', () => {
  const guide = read(GUIDE), status = (sectionBody(guide, 'Status') ?? '').replace(/\s+/g, ' ');
  assert.ok(status.includes('**An app without a terminal cannot buy in this first opening.**'));
  assert.ok(status.includes('each fresh purchase that reaches its first approval prompt stops with `approval_terminal_unavailable` before anything is signed or sent (input, settings, limit, seller and Listing checks can refuse earlier).'));
  const [, section = ''] = guide.split('\n### Set the daily limit\n'), limit = section.split('\n## ')[0]!.replace(/\s+/g, ' ');
  for (const sentence of [
    '**In the plugin**, with both wallet modes on, `demos_onboard_set_limit` saves the second limit.',
    'A limit approves no payment. Each purchase still asks for both of your approvals.',
    '**The separate server** has no such page. Write the file yourself.',
  ]) assert.ok(limit.includes(sentence), sentence);
});

test('buyer guide says what a changed network fee does', () => {
  const [, section = ''] = read(GUIDE).split('\n## Limits and cost\n'), limits = section.split('\n## ')[0]!;
  for (const sentence of [
    'If the network fee changes after you approved the order record and before it is sent, nothing is sent by itself: a new page shows the new amount, and only a new approval sends it.',
  ]) assert.ok(limits.includes(sentence), sentence);
});

test('buyer guide says how the wallet lock, a second name and a mounted keystore show', () => {
  const guide = read(GUIDE), [status, limits] = ['Status', 'Limits and cost'].map((heading) => (sectionBody(guide, heading) ?? '').replace(/\s+/g, ' '));
  for (const sentence of [
    'On a startup refusal the server prints only `Buyer startup refused` to stderr, with no error code, and exits with code `1`.',
    'The wallet opens with a purchase call, not at the start.',
    '`dacs_buy` then says in a fixed text without a path that the wallet is in use (`journal_locked`, while `<keystore>.purchase-lock` is there) or that the keystore file has more than one name (`keystore_hard_linked`).',
  ]) assert.ok(status!.includes(sentence), sentence);
  for (const sentence of [
    'A wrong path in `DEMOS_KEYSTORE` can also give `keystore_address_unavailable`.',
    'To use the keystore in a container or on another computer, mount its whole folder, never the single file, and never use a copy of the file beside the original.',
    'A wallet file that is mounted on its own has two places and so two locks: both can sign at the same time, and each counts a daily limit of its own.',
  ]) assert.ok(limits!.includes(sentence), sentence);
  assert.doesNotMatch(guide, /says so when it starts/);
});

test('buyer guide says when a wrong password shows, how long a close waits and what to look up before old files are moved', () => {
  const guide = read(GUIDE).replace(/\s+/g, ' ');
  for (const sentence of [
    'A wrong keystore password shows only after your first approval, with the code `keystore_unlock_failed`.',
    'The purchase then ends. Nothing is signed, sent or paid. Its amounts are free again if the saved records prove that nothing can still be paid.',
    'The ended purchase still counts toward the number of purchases allowed that UTC day.',
    'Correct the password, and start a new purchase with `new_purchase: true`.',
    'Damaged encrypted data can also give `keystore_unlock_failed`.',
    'If the password is right or you see `invalid_mnemonic`, check the keystore against your backup before trying again.',
    'On systems with Unix permissions, a keystore that others can read is refused after the first approval with `keystore_unreadable`.',
    'Use `chmod 600` on the keystore file so only you can read and write it.',
    'Before your first approval, only the keystore file\'s public address is read (and whether a password is given); nothing unlocks the signing key before approval.',
    'It waits up to 17 seconds for a step that still runs, up to 17 seconds for a wallet that is still opening, and up to 5 seconds for each other part.',
    'The host program may stop the server sooner, leaving the wallet lock in place.',
    'If something did not close, the error output includes `purchase_close_incomplete` and may have more than one line. The exit code is 1.',
    'If a part still hangs a second after a report, the server waits until all purchase parts have finished closing.',
    'It allows up to 17 seconds from the last report for a wallet lock to be released.',
    'Before you move any file, look on the chain whether the last payment went out. Do not buy the same thing again until you know.',
  ]) assert.ok(guide.includes(sentence), sentence);
  assert.doesNotMatch(guide, /password is refused before the first approval/);
});

test('the buyer guide keeps the wallet files together during a move', () => {
  const saved = sectionBody(read(GUIDE), 'Saved purchases')?.replace(/\s+/g, ' ');
  assert.ok(saved?.includes('To move a wallet, move its whole folder.'));
  assert.ok(saved.includes('Keep `<keystore>.purchases.sqlite-wal` and `<keystore>.purchases.sqlite-shm` with the database whenever they are present, also after a hard stop.'));
  assert.ok(saved.includes('Include `<keystore>.purchase-approvals.json` whenever it exists.'));
});

test('the design note explains which writes block a new purchase', () => {
  const restart = sectionBody(read(DESIGN_NOTE), 'What a restart does')?.replace(/\s+/g, ' ');
  assert.ok(restart?.includes('An `approved` write has not been claimed and does not by itself block a new purchase.'));
  assert.ok(restart.includes('If the key was never called, the same write saves the proof of that, bound to the purchase, the claim, the wallet, the network and the hash of the order\'s bytes.'));
  assert.ok(restart.includes('After a restart, a closed `unsent` order frees the wallet only with that proof and a whole wallet history that has no signature, started request or key call for it, or with a matching held signature or withheld confirmation.'));
  assert.ok(restart.includes('An answered confirmation or a started broadcast keeps it held. Both reserved amounts stay charged.'));
  const guide = read(GUIDE).replace(/\s+/g, ' ');
  assert.ok(guide.includes('A closed order that was never signed frees the wallet only when its saved proof is there and matches the purchase, the approval, the wallet, the network and the exact order. The wallet\'s whole history must also show no signature and no started request for it.'));
  assert.ok(guide.includes('A signature alone, or an empty history without the saved proof, leaves it unknown whether the order record was sent.'));
  assert.ok(guide.includes('If no saved record can ever clear a closed order, the refusal says that the wallet is blocked for good.'));
  assert.ok(guide.includes('The wallet stays blocked before any new approval page opens.'));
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

test('the buyer guide names the one way to continue a purchase, and says that the purchase switch also stops it and that no view offers it', () => {
  const text = read(GUIDE).replace(/\s+/g, ' ');
  for (const sentence of [
    'While buying is switched off (`STDIO_PURCHASE_ACTIVATION` is `held`), so is continuing a purchase.',
    'A later `dacs_buy` with the `purchaseId` alone continues that purchase, as far as its saved records allow. Only the retry answer sets `next: \'resume\'`. A clock hold says it in its message.',
    'Only the retry answer after a temporary error before the payment is signed sets `next: \'resume\'` and `retry: \'resume\'`. A clock hold before the Pay page says in its message that you can call `dacs_buy` again.',
    '`dacs_buy` with its `purchaseId` alone can read the network again for a payment that may be out, a superseded payment awaiting final resolution, or a due delivery, just like repeating the Listing. The buyer uses a saved final resolution without asking the client to resolve it again. None of these checks pays again.',
    'it continues no purchase. Only a `dacs_buy` with its `purchaseId` alone does that.',
    '| `dacs_buy` | Takes `listingId`, `version`, `seller`, and optional boolean `new_purchase` (default `false`), or `purchaseId` alone to continue one purchase;',
    'To continue one purchase, give `dacs_buy` its `purchaseId` alone, with no other field.',
    'A held purchase is not continued before the time that its message names.',
    'Time asleep counts toward the signing deadline.',
    'After a temporary error, if the message invites another call, call `dacs_buy` again now with that `purchaseId` alone.',
    'If a lock or a stop keeps a declined purchase open, the answer names the purchase and its saved end. You will not be asked again for that purchase.',
    'No tool cancels a purchase on request.',
  ]) assert.ok(text.includes(sentence), sentence);
  // The guide keeps the paragraph next to the table of the tools.
  assert.match(sectionBody(read(GUIDE), 'Tools') ?? '', /\n\nTo continue one purchase, give `dacs_buy` its `purchaseId` alone/);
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

/** Extract the opening line and titled `- **Title.** ...` bullets of a section. */
function parseRepeatSection(rawSection: string): { opening: string; bullets: Map<string, string> } {
  const lines = rawSection.split('\n').map((line) => line.trim()).filter(Boolean);
  const opening = lines[0] ?? '';
  const bullets = new Map<string, string>();
  for (const line of lines.slice(1)) {
    const match = line.match(/^- \*\*([^*]+)\*\*\s+(.+)$/);
    assert.ok(match, `unexpected line in "${REPEAT_HEADING}": ${line}`);
    assert.ok(!bullets.has(match[1]!), `second bullet with the title "${match[1]}" in "${REPEAT_HEADING}"`);
    bullets.set(match[1]!, match[2]!.replace(/\s+/g, ' '));
  }
  return { opening, bullets };
}

const READ_ONLY_STATUS_SENTENCE =
  '`dacs_purchase_status` reads one saved purchase by `purchaseId` and asks for no approval; only while its payment may be out does it also ask the chain when purchases are open and preflight checks pass (see [Check a purchase](#check-a-purchase)).';
const UNBUILT_RESUME_SENTENCE =
  'Continuing an existing purchase is not built in this version (`dacs_buy` takes a `purchaseId` alone for it, and `resume` refuses with `resume_unbuilt`).';

const BUILT_RESUME_SENTENCE =
  '`dacs_buy` with a `purchaseId` alone continues that one purchase, as far as its saved records allow (see [Tools](#tools)).';
/** What a guide says while continuing a purchase is not built. */
const UNBUILT_WORDS = /\bresume_unbuilt\b|continuing\s+(?:a|an\s+existing)\s+purchase(?:\s+with\s+its\s+`purchaseId`\s+alone)?\s+is\s+not\s+built/i;

/** Verify the resume-status honesty rule against the buyer adapter source. */
function assertResumeHonesty(sectionText: string, statusBullet: string, adapterSource: string): void {
  const resumeUnbuilt = /async\s+resume\s*\([^)]*\)\s*\{\s*refuse\(\s*'resume_unbuilt'\s*\);\s*\}/.test(adapterSource);
  assert.equal(statusBullet, `${READ_ONLY_STATUS_SENTENCE} ${resumeUnbuilt ? UNBUILT_RESUME_SENTENCE : BUILT_RESUME_SENTENCE}`);
  if (!resumeUnbuilt) assert.doesNotMatch(sectionText, UNBUILT_WORDS);
}

test('buyer guide states the repeat-purchase rule, explicit new_purchase cases, and read-only status', () => {
  const rawSection = sectionBody(read(GUIDE), REPEAT_HEADING);
  assert.ok(rawSection, `${GUIDE} is missing "${REPEAT_HEADING}"`);
  const { opening, bullets } = parseRepeatSection(rawSection);

  assert.equal(opening, 'These rules apply to the purchase flow.');
  assert.deepEqual([...bullets.keys()], [
    'Repeat calls of the same Listing.',
    'Unconfirmed recorded orders.',
    'When the window closes.',
    'At the wallet check.',
    'Starting a second purchase.',
    'Reading versus continuing.',
    'The seller receipt before Pay.',
  ]);
  assert.throws(() => parseRepeatSection(`${opening}\n- **Starting a second purchase.** Another text.\n${rawSection.trim().split('\n').slice(1).join('\n')}`), assert.AssertionError);

  const repeatBullet = bullets.get('Repeat calls of the same Listing.');
  assert.equal(
    repeatBullet,
    "Calling `dacs_buy` again without `new_purchase: true` for the same `listingId`, `version` and `seller` returns the purchase that was started without it and its `purchaseId` without creating a second purchase. While that purchase is still open, a repeat starts nothing new. It usually answers `purchase_in_progress`, or `awaiting_approval` once the order is recorded. After a restart, a repeat still returns that `purchaseId` with its saved status and does not continue the purchase. A repeat can read the network for an uncertain payment, an issued payment marked `superseded` that still needs a final resolution, or a paid purchase whose delivery check is due. The purchase window lasts 30 minutes. After that, subject to the order hold below, each call for the same Listing, with or without `new_purchase: true`, first ends the purchases of that Listing whose saved records prove that nothing can still be paid for them, unless the daily limit refuses the call. That frees the amounts of such a purchase when the records also prove that its order record was never given out for sending. The wallet cancellation below has its own payment release. If a stop cut such a release off halfway, that call finishes it, once and on the same proof. A purchase that may still be paid, or whose records do not match for any other reason, stays as it is.",
  );

  assert.equal(
    bullets.get('Unconfirmed recorded orders.'),
    "If the client cannot confirm the recorded order before the approval challenge, at handoff or at the wallet check, the wallet stays blocked for every Listing, including after a restart. Use `dacs_purchase_status` with the saved `purchaseId` to see the hold and UTC deadline. This also works for an order started with `new_purchase: true`. Status alone never ends the hold.",
  );

  assert.equal(
    bullets.get('When the window closes.'),
    "Time alone leaves the hold in place. A new purchase checks the saved records across Listings. Before handoff, the client can end the order on proof that it cannot be paid. A repeat of the original Listing can also record expiry before approval. Both amounts stay counted for these endings.",
  );

  assert.equal(
    bullets.get('At the wallet check.'),
    "When purchases are available, ask again with `dacs_buy` and the original `purchaseId` alone. After the deadline, the client can cancel a withdrawn payment only after checking the exact transfer, the wallet records and the unused transaction number. An unavailable answer leaves the order on hold. You can ask again. If a save fails and the hold remains, restart the server and ask again with the original `purchaseId`. If another transaction used that number, the hold can last indefinitely. You can buy with another wallet. After a restart, status says when the saved records have yet to be checked. Use the original `purchaseId` to ask again. Once the cancellation is saved and checked, the seller was not paid. The payment reservation is returned once to the UTC day that holds it. A settled order fee stays on its original day, and the purchase counts on both days when the payment reservation moves to a later day. If local cleanup is pending, the reservation can still count until the next successful check.",
  );

  const secondBullet = bullets.get('Starting a second purchase.');
  assert.equal(
    secondBullet,
    "Once a purchase of a Listing has been started without `new_purchase: true`, only explicit `new_purchase: true` starts another purchase of the same Listing. Use it to buy again only when the earlier purchase has ended: its status is `cancelled`, `expired`, `agreement_rejected`, `order_recorded_never_paid`, `payment_failed`, `payment_mismatch`, `terms_changed` or `superseded`, it is a paid and finished purchase (`status` `settled_verified` with `stage` `completed` and `outcome.class: 'result'`), its `status` is `settled_verified` with a rejected `stage` (`agreement-rejected` or `delivery-rejected`, or `claim-rejected`, `evidence-rejected` or `bundle-rejected`, which are returned wrapped as seller data; see [Seller text in tool results](#seller-text-in-tool-results)), or its answer says `retry: 'explicit-new'` together with an ended status (not while its status is still open, such as `agreement_pending`). Each call with `new_purchase: true` requests a separate purchase, subject to the same preflight checks, limits and holds. A repeat without it always returns the purchase that was started without it, never a later one; if there is none yet, it starts one, so leave the flag out on your first call. Keep the later `purchaseId` and check it before you buy again.",
  );

  const statusBullet = bullets.get('Reading versus continuing.');
  assert.ok(statusBullet, `${GUIDE} is missing the reading-versus-continuing bullet`);

  const adapter = read('buyer/src/buyer-adapter.mjs');
  // The whole guide says it, not only this section.
  assertResumeHonesty(read(GUIDE), statusBullet, adapter);
  const builtAdapter = 'async resume(id) { return resumePurchase(id); }', unbuiltAdapter = "async resume() { refuse('resume_unbuilt'); },";
  const staleBullet = `${READ_ONLY_STATUS_SENTENCE} ${UNBUILT_RESUME_SENTENCE}`;
  const builtBullet = `${READ_ONLY_STATUS_SENTENCE} ${BUILT_RESUME_SENTENCE}`;
  assert.throws(() => assertResumeHonesty(staleBullet, staleBullet, builtAdapter), assert.AssertionError);
  assert.throws(() => assertResumeHonesty(builtBullet, builtBullet, unbuiltAdapter), assert.AssertionError);
  for (const stale of ['`resume` refuses with `resume_unbuilt`.', 'Continuing a purchase\nis not built.', 'Continuing a purchase with its `purchaseId` alone is not built yet.']) {
    assert.throws(() => assertResumeHonesty(`${builtBullet}\n${stale}`, builtBullet, builtAdapter), assert.AssertionError, stale);
  }
  assert.doesNotThrow(() => assertResumeHonesty(builtBullet, builtBullet, builtAdapter));
});

test('buyer guide says when an unpaid purchase ends and what then becomes of its amounts and of the wallet', () => {
  const guide = read(GUIDE), flat = (heading: string) => (sectionBody(guide, heading) ?? '').replace(/\s+/g, ' ');
  for (const [heading, text] of [
    ['Held purchases', 'release a lock that a stopped server left in the client\'s journal (see Locks, step 3), and restart. This frees the wallet only if the saved records prove it.'],
    ['Held purchases', 'A purchase that has started and is not paid yet keeps both amounts charged. The call that ends it after its 30 minutes frees them only if the saved records prove that nothing can still be paid and that its order record was never given out for sending (see [Repeat purchases and the seller receipt](#repeat-purchases-and-the-seller-receipt)).'],
    ['Held purchases', 'If a stop cut off the release of its amounts, the next call for the same Listing after its 30 minutes finishes that release if the saved records prove that nothing can still be paid. Every other mismatch stays held. It also holds that release while it belongs to another purchase of the same wallet.'],
    ['Limits and cost', 'The `.step` file belongs to the claim mark and must never be edited or deleted.'],
    ['Limits and cost', 'A release that a stop cut off is finished by the next call for the same Listing, once the 30 minutes of that purchase are over and the saved records prove that nothing can still be paid. For any other mismatch, a person can resolve one mismatched stage per call'],
    ['Saved purchases', 'A purchase that is not paid stays open for 30 minutes, and the next call for the same Listing then ends it if the saved records prove that nothing can still be paid. After 24 hours it can no longer be paid at all. Time alone frees none of its amounts: [Repeat purchases and the seller receipt](#repeat-purchases-and-the-seller-receipt) says when they are free again. While its payment may be out, only the network\'s own answer for that payment lowers what is held for it.'],
  ]) assert.ok(flat(heading).includes(text), text);
  assert.doesNotMatch(guide, /closes after 24 hours/);
});

test('buyer guide names the purchase that a repeated call returns and every class that can leave something open', () => {
  const guide = read(GUIDE);
  const flat = (heading: string) => (sectionBody(guide, heading) ?? '').replace(/\s+/g, ' ');
  assert.ok(flat('Two approvals').includes(
    '(left out, it is `false`; a repeated call returns the purchase of that Listing that was started without `new_purchase`, and `new_purchase: true` starts another purchase of it on purpose)',
  ));
  assert.ok(flat('Check a purchase').includes(
    "Other classes can also mean that something is still open: `held` after a stop that came later than earlier work, `suspended` when a stop was recorded, `not-started` or `refused` with `retry: 'none'`, and `readback-only`, for example",
  ));
});

test('buyer guide says which status means paid and that no tool uses the purchase parts while buying is switched off', () => {
  const guide = read(GUIDE), flat = (heading: string) => (sectionBody(guide, heading) ?? '').replace(/\s+/g, ' ');
  assert.ok(flat('Check a purchase').includes(
    "A purchase with the `status` `settled_verified` is paid, also while its `outcome.class` is `unknown`: that class then speaks about the steps after the payment. Do not buy it again.",
  ));
  assert.ok(flat('The record of what the wallet sent').startsWith('`dacs_buy` uses these parts. No tool uses them while buying is switched off.'));
  assert.ok(flat('How a purchase step opens your wallet').startsWith('`dacs_buy` uses this part. No tool uses it while buying is switched off.'));
  assert.doesNotMatch(guide, /no tool uses (?:it|them) yet/);
});

test('buyer guide states the seller receipt range rule, single Start reservation, and no obsolete claims or second spending cap', () => {
  const guide = read(GUIDE);
  const rawSection = sectionBody(guide, REPEAT_HEADING);
  assert.ok(rawSection, `${GUIDE} is missing "${REPEAT_HEADING}"`);
  const { bullets } = parseRepeatSection(rawSection);
  const receiptBullet = bullets.get('The seller receipt before Pay.');
  assert.equal(
    receiptBullet,
    "Start makes the single reservation for both stages (the order record and the payment); Pay makes no reservation call. When Pay runs, a missing, malformed, differently bound, too small (below the price plus the payment's network fee), too large (above the price plus both fee ceilings) or over-cap (above the smaller of `DEMOS_DAILY_CAP_DEM` and 4,000 DEM, not what is left today; there is no separate second spending-cap setting) seller receipt stops Pay before Approval 2, any payment payload or any wallet signature; the reservation Start made stays held under the existing rules and the anchor fee already spent stays spent. Pay follows in the same `dacs_buy` call, once the seller has confirmed the recorded order. A later call for the Listing never starts it. On the server that started the purchase, a call with the `purchaseId` alone can start Pay if that server has not asked yet or continue it with a valid saved approval (see [Tools](#tools)).",
  );

  assert.doesNotMatch(guide, /\bbuyerMandateCapOs\b/);
  assert.doesNotMatch(guide, /\bsimulated-only\b|\b3 DEM\b.*\bprototype\b|\bprototype\b.*\b3 DEM\b/i);
});

test('both guides describe the plugin buyer options and local buyer installation', () => {
  for (const file of ['README.md', GUIDE]) {
    const guide = read(file);
    for (const name of ['wallet_mode', 'buyer_wallet_mode', 'directory_origin', 'chain_rpc_url', 'trusted_node_public_key']) {
      assert.ok(guide.includes('`' + name + '`'), file + ' ' + name);
    }
    assert.match(guide, /^npm --prefix buyer ci /m);
    assert.ok(guide.includes('npm run build'));
    assert.ok(guide.includes('Install the plugin again'));
  }
});
