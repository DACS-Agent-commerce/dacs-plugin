# Deployment-ready checklist (no deployment authorized in this build)

Tick each item on the target host before connecting ChatGPT. Nothing here has been deployed.

## Build

- [ ] `npm ci --ignore-scripts --omit=optional` from `package-lock.json`. The SDK packages are pinned by exact version and sha512 integrity.
- [ ] `npm test`, `npm run test:browser` and `npm run check:package` all pass on the release commit.
- [ ] Container image: from the `http-mcp/` package root, `docker build -t dacs-chatgpt-plugin:1.0.0 .` builds the root `Dockerfile` (the deploy bundle of the original source tree is not carried in this repository). It runs as `node`, uses `/data` for persistent data (`DACS_DATA_DIR=/data`, a declared volume), includes `HEALTHCHECK`, and declares `STOPSIGNAL SIGTERM`. `npm run check:package` replays its install and run steps without Docker; an actual image build and container run remain unverified.

## Configuration (host secret manager; never commit)

- [ ] `DACS_PUBLIC_ORIGIN` is the final stable HTTPS origin. Changing it changes the OAuth issuer and the token audience.
- [ ] `DACS_OAUTH_COOKIE_KEYS`: one or more random keys of at least 32 characters each. Rotate by prepending a new key.
- [ ] `DACS_DATA_DIR` is on persistent, backed-up storage. The SQLite database holds:
  - accounts and wallets, operations, approvals and write coordinates;
  - OAuth grants;
  - the server's token signing keys.
- [ ] Use a data directory owned by the server user with mode 0700 (`DACS_DATA_DIR`, default `.data`). The server creates missing database directories with mode 0700. On POSIX it checks the real directory itself, even inside a private parent or through a symbolic link. Group or other write access or a different owner stops startup. Group or other read or search access produces one warning and leaves the directory mode alone. For a separate `DACS_DATABASE_PATH`, give the app database its own directory with the same ownership and mode. On Windows, restrict access with ACLs.
- [ ] The app database, WAL, shared index and rollback journal are regular files owned by the server user. The app database starts private. On POSIX the server sets mode 0600 on existing files before reading the store and refuses a different owner or a mode change it cannot make.
- [ ] For an existing container volume, stop the server and verify the volume and its owner. As an administrator with the volume mounted in the image, run `chown node:node /data` and `chmod 0700 /data`. Check the database and side files separately before assigning them to `node`, then restart.
- [ ] `DACS_TRUST_PROXY=1` only behind a TLS-terminating proxy you control.
- [ ] `DACS_DIRECTORY_ORIGIN` is the Community directory HTTPS origin.
- [ ] `DACS_CHAIN_RPC_URL` is a Demos testnet RPC. Confirm `DACS_DEM_AMOUNT_ENCODING` matches the network's OS-denomination fork state.
- [ ] `DACS_ALLOWED_REDIRECT_ORIGINS=https://chatgpt.com` and `DACS_CIMD_ALLOWED_HOSTS=chatgpt.com`.
- [ ] For an external IdP: set `DACS_AUTH_MODE=external` and `DACS_OAUTH_ISSUER` to the exact issuer.
  - The IdP must put the MCP resource URL in `aud`.
  - It must support S256 PKCE.
  - It must return `iss` in authorization responses.

## Network and operations

- [ ] HTTPS only. The proxy forwards `/mcp` without buffering SSE, plus `/oauth`, `/portal`, `/.well-known` and `/health`.
- [ ] A single replica is recommended. SQLite in WAL mode is multi-process safe on one host, and the rate limiter is per-process, so also rate-limit at the proxy.
- [ ] Logs show method, path, status and duration only. Confirm that no `Authorization` headers, query strings or bodies are logged by the proxy.
- [ ] Monitor `/health`, 5xx rates and `mcp_protocol_error` / `tool_error` log events. When `dependencies.walletJournal` is present, it shows only `status`, `warning` and `percent`. The value can be seconds old, or a few minutes old on a full journal. `percent` is the highest current row or byte usage across both namespaces, rounded to a whole percentage, or `null` if unreadable. Check the `wallet_journal_warning` log event when a warning begins, changes reason or clears. It includes limits, usage, free space and reservations when readable. An unreadable journal reports the error without measurements. The event is written only when `/health` is requested, and a standing warning is logged again after a restart. Public `warning` is true (`status: "warning"`) when `percent` is `null` (unreadable) or reaches 80; the `wallet_journal_warning` log event warns when unreadable or when used space plus space reserved for open purchases reaches 80 percent of the row or byte limit in either namespace, before rounding. Plan a fresh data directory before new purchases are refused with `journal_capacity`. Finish open payments before switching directories, or keep the old directory until they are finished. A payment that may have been sent can only be read back from that directory.
- [ ] Backups of `DACS_DATA_DIR`. Losing the database orphans OAuth links and pending operation coordinates. A copy of the database can hold a signed payment, which whoever reads it can send once to its approved seller until its nonce is used, so keep every copy as private as the directory itself.

## Stop file and suspension recovery

- [ ] **Stop path.** Creating `<DACS_DATA_DIR>/KILL` stops new purchase writes immediately. `DACS_DATA_DIR` must be a real directory (never a symlink); any symlink, directory or unreadable state at `KILL` or `DACS_DATA_DIR` is treated as stopped.
- [ ] **Allowed reads while stopped.** Purchase views, authenticated native-payment lane readback (`/native-payment/readback`), `/health`, `/portal/api/stop-state`, `/portal/api/tp1/authority`, passive wallet `/report` evidence recording, and relay readback/node reads remain available while `KILL` is present.
- [ ] **Check `/health` before removing `KILL`.** `/health` stays HTTP 200 with `writes: "stopped"` and `suspension.acknowledged`. Once the stop has ended, `suspension.since` is the time of the oldest pause of a purchase that is not finished, and `null` when there is none; while `<DACS_DATA_DIR>/KILL.unrecorded` lies there, the general row counts too. A purchase whose outcome is unknown is not finished, and neither is one that ran out while `DACS_SDK_PURCHASES` is off, because the server cannot say how it ended. One answer asks about at most 50 purchases that may have run out; more count as not finished. The server remembers those that it found finished while their pause is listed, so later answers ask about the next ones. With several servers on one database, ask `/health` of each: a stop that one of them could not save is known only to that server and to those with the same `DACS_DATA_DIR`. `suspension.acknowledged` is also `false` while `<DACS_DATA_DIR>/KILL.unrecorded` lies there. If another server left `<DACS_DATA_DIR>/KILL.unrecorded` behind, restart one server on that data directory; if the marker remains after the restart, look at the log: with `stop_suspension_marker_clear_failed` the pauses are saved and the marker can be removed; with `stop_suspension_commit_failed` they are not, so correct the database and restart again. Never remove `KILL` while `suspension.acknowledged` is `false`: if a suspension row could not be written, the purchase page's write routes, its automatic checks and the chat tool `cancel_wallet_handoff` keep answering `writes_stopped` after the file is removed. That ends only when a row can be written for a request with the purchase's own open token or for the server's own readback of a held purchase, or with a restart, which `<DACS_DATA_DIR>/KILL.unrecorded` makes begin with every purchase suspended. This covers nothing else: the wallet relay, the purchase client and the delivery of the Agreement CREATE read the stop file themselves and are open again as soon as it is removed.
- [ ] **Resuming after removal.** Removing `KILL` never resumes paused purchases automatically, including across restarts. Automatic checks answer `409 writes_suspended` until the buyer triggers an explicit action. During the six steps of a Start that action is a click on Start; a signature that a later step sends does not resume the purchase. If the stop was met inside a step of the purchase client, Start answers `409 seller_suspended` until the buyer uses “Re-check DACS steps”. For a native payment that was handed to the wallet, the purchase page offers “Re-check DACS steps”; that click resumes the purchase, also with `DACS_PORTAL_AUTO_ADVANCE` on. If the click is refused or only reads, the purchase stays paused. If the server ends while the answer to a click is still pending, the purchase stays paused too. A click that the stop or the pause refuses draws the saved state, so the next click resumes. Do not restart the server in order to resume: after a restart every unfinished purchase is held for readback. The click then only reads, and it ends that hold only when the server verifies the payment on the chain, as a start without `KILL` does (`purchase-recovery.md`); a paused purchase stays paused until the click. While the paid purchase path is held, the click on a purchase without that readback hold changes nothing: it is refused, or it answers `readback_only` when a transaction hash was reported.
- [ ] **Database schema.** The current schema includes `stop_suspensions` and `purchase_wallet_reports`. Keep the whole data directory and any separate database and side files. Use the version that made the store to check for and finish open purchases, including when the stored version is newer or unreadable. To start fresh, use a new `DACS_DATA_DIR` and remove or update any `DACS_DATABASE_PATH` override. See [Agreement CREATE delivery](agreement-create-delivery.md) for what to keep.

## Public-directory eligibility (open question, not verified)

- [ ] **Commerce category.** On 2026-10-01 we re-fetched OpenAI's ChatGPT UI guidance (<https://developers.openai.com/plugins/build/chatgpt-ui>). Its checkout guidance limits generally approved commerce to **physical goods** unless OpenAI explicitly enables another category.
  - This plugin sells agent **services** on **Demos testnet**, so its eligibility for public-directory submission is **not verified** and must not be promised.
  - This is not a definitive rejection. Private Developer-mode connection is a separate, still-unverified gate; it does not establish public-directory eligibility.
  - Resolving it needs OpenAI's review and any explicit enablement, through the normal submission process. The plugin's scope has not been changed for it.

## Before calling anything "live"

- [ ] At least one listing verified with `chainMode: public-chain-read`, meaning not `simulated-fixture`.
- [ ] A genuine wallet `sendTransaction` exercised on testnet with the user's approval. Funded execution was not authorized in this build.
- [ ] A private Developer-mode connection performed by the human owner (`CHATGPT-DEVELOPER-MODE.md`).
