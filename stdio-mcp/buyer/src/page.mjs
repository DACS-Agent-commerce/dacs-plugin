import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { escapeHtml as esc } from '../../dist/approval.js';
import { osToDem } from '../../dist/amount.js';

/** Refusal shown when an approval has reached its deadline. */
export const EXPIRED = 'Approval expired; run prepare again';
const short = h => (typeof h === 'string' ? h : '(missing)');
// Approval 1 (Start) lists one row per authorised write with the hash the wallet
// seam checks before signing or broadcasting it. Approval 2 (Pay) adds the
// anchor transaction hash. Every value is data, escaped by the page.
/** Return the Start or Pay card for the supplied purchase. */
export function approvalCard(step, purchase) {
  const t = purchase.terms, writes = purchase.intent?.writes ?? [];
  const byKind = kind => writes.find(w => w?.kind === kind) ?? {};
  const rows = [['Approval', step === 1 ? 'Start' : 'Pay'], ['Request', purchase.request],
    ['Listing', `${t.listingId} v${t.version ?? '?'}`], ['Seller', t.seller], ['Payee', t.payee], ['Price', `${t.price.amount} DEM`],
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
    rows.push(['Anchor tx', purchase.anchor?.transactionHash ?? (purchase.anchor?.state === 'simulated' ? 'simulated (none)' : 'none')]);
  }
  return {headline: step === 1 ? `BUY ${t.listingId}` : `PAY ${t.price.amount} DEM → ${t.seller}`, rows,
    digest: step === 1 ? (purchase.startHash ?? purchase.termsHash) : purchase.termsHash};
}

const MAX_LIFETIME = 300_000, POLL_MS = 25, BODY_TIMEOUT = 10_000, MAX_CHARS = 8192;
const CANCELLED = 'approval_cancelled';
const hashToken = token => createHash('sha256').update(token).digest();

function cardPage(c, token) {
  const rows = c.rows.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Demos wallet approval</title><style>body{font:16px/1.4 system-ui,sans-serif;max-width:560px;margin:24px auto;padding:0 16px}
td{padding:6px 4px;border-bottom:1px solid #8884;vertical-align:top;overflow-wrap:anywhere}
button{font-size:18px;padding:12px 20px;margin:8px 8px 0 0;border-radius:8px;border:0;cursor:pointer}
.ok{background:#1a7f37;color:#fff}.no{background:#cf222e;color:#fff}</style></head>
<body><h1>Demos wallet approval</h1><p><b>${esc(c.headline)}</b></p><table>${rows}
<tr><td>digest</td><td><code>${esc(c.digest.slice(0, 16))}</code></td></tr></table>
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
