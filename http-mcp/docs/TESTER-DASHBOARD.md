> The dashboard offers no purchase and no listing publication. It covers the built-in wallet, sign-in, a directory search, GitHub/Twitter identities, the checklist and the two downloads. Contact the operator for historical publication recovery. A separate seller kit is coming.

# Guided tester dashboard (SIMULATED fixtures only)

The offline launcher (see `OFFLINE-TESTER.md`) also serves a small browser
dashboard. It walks a tester through the steps with buttons, forms and
links, so they do not need an MCP Inspector, JSON or tool schemas.

**SIMULATED ONLY: no real funds, not Demos testnet, not ChatGPT, not security
reviewed.** The dashboard shows this in a banner that stays on screen.

## Start it

```sh
node node_modules/@dacs-agent-commerce/dacs-chatgpt-plugin/bin/dacs-chatgpt-offline-test.mjs
```

Open the URL printed on the `Tester dashboard:` line, for example
`http://127.0.0.1:<port>/tester/`. Pass `--no-dashboard` to turn it off. No
browser extension is needed.

The dashboard lives only in the offline launcher. The production binary
(`bin/dacs-chatgpt-plugin.mjs`) does not serve it.

## How it works

- The dashboard runs on the plugin's own loopback origin, under `/tester/`.
  The launcher's HTTP server answers these routes and passes every other
  request to the unchanged plugin app.
- It is an ordinary OAuth client of the plugin:

  | Redirect URI | Scopes | Portal "Requesting app" |
  | --- | --- | --- |
  | `<origin>/tester/oauth/callback` | `dacs.account.read dacs.identities.write` | `DACS offline tester dashboard (SIMULATED)` |

  It does not ask for the permission to prepare purchases. The sign-in uses the
  normal authorization-code + PKCE portal and the pinned official
  `@modelcontextprotocol/client`, and calls the normal MCP tools. The only
  allowlist change is its own callback origin, `http://127.0.0.1:<port>`; your
  `--redirect-origin` values are kept.
- The OAuth tokens stay in the launcher process. The browser only sees public
  status: addresses, statuses and portal links.
- The dashboard never asks for, receives or stores your wallet password,
  recovery phrase or encrypted backup. It never reads the wallet vault. It
  never signs, approves or publishes anything. You do all of that yourself in
  the existing wallet page, the portal pages and the local proof publisher.

## Lost wallet: Start over

The dashboard keeps the sign-in for the whole launcher run. If the browser
profile that holds the built-in wallet is lost, use **Start over as a new
buyer** (step 2). The button is shown whenever there is a sign-in, and is
reachable with Tab.

- The page returns to `Not signed in.` and focus moves to **Sign in**. Sign in
  with a new built-in wallet.
- The previous session moves to **Earlier buyer sign-ins in this run (as last
  observed)**: the old wallet and the status its identity changes last had.
  Only that wallet can approve anything still pending.
- Nothing is cancelled or rewritten on the plugin, fixture chain or
  directory. The old operations stay on the old account and only the old
  wallet can continue them.

A hint next to the sign-in says that the wallet is stored in this browser
profile and points to Start over or a launcher restart.

## Steps

A **Steps** list at the top links to every section, and **Suggested next**
points at the step most testers would do next.

1. **Start.** The dashboard shows whether the plugin and fixtures are running
   and the launcher **Run** id. Open the built-in wallet page and create a
   **throwaway** wallet there.

2. **Sign in.** The tab goes to the normal portal sign-in. Choose the
   experimental embedded wallet, unlock it, connect it and approve
   `account-login`. If you decline, nothing is linked and the dashboard shows that. If the page does
   not move on, a visible link is shown instead.
3. **Find the test service.**
   - **Find test service** looks up the shipped baseline listing
     (`offline-fixture-report`) with `search_agents`.
   - **Search the directory by title** + **Search directory** (or Enter) runs
     `search_agents` for any text and lists up to 10 results. An empty search is
     explained and focus returns to the search box.
   - Every result is an **unverified hint**. The dashboard then asks
     `get_listing` to check it. This launcher has no listing verifier, so the
     page shows `get_listing: not_configured`. That is expected here. There is
     nothing to buy: the launcher offers no purchase.
4. **Test GitHub and Twitter identities.**
   1. **Add test GitHub identity** / **Add test Twitter identity** call
      `start_identity_action` and give you portal review links ("Open add
      review in the portal" / "Open Twitter add review in the portal").
   2. Proof text is published on the **local proof publisher** (choose
      `github` or `twitter` there), which is a fixture: nothing is posted to
      GitHub or X.
   3. **Refresh identities** calls `get_identities` and shows the observed
      GitHub and Twitter handles. This is a fixture chain observation, not KYC
      or a verified legal identity.
   4. **Remove test GitHub identity** / **Remove test Twitter identity** offer
      only the handles seen in the last readback.
5. **Manual checks.** Tick these yourself after doing them in the wallet and
   portal pages: lock, unlock, encrypted backup export, restore in a fresh
   profile, and declining a request. Ticks are **tester-marked**; the
   dashboard does not observe them.
6. **Feedback export.** **Download feedback file** saves
   `dacs-offline-tester-feedback.json` (`format: 1`): the public step
   statuses, your ticks, the app name/version and evidence label, and your
   note. No addresses, links, keys, transaction hashes, tokens or logs.
7. **Evidence download.** **Download evidence file** saves
   `dacs-offline-tester-evidence.json`; see the schema below. **Recent
   activity** lists the last dashboard actions and their outcome.

## Interruptions, reloads and restarts

- **Reload** is always safe: state lives in the launcher and nothing is
  repeated. **Unfinished steps** lists anything started but not finished
  (the sign-in, identity changes) with a
  hint and a link to its section.
- **Closed a portal tab or wallet dialog:** nothing was sent. Reopen the link
  shown in that step, or cancel it there. Add returns the same open action.
- **Launcher restarted:** every start is a fresh run with a new **Run** id.
  An open dashboard shows a red notice ("The offline launcher was restarted
  …") and no state from the old run. Wallets in the browser remain; sign in
  again.
- **Launcher stopped:** a red notice says the page cannot reach the launcher.

## Keyboard

Tab / Shift+Tab move between controls; Enter or Space presses buttons; Enter
submits the search and remove forms. The first Tab reaches **Skip to
steps**. Step links move focus to their section. After a failed action, focus
moves to the message that explains it, or back to the search box. A **Help and recovery** section (expandable items) repeats this
guidance on the page.

## Public dashboard API (fixture-only, loopback)

All under the plugin origin. POSTs must have `content-type: application/json`,
`x-dacs-tester: 1`, and no `Origin` header or the dashboard's own origin;
otherwise `403`.

| Route | Answer |
| --- | --- |
| `GET /tester/` | the page (self-only CSP) |
| `GET /tester/api/state` | public state (below) |
| `POST /tester/api/action` `{action, args}` | `{ok, error?, state}` |
| `POST /tester/api/export` `{feedback}` | `{ok, export}` (feedback file) |
| `POST /tester/api/evidence` `{}` | `{ok, evidence}` (evidence file) |
| `GET /tester/oauth/callback` | OAuth return; `303` to `/tester/#sign-in` |

Actions: `sign-in`, `restart-sign-in`, `refresh-account`, `buyer-start-over`,
`find-listing`, `search-listings` `{query}`, `verify-listing`
`{listingId, version, seller}` (must be a current search result),
`identity-add` `{kind: github|twitter}`, `identity-remove` `{username, kind}`,
`refresh-identities`, `checklist` `{item, done}`. A second identical request
while one runs joins it. An unknown action answers `400`.

State keys: `notice`, `evidence` (`simulated-fixture`), `runId`, `links`,
`fixture` (baseline listing), `signIn`,
`listing.{discovery, verification, search, error}`,
`identity.{add, remove, twitter.{add, remove}, observed, error}`,
`checklist`, `earlier.buyer` (sessions left with Start over, as last
observed), `activity`, `unfinished`, `busy`. Sign-in `status` is one of
`signed_out | redirected | signed_in | no_wallet | declined | error`.

### Evidence file schema (`kind: dacs-offline-tester-evidence`, `format: 1`)

`createdAt`, `notice`, `simulation` (`evidence: simulated-fixture`,
`funded/demosTestnet/chatgpt/securityReviewed/settlement: false`), `app`,
`run.id`, `baselineFixture`, `buyer.{signIn, wallet, search, target}`
(`target` is `null` while this launcher has no listing verifier),
`identity.{add, remove, twitterAdd, twitterRemove, readback}`,
`unfinished[]`, `earlier.buyer[]` (old wallet, last observed identity status,
`leftAt`), `testerMarked`, `fixtureCounts.{chain, directory}`, `activity[]`.
Files from older launchers also had `seller`, `buyer.purchase` and
`buyer.completedPurchases`; those fields are gone. The file contains public
wallet addresses; never portal links (`#t=` capabilities), OAuth values,
idempotency keys, passwords, recovery phrases, backups or keys.

## Cancelling and declining

- Close the portal tab, or press **Reject** in the wallet dialog. Nothing is
  retried automatically.
- A declined sign-in links nothing.
- A rejected identity change reports `rejected_before_send`.
- An identity action the built-in wallet stops before sending is
  `failed_before_send`; one cancelled on its portal page before the wallet is
  asked is `cancelled`. Neither blocks the wallet. See
  `IDENTITY-RECOVERY.md`. The dashboard treats both as finished. They are
  not listed under **Unfinished steps**, and pressing the same **Add test …
  identity** button again starts a new action in the same run, with no
  restart. Details: "Identity action refused, stopped or cancelled before
  anything was sent" in `OFFLINE-TESTER.md`.

## Checks (source checkout only)

These test and script files exist only in a source checkout, not in the
installed package.

- `test/tester-dashboard.test.mjs`: loopback startup and assets (no external
  assets), the allowlist change, public-only state, same-origin requests, the
  directory hint, that no purchase action or permission exists, sign-in start and declined callback, export allowlist and
  error scrubbing, CLI wiring, normal MCP unchanged, and that the production
  app never references the dashboard.
- `test/overnight-ui.test.mjs`: fixture storage-program writes and directory
  indexing; input errors; the evidence file; and that the launcher
  (programmatic and CLI) serves the embedded-wallet profile with
  `capabilities.publication: false` and SIMULATED labels.
- `test/browser/tester-dashboard.browser.test.mjs`: real Chromium
  (`DACS_TEST_CHROME`; a missing browser fails) through the guided steps:
  wallet, sign-in, directory hint, GitHub add/remove, checklist and export.
- `test/browser/overnight-ui.browser.test.mjs`: real Chromium, built-in wallet
  only: sign-in, the empty search, Twitter add/remove, the evidence file
  downloaded by keyboard without secrets, and the restart notice. Each area is
  its own reported test. See `OVERNIGHT-UI.md`.
- `test/browser/overnight-ui-recovery.browser.test.mjs`: real Chromium,
  built-in wallet: a Twitter add with a mistyped post URL that the wallet
  refuses before signing, what the portal and dashboard show, that the
  dashboard's **Add test Twitter identity** starts a new action in the same
  run without a restart, and that Sign in stays
  disabled while Start over is offered. The closed action is not listed as
  unfinished. See "Identity action refused, stopped or cancelled before
  anything was sent" in `OFFLINE-TESTER.md`.
- `test/closure-dashboard-recovery.test.mjs`,
  `test/closure-dashboard-witness.test.mjs` and
  `test/browser/closure-dashboard-recovery.browser.test.mjs`: closed identity
  actions count as finished, and Add starts a new one; Start over keeps the
  earlier identity actions in the state and the evidence file.
- `test/browser/overnight-ui-start-over.browser.test.mjs`: real Chromium,
  built-in wallet: a same-profile sign-in that leaves an identity action open;
  then a new browser profile uses Start over (keyboard) and signs in with a new
  wallet, and the earlier session stays listed with its last observed status.
- `scripts/check-tester-dashboard-package.mjs [--keep] [--screenshot-dir DIR]`
  runs the guided steps against the **installed** tarball and checks that the
  installed page offers no purchase.
- Browser checks put downloads in a fresh directory under
  `DACS_TEST_DOWNLOAD_PARENT` (use a parent outside `/tmp` with a snap
  browser; a `/tmp` download directory produced empty files).

## Limits

- **Simulated fixtures only.** Live, testnet, ChatGPT and security acceptance
  remain held. This partial v2 build is not accepted.
- **No purchase and no publication.** The launcher offers neither.
- **Historical Linux run only** (Chromium snap, Node 22.22.0, below the current supported range). Mac and Windows need
  human confirmation.
- **Held gates.** The external security review is on hold. Live Demos testnet and ChatGPT are
  held.
- **Not a production image.** An older production container image does not
  contain the dashboard.
