import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { canonicalize, isPurchaseOperationId, normalizeDemAmount, OperationError, PAID_WRITE_FEE_CEILING_OS } from '@kynesyslabs/dacs-client';
import { escapeHtml as esc } from '../dist/approval.js';
import { osToDem } from '../dist/amount.js';
import { printable } from '../dist/confirm-text.js';
import { hasExactly, withinFeeCeiling, WRITES } from './approval-paid-writes.mjs';

/** Refusal shown when an approval has reached its deadline. */
export const EXPIRED = 'Approval expired; run prepare again';
/** Every refusal of a card or an answer. A message never holds seller text, a path or a link. */
const REFUSALS = {
  approval_card_invalid: 'This approval cannot be shown completely and exactly, so no page was opened.',
  approval_expired: 'The time for the answer is over. Nothing was approved.',
  approval_expiry_invalid: 'The approval has no valid end time, so no page was opened.',
  approval_material_invalid: 'A fact of this purchase is missing, so no page was opened. Nothing was signed or sent.',
  approval_prompt_mismatch: 'The text to sign is not the text that was shown. Nothing was signed.',
  buyer_operation_refused: 'The approval was stopped or cancelled. Nothing was approved.',
  purchase_charge_cap: 'The fees, gas and storage of this purchase would go over their limit. Nothing was sent.',
};
const refusal = code => new OperationError(code, REFUSALS[code]);
function demand(condition, code = 'approval_card_invalid') { if (!condition) throw refusal(code); }
/** Build a card. Whatever fails inside, a missing member included, refuses it. */
function checkedCard(build) {
  try { return build(); } catch (error) { throw error instanceof OperationError ? error : refusal('approval_card_invalid'); }
}
const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');
const isText = value => typeof value === 'string' && value.trim() !== '' && value.isWellFormed();

// No purchase page shows a gap: a fact that is missing, empty or of another type refuses before the page server starts.
function short(fact) { demand(isText(fact), 'approval_material_invalid'); return fact; }
// Approval 1 (Start) lists one row per authorised write with the hash the wallet
// seam checks before signing or broadcasting it. Approval 2 (Pay) adds the
// anchor transaction hash. Every value is data, escaped by the page.
/** Return the Start or Pay card for the supplied purchase. */
export function approvalCard(step, purchase) {
  const t = purchase.terms, writes = purchase.intent?.writes ?? [];
  [purchase.request, t.listingId, t.seller, t.payee, t.price?.amount, purchase.feeCeiling, purchase.capRemaining, purchase.evidenceMode, purchase.termsHash].forEach(short);
  demand(Number.isSafeInteger(t.version), 'approval_material_invalid');
  const byKind = kind => writes.find(w => w?.kind === kind) ?? {};
  const rows = [['Approval', step === 1 ? 'Start' : 'Pay'], ['Request', purchase.request],
    ['Listing', `${t.listingId} v${t.version}`], ['Seller', t.seller], ['Payee', t.payee], ['Price', `${t.price.amount} DEM`],
    ['Fee ceiling', `${purchase.feeCeiling} DEM`], ['Network', 'testnet'], ['Cap left', `${purchase.capRemaining} DEM`], ['Mode', purchase.evidenceMode]];
  if (purchase.verification) rows.push(['Listing check', purchase.verification]);
  if (purchase.railResolution) rows.push(['Rail resolution', purchase.railResolution.disposition], ['Rail authority', purchase.railResolution.authorityBasis ?? 'unavailable']);
  if (purchase.intent?.identityEvidence) rows.push(['Identity evidence', purchase.intent.identityEvidence]);
  if (step === 1) {
    const anchor = byKind('agreement-anchor');
    rows.push(['Write 1: seller session delegation', short(byKind('delegation').payloadHash)],
      ['Write 2: identity presentation', short(byKind('identity-presentation').messageHash)],
      ['Write 3: Agreement signature', short(byKind('agreement-signature').agreementHash)],
      ['Write 4: Agreement anchor (storage CREATE)', `${short(anchor.createPayloadHash)} max fee ${anchor.maxFeeOs ? osToDem(BigInt(anchor.maxFeeOs)) : purchase.feeCeiling} DEM`]);
  } else {
    rows.push(['Anchor tx', purchase.anchor?.state === 'simulated' ? 'simulated (none)' : short(purchase.anchor?.transactionHash)]);
  }
  return {headline: step === 1 ? `BUY ${t.listingId}` : `PAY ${t.price.amount} DEM → ${t.seller}`, rows,
    digest: step === 1 ? (purchase.startHash ?? purchase.termsHash) : purchase.termsHash};
}

const CEILING_OS = BigInt(PAID_WRITE_FEE_CEILING_OS), MAX_TEXT_BYTES = 262_144, MAX_PART = 300;
const isOs = value => typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value);
const demText = os => `${osToDem(BigInt(os))} DEM`;
/** Shown when higher fees make the payment refuse. */
export const PAYMENT_FEES_ROSE_TEXT = 'Network fees have risen. This payment would take the purchase over its limit for fees, gas and storage, so nothing was sent. You can try again later or cancel.';
const restore = "No new purchase can start, but running purchases go on. The file with finished approvals, <keystore>.purchase-approvals.json,";
/** What the buyer reads when the file with finished approvals cannot be used. */
export const APPROVAL_ARCHIVE_TEXT = Object.freeze({
  approval_archive_missing: `${restore} is missing: put back the latest copy.`,
  approval_archive_invalid: `${restore} was changed or cannot be read: put back the latest copy.`,
  approval_archive_conflict: `${restore} does not match the purchase records: put back the copy that belongs to them.`,
  approval_archive_write_failed: `${restore} could not be saved: free disk space, then try again.`,
});
/** The one limit for a whole purchase, from an OS amount. */
export function feeCeilingLine(feeCeilingOs) {
  demand(isOs(feeCeilingOs) && feeCeilingOs !== '0');
  return `At most ${demText(feeCeilingOs)} on top of the price for this whole purchase: all network fees and the storage of the Agreement record together.`;
}
/** What a purchase costs besides its price, for the Approval 1 card. */
export const paidWriteLines = feeCeilingOs => ['You pay for two writes: the Agreement record and the payment.', feeCeilingLine(feeCeilingOs),
  'Your permission for the seller session is a signature and costs nothing. The seller pays for its own payment and delivery records. Any other paid write would need its own approval.'];

/** The rows of a text that will be signed, one per line and its full hash. Text the page would change or cut refuses. */
export function wholeTextRows(label, text) {
  demand(isText(text) && Buffer.byteLength(text) <= MAX_TEXT_BYTES);
  const lines = text.split('\n');
  demand(lines.every(line => printable(line) === line));
  return [...lines.map((line, i) => [lines.length > 1 ? `${label}, line ${i + 1} of ${lines.length}` : label, line]),
    [`${label}, SHA-256 of the whole text`, sha256(text)]];
}
/** Seller text for `card.untrusted` only, whole, in parts the page does not cut. Characters the page would replace become codes. */
export function untrustedRows(label, text) {
  demand(typeof text === 'string' && text);
  const parts = [''];
  let note = '';
  for (const char of text) {
    const plain = printable(char) === char && char.isWellFormed();
    const shown = plain ? char : `[U+${char.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}]`;
    if (!plain) note = ', special characters shown as codes';
    if (parts.at(-1).length + shown.length > MAX_PART) parts.push('');
    parts[parts.length - 1] += shown;
  }
  return parts.map((part, i) => [`${label}, from the seller, not checked, part ${i + 1} of ${parts.length}${note}`, part]);
}
/** Throw approval_prompt_mismatch unless this is the exact text the card showed. It gives no permission. */
export function assertShownText(card, text) {
  demand(isText(text) && sha256(text) === card?.digest, 'approval_prompt_mismatch');
}

/** What the network declaration of each preview holds. A CREATE's may also name publications. */
const BINDINGS = {
  'anchor-create': ['source', 'bindingVersion', 'bindingId', 'network', 'chainIdentity', 'pinVersion', 'endpoint', 'transportAuthority'],
  payment: ['network', 'chainIdentity', 'pinVersion', 'endpoint', 'transportAuthority', 'connectionId'],
};
const PUBLICATIONS = ['settlementPublication', 'deliveryPublication', 'demoArtifactPublication'];
const COUNTS = ['nonce', 'observedNonce', 'referenceBlock', 'storageBytes', 'timestamp'];
/** An OS amount from the DEM text of a preview. The client's reader takes no zero, and only the shortest writing passes. */
function osOf(dem) {
  const os = dem === '0' ? 0n : BigInt(normalizeDemAmount(dem).amountOs);
  demand(osToDem(os) === dem);
  return os;
}
function rowName(name) {
  if (name === 'referenceBlock') return 'Approved at block height';
  const words = name.replace(/[A-Z]/g, letter => ' ' + letter.toLowerCase()).replace(/ (dem|os)$/, unit => ` (${unit.trim().toUpperCase()})`);
  return words[0].toUpperCase() + words.slice(1);
}

/** Check one whole preview of the wallet and show every member of it. This opens no page and permits nothing. */
const paidWriteCard = (kind, input) => checkedCard(() => {
  const {purchaseId, operationId, content: preview, feeCeilingOs, chargedOs} = input, {method, address, purpose, content} = preview;
  const {debit, networkBinding, ...members} = content, {totalDem, totalOs, note, ...parts} = debit, write = WRITES[kind], isCreate = kind === 'anchor-create';
  demand(hasExactly(input, ['purchaseId', 'operationId', 'content', 'feeCeilingOs', 'chargedOs']) && hasExactly(preview, ['method', 'address', 'purpose', 'content']));
  demand(hasExactly(content, write.details) && hasExactly(debit, write.debit));
  demand(hasExactly(networkBinding, [...BINDINGS[kind], ...PUBLICATIONS.filter(name => isCreate && Object.hasOwn(networkBinding, name))]));
  demand(isPurchaseOperationId(purchaseId) && operationId === purchaseId && method === 'sendTransaction' && address === content[isCreate ? 'wallet' : 'from']);
  demand(Object.entries(members).every(([name, value]) => COUNTS.includes(name) ? Number.isSafeInteger(value) && value >= 0 : typeof value === 'string'));
  demand(content.action === write.action && content.nonceSource === write.nonceSource && content.nonce > 0 && content.nonce === content.observedNonce);
  demand(networkBinding.network === content.network && typeof note === 'string');
  // Every amount is compared in whole OS.
  const total = Object.values(parts).reduce((sum, part) => sum + osOf(part), 0n), sellerOs = osOf(parts.sellerAmountDem);
  demand(osOf(totalDem) === total && totalOs === String(total));
  demand(isCreate ? content.kind === 'devnet-agreement-storage-create' && content.artifactKind === 'Agreement' && sellerOs === 0n && networkBinding.chainIdentity === content.chainIdentity
    : sellerOs > 0n && content.amountOs === String(sellerOs) && content.amountDem === parts.sellerAmountDem);
  // The SDK gives each write its own limit. The limit of the whole purchase is always the installed one.
  demand(isOs(feeCeilingOs) && feeCeilingOs !== '0' && feeCeilingOs === content.feeCeilingOs && withinFeeCeiling(feeCeilingOs) && isOs(chargedOs));
  const chargeOs = total - sellerOs, paymentOs = isCreate ? chargeOs - osOf(parts.storageFeeDem) : 0n;
  // A CREATE also leaves room for the payment after it, at the fees of this preview.
  demand(BigInt(chargedOs) + chargeOs + paymentOs <= CEILING_OS, 'purchase_charge_cap');

  const digest = sha256(canonicalize(preview));
  const rowsOf = (values, prefix = '') => Object.entries(values).map(([name, value]) => [prefix + rowName(name), typeof value === 'string' ? value : canonicalize(value)]);
  const rows = [['Purchase', purchaseId], ['Operation', operationId], ['Wallet call', method], ['Wallet address', address], ['Purpose', purpose],
    ...rowsOf(members), ...rowsOf(debit, 'Debit: '), ['Network binding', canonicalize(networkBinding)],
    ['Limit for the whole purchase', feeCeilingLine(PAID_WRITE_FEE_CEILING_OS)], ['Fee limit for this write', demText(feeCeilingOs)],
    ['This write adds', `${demText(chargeOs)} on top of the price`], ['Already charged for this purchase', demText(chargedOs)], ['SHA-256 of the whole text', digest]];
  demand(rows.every(([, value]) => isText(value) && printable(value) === value));
  const headline = isCreate ? `RECORD the Agreement for ${demText(total)}` : `PAY ${content.amountDem} DEM → ${content.to}`;
  return Object.freeze({headline, rows, digest});
});
/** The card of the Agreement's anchor CREATE. `content` is the wallet's whole `preview.content`; `chargedOs` is '0'. */
export const anchorCreateCard = input => paidWriteCard('anchor-create', input);
/** The card of the payment. `chargedOs` is what the approved CREATE cost, its `debit.totalOs`. */
export const paymentWriteCard = input => paidWriteCard('payment', input);

/** The coded refusal for an error of the page. Nothing of the original error is kept. */
export const pageFailure = error => refusal({[EXPIRED]: 'approval_expired', approval_expiry_invalid: 'approval_expiry_invalid'}[error?.message] ?? 'buyer_operation_refused');
/** Resolve the page's decision to 'approved', 'declined' or 'expired'. Only exactly `true` approves; every other outcome throws. */
export async function pageAnswer(decision) {
  let answer;
  try { answer = await decision; } catch (error) {
    if (error?.message === EXPIRED) return 'expired';
    throw pageFailure(error);
  }
  if (typeof answer !== 'boolean') throw pageFailure();
  return answer ? 'approved' : 'declined';
}
/** A stop check that never throws. Only exactly `false` means that nothing is stopped. */
export const stopGuard = stopped => () => { try { return stopped() !== false; } catch { return true; } };

const MAX_LIFETIME = 300_000, POLL_MS = 25, BODY_TIMEOUT = 10_000, MAX_CHARS = 8192;
const CANCELLED = 'approval_cancelled';
const hashToken = token => createHash('sha256').update(token).digest();

function cardPage(c, token) {
  const table = pairs => pairs.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join(''), rows = table(c.rows);
  const seller = c.untrusted?.length ? `
<h2>Text from the seller (not checked, shown for reference only)</h2><table>${table(c.untrusted.map(([k, v]) => [k, v.slice(0, MAX_PART)]))}</table>` : '';
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Demos wallet approval</title><style>body{font:16px/1.4 system-ui,sans-serif;max-width:560px;margin:24px auto;padding:0 16px}
td{padding:6px 4px;border-bottom:1px solid #8884;vertical-align:top;overflow-wrap:anywhere}
button{font-size:18px;padding:12px 20px;margin:8px 8px 0 0;border-radius:8px;border:0;cursor:pointer}
.ok{background:#1a7f37;color:#fff}.no{background:#cf222e;color:#fff}</style></head>
<body><h1>Demos wallet approval</h1><p><b>${esc(c.headline)}</b></p><table>${rows}
<tr><td>digest</td><td><code>${esc(c.digest.slice(0, 16))}</code></td></tr></table>${seller}
<form method="post" action="/a/${token}/approve" style="display:inline"><button class="ok" type="submit">Approve</button></form>
<form method="post" action="/a/${token}/deny" style="display:inline"><button class="no" type="submit">Deny</button></form>
<p>Approve only if this is exactly what you asked for. If you did not ask for it, press Deny.</p></body></html>`;
}

function send(res, status, body) {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', connection: 'close',
    'referrer-policy': 'same-origin', 'x-frame-options': 'DENY',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
  });
  res.end(body);
}

// The first POST owns the decision until the bounded read finishes or is discarded.
function decide(entry, req, res, approved) {
  if (entry.abortRead) return send(res, 410, 'Already decided');
  let length = 0;
  const timer = setTimeout(() => discard(408, 'Body read timeout'), BODY_TIMEOUT);
  function discard(status, message) {
    if (entry.abortRead !== discard) return;
    clearTimeout(timer);
    entry.abortRead = undefined;
    if (status) send(res, status, message);
  }
  entry.abortRead = discard;
  req.setEncoding('utf8');
  req.on('data', chunk => {
    length += chunk.length;
    if (length > MAX_CHARS) discard(413, 'Body too large');
  });
  req.on('close', () => discard());
  req.on('end', () => {
    if (entry.abortRead !== discard) return;
    discard();
    const failure = entry.failure();
    if (failure) send(res, 404, failure);
    else send(res, 200, approved ? 'Approved' : 'Denied');
    entry.finish(failure, approved);
  });
}

function serve(active, req, res) {
  const host = `127.0.0.1:${req.socket.localPort}`;
  if (req.headers.host !== host || (req.headers.origin !== undefined && req.headers.origin !== 'http://' + host)) {
    return send(res, 403, 'Refused');
  }
  const match = /^\/a\/([A-Za-z0-9_-]{43})(?:\/(approve|deny|ack))?$/.exec(req.url.split('?')[0]);
  const hash = match && hashToken(match[1]);
  const entry = hash && active.get(hash.toString('hex'));
  if (!entry || !timingSafeEqual(hash, entry.hash)) return send(res, 404, 'Unknown or used approval');
  const failure = entry.failure();
  if (failure) {
    send(res, 404, failure);
    return entry.finish(failure);
  }
  const [, token, action] = match;
  if (req.method === 'GET' && !action) {
    try { return send(res, 200, cardPage(entry.card, token)); }
    catch { return send(res, 400, 'Bad request'); }
  }
  if (req.method !== 'POST' || !action || action === 'ack') return send(res, 405, 'Method not allowed');
  decide(entry, req, res, action === 'approve');
}

/** Prepare inert terminal links on one loopback port. Invalid deadlines and
 * stopped or expired approvals refuse. Closing revokes every outstanding link. */
export function createPageApproval({now = Date.now} = {}) {
  const holds = new Set(), active = new Map(), draining = new Set();
  let listener, closed = false;

  function listen() {
    const sockets = new Set();
    const server = createServer((req, res) => serve(active, req, res));
    server.on('connection', socket => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    const ready = once(server, 'listening').then(() => server.unref().address().port);
    server.listen(0, '127.0.0.1');
    return {server, sockets, ready};
  }

  function release(entry) {
    holds.delete(entry);
    if (holds.size || !listener) return;
    const {server, sockets} = listener;
    listener = undefined;
    const done = new Promise(resolve => server.close(resolve));
    draining.add(done);
    done.then(() => draining.delete(done));
    for (const socket of sockets) socket.destroySoon();
  }

  async function prepare({card, expiresAt, stopped = () => false}) {
    if (!Number.isSafeInteger(expiresAt) || expiresAt < 0) throw Error('approval_expiry_invalid');
    const deadline = Math.min(expiresAt, now() + MAX_LIFETIME);
    function failure() {
      if (closed) return CANCELLED;
      if (stopped()) return 'Writes are stopped';
      if (now() >= deadline) return EXPIRED;
    }
    const before = failure();
    if (before) throw Error(before);
    const entry = {card, failure};
    holds.add(entry);
    try {
      listener ??= listen();
      const port = await listener.ready;
      const after = failure();
      if (after) throw Error(after);
      const token = randomBytes(32).toString('base64url');
      const url = `http://127.0.0.1:${port}/a/${token}`;
      entry.hash = hashToken(token);
      const key = entry.hash.toString('hex');
      const {promise: decision, resolve, reject} = Promise.withResolvers();
      // The token may expire while the caller is still displaying it.
      decision.catch(() => {});
      const timer = setInterval(() => {
        const reason = failure();
        if (reason) finish(reason);
      }, POLL_MS);
      timer.unref();
      function finish(reason, approved) {
        if (!holds.has(entry)) return;
        active.delete(key);
        clearInterval(timer);
        entry.abortRead?.(404, reason);
        if (reason) reject(Error(reason));
        else resolve(approved);
        release(entry);
      }
      entry.finish = finish;
      function activate() {
        if (!holds.has(entry)) throw Error(CANCELLED);
        if (active.has(key)) throw Error('approval_already_active');
        const reason = failure();
        if (reason) { finish(reason); throw Error(reason); }
        active.set(key, entry);
      }
      return {url, activate, cancel: () => finish(CANCELLED), decision};
    } catch (error) {
      release(entry);
      throw error;
    }
  }

  async function close() {
    closed = true;
    for (const entry of holds) entry.finish?.(CANCELLED);
    await listener?.ready.catch(() => {});
    await Promise.all(draining);
  }
  return {prepare, close};
}
