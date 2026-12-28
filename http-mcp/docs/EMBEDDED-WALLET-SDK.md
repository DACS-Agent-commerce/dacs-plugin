# Embedded wallet: SDK seam (experimental, default-off)

Status: experimental, local key only, default-off. The external security review is on hold.
Real-Chromium suites have run against
the split runtime, but ChatGPT host, installed-wallet and live checks have not.
Nothing here is security approval, v0.1 acceptance or a version bump.

## Files

| File | Role |
| --- | --- |
| `public/portal/embedded-wallet/sdk-provider.mjs` | `createSdkWalletSession` adapter over the Demos SDK |
| `public/portal/embedded-wallet/tx-signature.mjs` | served browser module: the rule that picks a transaction's signature form (bare hash or `demos-tx:v1:<chainId>:<hash>`) from the node's network answer |
| `public/portal/embedded-wallet/demos-runtime.mjs` | GENERATED stable entry of the browser build of upstream `@kynesyslabs/demosdk` 4.0.35; re-exports the built entry chunk and carries the third-party notices |
| `public/portal/embedded-wallet/runtime-chunks/*.mjs` | GENERATED content-named esbuild chunks of the same build (eager and lazily imported) |
| `public/portal/embedded-wallet/runtime-manifest.json` | GENERATED public list of every graph file: bytes, SHA-256, local static/dynamic imports, SDK/esbuild identity |
| `wallet-build/package.json` | isolated build package, exactly `{"@kynesyslabs/demosdk":"4.0.35","esbuild":"0.25.12"}`, no scripts; an override takes `avsc` 5.4.7 from the registry with a checksum |
| `wallet-build/entry.mjs`, `shims.mjs`, `build.mjs` | build inputs and the reproducible build |
| `scripts/embedded-wallet-runtime.mjs` | shared graph-manifest helper: serializer, specifier scanner, closure check |
| `test/embedded-wallet-sdk.test.mjs` | functional tests against the installed SDK and the built runtime |
| `test/embedded-wallet-bundle.test.mjs` | built runtime export contract, import-time WebAssembly regression, eager/lazy load set |
| `test/embedded-wallet-runtime.test.mjs` | graph-manifest helper fixtures and the real shipped graph closure |

The plugin's own `package.json`/lockfile are unchanged; `wallet-build/` is a
separate package and is not part of the runtime package.

## Runtime label

`demos-runtime.mjs` is the unmodified public npm `@kynesyslabs/demosdk@4.0.35`
bundled by esbuild 0.25.12 for `platform: browser`, ESM, es2022, minified,
with code splitting (`splitting: true`). It
is NOT the V2 `kynesyslabs-demosdk-v2-runtime-4.0.16.tgz` server-only profile.
Exports: `Demos`, `Identities`, `validateMnemonic` (the SDK's own
`@scure/bip39` check with the SDK word list, exactly as `connectWallet` uses
it), `DEMOS_SDK_PACKAGE`, `DEMOS_SDK_VERSION`, `RUNTIME_LABEL`. The public path
and exports are the same as the earlier single-file build; consumers
(`main.mjs`, `embedded-wallet-bridge.mjs`, tests) import `./demos-runtime.mjs`
unchanged.

The runtime consists of `demos-runtime.mjs` and 15 files in `runtime-chunks/`,
including the built entry chunk. Importing `demos-runtime.mjs` loads nine of
these files. The SDK loads the other six through its own `import()` calls.
Every import uses a relative path inside the graph. The
build refuses externals, and `runtime-manifest.json` lists every file. Unresolvable
Node builtins pulled in by unrelated SDK features (ZK `snarkjs`/`ffjavascript`,
`fastfile`, `node-seal`, `falcon-sign`, `ejs`; the SDK itself maps
`crypto`/`fs`/`path`/... to `false` in its `browser` field) are replaced by
empty modules: `constants crypto fs os path readline url`. Those features fail
if invoked; the ed25519 wallet path does not use them (proved by tests).

Licensing: the SDK declares `"license": "MIT"`, author Kynesys Labs, but ships
no LICENSE file. The entry header states this, and the build appends the
license files (or declared license) of all 34 packages esbuild read as
`THIRD-PARTY NOTICES` at the end of `demos-runtime.mjs`. Each chunk starts
with a one-line comment pointing there. `runtime-manifest.json` separates
`shippedPackages` (13 packages with code in a shipped file) from
`noticePackages` (all 34, a superset kept for complete attribution).

## Import-time WebAssembly (resolved by the split build)

The earlier single-file build compiled node-seal's inlined WASM on import.
Under the portal CSP `script-src 'self'` (no `'wasm-unsafe-eval'`), Chromium
refused it and logged three console errors, so the browser suites failed. The
split build ships no node-seal or FHE code at all: the build summary's
`wasmModulesInEagerFiles` and `wasmModulesInLazyFiles` are both `[]`. Importing
the runtime compiles no WebAssembly (Node regression test). All three browser
suites pass with `consoleErrors == []` under the unchanged CSP. Nothing is
stubbed, caught or filtered, and the SDK source is unmodified.

Cause in the single-file build, for the record (unmodified 4.0.16):

```
websdk/demosclass.js            (Demos)
  -> websdk/DemosTransactions.js        import { Cryptography } from "../encryption/index.js"
     -> encryption/index.js             export * as FHE from "./FHE/index.js"
        -> encryption/FHE/index.js      (async () => { seal = await SEAL(); })();   top level
           -> node-seal/throws_wasm_web_umd.js   WebAssembly.instantiate(...)
abstraction/Identities.js -> encryption/index.js   (same barrel, second path)
```

The package declares every file except `build/tlsnotary/worker.js` free of side
effects. That would let a bundler drop the unused `FHE` re-export. However,
`demosclass.js` also does `await import("../tlsnotary/index.js")`, and
`tlsnotary/TLSNotaryService.js` imports `DemosTransactions.js`. In a
single-file bundle, esbuild turns that dynamic import into a lazily initialised
module and propagates the wrapping to its dependencies. `DemosTransactions` and
the encryption barrel then run as init functions, which evaluate every barrel
member, including FHE. Native browser ESM would evaluate `FHE/index.js` in any
case, because ESM evaluates every imported module.

Narrow entries tried with esbuild 0.25.12 (graph from the build metafile):

| Entry | node-seal retained |
| --- | --- |
| `Demos` from `@kynesyslabs/demosdk/websdk` + `Identities` by file (shipped) | yes |
| `Demos` from `build/websdk/demosclass.js` + `Identities` | yes |
| `Demos` from `build/websdk/demosclass.js` only, no `Identities` (diagnostic) | yes, via `DemosTransactions.js` |
| shipped entry with `splitting: true` (now the shipped build) | no; tlsnotary moves to a lazy chunk |

With splitting, the tlsnotary `import()` becomes a real lazy chunk instead of
a lazily initialised wrapper. `DemosTransactions` and the encryption barrel
are then ordinary modules. Because the package declares them side-effect-free,
esbuild drops the barrel's unused `FHE` member, and with it node-seal.

Residual dependency: this relies on the SDK's `sideEffects` declaration. That
declaration is inaccurate for `FHE/index.js`, whose only side effect is the
node-seal start used by the `FHE` class. The wallet never uses `FHE`, and no
FHE code is shipped, so nothing can reach the dropped start. A future SDK pin
or build change that ships FHE code again is caught by the build summary, the
Node zero-WebAssembly regression and the browser console checks. The SDK-owner
change below is still the robust fix.

Minimal SDK-owner change (any one is sufficient; the first is preferred):

1. `encryption/FHE/index.js`: start node-seal lazily, on first FHE use. For
   example, a `static async create()` that awaits `SEAL()`, instead of the
   module-level IIFE. Today's constructor already fails if it is called before
   that IIFE resolves.
2. `websdk/DemosTransactions.js` and `abstraction/Identities.js` (and other
   barrel importers such as `keyserver/verification.js`,
   `bridge/nativeBridge.js` and `multichain/core/aptos.js`): import from
   `../encryption/Cryptography.js` and `../encryption/unifiedCrypto.js` instead of
   `../encryption/index.js`.

Acceptance condition (met by the split build, and to be kept for any SDK change):
- `node build.mjs` reports `wasmModulesInEagerFiles: []`.
- `test/embedded-wallet-bundle.test.mjs` "compiles no WebAssembly" passes
  without a `todo`.
- The browser suites pass with `consoleErrors == []` under the unchanged CSP.

## Build

```
cd wallet-build
npm ci --ignore-scripts
node build.mjs
```

`build.mjs` refuses to run unless the manifest pins and installed versions are
exact. It writes only into `public/portal/embedded-wallet/`:
`demos-runtime.mjs`, `runtime-chunks/*.mjs` and `runtime-manifest.json`. esbuild
uses `entryNames: runtime-chunks/[name]-[hash]` and `chunkNames:
runtime-chunks/chunk-[hash]`. The stable `demos-runtime.mjs` is
`export * from "./runtime-chunks/entry-<hash>.mjs"` plus the banner and notices.
Content hashes make the names deterministic: two rebuilds produced identical
files.

Before writing, the build:
- keeps only esbuild outputs reachable from the entry. esbuild still emits a
  file for a dynamic-import target whose importer was tree-shaken
  (`@cryptkeeperzk/snarkjs/main.js`). Nothing references it, so it is not
  shipped, and it is listed as `unreferencedOutputsNotShipped`;
- refuses any external, bare or out-of-graph import in esbuild's metafile;
- runs the same closure check the packaging checkers use. A failure stops the
  build before anything is written.

Stale chunks are deleted only if the previous `runtime-manifest.json` lists
them. Any other file in `runtime-chunks/` stops the build untouched.

The summary prints:
- the entry and manifest SHA-256;
- the eager and lazy file sets;
- removed stale files;
- `shippedPackages`, the notice package count and hash, and the stubbed builtins;
- `wasmModulesInEagerFiles` / `wasmModulesInLazyFiles` (node-seal or SDK FHE
  inputs with bytes in a shipped file).

## Session API (`sdk-provider.mjs`)

```js
import { Demos, Identities, validateMnemonic } from './demos-runtime.mjs';
import { createSdkWalletSession } from './sdk-provider.mjs';
const session = createSdkWalletSession({ DemosCtor: Demos, IdentitiesCtor: Identities, validateMnemonic, approve });
```

`validateMnemonic` is an additive option beyond the shared contract. Pass it:
`connectWallet` silently treats a string that fails the SDK check as a BIP-39
passphrase and derives a different identity, so `importMnemonic` fails closed
with `not_configured` if no validator was injected.

- `create({strength=256})` (128 or 256): `Demos.newMnemonic` +
  `connectWallet(m, {algorithm:"ed25519"})`. `importMnemonic(m)` normalizes to
  the SDK form (NFKD, lowercase, single spaces), checks it with
  `validateMnemonic`, then derives. Both return only
  `{ address, publicKey, network: "unconfigured", evidenceMode: "local-key-only" }`;
  `address` is `0x` + 64 lowercase hex and `publicKey` is the same 64 hex.
  No node is contacted (`connect(rpc)` is never called).
- `getPublicAccount()` returns that object or `null` when locked.
- `exportMnemonicForUser()` is LOCAL UI ONLY for explicit backup/encryption; it
  is not reachable through `request()`. Throws `locked` when locked.
- `lock()` calls the SDK `disconnect()` (drops the per-instance UnifiedCrypto)
  and drops the instance and phrase references. JS strings cannot be zeroized.
  `isLocked()` reports state.
- Operations are serialized; a concurrent create/import gets `busy`.

`request({method, params})` always resolves to `{success, data, error}` with
`error = {code, message}`; it never throws:

| method | behaviour |
| --- | --- |
| `connect` | `data` = the address string only |
| `sign` | Takes `params: [message string]`. After the checks below, `approve({method:"sign", address, message})` must resolve to exactly `true`. SDK `signMessage` signs the exact UTF-8 bytes with Ed25519, preserving a leading U+FEFF. Returns `data = {signature: <128 lowercase hex>, type: "ed25519", address}`. On pinned testnet, effect signatures require an `effect` and also return `submitted` after dispatch. The server accepts hex, `0x`-hex or base64url. |
| `resumeEffect` | Pinned testnet only. With `params: [{lane}]`, fresh consent and matching `effect`, submit a retained message signature once without signing again. With `effect.again: true` this also covers a delegation, identity presentation or Agreement message whose last send has no saved answer, until it went out twice in all; a send that was held back does not count. After that the answer is `eb_resume_not_allowed`. |
| `readEffectHistory` | Pinned testnet only. With `params: [{lane}]`, return the lane, identity, hash and ordered records without signature bytes. |
| `getWeb2IdentityProofPayload` | Unsupported on pinned testnet. Other profiles need `IdentitiesCtor` and approval. SDK `Identities.createWeb2ProofPayload` with `legacy: true` signs `"dw2p"` locally; `data` = `demos:dw2p:ed25519:0x<128 hex>` |
| `sendTransaction`, `addGithubIdentity`, `addTwitterIdentity`, `removeWeb2Identity` | without a transport: `not_configured`; with a transport not matching the shape below: `unsupported` (none of its members is called); with the simulated-loopback transport: the write path below |
| `signTransaction`, `pay`, `transfer`, `broadcast`, `confirm`, `addDiscordIdentity`, `addTelegramIdentity`, `inferWeb2Identity`, `inferXmIdentity`, `removeXmIdentity` | always fail: `not_configured`, or `unsupported` when any `transactionTransport` was injected |
| anything else | `unsupported` |

Before approval, `sign` checks the text as a decoder that drops one leading
U+FEFF would see it. This check leaves the signed bytes unchanged. It returns
`transaction_preimage_refused` for another leading U+FEFF, a 64-digit hex
hash (case insensitive, optional `0x` or `0X`), the exact text `dw2p`, or
text starting with `demos-tx:v1:`, `demos-l2ps:`, `l2ps-settlement:`, `l2ps-im:`,
`demos-web2:` or `dacs-`.

The only exceptions to the `dacs-` refusal use `raw: true` after approval.
They must match the original text without a leading mark.

- A `dacs-<kind>:v1:` prefix followed by exactly 64 lowercase hex digits,
  where the kind is `bundle-presentation`, `payee-bound-agreement`, `listing`,
  `evidence`, `composite` or `finality-commitment`.
- The prefix `dacs-seller-http:v1:delegation:{` or
  `dacs-chatgpt-plugin/fixture-sr2-write/v1:dacs3:agreement:`.
- The portal's `account-login`, `link-wallet`, `agreement-create-claim` and
  `approve-purchase` challenges for the current origin and unlocked wallet when
  the hostname starts with `dacs-`. An `agreement-create-claim` or
  `approve-purchase` must match in full: the exact statement, every binding
  field in sorted order with a value of the form the server issues, the nonce
  and the two times, and nothing after them.

An `approve-purchase` on such a host must also agree with itself and with the
wallet's own testnet record (`../tp1-identity-record.mjs`):

- `amount` is `amount-os` written in DEM with no trailing zeros, and the price
  is at most 9007199254740991 OS.
- `payee` is the address in the `seller` claim, and `dacs-commitment-signer` is
  the seller.
- `network` and `network-identity` name the recorded testnet and its genesis.
- The four `dacs-*` fields are all there, for a DACS purchase, or all absent.

On such a host the wallet refuses the portal's
`offline-agreement-browser-session` challenge.

Error codes: `locked`, `busy`, `invalid_params`, `invalid_mnemonic`,
`transaction_preimage_refused` (`sign` only),
`not_configured`, `user_rejected`, `unsupported`, `sdk_error`, `internal_error`
(SDK/approval exception details are withheld except for the bounded
`confirm_rejected` reason described below), plus for writes `wrong_wallet`,
`identity_mismatch`, `upstream_unavailable`, `payload_mismatch`,
`confirm_rejected`, `outcome_unknown` and:

- `network_binding_unavailable`: the server's network binding gave no usable
  answer. A binding call is cut after 70 seconds (10 seconds on pinned testnet)
  or when its reply passes 256 KiB (262,144 bytes). The server may still have
  acted on a call that was cut.
- `stale_plan`: the wallet's nonce changed after the write was planned.
- `journal_error`: the local record of the write could not be read or saved.

One part of an SDK exception is echoed: when the node refuses to validate a
transaction, the `confirm_rejected` message ends with the node's reason, cut to
200 characters. Locking or
replacing the wallet while an approval is pending yields `locked`/`busy` and
nothing is signed.

## Write path (simulated-loopback profile only)

The SDK's one public network seam is `Demos.connect(rpc_url)`: afterwards every
SDK node call (`nodeCall`, `confirm`, `broadcast`) is an axios POST to
`rpc_url`. With `transactionTransport = {profile: "simulated-loopback", rpcUrl,
network, resolveGithubUser?}` the adapter connects to `rpcUrl`, which the
portal takes from `POST /portal/api/embedded-wallet/profile`: the server's
same-origin relay `/portal/api/wallet-rpc` (`src/portal/wallet-rpc.mjs`). The
relay exists only with `DACS_EMBEDDED_WALLET_WRITES=simulated-loopback`, which
config accepts only with a loopback `DACS_CHAIN_RPC_URL`; it forwards only
`nodeCall` `getNetworkInfo`/`getNetworkParameters`/`getAddressNonce`/`getLastBlockNumber`/`getTweet`
and `execute` `confirmTx`/`broadcastTx` to that one URL, requires the fixture
simulation header (writes only after it was observed), never answers
502/503/504 (statuses the SDK's `_doPost` retries automatically) and logs no
bodies or headers. CSP stays `connect-src 'self'`; no axios or SDK change.

The SDK reads `getLastBlockNumber` for the transaction's reference block.
SDK 4.0.35 checks fork rules during signing. After a failed refresh, it can
reuse the last network answer from the same RPC.

For native sends and storage anchors (`storageProgramAnchor`), the wallet
also checks the SDK's `getNetworkInfo()` answer before calling `demos.sign`
and refuses without usable fork rules. On the anchor path, the wallet checks
the signed CREATE against the exact bytes shown for approval. Before
confirmation it independently computes SHA-256 over the UTF-8 bytes of
`JSON.stringify(signed.content)` and compares the result with `signed.hash`.

For a seller listing (`storageProgramCreate`), the wallet shows a listing
summary and byte count. It calls `demos.sign` directly and relies on the SDK
for fork checks. The wallet checks the returned payload, fees and hash format
without independently recomputing the hash.

The native relay (`/portal/api/devnet-native-wallet-rpc` and `-binding`) is
mounted with [SDK purchases on](SWITCHES.md). Each passive read or readback
call uses a keyless view of the process connection and journal, while signed
phases use the process's one registered keyless relay transport. The public
profile requires a successful startup binding and an HTTPS origin. Present the
purchase's relay capability in the `x-dacs-relay-access` header. The portal's
approve and handoff answers include one, as `relayAccess: {capability, expiresAt}`,
whenever they hand the wallet a payment payload. With signed admission and an
open purchase path, the capability and its payment grant commit in one
transaction; a grant refusal rolls the capability back with 409
`signed_relay_recovery_unavailable` if the lane already signed, or 403
`relay_access_denied` otherwise. The capability hash stays on the server. The paid
purchase path is held (see [SWITCHES.md](SWITCHES.md)), so no payment payload is
handed over now. A live handoff and bound buyer session allow network
information, network parameters, the last block number and the linked wallet's nonce.
The caller must also be signed in as that purchase's account, by the portal
session or an MCP bearer; without that the relay answers 403 `relay_access_denied`.

A buyer session is an account and one of its wallets linked by the wallet-link
challenge. Unlinking or linking the wallet again ends that session.
A lane read or page recheck may open a session, but only a
purchase action enables it for relay node reads. While the paid purchase
path is held only readback can answer.

After expiry or restart, readback requires the linked wallet and a retained
journal entry. A CREATE hash must match a signed stage for this purchase.
For a saved CREATE from an older wallet, both the signed content and
the saved request may omit the block height. New signatures require it.
A payment hash must match its retained signed confirmation. Readback never
resends. Release returns 403 `relay_access_denied`. So do bind, signature, the
`broadcast` claim and execute, unless the app built signed admission over the
registered keyless relay and the purchase path is open. Then each is admitted
once at its turn in the purchase's queue, against the capability's grant and a
fresh RPC authentication from the linked wallet. The claim names the exact
confirmed hash and is accepted once. A repeated or other-hash claim returns
403 and logs only its phase and cause. Each grant forwards one `confirmTx` and
one `broadcastTx`, with the same signed bytes. Asking again returns 403
`signed_relay_already_forwarded`; the wallet shows that as an unknown outcome
and never signs or sends again. Only a `confirmTx` that stopped before the node
was asked can be asked for again, and only until the process ends. After a restart, unfinished purchases
allow readback only. Client refusals
such as `profile_not_admitted` return 409. The body limit is
64 KiB (413). An unknown outcome returns 500 and is never retried.

The portal and the Agreement CREATE claim and pass routes mint and revoke relay
capabilities in one shared store.

### The testnet pin (`testnet-tp1`)

A `transactionTransport` with `profile: "testnet-tp1"` must have exactly the
members `network`, `chainIdentity`, `pinVersion`, `rpcUrl`, `bindingUrl` and
`authorityUrl` besides `profile`. Its three URLs must be the page's origin plus
the native RPC, native binding and `/portal/api/tp1/authority` paths, and its
identity must equal the browser's record copy (`public/portal/tp1-identity-record.mjs`).
Otherwise the session is refused: every `request` but `connect` answers
`tp1_identity_fixture`, `tp1_profile_malformed` or `tp1_identity_unapproved`.
An admitted session (`./tp1-pin.mjs`) reads the unsigned authority route before
`sign`, message resume and `readNativeTransfer`, again after each approval and right before signing. It
admits only an answer that equals the record, carries the copy's digest and was
observed at most 10 s earlier, read within 4,096 bytes and 10 s. The server's clock
sets the observation time, so the wallet also admits a time up to 10 s ahead of the
device's clock. A later one refuses with `tp1_clock_mismatch` and asks the person to
check the device's date and time. The wallet reuses a reading for at most 10 s
from its own read. A payment or an Agreement CREATE reads the route again before its approval
and before its signature. The node's `getNetworkInfo` answer need not name a chain; one it names must be the record's. Pay and CREATE resumes (`signed_relay_recovery_unavailable`), identity writes and proof requests refuse before HTTP.
Only local login and link challenges omit `effect`. Consent and fresh authority and stop checks still apply.
Other messages need `{operationId, approvalRevision, purpose, approval, submit}` plus `approvalRefresh` for purchase approval. Signatures are recorded before `submit`. Unknown outcomes require readback.

Upstream methods actually used, in order (all public SDK 4.0.35 API):

- payment: `connect`, `nodeCall("getNetworkParameters")`, approval of the
  complete debit, `sign(serverPayload, {nonce})`, `confirm(signed)`,
  `broadcast(validity)` once. The approval shows `debit`: seller amount, the
  SDK's fixed 1 DEM gas edit (`GCRGeneration` `gasAmount = 1` on every
  non-identity transaction), the node-reported network and rpc fees (which
  `Demos.sign` writes into `transaction_fee` as whole DEM), additional fee 0,
  and the total. A fee that is not a whole non-negative DEM number is refused
  before approval (`unsupported`). Before `confirm` the signed content must
  match the approval exactly: recipient, amount, nonce, data, `from` and
  `from_ed25519_address`, exactly the four SDK edits in order (amount debit
  from this wallet, payee credit, 1 DEM gas debit, nonce +1; each
  `{type, operation, isRollback:false, account, txhash, amount}`), the shown
  network/rpc fees, `additional_fee` 0, `rpc_address` null and no
  `custom_charges` (else `payload_mismatch`). Before `broadcast` the node's
  confirmed transaction must keep the signed hash and all of those fields and
  edits; it may only fill `transaction_fee.rpc_address` with a node key and
  project `content.amount` as an OS number (both as the pinned DACS pay-DEM
  rail accepts), a `gas_operation.fees` view must equal the shown fees, and
  custom charges are refused (else `confirm_rejected`).
- network: the session's only network is its transport. The portal sends a
  payment only from a session whose network matches the purchase's bound
  domain (`public/portal/portal.js` `needPaymentNetwork`).
- Twitter add: `nodeCall("getTweet")`, `nodeCall("getAddressNonce")`,
  approval, `Identities.inferWeb2Identity(demos, {context:"twitter", proof,
  username, userId, referralCode}, {nonce})` (sign + confirm), `broadcast`.
- GitHub add: as Twitter, but the user read SDK `addGithubIdentity` makes
  against `api.github.com` (forbidden by the CSP) comes from
  `transport.resolveGithubUser`, served by the server only from a loopback
  `DACS_EMBEDDED_WALLET_GITHUB_API_ORIGIN` in this profile.
- remove: `nodeCall("getAddressNonce")`, approval,
  `Identities.removeWeb2Identity(demos, {context, username}, {nonce})`,
  `broadcast`.

Assumptions and limits: `confirm` (node validation) is treated as executing
nothing; whether a live node charges the gas edit and the `transaction_fee`
fields separately is unknown, so the shown total is everything the signed
transaction commits to, an upper bound. SDK `Hashing.sha256` hashes the UTF-8
bytes of `JSON.stringify(signed.content)`, including non-ASCII text.
Post-fork amounts are OS
strings (`getNetworkInfo` `osDenomination.activated`). After `broadcast` has
started the answer is `broadcast_accepted` or `outcome_unknown` with
`{hash, nonce}`; nothing retries. An acceptance names the hash of the transaction
that was sent; an answer without it is `outcome_unknown`, and the chain decides.
A refusal by the node (a 4xx result) is
`outcome_unknown` too: the node or a relay already had the transaction. After a
reload the pinned wallet answers `outcome_unknown` again, from its saved record,
for a payment or CREATE whose broadcast started and was not accepted. The
purchase page keeps the nonce and hash of a payment that may have been sent in
`localStorage` (`dacs:payment:<operation id>`) and shows a warning in place of
its payment actions. One tab at a time asks the wallet for a payment. Before the
server hands a payment out, the page checks that this browser can keep that note
and hold a lock (`navigator.locks`). If it cannot, the page says that the wallet
was not asked, and reports no wallet error to the server. The page
removes the note only when the wallet answers `user_rejected` or
`held_for_review` to that same request, or when its record shows that the signed
payment never left it. A started confirm request, an empty record and one that
cannot be read keep the note. The warning ends when the server finds the payment
on the chain, or finds that another transaction used its nonce on a network
where that rules the payment out. Before each payment request the page compares
the recipient, amount, currency, network and payer with the purchase the buyer
approved, which it keeps in `localStorage` (`dacs:approved:<operation id>`) until
the page shows that the purchase has ended. If a value differs or cannot be
read, or this browser has no such record, the wallet is not asked for the
payment, and the page sends the buyer to the purchase status in ChatGPT. A
wallet result is never settlement or identity proof; the server decides from
its own readback. Verified only against the loopback fixture in
`test/helpers/embedded-wallet-transaction-chain.mjs`; never against a real
Demos node, the live testnet or `api.github.com`. Production/live enabling is
held for the live gates. The external security review is on hold.
On `testnet-tp1` a payment or CREATE that is not proven unsent always answers `outcome_unknown`, with its hash when a signed transaction is known, and its nonce when this tab signed it or found its broadcast already started.
`resumeEffect` is the exception: it keeps its own code and says `unknown` only in `state`.
There `confirm_rejected`, `confirm_unknown` and the other known codes appear only as `error.cause`.
A tab that signs or sends a payment or CREATE there also holds a browser lock named after it. While that lock is held,
a buyer's refusal of the same payment or CREATE in another tab answers `outcome_unknown`; a tab that works on another purchase does not change the answer.

## Tests

```
node --test test/embedded-wallet-sdk.test.mjs test/embedded-wallet-bundle.test.mjs test/embedded-wallet-runtime.test.mjs
```

All three files are discovered by the plugin's `npm test` glob `./test/*.test.mjs`.

`embedded-wallet-bundle.test.mjs` records every `WebAssembly`
compile/instantiate entry point, with its call site, by wrapping each one and
delegating to the original. The tests run in this order:
1. A control proves the record sees `Module`, `compile` and `instantiate`.
2. A second control imports a fixture module whose top-level async IIFE
   instantiates WebAssembly (node-seal's shape). It proves that the
   import-and-wait measurement catches such a call.
3. Node's own WebAssembly use is triggered and attributed before the
   measurement. Node compiles undici's llhttp parser the first time code reads
   `Headers`/`Request`/`Response`/`FormData`. That is host plumbing absent in
   browsers. Every recorded call site must be in
   `node:internal/deps/undici/`. Nothing is filtered from the measurement
   itself.
4. The runtime's exact exports are checked.
5. The import-time regression asserts no WebAssembly call at all.
6. A loader resolve hook asserts that importing the entry loads exactly the
   manifest's eager files, and none of the lazy chunks.

Before the split build, this regression ran as `# TODO` and recorded
`["compile","instantiate","instantiate"]`. With the split graph and the
unchanged test, it still recorded `["compile","instantiate"]`. The call sites
showed undici's `lazyllhttp`, not SDK code. Hence step 3.

The published 4.0.16 build is not loadable by plain Node ESM
(`ERR_UNSUPPORTED_DIR_IMPORT` for `build/demoswork/operations/` from
`baseoperation.js`). The test registers a resolve hook, scoped to importers
inside the installed SDK, that applies bundler resolution (`dir/` →
`dir/index.js`, `./x` → `./x.js`); SDK bytes are unmodified. The bundle test
provides a minimal browser-global fixture (`window`, `document.baseURI`,
`location`) so its browser branches run in Node. All sockets, `fetch` and
`WebSocket` are trapped for the whole file, and unhandled rejections are
recorded and must be empty. If `wallet-build` is not installed or the runtime not
built, the affected tests are skipped with a `BLOCKED:` reason, never passed.

These are source-aware functional tests, not source-blind validation, not a security
review and not real-browser proof.
