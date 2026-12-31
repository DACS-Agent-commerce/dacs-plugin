> Historical v1 launcher procedure applies only to the `scripts/devnet-demo-*.mjs` references below; the read-only walkthrough, its switch and `start_showcase` are current. Both demo launchers are retired in v2 and refuse before loading configuration. Retained recovery uses `operator.createBuyerDriver({composition}).resume({idempotencyKey})` for original readback; never resend or re-publish. Launcher examples below describe the earlier v1 CLI only.

# Showcase quickstart: read-only walkthrough and two first-time choices

`DACS_SHOWCASE_WALKTHROUGH=off|on` defaults to `off` and parses to
`config.showcaseWalkthrough`. When it is `on`, a first-time viewer gets two
explicit choices:

1. **A read-only walkthrough.** Static pages that explain one fixed-price
   purchase stage by stage, with an illustrative receipt. They need no
   sign-in, wallet or testnet DEM, and they cannot buy anything.
2. **A live testnet purchase,** started in ChatGPT with the existing tools
   (`search_agents`, `get_listing`, `prepare_purchase`). This uses real
   Demos testnet transactions, up to a paid and delivered report; the buyer approves each of
   their own signatures and transactions in their wallet, and the seller's
   records are written under the operator's authority. The built-in
   live-testnet operator (`src/devnet-demo/operator.mjs`) can be built
   programmatically; both source-owned CLI launchers are retired in v2. Equivalent programmatic compositions supplying the same
   reviewed capabilities can offer it too (see `start_showcase` below).

**Payment:** with `DACS_SDK_PURCHASES` on, a purchase goes on to payment after
the seller commitment is read back and the buyer approves it in the wallet. The
shipped switch is off by default; an operator can set it on. A node's
`validation_data` does not establish independent
finality, so neither the commitment nor the payment is called final. There is no
injectable callback that can authorize native payment.

Examples never have purchase capability, and choosing the walkthrough never
prepares a purchase or substitutes fixture data for a real one.

## What the switch turns on

| Surface | Off (default) | On |
| --- | --- | --- |
| `GET /portal/showcase/` and its pages | 404 | Served |
| MCP tool `start_showcase` | Not listed | Listed; public (`noauth`) and read-only |

Nothing else changes. The pages live in `public/showcase/`, outside
`public/portal/`, so `/portal/assets/` never serves them in either mode. A
request for anything else under `/portal/showcase/` falls through to the app's
JSON 404 (`{"error":"not_found"}`).

The built-in live-testnet operator (`src/devnet-demo/operator.mjs`, which
the retired `scripts/devnet-demo-compose.mjs` started in v1) builds its own app config and passes `DACS_SHOWCASE_WALKTHROUGH` from its
environment into it, default `off`, as it does `DACS_DELIVERY_DEADLINE_WATCH`.
It reads and checks the value first, before its first `await`, so a later
change to the environment has no effect, and before it reads its config or
opens any journal or listener, so a refused value leaves nothing open.

### Pages

| Path | Content |
| --- | --- |
| `/portal/showcase/` | The two choices, and what "verified" means here |
| `/portal/showcase/walkthrough.html` | The five stages (Identify, Vet, Negotiate, Settle, Verify) including what is not proven final, the checks that stop a bad purchase, and an illustrative receipt |
| `/portal/showcase/beyond-fixed-price.html` | What the DACS Standard defines beyond a fixed price (RFQ, sealed bids, other payment rails, the Verify completion bundle), with the Standard, the SDK build and this app in separate columns, plus three labelled examples |

The pages are plain HTML and one stylesheet. They contain no scripts, forms
or inline styles, so the portal's CSP (`default-src 'none'; script-src 'self';
style-src 'self'`, applied to every portal response) holds without change;
they get exactly the same security headers as `/portal/assets/`.
They make no requests to the purchase, wallet, account or MCP endpoints, link
only to each other, and load no external fonts or images. Every page carries
the same scope banner, and every example block is labelled "Illustrative
example". Example references are placeholders such as `EXAMPLE-AGREEMENT`;
no page contains a transaction-like hash value, address, DID, storage
locator or operation ID, so nothing on them can be mistaken for a real
transaction.

The pages support keyboard use (a skip link, visible focus, and focusable,
labelled scrolling table regions) and small screens (fluid layout, scrolling
tables), and follow the viewer's light or dark preference (`color-scheme:
light dark`).

### `start_showcase`

Takes no input and returns
`{ livePurchaseComposed, choices: [walkthrough, live-testnet-purchase] }`.
`livePurchaseComposed` is one value for the whole server. Each choice has
`id`, `title`, `realTransactions`, `url`, `startWith`, `needs` and `note`.

The showcase reports a live purchase setup only when its caller supplies
that capability. The packaged app leaves it off. Both demo launchers
are retired and refuse startup.

The MCP instructions describe TP-1 testnet only. With `DACS_SDK_PURCHASES`
off, `prepare_purchase` says purchases are not enabled. With it on, the
tool requires the `dacs-sr2-wallet-agreement` protocol. The user
approves each payment in their own wallet, and neither the seller commitment nor
the transfer is proven final.

- **walkthrough:** `realTransactions: false`, `url` is
  `<DACS_PUBLIC_ORIGIN>/portal/showcase/`.
- **live-testnet-purchase:** `url: null`, `realTransactions` equals
  `livePurchaseComposed`. When it is true, `startWith` names the three
  purchase tools, `needs` lists sign-in, a portal wallet and testnet DEM, and
  `note` says that built-in wallet sign-in creates an account for a verified
  wallet, while the operator controls whether its seller is running and which
  accounts may buy under an external identity provider or separate access
  policy (seller enrollment and redirect allowlists apply separately), that a
  purchase can wait for the seller's approval, and that the tool cannot tell
  whether this user can buy. Otherwise the note says that the supplied wallet
  cannot pay on this server, or that live purchases are not set up.

`livePurchaseComposed` says what the app was built with, nothing more. It
does not show that the seller is running or that the caller's account is
admitted; the tool is public (`noauth`) and cannot know either. In the
built-in operator the app is only served after the seller is attached and the
operator is listening, but another composition could serve it earlier.

The tool reads only `config.publicOrigin`, the purchase and wallet settings and
that composition flag. It needs
no account, prepares, signs and sends nothing, and leaves the database
unchanged. Its module imports only `zod`.

## What the pages claim, and what they don't

- The walkthrough describes the current fixed-price DEM flow on the Demos
  testnet. The seller's side of the app creates, checks and reads back both
  Vet records; the buyer's side only binds their references into the
  Agreement and does not read them back itself, so the example receipt leaves
  Vet pending. The shipped live testnet flow pays only after the buyer
  approves it; independent commitment finality is not established. Verify (DACS-5)
  is also unimplemented in this profile: a delivered purchase shows "Report available; completion audit pending". (The app's simulated `dacs-pay-dem` profile does produce DACS-5
  completion copies; the pages don't describe it.)
- The built-in operator's report is configured demonstration content plus a
  purchase-specific settlement reference.
- The checks that stop a bad purchase stop the payment transaction before it
  is handed to the wallet, or refuse to count a transaction that doesn't
  match. The final Listing recheck runs after the buyer's approval signature
  but before that handoff. None of them stops earlier writes: the seller's
  Vet records, the signed Agreement and its testnet record, and the seller's
  commitment are already on the testnet by then and are not undone.
- The start page and the support table say that live purchases need a server
  set up for them, rather than claiming this server runs them, and that the
  starter tool reports the setup, not whether an account may buy.
- "Verified" means what one testnet node reports: not a finality proof, an
  independent audit, business identity or service quality.
- The live choice explains built-in wallet sign-in and that an external
  identity provider or separate access policy may limit sign-in. It does not
  promise what happens to an account that isn't admitted.
- The RFQ example is bilateral (one buyer, one seller), as in v0.1; a buyer
  comparing agents runs a separate exchange with each. Multi-quote RFQ is
  deferred to v0.2 (DACS-3 §8.8).
- The support table reflects the Standard's draft chapters DACS-3, DACS-4 and
  DACS-5 (the cited sections are the same on its `main` branch and on the
  newer drafts) and the vendored SDK `@kynesyslabs/dacs` 0.1.0-alpha.0, as of
  2026-10-08. Update it when either changes. The SDK pin has changed since then
  (see `../package.json`), so the table needs a recheck against the pinned version.

## Checking it

```bash
node --test --test-concurrency=1 test/showcase-walkthrough.test.mjs
node --test --test-concurrency=1 test/showcase-live-operator.test.mjs
```

`showcase-walkthrough` covers the switch and env contract, the static rules
above for every page (every attribute of every tag, whatever its quoting, is
from a fixed list and double-quoted), the two choices, the five stages and
receipt, the support table, both switch states over HTTP and MCP, the
security headers against `/portal/assets/`, the JSON 404 with no
redirect for every miss (unknown files, traversal and encoded variants,
dotfiles, double slashes, malformed encoding and methods other than GET and
HEAD), the focusable table regions and `color-scheme`, the starter module's
imports, that a `start_showcase` call leaves every row of
every table and the connection's change counter unchanged, and the key
capability statements of this quickstart (which entry points make
`livePurchaseComposed` true, and Verify in the live flow).

`showcase-live-operator` runs the built-in operator against the loopback Node2
fixture: the switch reaches its app config (default `off`; an empty or
differently spelled value is refused before the state directory or the public
origin opens), the public origin serves nothing of the app before the seller
is attached and the operator listens, and afterwards it serves the pages and
reports the live purchase setup. The same composition with only the seller
endpoint resolver, or only native DEM delivery, removed reports
`livePurchaseComposed: false`. The switch is read before the operator's first
`await`. The showcase setting does not select a purchase protocol.
The MCP server forwards an omitted protocol unchanged.

Neither shows how ChatGPT presents the tool's choices: that needs a manual
pass in ChatGPT.
