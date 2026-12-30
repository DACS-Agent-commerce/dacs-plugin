# Guided wallet, sign-in and identity validation (SIMULATED fixtures only)

**SIMULATED ONLY.** Everything here runs against local fixtures started by the
offline launcher. It is not Demos testnet, not funded, not ChatGPT and not a
security review. The launcher offers no purchase. The external security
review is on hold. Live, testnet, ChatGPT and v0.1 acceptance are held.

This guide needs no source. It says what to open, what to press, what you
should see and what to record, mapped to clauses C1, C2, C5, C6 and C7. (C3 and
C4, publishing and buying a listing, are not part of the launcher.) Every step uses public
pages only: the tester dashboard, the built-in wallet page, the portal pages
the dashboard links to, and the local proof publisher. `TESTER-DASHBOARD.md`
is the full dashboard reference; `OFFLINE-TESTER.md` describes the launcher.

## What you need

- The **Tester dashboard** address you were given (the launcher prints it on
  its `Tester dashboard:` line). Everything else is reached from there.
- One browser window. A second browser profile (for example a private window) is
  needed only for C5 step 3. **No browser extension is needed.**
- Fresh throwaway passwords. Never record a password or recovery phrase in
  evidence. The dashboard never shows them.
- Keep the same browser window for the whole run. The built-in
  wallet is stored in that browser profile; a new profile or cleared site
  data loses it. If that happens, see C5 step 3 (**Start over**).

Wallet dialogs: every wallet request opens a dialog with **Reject** and
**Approve** buttons. Escape closes it as a rejection.

## C1 — Dashboard, labels, built-in wallet, sign-in

1. Open the dashboard. Expect a banner that stays on screen: **SIMULATED
   ONLY** / "No real funds. Not Demos testnet. Not ChatGPT. Not security
   reviewed." Step **1 Start** shows
   `Plugin: Running (fixture chain configured, fixture directory configured)`,
   `Evidence: simulated-fixture (local fixtures only)`, a **Run** id and "No
   browser extension is needed." The dashboard has no password field.
2. **Open the built-in wallet page** (opens a tab) → fill the password fields
   → **Create wallet**. The page shows **Wallet unlocked**, an `Address`
   (`0x…`, public) and a **Recovery phrase** box (only on that page; do not
   record it). Close the tab.
3. Step **2 Sign in**: press **Sign in**. The tab goes to the portal page **Link
   your DACS account**; the requesting app reads `DACS offline tester dashboard
   (SIMULATED)`. Press **Use the experimental embedded wallet**, type the
   password, **Unlock**, then **Connect wallet** (expect "Connected: 0x…
   (experimental embedded wallet)"), then **Sign in and allow**, and **Approve**
   the dialog showing `purpose: account-login` and your address. Back on the
   dashboard: `Signed in. Linked wallet: 0x…`.
4. Step **3 Find the test service**: **Find test service** shows the shipped
   listing as an unverified directory hint. The check of that hint answers
   `get_listing: not_configured`; that is expected here. There is nothing to
   buy.

Evidence: screenshots of the banner and the sign-in status; the public address.

## C2 — GitHub and Twitter identities

1. Step **4**: **Add test Twitter identity** → the line "Twitter add:" shows
   `prepared` or `awaiting_wallet` → **Open Twitter add review in the portal**
   (new tab) → **Use the experimental embedded wallet**, unlock, **Connect
   wallet** → **Use my connected wallet** → **Get proof text from my wallet** →
   **Approve**. The proof text (`demos:dw2p:ed25519:…`) appears.
2. On the dashboard open the **local proof publisher** link: choose kind
   `twitter`, enter a handle (letters, digits, `_` or `-`, up to 39), paste the
   proof text, **Publish SIMULATED proof**. Copy the URL shown under
   "SIMULATED proof URL (paste this into the portal):". Nothing is posted to
   X; only the fixture resolves it.
3. In the portal tab: paste the URL, **Use this proof URL**, **Approve in my
   wallet**, **Approve** → "Association observed on chain."
4. Dashboard: **Refresh identities** → `Twitter handles: <handle>`; "Twitter
   add:" shows `association_observed`.
5. Choose the handle under **Observed Twitter handle**, **Remove test Twitter
   identity** → **Open Twitter remove review in the portal** → wallet unlock
   and connect → **Use my connected wallet** → **Approve in my wallet** →
   **Approve** → "Association no longer observed on chain." Dashboard:
   **Refresh identities** → `Twitter handles: none observed`; "Twitter
   remove:" shows `removal_observed`.
6. Repeat with **Add test GitHub identity** / **Remove test GitHub identity**
   (publisher kind `github`; handle of letters, digits and `-` only); the
   dashboard shows it under `GitHub handles`.

Evidence: the Readback / handles rows before and after each change.

**If an identity request is refused or stopped before anything is sent.**
Recovery happens in the same run, with the same wallet, and needs no
launcher restart (rules in `IDENTITY-RECOVERY.md`):

- **Impossible GitHub handle** (for example one containing `_`): **Use this
  proof URL** is refused with "“<handle>” cannot be a GitHub username …
  Nothing was sent to your wallet." The page stays at the proof step:
  publish the gist under a valid handle (letters, digits, single hyphens) and
  paste the new URL in the same action.
- **The built-in wallet stops before sending** (for example a mistyped or
  unpublished post URL: "the configured Demos node did not answer getTweet;
  nothing was signed"): **Approve in my wallet** opens no wallet dialog. The
  portal shows the wallet's answer, "Nothing was signed or sent.", and says
  the action is closed and a new identity action can be started. **Refresh
  identities** shows the add as `failed_before_send`. It is not listed under
  **Unfinished steps**.
- **Cancel before approving**: **Cancel this identity action** on the portal
  page closes the action as `cancelled`; nothing reaches the wallet.
- Then press **Add test … identity** again. It starts a new action with a
  new portal link (even if you did not refresh first). Complete it with a
  correct, published proof; it reaches `association_observed`.
- Still blocking, by design: if the wallet was asked and its answer does not
  show that nothing was sent (for example the page closed during approval),
  the add stays `readback_pending`/`outcome_unknown`, and a new identity
  action for that wallet is refused with `identity_operation_in_progress`
  until readback shows the change. Nothing is retried.

## C5 — Reload and interruption

1. With an identity action open (`prepared` or `awaiting_wallet`): open the
   review, then close the portal tab without approving. Reload the dashboard.
   **Unfinished steps** lists the action with a hint. Pressing the same **Add**
   button again returns the same open action, not a second one.
2. If the launcher is restarted on the same address, reload an open
   dashboard: a red notice "The offline launcher was restarted since this page
   last loaded…", `Not signed in.`, and no identity action from the old run.
3. Lost wallet within one run. Open the dashboard in a new browser profile
   while signed in:
   - The sign-in shows the old wallet ("Signed in. Linked wallet: 0x…"). **Sign
     in** is disabled.
   - The hint reads "Your built-in wallet is stored in this browser profile.
     Keep using the same browser window for the whole run. Lost it (new window
     or profile, cleared site data)? Press Start over as a new buyer …".
   - Press **Start over as a new buyer** (Tab reaches it; Enter presses it).
     Expect `Not signed in.`, focus on **Sign in**, and a list **Earlier buyer
     sign-ins in this run (as last observed)**. It names the old wallet and its
     identity actions with their last observed status.
   - Create a new wallet and **Sign in**. The earlier entry is unchanged.
   - Nothing on the plugin, chain or directory is cancelled or rewritten by
     Start over.

## C6 — Keyboard and input errors

1. On a fresh page press Tab: **Skip to steps** is first; Enter moves focus
   to the steps. Links in the **Steps** list move focus to their section.
2. Search: Enter with an empty search box → "Type part of a service title to
   search for…"; focus returns to the box.
3. Identity handle error: a GitHub proof URL with a handle such as `p7_stuck`
   is refused at the proof step ("“p7_stuck” cannot be a GitHub username …
   Nothing was sent to your wallet."); paste a corrected URL in the same
   action. See "If an identity request is refused or stopped before anything
   is sent" under C2 (no restart needed).
4. Wallet cancellation: **Reject** or Escape in a wallet dialog declines;
   **Lock** in the wallet while a request is open cancels it. Nothing is signed
   or sent, and the dashboard keeps the previous (pending) status. The
   dashboard's **Help and recovery** section says the same.

## C7 — Evidence download

1. Step **7**: **Download evidence file** (Enter on the focused button works)
   saves `dacs-offline-tester-evidence.json`. The page says "Evidence file
   created on this computer (SIMULATED workflow states only). Nothing was
   sent."
2. It is nonempty JSON with `kind: dacs-offline-tester-evidence`,
   `simulation.evidence: simulated-fixture` and `funded`, `demosTestnet`,
   `chatgpt`, `securityReviewed`, `settlement` all `false`; the sign-in and
   public wallet address; the search; the identity actions and readback;
   unfinished steps; recent activity.
3. It contains no password, recovery phrase, backup, key, cookie, token,
   portal link (`#t=`) or idempotency key. Public wallet addresses are expected.
4. A cancelled or refused identity action shows its real status (`cancelled`,
   `failed_before_send`), never success.
5. Step **6**: **Download feedback file** saves the step statuses, your ticks and
   your note. It contains no address, link, key or token.

## Known limits

- Simulated fixtures only; no purchase and no listing publication.
- The fixture chain charges no fees.
- Checked on Linux with Chromium; other platforms need human confirmation.
