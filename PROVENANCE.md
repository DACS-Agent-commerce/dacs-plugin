# Provenance

Every file in this repository's first commit, except this manifest, came from an
earlier private plugin repository at the same path (two fixture files carry a
new name, noted in their rows), or was added for this repository. Files marked `added` that are not in the first commit (the root package, `scripts/`, `test/`,
`docs/PUBLIC-GATE.md` and `public-gate.config.json`) were added by later changes. Each row gives the file's current blob and whether the file is
byte-for-byte unchanged from that repository (`verbatim`), was edited before
import (with the reason), or was added. A file changed in this repository after
the first commit keeps its row, with the blob of its current content and
the change (`changed here`) added to the reason.

The stdio workflow, `.github/workflows/stdio-mcp.yml`, was written fresh in this
repository from stdio's workflow tests; no carried source. Its SHA-256 is recorded in
`test/ci/workflows.test.mjs`, and a change to the workflow updates it in the same commit.

## Not carried

Files from the earlier repository that are not in this one:

- The built-in network client and its copies of SDK purchase, journal, readback and
  funding code (`http-mcp/src/dacs/`, `vendor/` and five related modules). These
  are planned to come from the published SDK instead.
- The development demo, the deploy tooling and three agreement brokers.

The first commit also carried tests and helpers for not-carried modules. The carry-over
baseline, [`http-mcp/test/known-failures.json`](http-mcp/test/known-failures.json),
lists 243 retained test files and their missing modules. Other retained tests
still need not-carried modules or fixtures.

Other files not carried:

- Internal review and process records, and the CI workflows (added later).
- Files deleted from a kept folder before import: two operator records and one CI
  requirements note, which were internal process records.
- Two tests deleted from a kept test file (`http-mcp/test/v2-publication-removal.test.mjs`):
  they read deploy scripts that are not carried, so they could not pass here.
- Files deleted after import because they serve only modules or files that are not carried: five
  tests (`commit-on-signature-shutdown-doc`, `devnet-operator-approval-tty-stop`,
  `package-version-contract`, `public-text-report` and `service-request-mutants`) and the three
  approval-terminal helpers they used, and two mutant helpers
  (`check-public-text-report-mutants.mjs`, `seller-write-batch-mutants.mjs`) that no remaining test drives.
  Two tests (`mutant-helper-verdicts`, `overnight-package`) lost the controls or cases that read
  those files.

## Adapted sources

Two small pieces are adapted from other sources.

- The **Community DACS Directory** is a public repository, MIT licensed (per GitHub's API). It is the source of the wallet provider contract, the directory API, storage-program naming and address derivation, and the registration message. The modules below re-implement these formats in this repository's own code. They cite the Community files and functions they follow; the files show no copied code and the Community source was not compared line by line, so no Community copyright notice is carried here. The modules that name that repository are:
  - code: `http-mcp/src/wallet/demos-signature.mjs` (address and signature encodings, from its wallet contract), `http-mcp/public/portal/portal.js` (provider discovery and request shapes follow the same contract), `http-mcp/bin/offline-fixtures/chain.mjs` (storage address derivation), `http-mcp/bin/offline-fixtures/directory.mjs` (registration message; a simulated directory) and `http-mcp/bin/offline-fixtures/seller.mjs` (directory summary shape);
  - tests and fixtures: `http-mcp/test/fixtures/directory-server.mjs`, `http-mcp/test/helpers/harness.mjs`, `http-mcp/test/helpers/overnight-core-fixtures.mjs`, `http-mcp/test/browser/portal.browser.test.mjs`, `http-mcp/test/unit.test.mjs` (test names), and the tests that import `communityProgramName` (`unit.test.mjs`, `dacs-demos-sr2-wallet.test.mjs`, `overnight-core-seller.test.mjs`);
  - docs and configuration: `http-mcp/README.md` (its "Provenance" section), `http-mcp/docs/CHATGPT-DEVELOPER-MODE.md`, `DEPLOYMENT-CHECKLIST.md`, `OFFLINE-TESTER.md`, `OVERNIGHT-CORE.md`, `OVERNIGHT-UI.md` and `TESTER-DASHBOARD.md` (all under `http-mcp/docs/`), and `http-mcp/.env.example` (the directory origin setting).
- The `validateListingArtifact` wiring is adapted from an earlier demo, which was our own code.

Files: 953 (verbatim 392, edited 247, changed here 103, added 211).

| Path | Blob | Disposition |
| --- | --- | --- |
| `.claude-plugin/marketplace.json` | `962a6540cf0180218a2889d2cac035b4c7b4f638` | added: a marketplace at the repository root that lists the stdio plugin |
| `.github/workflows/buyer-archives.yml` | `5abe05a62304bf4b21399e49880cdd27db8e6e85` | added: the two jobs that check the approval record of the SDK archives, started by hand |
| `.github/workflows/import-check.yml` | `fc49030c2c5a52dafbb78e896e906e5cb9279e35` | added: the CI job for the import check of both plugins |
| `.github/workflows/stdio-buyer.yml` | `4374c6a76648c43577e9ffe5381f23d867be0e43` | added: run the installed buyer runtime refusal on Node 20; then changed here: the shared script seeds the SDK cache |
| `.github/workflows/stdio-mcp.yml` | `07878faece4772abba4c3bbef3a59c360782d764` | added: written fresh from stdio's workflow tests; no carried source; then changed here: a step runs `npm run test:thin-plugin` after the unit tests; then changed here: the job prepares the shared SDK archives and installs from a seeded cache; then changed here: pushes run it only on main and phase0-completion; then changed here: the cache is seeded by `scripts/ci/seed-sdk-cache.mjs` |
| `.gitignore` | `d82b03e30be4d89a5be65cbc8506d7236ba57cf1` | added: ignore rules for dependencies, build output, logs and local environment files |
| `.gitleaksignore` | `9b718d6f403ed4776ff4c9df40a00ab63a608a6c` | added: exact secret-scanner exceptions for a generated bundle and a byte-identical public conformance vector, each with its reason |
| `LICENSE` | `a2ad961723d947d17fbc0281d345ae276fd94496` | added: MIT license, same text and holder as the DACS-Standard repository |
| `README.md` | `385765b2603eeefa115d25bf4a6fb229460c9e47` | edited: rewritten as this repository's overview; a "state of this repository" section; the shared-package sentence made true on every branch; then changed here: the layout, gate, command matrix and CI sections, and an "Install in Claude Code" section; then changed here: the layout table lists the root `.claude-plugin/`, and the install section uses the full command name `/demos:demos-find`; then changed here: the build step is scoped to the GitHub route, and a local clone is built in place; then changed here: the layout table lists `tools/lint/`, and the sentence after it says `tools/lint/` is a separate package that is not a plugin; then changed here: the root tests require Node 22 or later; then changed here: the install, matrix and CI sections describe the shared SDK archives; then changed here: the import check row names its real commands, and a section says how to run that check and what each cause means; then changed here: the import-check workflow and the owners of the pending suites; then changed here: the runners of the checker, import-check and buyer suites |
| `docs/PUBLIC-GATE.md` | `6f36fad772f617e8dfc25f5dfba70a663b553f4c` | added: documentation of the public-content gate; then changed here: the reviewed object-identifier entries name the chunks of SDK 4.0.35; then changed here: say that the private list must lie outside every worktree and git directory of the repository |
| `http-mcp/.dockerignore` | `aae035eb68f5747b0bda683606503b97ca99afdf` | edited: public wording: internal process and layout references removed or reworded |
| `http-mcp/.env.example` | `41cb8214051d938519b9e01eef6694010a3d684c` | changed here after a verbatim import: testnet identity settings |
| `http-mcp/.gitignore` | `494fcb32814f240c43e4c61d41ceb32662830a3b` | changed here after a verbatim import: SDK installation cache |
| `http-mcp/Dockerfile` | `945061b0053eceb10e2f99915a80af122df8c532` | changed here: no vendored SDK copy; optional packages are not installed; then changed here: Node versions and omission of optional dependencies |
| `http-mcp/README.md` | `fb03d42ec7de707ad58e50b597b4622e59740c75` | edited: public wording: internal review, process, PR and private-path references removed or reworded; a "state of this repository" section; install directory corrected; no private commit id or planned tag; Community source license and re-implementation stated; then changed here. In this version, the purchase verification tool reads saved state.; then changed here: state that passive relay node reads and signed phases answer 403 while the paid path is held |
| `http-mcp/bin/dacs-chatgpt-offline-test.mjs` | `a7d035520a1632b822cb03c05fd589f19a9052ea` | verbatim |
| `http-mcp/bin/dacs-chatgpt-plugin.mjs` | `d7572effaf243b12b9d970d48dba289e63355282` | changed here after a verbatim import: recovery of claimed CREATE stages and readback after restart |
| `http-mcp/bin/dacs-ops-health.mjs` | `2438240b572b4152d7c53aa53758f2b3e761a127` | changed here after a verbatim import: reads the configured node's network answer (size and deadline bounded) and adds exit code 3 |
| `http-mcp/bin/offline-fixtures/chain.mjs` | `bc48907fd3c33c3b3556b8ba53ddffb14316fc2f` | verbatim |
| `http-mcp/bin/offline-fixtures/directory.mjs` | `fb19ab99609c98facaf921560e7360af3da78aa8` | changed here after a verbatim import: SDK pin for keyless purchases |
| `http-mcp/bin/offline-fixtures/http.mjs` | `4105797c95ee2080de97ddb6c9f2b2f5e3673d89` | verbatim |
| `http-mcp/bin/offline-fixtures/operator.mjs` | `1863e290ba30f7c231120244737db6aba803a361` | edited: public wording: internal process and layout references reworded |
| `http-mcp/bin/offline-fixtures/proofs.mjs` | `eed1ca23727d94474229893c034e7ff88ed6d702` | verbatim |
| `http-mcp/bin/offline-fixtures/seller.mjs` | `2cecadeb4372f6f8f2e34ae4b9751977a2634998` | changed here after a verbatim import: SDK pin for keyless purchases |
| `http-mcp/bin/offline-fixtures/tester-dashboard.mjs` | `0dda341cf7b5a89346bf6c5b26ffd230f35e1afd` | verbatim |
| `http-mcp/bin/offline-fixtures/tester-ui/dashboard.css` | `f07b2d52b2203a7f1c1bd51355ed07c88260e96d` | verbatim |
| `http-mcp/bin/offline-fixtures/tester-ui/dashboard.js` | `1b518aa2253517a41e0b152c334c6606dbcc762e` | verbatim |
| `http-mcp/bin/offline-fixtures/tester-ui/index.html` | `1affc91c0383a8891ffaa9aa8d87569901e06f5a` | verbatim |
| `http-mcp/docs/CHATGPT-DEVELOPER-MODE.md` | `d59ae0969c74048f55fc4a5fdcfce145a9495dc6` | edited: public wording: internal review, process, PR and private-path references removed or reworded; further public wording |
| `http-mcp/docs/CI.md` | `034c6ac81f81e795042eacd74f80cf15f3333bbb` | edited: public wording: internal review, process, PR and private-path references removed or reworded; further public wording; a "state of this repository" note; baseline and discovery-count text corrected to this tree; a private commit id removed; then changed here: the baseline entry count; a list of the tests owned by the P303 cards and a list of failing tests the baseline does not cover; one mention of the provenance file says "source checkout"; then changed here: the baseline entry counts follow the removal of the probe routes test's switch-off entry; then changed here: the exception counts and the purchase-test notes follow the current lists and the pinned client; then changed here: the baseline entry count; a list of tests grouped by owner and a list of failing tests the baseline does not cover; one mention of the provenance file says "source checkout"; then changed here: remove the passing receipt and wallet checks from the failing tests; then changed here: the SDK section names the one packing script and pin of both plugins; then changed here: pushes to phase0-completion run the workflow too; then changed here: names SDK 0.1.0-alpha.2 |
| `http-mcp/docs/CONNECT-OTHER-CLIENTS.md` | `b9baac786e7c40bb2453aabd2088ea63a3f8ef9a` | verbatim |
| `http-mcp/docs/CURRENT-TESTER-PACKAGE.md` | `eb83facc209e15cbac39d5b6a33dfc2799a9c525` | edited: public wording: internal review, process, PR and private-path references removed or reworded; the tarball and original-artifact lookup described as the test now does it |
| `http-mcp/docs/DEPLOYMENT-CHECKLIST.md` | `b37f6a7471a9c24f4c20d265c3a796498e0cbd86` | edited: public wording: internal review, process, PR and private-path references removed or reworded; then changed here: the container item names the root `Dockerfile` and its `/data` layout instead of the deploy bundle, which is not carried |
| `http-mcp/docs/DEVNET-CHATGPT-OPERATOR.md` | `2d86e855cb1eee82646a88359090dfacc9b85ba4` | verbatim |
| `http-mcp/docs/DEVNET-FIXED-PRICE-DEMO.md` | `d754c082ba05d536104f99d0c7bbf4da29c3cf00` | edited: host replaced by a reserved .invalid host; link to a document that is not carried removed; then changed here: SDK startup with purchases off |
| `http-mcp/docs/DEVNET-NATIVE-BLOCK-ZERO-FALLBACK.md` | `367fdde3412f58192d959642171b4acbfbde4555` | verbatim |
| `http-mcp/docs/DEVNET-NATIVE-TRANSPORT.md` | `7c72968c4409771e3f5499a3912598ace11263d0` | edited: public wording: internal review, process, PR and private-path references removed or reworded; further public wording; then changed here: SDK startup with purchases off |
| `http-mcp/docs/DEVNET-NODE2-BLOCK-ONE-LAYOUT.md` | `16409a552f48f71cd0fe474128e6d8423489358e` | verbatim |
| `http-mcp/docs/DEVNET-NODE2-FALLBACK.md` | `b450ee99400d69ae940b3aaad5e9711dbce18b8e` | edited: public wording: internal review, process, PR and private-path references removed or reworded; then changed here: SDK startup with purchases off |
| `http-mcp/docs/DEVNET-NODE2-SR2-BINDING.md` | `14be5edb59a22104b9a03269b7bd78f004aed1ef` | verbatim |
| `http-mcp/docs/DEVNET-OPERATOR-CLI-ISSUED-RECOVERY.md` | `7d314b142320194edeeca8378bc0138ef1bef1b5` | edited: internal process wording removed (no review-gate or candidate references) |
| `http-mcp/docs/DEVNET-OPERATOR-CLI.md` | `a26adbe1046b243d14af176aa0ec00f891c28552` | changed here after a verbatim import: the list of what the tests do not show ends with a disclaimer sentence, as the public-gate wording rule requires |
| `http-mcp/docs/DEVNET-OPERATOR-PAYMENT-RECOVERY.md` | `301c4111215bf1aacc1c3f145890ffd4077d6383` | changed here after a verbatim import: the list of what the evidence does not establish ends with a disclaimer sentence, as the public-gate wording rule requires |
| `http-mcp/docs/DEVNET-OPERATOR-RECOVERY.md` | `720a802556ca9bae6858b2f21d35a0d34bdccd45` | verbatim |
| `http-mcp/docs/DEVNET-OPERATOR-SEQUENTIAL.md` | `3e9a84e829333d12e1e2e749c84f96fca3d80f5d` | verbatim |
| `http-mcp/docs/DURABLE-WALLET-JOURNAL.md` | `c030a0e64336bb7298cbf7ae02207062fcb08dcc` | edited: fixture path renamed; then changed here: identity reads, stop checks and SDK switch |
| `http-mcp/docs/EMBEDDED-WALLET-FLOW-COVERAGE.md` | `537a7d1d6036c8d95bc4273104d0ee821ec26330` | edited: public wording: internal review, process, PR and private-path references removed or reworded; directory name in a column header corrected; digests of internal run logs and a source manifest removed; then changed here: the error list no longer names `broadcast_rejected` |
| `http-mcp/docs/EMBEDDED-WALLET-INTEGRATION.md` | `6b4d6e2cb32496241972398e73192bbf433ee1c6` | edited: public wording: internal review, process, PR and private-path references removed or reworded; then changed here: says that no wallet opens when the profile answer cannot be read or is not recognized |
| `http-mcp/docs/EMBEDDED-WALLET-PACKAGING.md` | `2e9f64a2f9ca484f6d19bf7beabc2b7c507f5fb8` | edited: exclusion wording follows the renamed label; then changed here: the working-notes file names are marked as a source checkout's, and a SDK version change must run the message-signing bytes test; the served-file table adds `tx-signature.mjs` and the runtime label and file counts follow the rebuilt bundle of SDK 4.0.20; then changed here: the container check and image-permission sections describe the root `Dockerfile`, and the deploy bundle's staging is marked historical; then changed here: the bundle version and file counts follow the bundle of SDK 4.0.35 |
| `http-mcp/docs/EMBEDDED-WALLET-SDK.md` | `1a882ef5d0c931b8c147521336e0adfefa2887ab` | edited: public wording: internal review, process, PR and private-path references removed or reworded; further public wording; build and test commands written as plain npm and node commands; then changed here. In this version, only a purchase action enables relay node reads for a session. The page now checks each payment against the approved purchase.; then changed here: explain link replacement and readback of older signed records; then changed here: TP-1 send limits, holds and recovery; then changed here: the API section follows SDK 4.0.35; then changed here: one confirmation and one broadcast for each grant |
| `http-mcp/docs/EMBEDDED-WALLET-TESTER.md` | `dc2eef6dead2bafb98058d34644de428aab94a73` | edited: public wording: internal review, process, PR and private-path references removed or reworded; status given in the exact public sentence; directory name in a command corrected; public wording: internal process and layout references reworded; then changed here: the last prohibition no longer names the review, as the public-gate wording rule requires; then changed here: Node versions and omission of optional dependencies |
| `http-mcp/docs/EMBEDDED-WALLET-UI.md` | `ef559cc6f95a207be660285391a0451d2b1ec348` | edited: public wording: internal review, process, PR and private-path references removed or reworded; public wording: internal process and layout references reworded |
| `http-mcp/docs/FEE-APPROVAL-RECOVERY-CONTRACT.md` | `66133790dbd106b2453a777e554540e437b928de` | edited: public wording: internal review, process, PR and private-path references removed or reworded |
| `http-mcp/docs/IDENTITY-RECOVERY.md` | `cbaa69d0f5f1ed0093b4d331f6a1546f74cc4882` | changed here after a verbatim import: `broadcast_rejected` comes only from an earlier version of the embedded wallet |
| `http-mcp/docs/NATIVE-AGREEMENT-PAYMENT.md` | `f3735c63a5782014276d3e800ecc51a7ddd48c03` | edited: public wording: internal review, process, PR and private-path references removed or reworded; further public wording; then changed here: Demos SDK version and packaging |
| `http-mcp/docs/NATIVE-SELLER-TIMEOUT-RECOVERY.md` | `b3fe87d7a5e00095d0ace50df5e94e13971fd43b` | verbatim |
| `http-mcp/docs/NODE2-NATIVE-TRANSFER-READBACK-COMPATIBILITY.md` | `846fb8223f6d92cc3c1d905fdd4fa7686c4a06c7` | edited: public wording: internal review, process, PR and private-path references removed or reworded |
| `http-mcp/docs/NODE2-STORAGE-PROVENANCE-COMPATIBILITY.md` | `b79d1bf05c4c776301daf8bac2c0eef97a0cf741` | verbatim |
| `http-mcp/docs/OFFLINE-BROWSER-AGREEMENT.md` | `0e33d8fa8c9718887ed81a0eba9a2973f5aa3307` | edited: public wording: internal review, process, PR and private-path references removed or reworded; then changed here: SDK startup with purchases off |
| `http-mcp/docs/OFFLINE-TESTER.md` | `e6bb13d71eb1b6ec4d79de94dea399e169fa099e` | edited: public wording: internal review, process, PR and private-path references removed or reworded; public wording: internal process and layout references reworded; then changed here: Demos SDK version and packaging |
| `http-mcp/docs/OPS-HEALTH.md` | `caaa202e61b79f8a17ec212bf0da04c4b40075bc` | edited: public wording: internal review, process, PR and private-path references removed or reworded; a private commit id removed; then changed here: references to switched modules |
| `http-mcp/docs/OVERNIGHT-CORE.md` | `1f542d6e34863f63380b3fb7cbc82abb77271fda` | edited: public wording: internal review, process, PR and private-path references removed or reworded; then changed here: the send results no longer name `broadcast_rejected` |
| `http-mcp/docs/OVERNIGHT-FUNCTIONAL-TESTS.md` | `7d116a6efc859d82fb212eb47b7687c5c9de25b9` | edited: test-run result logs removed; public wording |
| `http-mcp/docs/OVERNIGHT-PACKAGING.md` | `90880e0c0b7c717d15520beba429a1531ec9b6e8` | edited: directory name in a column header corrected; exclusion wording follows the renamed label; then changed here: the container section describes the root `Dockerfile` instead of the deploy bundle, which is not carried |
| `http-mcp/docs/OVERNIGHT-UI.md` | `f93b4a1ea1dec840feae013dbda1f6127ba37ebe` | edited: public wording: internal review, process, PR and private-path references removed or reworded |
| `http-mcp/docs/PUBLIC-SR2-PROJECTION.md` | `9e7f3605c08afa4e70ac1c498e8f8d5c3432a7bb` | edited: public wording: internal review, process, PR and private-path references removed or reworded; then changed here: SDK startup with purchases off |
| `http-mcp/docs/PURCHASE-READBACK-CACHE.md` | `77db1bf32cf47ae94d3cf7a12998bf0acf205270` | edited: public wording: internal review, process, PR and private-path references removed or reworded |
| `http-mcp/docs/PURCHASE-RECEIPT.md` | `197bad70e821af1198f63b192a1e3bac6c858499` | edited: public wording: internal review, process, PR and private-path references removed or reworded; then changed here: document unverified evidence and the preserved receipt hash |
| `http-mcp/docs/PURCHASED-REPORT-VIEW.md` | `028e2d0ba4072ef365daa4d5a526f9bf6fd2c936` | edited: public wording: internal review, process, PR and private-path references removed or reworded; then changed here: the four seller fields that reach the model raw are named as a known gap; then changed again: those four fields are described as labelled seller text and the known-gap note is removed; no behaviour change; then changed here: the size bounds and the previews of large reports are described; then changed here: the page gets a delivered report whole, or a note that it is too long |
| `http-mcp/docs/SELLER-POLICY-AND-DELIVERY-EVIDENCE.md` | `c2d72575e79f76d500cc356919c2d69cca894b2c` | verbatim |
| `http-mcp/docs/SELLER-SESSION-DELEGATION.md` | `dbe6c4610e6db90b4dd4fdaf103fce16e8171d6d` | edited: reference to a document that is not carried removed; decision dates removed; then changed here: binding of portal approvals and CREATE checks; then changed here: sessions whose seller holds the key, and the approval withdrawal |
| `http-mcp/docs/SELLER-SR2-AGREEMENT-INTEGRATION.md` | `ab696735a3d1778c962cbf96dd54d0806469527a` | edited: public wording: internal review, process, PR and private-path references removed or reworded; then changed here: SDK startup with purchases off |
| `http-mcp/docs/SELLER-UNCERTAIN-PAYMENT-RECOVERY.md` | `b921e31e9beb2e7ff4147aeaeccb1f63fb4f87f6` | edited: public wording: internal review, process, PR and private-path references removed or reworded; then changed here: the outside-this-result list ends with a disclaimer sentence, as the public-gate wording rule requires |
| `http-mcp/docs/SERVICE-PUBLIC-TEXT-REPORT.md` | `386b1e8778be522ecc55786e6ef377fe6c6c6233` | edited: public wording: internal review, process, PR and private-path references removed or reworded |
| `http-mcp/docs/SERVICE-REQUEST-BINDING.md` | `75024bc4c5d4c53fa4ad859e7e8eee148d7c90c7` | edited: links into a local spec checkout replaced by citations and one link to the public DACS-Standard repository; public wording |
| `http-mcp/docs/SHOWCASE-LEDGER.md` | `389bcb6ea79648030446c3343206786ecd06cdb4` | verbatim |
| `http-mcp/docs/SHOWCASE-QUICKSTART.md` | `4dc9b9f7a299d8bc312375d61065a679c38d8e1a` | edited: public wording: internal review, process, PR and private-path references removed or reworded; then changed here: TP-1 holds, labels and refusal guidance |
| `http-mcp/docs/SHOWCASE-SAFETY.md` | `136b9bcc7bbd7f8d80592364a523a7a8404a83f3` | edited: link to a document that is not carried removed; then changed here: a link to a module that is not carried is marked source-checkout-only; then changed here: supported Node releases |
| `http-mcp/docs/SR2-BINDING-OMISSION-CONSUMER.md` | `94f8c8607740e0a52a948358e96a2cfca1c8898b` | verbatim |
| `http-mcp/docs/SR2-PAIRED-ABSENT-PROVENANCE.md` | `0590240d97237215551c6b264945919ac5501f78` | verbatim |
| `http-mcp/docs/START-INTENT.md` | `5ef9f7d196991f8fae6abb35f6b935e8e9f3f3ab` | changed here after a verbatim import: seller key and listing checks |
| `http-mcp/docs/STORAGE-PROGRAM-BINDING-OMISSION-READBACK.md` | `e7d9c358e0f892e3b47eaeb857b9eeb355f3a125` | edited: public wording: internal review, process, PR and private-path references removed or reworded; further public wording |
| `http-mcp/docs/SWITCHES.md` | `221d1a99d3db0138bb20d17cad1435d7adc08f28` | edited: "this PR" wording replaced by a description; further public wording; then changed here. In this version, the purchase reader, access checks and link lifetime are documented.; then changed here: describe buyer sessions, relinking and seller checks behind the hold; then changed here: state the purchase-action check order and that passive relay node reads answer 403 while the purchase path is held; then changed here: payment prerequisites and the purchase hold; then changed here: it says that this version needs a new, empty data directory; then changed here: describe the wallet release, the decline route and an unproven payment; then changed here: the seller session policy and the approval withdrawal route; then changed here: point to the upgrade steps |
| `http-mcp/docs/TESTER-DASHBOARD.md` | `dd57b593417f899f0bc41278f0f9fc76a072d869` | edited: public wording: internal review, process, PR and private-path references removed or reworded; then changed here: Demos SDK version and packaging |
| `http-mcp/docs/TESTER-QUICKSTART.md` | `fecdd3dd74a5b7c69e10452a4f8f1d05923ccffd` | edited: public wording: internal review, process, PR and private-path references removed or reworded; status given in the exact public sentence; directory name in a command corrected; then changed here: supported Node releases |
| `http-mcp/docs/TESTING.md` | `2646ac1de6ff44b0227cc138335a29c63420e5cd` | edited: a "state of this repository" note; install directory corrected; then changed here: the mention of the provenance file says "source checkout"; then changed here: SDK pin for keyless purchases |
| `http-mcp/docs/WALLET-EXTENSION-PROBE.md` | `fe3e9432d64faa61b3c64f617163e8c65f50350b` | edited: public wording: internal process and layout references removed or reworded; further public wording |
| `http-mcp/docs/WALLET-WRITE-BATCH.md` | `0853b7ee0a6a46510f99bedcae97ddf03fc7c65a` | edited: public wording: internal review, process, PR and private-path references removed or reworded |
| `http-mcp/docs/agreement-create-delivery.md` | `fbbc76a3a48aa1f32d6fad6c0e44a309491b87fb` | added: Agreement CREATE delivery, claim, recovery pass, journal and retirement; then changed here: note that the constant purchase hold answers `purchase_path_held` before `recovery_held` and signed relay grant refusals; then changed here: say what to settle, keep and copy before starting a fresh data directory |
| `http-mcp/docs/commit-on-signature.md` | `723174576d87f2895fccbc37b9a722896737f3c8` | edited: issue-number reference replaced by a description (its test changes in step) |
| `http-mcp/docs/delivery-deadline-watch.md` | `18c9f8a42e457fa61b47f0ce203e1b4bbc60f79c` | edited: public wording: internal review, process, PR and private-path references removed or reworded |
| `http-mcp/docs/devnet-agreement-transport.md` | `fed5b6822197427e15873cd064ef13b08b9d544b` | edited: public wording: internal review, process, PR and private-path references removed or reworded; then changed here: SDK startup with purchases off |
| `http-mcp/docs/native-payment-evidence-consumer.md` | `948a580f8f49f628e49305e4f8f568286dfff22d` | edited: public wording: internal review, process, PR and private-path references removed or reworded; then changed here: SDK startup with purchases off |
| `http-mcp/docs/portal-auto-advance.md` | `ccf48e2d4e8955c3d6745b09f9560d85c517be1a` | edited: public wording: internal review, process, PR and private-path references removed or reworded |
| `http-mcp/docs/purchase-recovery.md` | `2aaa5f5908b76b3b8e1a72865a2af8a83700346e` | added: purchase readback and holds after restart; then changed here: note that the constant purchase hold answers `purchase_path_held` before `recovery_held`; then changed here: name both exceptions to the hold after a restart; then changed here: add the approval withdrawal to the exceptions |
| `http-mcp/mcp.json` | `565630e183d3559e9c0f7da0a81c054cc064ada0` | verbatim |
| `http-mcp/package-lock.json` | `18dabd4136a8e7ab4e491e7cf2fcd2c997427901` | edited: root package license set to MIT, matching package.json; then changed here: the lock resolves the Demos SDK 4.0.35 and the pinned DACS client packages; then changed here: TypeScript is a development dependency; then changed here: avsc comes from the registry; then changed here: the core and client archives and the source commit of the SDK with the 18 DEM total limit; then changed here: the SDK archives include the delegated purchase approval reader and wallet release before signing; then changed here: the archives and the source commit of SDK 0.1.0-alpha.2 |
| `http-mcp/package.json` | `533cda68c697030a3e84e7407fc89cb1bbda099b` | edited: license set to MIT; repository points to this repository and directory; then changed here: the Demos SDK 4.0.35 and the DACS client packages are pinned exactly; then changed here: TypeScript is a development dependency; then changed here: an avsc override; then changed here: pins SDK 0.1.0-alpha.2 |
| `http-mcp/plugin.json` | `9820cd34c0027251b6d4499c84c1ca29cb9f60cd` | edited: license set to MIT; repository points to this repository |
| `http-mcp/public/portal-intent/gate.mjs` | `f222b877ff79a2478be01e507190a555cc0c0c29` | changed here after a verbatim import: count and scope the authentication of the confirmed hash before broadcast; then changed here: it checks a TP-1 CREATE's fee limit against the approved Start and passes it on to the wallet; then changed here: check the room for the payment before the Agreement CREATE and tell the buyer's own Reject apart |
| `http-mcp/public/portal-intent/intent.mjs` | `07f1bbc048e7e438598235f2a48d42ff97689d20` | edited: comments and test names: internal review and process references removed; no behaviour change; then changed here: disclose the extra TP-1 broadcast claim in the approval prompt; then changed here: it reads a CREATE's fee limit and refuses one above the approved Start's fee bound; then changed here: state the limit of the whole purchase, that Reject ends it, and check the room for the payment |
| `http-mcp/public/portal-intent/signature-journal.mjs` | `94824f52830dc08ae6c45a1bf9ce3c97e1b30693` | verbatim |
| `http-mcp/public/portal-intent/start-flow.mjs` | `3d2058bf5ee74f37ad6bb4ab3052a0abf69aa5b9` | changed here after a verbatim import: the buyer's own Reject ends the purchase |
| `http-mcp/public/portal-intent/start.mjs` | `00d3f80cc232e9f3855801036e45fa0e82e47461` | verbatim |
| `http-mcp/public/portal/approved-payment.mjs` | `fca09c91d4b80a79f6dad5f1df07a9acc257df0b` | added: the browser's record of the purchase the buyer approved and the comparison of each payment with it, written for this repository |
| `http-mcp/public/portal/embedded-wallet-bridge.mjs` | `bdbf57a8c0c47963ddc926ff3c75af28d2ef1cd3` | changed here after a verbatim import: testnet pin and native payment relay access |
| `http-mcp/public/portal/embedded-wallet/approval.mjs` | `538dc868faee4454f79fd82e7454fd4d1516ff86` | changed here after a verbatim import: the person's own Reject has an answer of its own |
| `http-mcp/public/portal/embedded-wallet/demos-runtime.mjs` | `27b83f8418d2cde736afbe5647ad22883d87117d` | changed here after a verbatim import: rebuilt by `http-mcp/wallet-build/build.mjs` from SDK 4.0.35 |
| `http-mcp/public/portal/embedded-wallet/dom.mjs` | `8b30f91cbb86fccb7c0d33593167858ea52d9ca1` | verbatim |
| `http-mcp/public/portal/embedded-wallet/effect-transport.mjs` | `0082fe0631b542f19f740b5bf1c8f9fd5ef8a1b5` | added: sends the embedded wallet's payments and Agreement writes through one bounded transport; then changed here: keep the relay's code for a send it had already taken, as an unknown outcome |
| `http-mcp/public/portal/embedded-wallet/embedded-wallet.css` | `477f2657448917ae6eb2635dbbbd7ac082da9a62` | verbatim |
| `http-mcp/public/portal/embedded-wallet/index.html` | `fa3e6b7d8e81c18872bb6f7d756afb74b44afb6b` | verbatim |
| `http-mcp/public/portal/embedded-wallet/main.mjs` | `81a817131e730bf02509924d89cb69f0d5b41a90` | edited: public wording: internal process and layout references reworded |
| `http-mcp/public/portal/embedded-wallet/outcome-classes.mjs` | `504e253f51e543483c21b33f980fd27e98291669` | added: names each outcome of a wallet write for the page; then changed here: a fee limit refusal is a clear wallet refusal with its own message and both amounts |
| `http-mcp/public/portal/embedded-wallet/runtime-manifest.json` | `49e0e94a17d5db0bc0c7568983e46be70f1c1b5a` | changed here after a verbatim import: rebuilt by `http-mcp/wallet-build/build.mjs` from SDK 4.0.35 |
| `http-mcp/public/portal/embedded-wallet/sdk-provider.mjs` | `7ef30e83e128b886a6da00055eeaaab404f4bb55` | edited: held-gate id renamed; comments: internal references removed; held-write message reworded to the approved status sentence; further public wording; then changed here: `sign` refuses a transaction hash or a `demos-tx:v1:` string, decided on the text the SDK signs, and the wallet's RPC-auth signing is a module-private function |; the wallet signs a transaction in the network signature domain once the fork is active (through `tx-signature.mjs`), and the RPC-auth digest is signed with the protocol option `raw`; the refusal also reads the text the SDK signs; then changed here: follows SDK 4.0.35: the block reference in a signed transaction is checked, a missing fork answer refuses before signing, reserved message prefixes are refused, and the listed login, link and seller messages are signed as exact bytes; effects on a pinned testnet are signed once and recorded; then changed here: the portal's `agreement-create-claim` and `approve-purchase` challenges are signed as exact bytes when the portal's host starts with `dacs-`; then changed here: the unit of the signed amounts is bound to the signed block height. Both stage records keep `approved.debit` as in the SDK; then changed here: a failure after a broadcast started answers `outcome_unknown` with the hash and nonce, also after a reload; then changed here: every answer after a broadcast except acceptance is `outcome_unknown`; then changed here: send TP-1 payments and Agreement CREATE through the bounded transport and report uncertain outcomes; then changed here: a TP-1 CREATE needs a readable fee limit, and its gas and fees are compared with it before the approval and before signing; then changed here: hold TP-1 payments and Agreement CREATE to the chain shown at approval, and save that signing starts before the key is used |
| `http-mcp/public/portal/embedded-wallet/stores.mjs` | `5ac4343b09dd01d1e4608e21878208d832c81b81` | verbatim |
| `http-mcp/public/portal/embedded-wallet/tx-signature.mjs` | `6652cb5c3cb3379a6a8443ece83326fd38c2c15e` | added: the one rule that picks a transaction's signature preimage from the node's network answer; a served browser module the wallet and the Node-side verifier share. The current version requires the denomination activation flag before choosing a signature form |
| `http-mcp/public/portal/embedded-wallet/ui.mjs` | `70e50219f7dfa35872c54c11b91de00b10b9ad3a` | edited: held-write message reworded to the approved status sentence; then changed here: testnet message signing and persistence; then changed here: the page's provider passes the request options on to the session |
| `http-mcp/public/portal/embedded-wallet/vault.mjs` | `a719e24f38605351df2c29d451e3ea90185f2d59` | verbatim |
| `http-mcp/public/portal/index.html` | `12e87e4d5c4400f57ceb02756abce1af1679373a` | verbatim |
| `http-mcp/public/portal/payment-notes.mjs` | `10a4f7b7fe772eebe830a0db096d21c6aef8b69b` | added: the browser's note of a payment that may have been sent, written for this repository; then changed here: browser payment note check before handoff |
| `http-mcp/public/portal/portal.css` | `a6385360ad0131096bf0ac4e5846e4bacfee8052` | verbatim |
| `http-mcp/public/portal/portal.js` | `6b40df3ce1bcba087650b1db607300d51d8ac917` | edited: held-write message reworded to the approved status sentence; further public wording; then changed here. In this version, the purchase page shows when the link expires and reminds buyers to save the report. Each payment is compared with the purchase the buyer approved before the wallet is asked.; then changed here: the Agreement page offers to end the purchase, and an unproven payment is told as unknown |
| `http-mcp/public/portal/purchased-report.mjs` | `0ceeeaeddd7b1d787b9dfd7c641541589f36d424` | changed here after a verbatim import: a cut report is shown as a labelled preview; then changed here: a report over the size limit is named too long to show, not a hash mismatch |
| `http-mcp/public/portal/seller-identity.mjs` | `c21ce4ca4105ffa94b032c05be2d28bf9e284e09` | verbatim |
| `http-mcp/public/portal/seller-name.mjs` | `bcddb5789d7d1f8c5e572001d3e4edd2b9729eb4` | verbatim |
| `http-mcp/public/portal/seller-session-delegation.mjs` | `bec217181d6538b6e209f5f26dd3578ef79edc48` | changed here after a verbatim import: binding of portal approvals and CREATE checks |
| `http-mcp/public/portal/seller-session-limits.mjs` | `6ca54be7de1d2eeb0fa4a16c2a3a48be0cda2a99` | verbatim |
| `http-mcp/public/portal/showcase-progress.mjs` | `8ec8b3b146d97aa3cbf4e8d67ac01c3d08373cd3` | verbatim |
| `http-mcp/public/showcase/beyond-fixed-price.html` | `0f396493cf22619a1cba0c21feeba7265a429ac3` | verbatim |
| `http-mcp/public/showcase/index.html` | `da11e5801b49933499dae07af4e4096353f7e78a` | verbatim |
| `http-mcp/public/showcase/showcase.css` | `8f391d8b325775714c714beb6742a139c158b313` | verbatim |
| `http-mcp/public/showcase/walkthrough.html` | `2b2c1f637cd6163162207a63283ed94b1b417393` | verbatim |
| `http-mcp/public/wallet-extension-probe/adapter.mjs` | `819cfc7a75a06bd5ca21b24441d99f0a170b10b6` | edited: one comment shortened; no behaviour change |
| `http-mcp/public/wallet-extension-probe/checks.mjs` | `7f76dc07d1d818832968b01aec889fe120ce4375` | changed here after a verbatim import: accepts the block reference that SDK 4.0.35 adds to a transaction |
| `http-mcp/public/wallet-extension-probe/index.html` | `77cc4b33be152c8c513d238ee5154b55e86fc869` | verbatim |
| `http-mcp/public/wallet-extension-probe/main.mjs` | `ad1f6ac3905a9af9ab6a9f052aa690a4702845d7` | edited: public wording: internal process and layout references removed or reworded |
| `http-mcp/public/wallet-extension-probe/tx-signature.mjs` | `500a25a5d81031f22b5afd66c1d03a4891e8814a` | added: re-exports the wallet's signature-preimage rule so the probe page loads it from its own folder |
| `http-mcp/public/wallet-extension-probe/vectors.mjs` | `e9a607c506282c00f875145a9c82ef2484df4dd6` | edited: public wording: internal process and layout references removed or reworded |
| `http-mcp/scripts/buyer-chain-readback-identity.mjs` | `331c62500f0b72cf7a1e62e66f7f60b190b0eef0` | verbatim |
| `http-mcp/scripts/check-embedded-wallet-container.mjs` | `bb0098784d3560e8d757af654310640649dfab8f` | verbatim |
| `http-mcp/scripts/check-embedded-wallet-package.mjs` | `962a948b80380ebb60849e6dbbfeca0b4fa170c9` | edited: three names removed from the package-exclusion pattern; no other behaviour change; one exclusion label renamed; then changed here: the banner message names SDK 4.0.35 |
| `http-mcp/scripts/check-off-unchanged.mjs` | `7d6e9538a8d279bb89540012dca559c8b95e5cef` | verbatim |
| `http-mcp/scripts/check-offline-tester-package.mjs` | `e753f5cf492a37b919c872f78220ac2fbf0c07ce` | changed here after a verbatim import: Demos SDK version and packaging |
| `http-mcp/scripts/check-package.mjs` | `9606a9dfc5e048703f1678f45337e02322acf870` | changed here: both installs run offline from the SDK candidate and the locked closure; then changed here: Node versions and omission of optional dependencies |
| `http-mcp/scripts/check-tester-dashboard-package.mjs` | `d0cde61530b98cc314dec051f18c3e8476894ae0` | changed here after a verbatim import: Node versions and omission of optional dependencies |
| `http-mcp/scripts/config-equivalence-migration.mjs` | `8c7583a4b886abc80c4734c295b314d66d7204f4` | edited: comments and test names: internal review and process references removed; no behaviour change; the default baseline is the ref name `v1-baseline` instead of a commit id; fixture path renamed; then changed here: single test root and carry-over results |
| `http-mcp/scripts/devnet-demo-compose.mjs` | `1de7461cf7578ee046ca225df1db7b4b05915baa` | verbatim |
| `http-mcp/scripts/devnet-demo-purchase.mjs` | `1de7461cf7578ee046ca225df1db7b4b05915baa` | verbatim |
| `http-mcp/scripts/embedded-wallet-runtime.mjs` | `2d5c9d1c13d0d81d0638110d6843cbc48e071d40` | changed here after a verbatim import: names SDK 4.0.35 |
| `http-mcp/scripts/off-surface.mjs` | `88dccbcffd650274de5a7bd6f5fb0f3074d4bd85` | verbatim |
| `http-mcp/scripts/ops-health.mjs` | `f8316f76d36ae6217c67a213564331e722f1a690` | verbatim |
| `http-mcp/scripts/package-paths.mjs` | `758c6de54d32252c191be075de823f671c212ce6` | edited: three names removed from the package-exclusion pattern; no other behaviour change |
| `http-mcp/scripts/purchase-timeline.mjs` | `dd333af21595f789b53b3b846424e3189be3d3b3` | verbatim |
| `http-mcp/scripts/run-test-files.mjs` | `2503c006a77fa9b2e79ef0eb8fa767cb314bfabd` | changed here after a verbatim import: checks on deferred test results |
| `http-mcp/scripts/showcase-safety.mjs` | `d7fcfc5419bba3965ee7eb06239f4c44b34f569b` | verbatim |
| `http-mcp/scripts/test-file-reporter.mjs` | `8e8b512b75eb1ee26d7f2b25548dfd35060bcdfd` | changed here after a verbatim import: checks on deferred test results |
| `http-mcp/skills/dacs-testnet-commerce/SKILL.md` | `01ac69fbfe8ef78933d6bc4c9e2a5de25380bd34` | verbatim |
| `http-mcp/src/accounts.mjs` | `eb3d1ce3a675cd1ea275d3f2a7b58c7dd70fca95` | changed here after a verbatim import: edits up to this blob, the last that a wallet's link generation can be read |
| `http-mcp/src/app.mjs` | `322e638319e0e5ac41e2507ea5db09a6e0c3a545` | changed here after a verbatim import. In this version, the startup description includes the shared passive purchase reader.; then changed here: pass the node wallet namespace to buyer sessions Purchase lookup failures omit the purchase id from the access log.; then changed here: pass the delivery proof to the recovery gate and the end of a purchase to the portal |
| `http-mcp/src/auth/authorization-server.mjs` | `a6e51bff72b51981d79bd361c19fb5d25e8d1112` | changed here after a verbatim import: exact sign-in callback match |
| `http-mcp/src/auth/oidc-adapter.mjs` | `2e4baffaebf016fecca53daef03d2bd80786d5a0` | verbatim |
| `http-mcp/src/auth/scopes.mjs` | `8bf5d84ec5ad6dfb614459c2f32bfd811925c832` | verbatim |
| `http-mcp/src/auth/token-verifier.mjs` | `33b4d6cccb687406164e93cef293b29568c82722` | verbatim |
| `http-mcp/src/config.mjs` | `f1004215d149a6ebcf63de257c9100d567ee7175` | changed here after a verbatim import: testnet purchase settings |
| `http-mcp/src/identities.mjs` | `a07c713223f2518cca006d7737e9baff5156140b` | changed here after a verbatim import: public client and core entry points |
| `http-mcp/src/identity-signals/github-http.mjs` | `97584ef0bd8f167eb0de7a21370062f4c06d4eaa` | verbatim |
| `http-mcp/src/identity-signals/github.mjs` | `76f72bc59f19dfc17f5f293154484ff23d006ce7` | changed here after a verbatim import: the gist binding check uses the shared signature helper, so small-order and non-canonical public keys are refused |
| `http-mcp/src/legacy-publications.mjs` | `0b51b6dc3c695abb05b84053db9356a3f0657ed8` | verbatim |
| `http-mcp/src/mcp/purchase-model-view.mjs` | `cab480c4b8d564d6b090efe6f6ca4d78a71bd395` | edited: comments and test names: internal review and process references removed; no behaviour change; then changed here. In this version, the purchase view includes link expiry. |
| `http-mcp/src/mcp/seller-content.mjs` | `53550272ef36f3647cc548029a71db4b74d4355d` | edited: comments and test names: internal review and process references removed; then changed here: the four seller fields that reached the model raw (`protocol.commitment.note`, `protocol.claim.message`, the keys and note of `protocol.paymentEvidence`) are put inside the seller-data envelope; behaviour change; then changed here: the event list follows the events the pinned client emits; then changed here: seller text for the model is bounded in size, and a large verified report becomes a preview |
| `http-mcp/src/mcp/server.mjs` | `69e94589b969e76a0e350f9e5b2c2e354835af22` | edited: public wording: internal process and layout references reworded; then changed here. In this version, status and read-only verification include purchase link expiry and payment advice.; then changed here: report the restart hold and describe passive verification; then changed here: report a wallet release, the purchase that may hold a wallet and an unproven payment |
| `http-mcp/src/mcp/showcase-model.mjs` | `b83fba85bff48699e7535f552d7553f5662dbce6` | verbatim |
| `http-mcp/src/mcp/showcase-progress.mjs` | `bd3afa827dc0b3d6cde40d910d54d37d9a26011a` | verbatim |
| `http-mcp/src/mcp/showcase-start.mjs` | `d5c92f4d91507d685c2ff6cdff1353686b973943` | changed here after a verbatim import: TP-1 holds, labels and refusal guidance |
| `http-mcp/src/mcp/ui.mjs` | `09bb1873381c742b3a0d5bbec9e7ea17288807bf` | verbatim |
| `http-mcp/src/operations.mjs` | `e1c632a0067665ffb0fadf9aa3a0aede97150545` | changed here after a verbatim import. In this version, purchase creation persists the handoff deadline and job ID atomically. |
| `http-mcp/src/ops/health.mjs` | `479d058b96aaa49254d0b0dce2380d80ade491a7` | changed here after a verbatim import: checks a retained failed transfer's signature against the configured node's answer and lists one signed in the other form; then changed here: reads the store's schema version 3; then changed here: public client and core entry points. The current version preserves the node’s denomination data when checking the other signature form |
| `http-mcp/src/ops/purchase-timeline.mjs` | `0762ca4d2bf7892f1e63a6725cdb695a9cb5e11c` | verbatim |
| `http-mcp/src/portal/agreement-create-evidence.mjs` | `03cb8d7f184854d0fe1dcc22b23e300908a14079` | added: Agreement CREATE journal and result routes, including buyer checks on journal reads |
| `http-mcp/src/portal/auto-advance-assets.mjs` | `73025431d5a105643a50f2f9bb06375db6cb31af` | edited: comments and test names: internal review and process references removed; no behaviour change; then changed here: isolation of record imports and payment context |
| `http-mcp/src/portal/intent-hooks.mjs` | `2db4713f3367602c49a4737c0f1b9e9de303eb0a` | changed here after a verbatim import: mark the start and end of the TP-1 claim for the approval check |
| `http-mcp/src/portal/purchase-auto-advance.mjs` | `30549b5bef0d6092fd7276abfd653b999c8b9c3f` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/src/portal/purchase-poll.mjs` | `b7802bdd40bd1b23b6f66ad98868fbde77fdeef8` | verbatim |
| `http-mcp/src/portal/purchase-receipt.mjs` | `b5ca613b54b63a151d678e533a65a5a54811aae7` | changed here: check stored anchor receipts with the SDK before exporting metadata |
| `http-mcp/src/portal/routes.mjs` | `8c293cb335774e7a7390e77efd7bd30f7bb91279` | edited: comments and test names: internal review and process references removed; no behaviour change; then changed here. In this version, the portal reports the purchase link deadline.; then changed here: clarify the purchase hold response The page checks the purchase link again after identity and poll waits; then changed here: with the report view on, the delivered report is sent whole; then changed here: the purchase view shows the CREATE delivery's fee limit; then changed here: add the decline route, end a purchase page that ran out and pass on the payment limit and status; then changed here: a buyer can withdraw a purchase approval |
| `http-mcp/src/portal/saved-state-view.mjs` | `ec7c30907a64e6dfae97f209c8e69a6e2fc5baa5` | added: the bounded projection of saved purchase state for portal answers; a delivered report is kept whole up to the report limit |
| `http-mcp/src/portal/signed-stage-proof.mjs` | `9392ff033d283ee75071f05613ced1d678908b71` | added: checks retained CREATE signatures using complete answers for both signature forms |
| `http-mcp/src/portal/start-intent.mjs` | `91fb1551a12b6cfd692814279ec371c1ada82a59` | changed here after a verbatim import: edits up to this blob, the last that a Start uses the id reserved for its purchase; then changed here: a Start ends a purchase that ran out |
| `http-mcp/src/portal/wallet-extension-probe.mjs` | `fb8eba958202544a63b35f16ef7c4f99fa503dc3` | verbatim |
| `http-mcp/src/portal/wallet-rpc.mjs` | `68853a8c0a7785405a4ed5dcbce2168adacf82ad` | edited: held-gate id renamed; comments: internal references removed; held-write message reworded to the approved status sentence. In this version, the relay retains raw request bytes and admits signed calls on the registered transport behind the hold.; then changed here: the relay allows `getLastBlockNumber`, which SDK 4.0.35 reads before it signs; then changed here: a second confirmation or broadcast for one grant is answered with its own code |
| `http-mcp/src/sdk/purchase-refusals.mjs` | `cc57779b7dd9352cc651c4d8fb040b152030bd4f` | added: fixed texts of refused, ended and unproven purchases |
| `http-mcp/src/sdk/session-wallet-parts.mjs` | `8e978512d7136b7dc100b40c4458f954b23ce33d` | added: gives each buyer session its wallet journal and keyless source |
| `http-mcp/src/sdk/switch-on.mjs` | `3a43d8a756663db3ed09a5870f55982f5add1020` | added: SDK purchase readers and actions, including link checks after wallet lane reads; then changed here: free the wallet of an ended purchase whose Agreement never reached it; then changed here: each buyer session has its own seller session policy and approval reader, and a withdrawn purchase is refused |
| `http-mcp/src/sdk/unsent-agreement.mjs` | `7423d6ec48b0c2e86de426734fd373c7456a3080` | added: free a wallet whose Agreement never reached it and end an unfetched purchase |
| `http-mcp/src/seller-identities.mjs` | `35040dac138ad5953c1711ab8927f0a1c16bcf70` | verbatim |
| `http-mcp/src/store/database.mjs` | `0345a99871afcf1a6ed9b4cab54e90173a32c80c` | changed here after a verbatim import: edits up to this blob, the last that a signed relay grant keeps a canonical confirmation hash and the refusal of another schema says to keep the file; then changed here: schema version 4 saves a fee limit with each CREATE delivery; then changed here: say why delivery rows stay; then changed here: two triggers refuse an approval or a payment handoff of a withdrawn purchase |
| `http-mcp/src/switch-files.mjs` | `d0a10e442dfd6ca7e29354ce3b393244463353bb` | changed here after a verbatim import: single test root and carry-over results |
| `http-mcp/src/switches/DACS_ALLOW_LOOPBACK_REDIRECTS.switch` | `a58d7fcbac098f2375e5f7a2eee30e78acfa9339` | verbatim |
| `http-mcp/src/switches/DACS_BUYER_CHAIN_READBACK.switch` | `1aa8f6dff1549cbd8853fdab49c91619603b080a` | verbatim |
| `http-mcp/src/switches/DACS_DELIVERY_DEADLINE_WATCH.switch` | `2668e2c4a7bfb3197d9fe9e7f3075f3993f32204` | verbatim |
| `http-mcp/src/switches/DACS_PORTAL_AUTO_ADVANCE.switch` | `bdecb4a4f4ff69e6c4e4974a8678e48517971027` | verbatim |
| `http-mcp/src/switches/DACS_READBACK_CACHE.switch` | `1f23711477b8fed9a9c53dd1ebe44d652fd28788` | verbatim |
| `http-mcp/src/switches/DACS_SELLER_WRITE_BATCHES.switch` | `12961a9c4fb9817c6125e37cb9fee0e4bf64fb20` | verbatim |
| `http-mcp/src/switches/DACS_SHOWCASE_LEDGER.switch` | `996339803a20d4256efc0d4916345392598f5e17` | verbatim |
| `http-mcp/src/switches/DACS_SHOWCASE_PUBLICATION_VIEW.switch` | `7d49370f6156a7fe2e991f84bfb36428427d41a7` | verbatim |
| `http-mcp/src/switches/DACS_SHOWCASE_RECEIPT.switch` | `b7ca1c85b2739bb7dcdb849f0155b715403bf6a7` | verbatim |
| `http-mcp/src/switches/DACS_SHOWCASE_WALKTHROUGH.switch` | `713657ae2ea3812550328bdd869cd6e59e984a06` | verbatim |
| `http-mcp/src/switches/DACS_WALLET_EXTENSION_PROBE.switch` | `7939ba2f68ddd4d871c1a0285bbaf220b125f1a1` | verbatim |
| `http-mcp/src/util/http.mjs` | `556f73e301eabed180215b057142e8ed197c4dfb` | changed here after a verbatim import: timeout for a stalled response body |
| `http-mcp/src/util/ids.mjs` | `6cb275e260df92ea17a4dd7c2417206a7ed7cc2a` | verbatim |
| `http-mcp/src/util/immutable-readbacks.mjs` | `8497f6a237a1c72ad3330cdebf529275700be15b` | verbatim |
| `http-mcp/src/util/log.mjs` | `ce83fab194f07d185fcd93f30b05af59c357636d` | verbatim |
| `http-mcp/src/util/purchase-step-log.mjs` | `014e098bb1ecbc46afb18666de5cc3ab521db7c2` | verbatim |
| `http-mcp/src/util/rate-limit.mjs` | `d113add7109a56e78bc191994649826ab5820b5f` | verbatim |
| `http-mcp/src/util/text.mjs` | `1d922fed1da018ce9a4296d97bb50323e5eb67f6` | verbatim |
| `http-mcp/src/wallet/challenges.mjs` | `ee711eb28e1e8719cd409e43b365deef39b195bd` | changed here after a verbatim import: CREATE delivery and history checks |
| `http-mcp/src/wallet/demos-signature.mjs` | `5b3acd2cc78964139ddbc2afc0c178c8383d4477` | changed here after a verbatim import: refuses small-order and non-canonical public keys before verifying; a missing or null argument returns false; a message that is not a string returns false |
| `http-mcp/src/wallet/demos-transaction-signature.mjs` | `864fcf8266d32bad8b99be94ed733a42f3ef17ac` | added: verifies a transaction signature in the form the node's network answer selects; used by ops health |
| `http-mcp/src/wallet/write-batch.mjs` | `e810076db644040fda924b3e140506891b5e5bd6` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/README.md` | `1c563f44954939b8052877aad255ebfcbd9e00f9` | verbatim |
| `http-mcp/test/agreement-context-durable-vet.test.mjs` | `41b048e43808782c712a751f02e5fc664bf209f2` | edited: comments and test names: internal review and process references removed; no behaviour change; a commit id in a comment replaced by neutral wording |
| `http-mcp/test/agreement-context-integration.browser.test.mjs` | `b755f2ded2b0a851575686eeb15f5cc53568f6a2` | verbatim |
| `http-mcp/test/agreement-context-integration.test.mjs` | `be14cacf3f77d24f755197b936c407653444b1d4` | verbatim |
| `http-mcp/test/agreement-context-interactions.browser.test.mjs` | `be0482dd6eaf69531158e3fab7971f291a083bc6` | verbatim |
| `http-mcp/test/agreement-context-interactions.test.mjs` | `a30ace73a6994fce0955d88be332429becff2cc8` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/agreement-context-legacy-ops-health.test.mjs` | `c09c074f5935cf30036ba0280cdd0bb3930c04b2` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/agreement-context-replay-resend.test.mjs` | `f5aa856ae7a56f46b411e5d22affe87dbfd842ac` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/agreement-context-signature-race.test.mjs` | `5bcb3c987390f0eea52acce0868e5e6df6672006` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/agreement-context-single-vet.test.mjs` | `6c4d938a7d053e77232fdda3f89423c996118bb7` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/agreement-context-write-effect.test.mjs` | `992c39d39d7cc016d005014fe2d7674e4b5bd713` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/agreement-context-writeahead-cancellation.test.mjs` | `9d83eff1d4507f9ef77e9bb2d9c4343597b3c951` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/agreement-create-evidence.test.mjs` | `8f63f023474eb18e1e2e3075ce5a46e57e5dd562` | added: Agreement CREATE evidence tests, including an unlink during a journal read; then changed here: its CREATEs carry a fee limit, and the purchase view shows it |
| `http-mcp/test/agreement-create-readback.test.mjs` | `e6a74e5047867fd8f34328695df102b87078ecb3` | added: check stored Agreement signatures with and without a signed block height |
| `http-mcp/test/agreement-plan-route-single-vet.test.mjs` | `d4bcbcf23691dda70ea1fa68ac4b3fce9f536ff7` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/agreement-plan-single-flight.test.mjs` | `c50c9f25d5244f0491021ac7185ab18a4f3446c8` | verbatim |
| `http-mcp/test/agreement-plan-speed-composition.test.mjs` | `06c9173712fe71394ae4c9827389d1e785c4387c` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/approved-payment.test.mjs` | `515cdb662509c94be87adc9dccf5b936600d588a` | added: tests of the saved approval and the payment comparison |
| `http-mcp/test/browser/closure-acceptance-identity-recovery.browser.test.mjs` | `d7c0bb5ddf8d3fbdc866bc22ca6eb7079a20b41d` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/browser/closure-dashboard-recovery.browser.test.mjs` | `15370f31bfacd3b58b197b71c9b3161812d0817b` | changed here after a verbatim import: browser download directory and purchase hold |
| `http-mcp/test/browser/closure-identity-recovery.browser.test.mjs` | `0565266ed75bada5ff643ea89e5129333fb070ae` | changed here after a verbatim import: payment warnings and refusal checks |
| `http-mcp/test/browser/dacs-offline-browser-broker.browser.test.mjs` | `a8119846f294e54f3ae376f3c7c67834d3b39c4c` | verbatim |
| `http-mcp/test/browser/dacs-storage-anchor-wallet.browser.test.mjs` | `fce110d3f6e66d93d2e95f51e93d1224727dabd9` | verbatim |
| `http-mcp/test/browser/embedded-wallet-flow.browser.test.mjs` | `ac188ba2de1079c279e187a224e7bffd34c91549` | edited: public wording: internal process and layout references reworded; then changed here: browser download directory and purchase hold |
| `http-mcp/test/browser/embedded-wallet-portal.browser.test.mjs` | `8c1a92d5bee89b23919f0fa0a71b1a12cf8a488b` | changed here after a verbatim import: limited approval response fields |
| `http-mcp/test/browser/embedded-wallet.browser.test.mjs` | `3287c3d6c72c30fb9cad812916f7ae4bc75a3133` | verbatim |
| `http-mcp/test/browser/offline-tester.browser.test.mjs` | `2308f8015d40dcb5f046cb16751fe3116b6c88b6` | verbatim |
| `http-mcp/test/browser/overnight-acceptance-widget-click.browser.test.mjs` | `c6d23a25e13331035daa3dd2ec13069a04910cc3` | verbatim |
| `http-mcp/test/browser/overnight-acceptance.browser.test.mjs` | `c6717fb83c9ff2d0a121bf0234f7cceacb179006` | edited: comments and test names: internal review and process references removed; no behaviour change; then changed here: browser download directory and purchase hold |
| `http-mcp/test/browser/overnight-core-identity.browser.test.mjs` | `880163db4a39034c4b1c146f2df12e6128bd5e78` | edited: comments and test names: internal review and process references removed; no behaviour change; then changed here: browser download directory and purchase hold |
| `http-mcp/test/browser/overnight-ui-recovery.browser.test.mjs` | `06c1155d9bf058677ef6b5d0d1ff9a4dee112fbd` | edited: comments and test names: internal review and process references removed; no behaviour change; then changed here: browser download directory and purchase hold |
| `http-mcp/test/browser/overnight-ui-start-over.browser.test.mjs` | `740cc7c5a680e7e9b246296898b3e0add8061382` | changed here after a verbatim import: browser download directory and purchase hold |
| `http-mcp/test/browser/overnight-ui.browser.test.mjs` | `334f0f18b0c2590dd80d51e8af7efe20f1fa701c` | changed here after a verbatim import: browser download directory and purchase hold |
| `http-mcp/test/browser/portal-tp1-gates.browser.test.mjs` | `530c01310fb854cdbe673931cd8cab93a73b6618` | added: browser tests of the network and wallet checks before payment |
| `http-mcp/test/browser/portal-tp1-handoff.browser.test.mjs` | `2212ad6dfda97578e62146b24bb566d3ae3b49f0` | added: browser tests of approval, payment comparisons and relay access |
| `http-mcp/test/browser/portal.browser.test.mjs` | `53a70dbc75b59cfa17d17f4d3cff8bfcabcfdd10` | edited: comments and test names: internal review and process references removed; no behaviour change; further public wording; public wording: internal process and layout references reworded; then changed here: browser download directory and purchase hold |
| `http-mcp/test/browser/tester-dashboard.browser.test.mjs` | `aaa938b2e4068a3cd8441162c3f380c95d7bc4c5` | changed here after a verbatim import: browser download directory and purchase hold |
| `http-mcp/test/browser/wallet-approved-chain.browser.test.mjs` | `933f4032f12857bbd0511223d91a87bf01c41a11` | added: browser tests that the embedded wallet signs and sends only on the approved chain |
| `http-mcp/test/browser/wallet-effect-send.browser.test.mjs` | `b0a5190aef019976f7696b3a7a8aaf6f5d5b24fb` | added: browser tests of the embedded wallet's send transport |
| `http-mcp/test/browser/wallet-inner-signer.browser.test.mjs` | `7547b86a31828231579ef9ddee3d7cd917d2538f` | added: checks the signing text and refusal of retained signatures without a readable denomination flag |
| `http-mcp/test/browser/wallet-message-dispatch.browser.test.mjs` | `33ffe5352ec1e4a7712a0bbac50bf7575eb135a7` | added: browser tests of the embedded wallet's message sending |
| `http-mcp/test/browser/wallet-outcome-classes.browser.test.mjs` | `4717c4d08f6f86a966df0a6cff8d931d32295d25` | added: browser tests of the embedded wallet's outcome names; then changed here: a send the relay had already taken |
| `http-mcp/test/browser/wallet-signs-once.browser.test.mjs` | `c2ef6f03b7cdd4d06b1efc13897dbea9c50cd7d4` | added: browser tests that the embedded wallet signs one operation once |
| `http-mcp/test/buyer-chain-readback-commit-on-signature.test.mjs` | `43e02d6dfbc485effd7039dac21aaf99b13e7818` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/buyer-chain-readback-final-hold.test.mjs` | `8d22ce863ae8dec8a191335180b13d7dffd0b937` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/buyer-chain-readback-in-flight.test.mjs` | `6e0a3dc336002d136c6c88819d9ce27e29db67c3` | verbatim |
| `http-mcp/test/buyer-chain-readback-off-identity.test.mjs` | `69890caef64fa90e5c4edee69d617247f4363fe3` | verbatim |
| `http-mcp/test/buyer-chain-readback-proof.test.mjs` | `32cf677d0226729edbf7ffc2612d950e163c3f0c` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/buyer-chain-readback-source-native.test.mjs` | `4d690c0a6fe187d669f393bb29f1cdb6a676a8d6` | verbatim |
| `http-mcp/test/buyer-chain-readback-unit.test.mjs` | `0c4ddc268b5c6039de83eb23889a1f009dcc63da` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/buyer-chain-readback.test.mjs` | `0677222a5a49106ddee164a1e17f88a5fb9a9672` | verbatim |
| `http-mcp/test/check-off-unchanged.test.mjs` | `a6a49d092cc50502ac507e4858485d9fffbfbf3d` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/ci-environment.test.mjs` | `a6ea6902627e14382187fd5ae9f7c8faf98dbba8` | changed here after a verbatim import: approved purchase checks on relay requests |
| `http-mcp/test/claude-cli-recovery-coverage-operator-buyer.test.mjs` | `18d20e504062acdbe48f93d926f952bc140a5706` | verbatim |
| `http-mcp/test/claude-delivery-recovery-coverage.test.mjs` | `109b56e382f4c266bf0c4515c040f76cba6a3d6e` | edited: comments: references to internal records not carried removed |
| `http-mcp/test/claude-native-delivery-closure.test.mjs` | `bb2e9e2249c6cddac993868294e149939811afa4` | edited: comments: references to internal records not carried removed |
| `http-mcp/test/claude-native-delivery-coverage.test.mjs` | `663ae47336b218cbce1a19bfa2fe6186bba11a4e` | edited: comments: references to internal records not carried removed |
| `http-mcp/test/claude-native-payment-coverage.test.mjs` | `5e16292b07c1b577336460c984395fd1dc5d8351` | verbatim |
| `http-mcp/test/closed-access-bootstrap-lane-proofs.test.mjs` | `e7dc778630e7a24369c2eac77aab32b20dd8b0cb` | verbatim |
| `http-mcp/test/closed-access-boundaries.test.mjs` | `6b195a0b96924aba3c8990b955b0eb758dceb5f0` | verbatim |
| `http-mcp/test/closed-access-driver-resend.test.mjs` | `d8166e315897d9b09b813432e81b45ae4be1ce4e` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/closed-access-guard-unit.test.mjs` | `529d33024d5204e4a54eb580167041d46ebf627f` | verbatim |
| `http-mcp/test/closed-access-paid-recovery.test.mjs` | `cb2272f32d6850564b40a5320d6da9ce2ff4e3bc` | verbatim |
| `http-mcp/test/closed-access-readback.test.mjs` | `e381b9323a0f5c1be848ed866a915cbc5a5998fa` | verbatim |
| `http-mcp/test/closed-access-receipt-verify.test.mjs` | `0daa9821c03691fcb69f1757b02ddb7600e17088` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/closed-access-relay-unit.test.mjs` | `71693385ceafb393d3c073aa0a36eebce94edfb5` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/closed-access-retained-resend.test.mjs` | `174df8110c6cfefc77c29ddfe786a3ee5b440c9c` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/closed-access-rpc-auth.test.mjs` | `515e118d16bef9d4396c400035ec9641d1e98b48` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/closed-access-seller-relay.test.mjs` | `0f51ce28cbf2d66c8f045e66142a46d6a953be72` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/closure-acceptance-dashboard-purchases.test.mjs` | `231e48edd0f806dd8e00c8f0a151a8f16e10953e` | verbatim |
| `http-mcp/test/closure-acceptance-identity.test.mjs` | `98d1199e16d082231375385ba111ade5ded2d22d` | edited: public wording: internal process and layout references reworded |
| `http-mcp/test/closure-dashboard-recovery.test.mjs` | `30afb58c563673b9535de139cc01fca2cbbe684b` | verbatim |
| `http-mcp/test/closure-dashboard-witness.test.mjs` | `dabcaa7c5a1a47a910252bf1fad2470df5fe0f49` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/closure-identity-recovery.test.mjs` | `d6a63139981da26fcac23139708bac87c76f8f29` | verbatim |
| `http-mcp/test/closure-identity-sdk.test.mjs` | `5e16842bea78609df95199f48857caf95cad6dee` | changed here after a verbatim import: a refused broadcast is expected as `outcome_unknown`; then changed here: expects SDK 4.0.35 |
| `http-mcp/test/closure-identity-witness.test.mjs` | `cda627ffbcd931b325378ae231a567c781e0edd1` | verbatim |
| `http-mcp/test/commit-on-signature-devnet.test.mjs` | `975528bf18349e5f799def0e537fc2495f89b866` | verbatim |
| `http-mcp/test/commit-on-signature-native.test.mjs` | `c4406cd01d6c92a78abde8b2cb0cdf3adfeb9e51` | verbatim |
| `http-mcp/test/commit-on-signature-operator.test.mjs` | `55e328555bae2c27ccf93c0542f144911b77f3af` | verbatim |
| `http-mcp/test/commit-on-signature-payment.test.mjs` | `7a2023a3832956987c6e278483b7df97595f80a4` | verbatim |
| `http-mcp/test/commit-on-signature-seller-drain.test.mjs` | `c95fe68a2da96fe1c03069525df1af02ab3bb45b` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/commit-on-signature.test.mjs` | `fe583adc88a4d0a262a75d13894d45a56c1cd0d0` | verbatim |
| `http-mcp/test/commitment-finality-payment.test.mjs` | `eaf5911ee2655432e30499e788542c745cb5950c` | verbatim |
| `http-mcp/test/completion-readiness.test.mjs` | `07c417f88737633e0990982c353dab574e20cdd4` | edited: comments and test names: internal review and process references removed; no behaviour change; then changed here: the 14 small-order keys are expected to be refused by the shared helper; tests added that an ordinary signature passes and a wrong message fails; each per-key evaluator test first finds a message on which a plain Ed25519 verify accepts the constant signature |
| `http-mcp/test/config-equivalence.test.mjs` | `8e073519b3958a4857c9e02fff7ce58bc8d5e02b` | edited: comments and test names: internal review and process references removed; no behaviour change; fixture path renamed; a commit id replaced by neutral wording |
| `http-mcp/test/current-delivery-readback.test.mjs` | `eddce99f0f8c73346942a6abc49549827c749e57` | verbatim |
| `http-mcp/test/current-package-smoke.test.mjs` | `4609e912337294128a23b327fbb5ad00d0c58124` | edited: a default path to an unpublished file removed (an environment variable or a skip instead); comments reworded; then changed here: package inventory test description |
| `http-mcp/test/dacs-current-broker-interactions.test.mjs` | `f175af958e919e9967d74244ede7c00631e678b7` | edited: comments: references to internal records not carried removed |
| `http-mcp/test/dacs-demos-sr2-wallet.test.mjs` | `8f890c81674a954ed191c04b0f2acb671aaf6534` | verbatim |
| `http-mcp/test/dacs-demos-sr2.test.mjs` | `6632ce0f4641d66840b112d169317846aed66e2e` | edited: testnet RPC example replaced by a reserved .invalid host |
| `http-mcp/test/dacs-loopback-fixture.test.mjs` | `d47c5a17f6967ad61f38198ca5a0adfc93b2c7fe` | verbatim |
| `http-mcp/test/dacs-offline-agreement-runtime.test.mjs` | `0a305eec72b615209d0d57ae0fda7b1b25643376` | verbatim |
| `http-mcp/test/dacs-offline-browser-broker-coverage.test.mjs` | `f5af04210c5711b44df5142b8da5dabf8a784af7` | verbatim |
| `http-mcp/test/dacs-offline-browser-broker.test.mjs` | `d155af03d8b3ccc59d4ec5597879d48ea9c62d38` | verbatim |
| `http-mcp/test/dacs-plugin-purchase.test.mjs` | `61c706eace0a63a8095bf3ebddadb34d4056416a` | edited here: the test that read `paymentEvidence` fields raw from the model copy now decodes the seller-data envelope and asserts the same values; then changed here: identification of seller data in purchase fields |
| `http-mcp/test/dacs-storage-anchor-wallet.test.mjs` | `d61835e70ebb431d9785f608a0309ca28a96a6b8` | changed here after a verbatim import: expects the UTF-8 content hash of SDK 4.0.35; tests added for a missing fork answer, for altered signed content and for the signed block height against the activation height |
| `http-mcp/test/delivery-deadline-watch.test.mjs` | `1218c3923cad3db36b2a93cc73421828d1d48caa` | verbatim |
| `http-mcp/test/demos-signature-encoding.test.mjs` | `823bb2d481f5610c38727169e32e70d32e916855` | changed here after a verbatim import: a test that a missing or null argument to the signature check returns false; tests that a message that is not a string returns false |
| `http-mcp/test/denied-agreement-recovery.browser.test.mjs` | `4e802d0430ff0cd1ef9738c38024460537c76dcd` | verbatim |
| `http-mcp/test/denied-agreement-recovery.test.mjs` | `2af3357dc0509b9872f977385a2c754993d112a4` | edited: comments: references to internal records not carried removed |
| `http-mcp/test/devnet-agreement-transport.browser.test.mjs` | `4004fe7e0cafb02ce9fc44ba219ce67aa74417fd` | verbatim |
| `http-mcp/test/devnet-agreement-transport.test.mjs` | `d19fb5e178922c2a2ae77f3db4a34b69e7b9bd43` | verbatim |
| `http-mcp/test/devnet-buyer-access-prefixed.test.mjs` | `1579e1fbc067220cad207d57557d39d505f48105` | verbatim |
| `http-mcp/test/devnet-demo-anchor-recovery.test.mjs` | `a99e514f1d168ea1b315a9496bb1ce5f68ec918c` | verbatim |
| `http-mcp/test/devnet-live-composition-app.test.mjs` | `fa21c5fb1c20a5a4a7e5a8776f6579b5cde8c5ca` | verbatim |
| `http-mcp/test/devnet-live-composition-artifacts.test.mjs` | `ef4c78fcbf8b1de074ef6303d8c948b52b570ff9` | verbatim |
| `http-mcp/test/devnet-live-composition-builder.test.mjs` | `ebd2e70614ac7548502173b3cac7a725b8b2f7a4` | verbatim |
| `http-mcp/test/devnet-native-inclusion-wait.test.mjs` | `995330a8abcec5e760a251eb4aac5b408f3f070c` | verbatim |
| `http-mcp/test/devnet-native-sweep-regressions.test.mjs` | `84872f6f249d1e093e59d58eeb6dc861a83fbdfd` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/devnet-native-transport.browser.test.mjs` | `2dae8bda731c7008cb33e8a24384541baf11a8c3` | verbatim |
| `http-mcp/test/devnet-native-transport.test.mjs` | `6fbc6752ea280a561acc7243301867426227fe88` | verbatim |
| `http-mcp/test/devnet-operator-approval-deadline.test.mjs` | `633290ff57ca8c8c82a470d9440b3bf3a7435355` | verbatim |
| `http-mcp/test/devnet-operator-buyer-shutdown.test.mjs` | `c58de83ec7b75cd6a1713c8ab34d6d40b08ee6a5` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/devnet-operator-cli-seller-observer-status-prefixed.test.mjs` | `22743f48f1458d9dd01ae511db759b752b3a8f62` | verbatim |
| `http-mcp/test/devnet-operator-cli-seller-observer-unit-prefixed.test.mjs` | `8391e2c76e29135bf7d2a41cc1d4b9684b9e74aa` | verbatim |
| `http-mcp/test/devnet-operator-construction-cleanup.test.mjs` | `0fa804bd74e7c82630d236bab3e936bdaf26ebac` | verbatim |
| `http-mcp/test/devnet-operator-external-origin.test.mjs` | `4702695fc0df7960952bd44178244c42e4f077a6` | verbatim |
| `http-mcp/test/devnet-operator-payment-recovery-prefixed.test.mjs` | `52cbc1ff80b34b418df9cae335436bd130ddb2b4` | verbatim |
| `http-mcp/test/devnet-operator-plan-shutdown-owned.test.mjs` | `0701bfa1c340b965b9ff386b6df363d8b7105ac4` | verbatim |
| `http-mcp/test/devnet-operator-plan-shutdown.test.mjs` | `c6c7236f3b737b2e72b4537f2302ecf2e5e4b3b0` | verbatim |
| `http-mcp/test/devnet-operator-prefixed-startup.test.mjs` | `2e719c32422b8bafad9db62b6ec86cf88ff59f66` | verbatim |
| `http-mcp/test/devnet-operator-purchase-prefixed.test.mjs` | `9fb0a8b7811e80bb2fc95dfe03bb870d500900ac` | edited: fixture key literal passed through idem() so it is not credential-shaped |
| `http-mcp/test/devnet-operator-recovery-prefixed.test.mjs` | `75b2c5c2b6b88f1d9b2872188d0a3bd7d5e318ad` | verbatim |
| `http-mcp/test/devnet-operator-seller-disposition-prefixed.test.mjs` | `00bdc12f901bee41a51af459be1dd3ad8a60bc5f` | edited: fixture key literal passed through idem() so it is not credential-shaped |
| `http-mcp/test/devnet-operator-seller-tls.test.mjs` | `8049e08555212420812ae7862334b8356d50dfa9` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/devnet-operator-sequential-prefixed.test.mjs` | `4e270efcd1c119deee58172caf83ad40903b2083` | verbatim |
| `http-mcp/test/devnet-purchase.browser.test.mjs` | `db9b13b78b8933f04637d8cffcb62ab54a8460a0` | edited: expected testnet RPC replaced by a reserved .invalid host |
| `http-mcp/test/devnet-purchase.test.mjs` | `a2aa667196ad86fa1554a0396a7e9ab056050049` | edited: expected testnet RPC replaced by a reserved .invalid host; header comment: reference to an internal record not carried removed |
| `http-mcp/test/devnet-storage-write-recovery.test.mjs` | `f122a6ac3311e3b0fed22a228a932c04960abecf` | verbatim |
| `http-mcp/test/durability.test.mjs` | `f95c375b6abd41453cb1bb9d9d5f27700b287df1` | changed here after a verbatim import: explicit Agreement mode when starting a purchase |
| `http-mcp/test/durable-wallet-journal.test.mjs` | `8b3228f152227f6f8042c595422805c21e41282e` | verbatim |
| `http-mcp/test/embedded-wallet-bundle.test.mjs` | `d728f4f6f28037585657f53cd981122da6ad5956` | edited: public wording: internal process and layout references reworded; then changed here: host WebAssembly calls are settled once before the controls measure; then changed here: expects SDK 4.0.34 |
| `http-mcp/test/embedded-wallet-contract.test.mjs` | `ff6476644517a25fe668fadcc7ae6b810363cd6b` | changed here: exercise the bundled wallet with a native send payload |
| `http-mcp/test/embedded-wallet-flow.test.mjs` | `cdd8f085a37939b2759c6eff241c44c7290ae393` | edited: public wording: internal process and layout references reworded |
| `http-mcp/test/embedded-wallet-package.test.mjs` | `552af84a42adc77ffe303839411821a67ea69739` | edited: address replaced by a documentation address; one exclusion label renamed; then changed here: expects SDK 4.0.35 |
| `http-mcp/test/embedded-wallet-runtime.test.mjs` | `36430295eb3358a77e8624fd2d7ed6f13fdd9484` | changed here after a verbatim import: expects SDK 4.0.35 and its fifteen chunks |
| `http-mcp/test/embedded-wallet-sdk-version.test.mjs` | `9c35cc22848c3996365d8c37fd8545046694e9ff` | added: the lock, build entry, manifest, package checks and bundle all name the one SDK version; then changed here: expects SDK 4.0.35; a test checks the version the wallet flow loads |
| `http-mcp/test/embedded-wallet-sdk.test.mjs` | `77b81081384409cc3b436ee95fbd222a6a0e87ee` | edited: public wording: internal process and layout references reworded; then changed here: expects SDK 4.0.34 |
| `http-mcp/test/embedded-wallet-sign-preimage.test.mjs` | `d47c7bf9966bacbc0d655afcba6219577d72a0b1` | added: message signing refuses a transaction hash or a `demos-tx:v1:` string; the wallet's own RPC-auth signing still works; then changed here: tests added for the reserved message prefixes and for the messages signed as exact bytes; then changed here: tests added for the `agreement-create-claim` and `approve-purchase` challenges, for the refused offline session challenge and for a host that does not start with `dacs-`; then changed here: names SDK 4.0.35 |
| `http-mcp/test/embedded-wallet-transaction.test.mjs` | `c33dae9b08783121a5d620a447f9ea756417ddc8` | changed here after a verbatim import: a refused broadcast is expected as `outcome_unknown`; then changed here: expects SDK 4.0.35; then changed here: require the wallet dependencies for the four payment cases |
| `http-mcp/test/embedded-wallet-tx-signature-domain.test.mjs` | `daa55a9e835d70cae9d7bb2c18dd39297b9de65a` | added: the wallet checks a signed transaction in the form the node's network answer selects, against the real bundled SDK and simulated nodes; then changed here: expects SDK 4.0.35 and its refusal to sign without a fork answer |
| `http-mcp/test/env-contract-defaults.test.mjs` | `301f46ec513c898618738bfcf2e5f257f14d1e7d` | edited: comments and test names: internal review and process references removed; no behaviour change; then changed here: tracking deferred tests |
| `http-mcp/test/external-issuer.test.mjs` | `cae8d21ff3718b82dab42b8869d1a832c5b6789e` | verbatim |
| `http-mcp/test/fee-approval-recovery-offline.test.mjs` | `015f4a680b9902c5f1eaccc00285a7f4802af1fe` | verbatim |
| `http-mcp/test/fixtures/authorization-server.pre-dcr-logout.mjs` | `2821bf43b14367810b3b5b651fdac6e57a0778ef` | verbatim |
| `http-mcp/test/fixtures/buyer-chain-readback-off-identity.json` | `fbc123d498fad9232f5a54d55ec212fea5578a42` | edited: the recordedFrom text no longer names a commit id |
| `http-mcp/test/fixtures/chain-server.mjs` | `a6b033433fe5bc73101125b823e97755d5c2ff5d` | changed here after a verbatim import: tests against public SDK entry points |
| `http-mcp/test/fixtures/ci-runner/collide.mjs` | `05362593e7ebbac91718c570a7f79a46d073ce83` | verbatim |
| `http-mcp/test/fixtures/ci-runner/crash.mjs` | `f11fc9d9f5a3d63cfb89c61e5df634d6f81536df` | verbatim |
| `http-mcp/test/fixtures/ci-runner/disposition.mjs` | `51b6ee2168b70ce1c365498356b6d9a252cf08ac` | verbatim |
| `http-mcp/test/fixtures/ci-runner/empty-reason.mjs` | `43b248a07fa66e426b03af1def360ce131fb8003` | verbatim |
| `http-mcp/test/fixtures/ci-runner/exit-code.mjs` | `5462c94cec8382deb578552ffd81062fcb148837` | verbatim |
| `http-mcp/test/fixtures/ci-runner/fail.mjs` | `854dcca796c504936f4b22074bf9ffec2865519a` | verbatim |
| `http-mcp/test/fixtures/ci-runner/late.mjs` | `0f8603273fb2bfdf910558a08265b6483a819fdb` | verbatim |
| `http-mcp/test/fixtures/ci-runner/linger.mjs` | `79cf78bf94f0dc31aed12f97bb288904ab08b2c4` | verbatim |
| `http-mcp/test/fixtures/ci-runner/mixed.mjs` | `0c8220d8c749cc2a54c0b5a72cc6f04efdb48e09` | verbatim |
| `http-mcp/test/fixtures/ci-runner/nested.mjs` | `5cfffa5c249eaed22547e1f5826f885295db99cc` | verbatim |
| `http-mcp/test/fixtures/ci-runner/pass.mjs` | `a8895d927279724d690c1ebab8b7e66bc9df1331` | verbatim |
| `http-mcp/test/fixtures/ci-runner/root-hook.mjs` | `867b4a7fe66d94533fd1ff1925c71c8da6743ce8` | verbatim |
| `http-mcp/test/fixtures/ci-runner/suites.mjs` | `3fcb091784747d63fb19bfea268f12cd50d4263e` | verbatim |
| `http-mcp/test/fixtures/ci-runner/timeout.mjs` | `45f83662db1d9117c7263e87d71b4d9550c48b65` | verbatim |
| `http-mcp/test/fixtures/ci-runner/tmpdir.mjs` | `4faa420df587153dc65a3d6dee5ea1612971c4b3` | verbatim |
| `http-mcp/test/fixtures/create-signed-without-height.json` | `7ae1474f52f2f0cbefefe7c942f9df6c6f9e6dc8` | added: saved testnet Agreement CREATE from before wallets signed the block height |
| `http-mcp/test/fixtures/directory-server.mjs` | `fcab6b36b2b2dc8e0b17f75638149924984bfdc0` | verbatim |
| `http-mcp/test/fixtures/listings.mjs` | `298b4bedeb758eec80ab5fb5f5d8ee1b9b577187` | changed here after a verbatim import: allow a fixture with no public endpoint; then changed here: Agreement CREATE through the installed client |
| `http-mcp/test/fixtures/mcp-seller-content-baseline.json` | `ace21bdaa957a3576b2762f3d37d89901a6f2fca` | verbatim |
| `http-mcp/test/fixtures/mcp-seller-content.mjs` | `8e1f1b1d1c4fed8b7e2aef82210675a686c8f08c` | changed here after a verbatim import: test expectations for the switched modules; then changed here: the store double also answers a read of a purchase's history |
| `http-mcp/test/fixtures/node-test-child/big-output.mjs` | `0742fe1dcc85343ace79857b983b1d051dfc0b2a` | verbatim |
| `http-mcp/test/fixtures/node-test-child/big-stderr.mjs` | `5aa11cb55f59bbd4720c41c5b38f52af9e4ef10c` | verbatim |
| `http-mcp/test/fixtures/node-test-child/detached-holder.mjs` | `afda10c2840a148ccab62b53385161bac1813138` | verbatim |
| `http-mcp/test/fixtures/node-test-child/exit-midway.mjs` | `452e8d6a2ca750124d8cfacfcdb06083851e16bb` | verbatim |
| `http-mcp/test/fixtures/node-test-child/exitcode.mjs` | `7b14f51503942cbe1b0aee4b0c29b71d931cdac0` | verbatim |
| `http-mcp/test/fixtures/node-test-child/fail-exit-3.mjs` | `0da0cb7d67e84deac5375e0ef9bcf8f8b8cac0f4` | verbatim |
| `http-mcp/test/fixtures/node-test-child/fail.mjs` | `e46159a4392bf3302879a1ac37daf6105f4e92bc` | verbatim |
| `http-mcp/test/fixtures/node-test-child/guard-driver.mjs` | `01747aa35dd978f7c8a275f5ad1b29c0c8e21960` | verbatim |
| `http-mcp/test/fixtures/node-test-child/hang-deadline.mjs` | `c69e0eb64a5882b99eb9b8eb0a5d2997a816f255` | verbatim |
| `http-mcp/test/fixtures/node-test-child/hang.mjs` | `12e716565f977b520901a8c03b81cda596ec4a93` | verbatim |
| `http-mcp/test/fixtures/node-test-child/late-error.mjs` | `a71956083189de58a3c0c3c2cb619b45ee096ddb` | verbatim |
| `http-mcp/test/fixtures/node-test-child/load-failure.mjs` | `3ecaea5c629854a35baa64f7478ea3861bab03d6` | verbatim |
| `http-mcp/test/fixtures/node-test-child/nested.mjs` | `9c764b28a5cd9826cf327e12ed44d4b2d4b05e38` | verbatim |
| `http-mcp/test/fixtures/node-test-child/no-tests-spoof.mjs` | `444faaae9c941d9bf341cd4679f363e8a839ea74` | verbatim |
| `http-mcp/test/fixtures/node-test-child/pass.mjs` | `af24d6b44bd03eb17274d9c946197166619b3270` | verbatim |
| `http-mcp/test/fixtures/node-test-child/pending.mjs` | `8c43b46b456d0d1612961064d6c0ff073081913b` | verbatim |
| `http-mcp/test/fixtures/node-test-child/root-after-fail.mjs` | `35c3cd9af1d85b6d90ac16ab3839463e669fb082` | verbatim |
| `http-mcp/test/fixtures/node-test-child/same-group.mjs` | `2042a418ac6356fc8e8f3a2fe36d8051bcdb267f` | verbatim |
| `http-mcp/test/fixtures/node-test-child/sigkill-after.mjs` | `ed6b04f45513fc52b7ed9c07bd54968c28398cb1` | verbatim |
| `http-mcp/test/fixtures/node-test-child/skip-fail.mjs` | `239b69c405f6eafa9d90702d7d0a2db4eb0e2b8d` | verbatim |
| `http-mcp/test/fixtures/node-test-child/skip-todo.mjs` | `810d7daa1f1d6bd4989a054ae8fd3f82902e23ba` | verbatim |
| `http-mcp/test/fixtures/node-test-child/stdout-spoof.mjs` | `05798acb0849ceafc894b23b4006eb8b65a1266f` | verbatim |
| `http-mcp/test/fixtures/node-test-child/suite-hook-fail.mjs` | `41ef60820fdf62be5dd1abb9b1e51675132c928c` | verbatim |
| `http-mcp/test/fixtures/node-test-child/tla.mjs` | `0c330d8c9c40de82d9c3fd331252dca9a87642ff` | verbatim |
| `http-mcp/test/fixtures/seller-durable-state.v1-baseline.mjs` | `04be06f552a0c5dd0b970ae72dd230e125bc7cb7` | edited: renamed, content unchanged (the earlier name carried a short commit id of the earlier repository, not repeated here) |
| `http-mcp/test/fixtures/store-worker.mjs` | `e90aa666bfa665a9843201234bea11fc1b1b611e` | verbatim |
| `http-mcp/test/fixtures/switch-slice-v1-baseline.json` | `3eb868b9e977351944690c0223339a592b8c561e` | edited: renamed (the earlier name carried a short commit id of the earlier repository, not repeated here); the generatedFrom text names `v1-baseline` instead of the id |
| `http-mcp/test/fixtures/test-issuer.mjs` | `c0b9c4e7af299b1d6264d21188adc9ec8dadb82b` | verbatim |
| `http-mcp/test/fixtures/wallet.mjs` | `4ee7eacda377c731fd70105eaa3bf862421e01c3` | verbatim |
| `http-mcp/test/flow-helper-clock.test.mjs` | `1a6ddc9fd2ca89fb3ced83fe987fe2afebfca1f2` | verbatim |
| `http-mcp/test/funding-help.test.mjs` | `2374347a8f295e11bd6b7213cf7f558f70e6ff82` | edited: faucet host replaced by a reserved .invalid host; credential-shaped URL built at test time; comments: internal references removed; the docs-guard assertion made generic |
| `http-mcp/test/github-signals-deadlines.test.mjs` | `4df52814e779fc6bdde7dc9f29b11056fc2708cf` | verbatim |
| `http-mcp/test/github-signals-display-only.test.mjs` | `79c6d49f0522b8ee4c414a0278d02b41da443ac9` | edited: comments and test names: internal review and process references removed; no behaviour change; then changed here: explicit Agreement mode when starting a purchase |
| `http-mcp/test/github-signals-integration.test.mjs` | `b7933eedbbd6eae454557171ff9dcd63204bb671` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/github-signals-showcase-combined.test.mjs` | `8b7eda2ef8536f47deda837be913385538c9924e` | edited: comments and test names: internal review and process references removed; no behaviour change; then changed here: explicit Agreement mode when starting a purchase |
| `http-mcp/test/github-signals.test.mjs` | `04e036d8de34318cbe86cbb65efe1c1362f11477` | edited: comments and test names: internal review and process references removed; no behaviour change; then changed here: a test added that a small-order seller key gets no binding |
| `http-mcp/test/harness-lifecycle.test.mjs` | `8575c2781259b0f9a677f5ea653f17a3127d4db3` | verbatim |
| `http-mcp/test/helpers/admitted-session.mjs` | `c228b16e96c1667daeeac4a389920386fc69a576` | added: exercise buyer sessions with local fixtures; then changed here: a Listing verifier for the fixture seller; then changed here: its CREATEs carry a fee limit |
| `http-mcp/test/helpers/agreement-context-integration.mjs` | `7d735e1afa8412981619011f1caf9c0b5d146ef1` | edited: default seller reference path replaced by a neutral absolute path |
| `http-mcp/test/helpers/agreement-context-interactions.mjs` | `394daf0a79c06daca32a652af4518a580b3eead1` | verbatim |
| `http-mcp/test/helpers/answer-writer-worker.mjs` | `0dfaa97df64033fb3e15553fae6649b3c626a90d` | verbatim |
| `http-mcp/test/helpers/approved-record.mjs` | `24405a919c3e6adba9ddf5598e80544e08e7363a` | added: matching approval messages, records and payments for page tests |
| `http-mcp/test/helpers/buyer-chain-readback-flow.mjs` | `f2895f71dc8e79dc7359522fe48af6a59e7921d6` | verbatim |
| `http-mcp/test/helpers/buyer-chain-readback-identity.mjs` | `318991bcfc372a7dde19bd2eadd128b7352b5432` | verbatim |
| `http-mcp/test/helpers/claude-commit-retry-coverage-world.mjs` | `ce0def61b6c72ba097c9fc9b2adeaa9223fb201e` | verbatim |
| `http-mcp/test/helpers/claude-native-delivery-coverage-reader.mjs` | `1c72fcb289c3e50dc7309e449ed192c0d0032490` | verbatim |
| `http-mcp/test/helpers/claude-native-payment-coverage-flow.mjs` | `5c9ff5ad7ee45c4df33f99b7c49590381cbe169a` | verbatim |
| `http-mcp/test/helpers/claude-native-readback-current-fixture.mjs` | `b1a107cce0657e1e3b69fac8ff627f0e13568372` | verbatim |
| `http-mcp/test/helpers/claude-node2-current-coverage-fixture.mjs` | `fbc9910d7d43851f90cdebbe75287bcb38a59b9a` | verbatim |
| `http-mcp/test/helpers/closure-acceptance-identity.mjs` | `3e2a0615dae5d6f641e933f92e595ae045c5af3f` | edited: public wording: internal process and layout references reworded; then changed here: a refused broadcast is expected as `outcome_unknown` |
| `http-mcp/test/helpers/current-broker-interactions-browser.mjs` | `3a5849ab3719e6081a0d7894caa919810b3df873` | verbatim |
| `http-mcp/test/helpers/current-broker-interactions-interop.mjs` | `25701e9664131f904fea68b0ffccb1321d61241c` | edited: default seller reference path replaced by a neutral absolute path; header comment: internal reference paths and manifest name removed |
| `http-mcp/test/helpers/current-broker-interactions.mjs` | `2926448f6d3377e2de395be177a6bd71aa9ba92e` | verbatim |
| `http-mcp/test/helpers/dacs-storage-anchor-wallet-fixture.mjs` | `3cf0a03c7e07b1b45648546f6749bfdefce362ff` | changed here after a verbatim import: the simulated node answers `getLastBlockNumber`, with the height and activation height a test sets |
| `http-mcp/test/helpers/decline-race-child.mjs` | `bf271b7d77686b4fa40e1d7cd02e96da85e1d542` | added: the second process of the race between No and the fetch |
| `http-mcp/test/helpers/devnet-agreement-transport-flow.mjs` | `a49879d76bdd034101f29e777aa2f18859967e2e` | verbatim |
| `http-mcp/test/helpers/devnet-agreement-transport-harness.mjs` | `914e4bc7544d69a2c3db3a539a3591a6409edc8a` | verbatim |
| `http-mcp/test/helpers/devnet-agreement-transport-repeat.mjs` | `ccae92ecda1e6b7b506f5d930e4acab475cc90f7` | verbatim |
| `http-mcp/test/helpers/devnet-agreement-transport-seller.mjs` | `c024181ec4c4e94c802062e05b81cd00442f8aac` | verbatim |
| `http-mcp/test/helpers/devnet-live-composition-app.mjs` | `db32979be2e270d608c0eb679a8fa8f1d82ccd4b` | verbatim |
| `http-mcp/test/helpers/devnet-live-composition-transport.mjs` | `f87e1f99ccb920e7bdd333d014544c0761116939` | verbatim |
| `http-mcp/test/helpers/devnet-native-transport-harness.mjs` | `e04c9355a4379a28833669eb67156482a8a70688` | verbatim |
| `http-mcp/test/helpers/devnet-operator-cli-issued-crash-child.mjs` | `3f5eb4c98b5de52ec517ef999bf7d223b786fd43` | verbatim |
| `http-mcp/test/helpers/devnet-operator-cli-issued-pty.exp` | `efd02a4e7ffd088629b0a52d4e8e16ec057d5027` | verbatim |
| `http-mcp/test/helpers/devnet-operator-cli-issued-recovery-node2.mjs` | `1474471395b096d277413fc6f2126113fb6b51e7` | verbatim |
| `http-mcp/test/helpers/devnet-operator-cli-node2.mjs` | `31d135012a19496630970d6fd69dcfd55f340ca4` | verbatim |
| `http-mcp/test/helpers/devnet-operator-cli-preload.mjs` | `bc6a78bd0656861b71eeaa1b845ed25949864c3f` | verbatim |
| `http-mcp/test/helpers/devnet-operator-cli-process-marker-preload.mjs` | `ef8b634268c32cc3b26e5655a2423787758fadfe` | verbatim |
| `http-mcp/test/helpers/devnet-operator-cli-seller-observer-preload.mjs` | `ce8ecbf0e26f882243c5abb50ca6ff1f3312a44c` | verbatim |
| `http-mcp/test/helpers/devnet-operator-cli-seller-observer-unit-child.mjs` | `b750d1c8f6e2cf9bcef089b5605de4e797ed8dc5` | verbatim |
| `http-mcp/test/helpers/devnet-operator-node2.mjs` | `d5638e3a3553bb0c029c1114570704d9b52636d8` | verbatim |
| `http-mcp/test/helpers/devnet-operator-payment-recovery-node2.mjs` | `16c59dd113dda075e25e7a11f94fd75349f9cb4f` | verbatim |
| `http-mcp/test/helpers/devnet-operator-purchase-node2.mjs` | `7d429a917eaa6f89f641a8e5f9d22c09277dfa93` | verbatim |
| `http-mcp/test/helpers/devnet-operator-recovery-node2.mjs` | `b65d14c59c17c4ced4cbd0e95b12a2891a2b3359` | verbatim |
| `http-mcp/test/helpers/devnet-operator-seller-disposition-node2.mjs` | `256e232b7e85e1b2cb45eab16a849111e1ee946e` | verbatim |
| `http-mcp/test/helpers/devnet-operator-seller-disposition-resume-child.mjs` | `c0be9339cb3282341cd671b5dd107aa327f015b5` | verbatim |
| `http-mcp/test/helpers/devnet-operator-seller-precondition.mjs` | `13c141964ad0b99c2978a11f76f140da3feb37da` | verbatim |
| `http-mcp/test/helpers/devnet-operator-sequential-node2.mjs` | `3cb86961d2aeef100160bbf222175ae6c0b552b4` | verbatim |
| `http-mcp/test/helpers/devnet-purchase-harness.mjs` | `38d878b20b2292eee08c5df2bdbbbdad1aaeab68` | verbatim |
| `http-mcp/test/helpers/devnet-stop-loader.mjs` | `462b0b4ec8145fa2312de0d903aa890ce0154a35` | verbatim |
| `http-mcp/test/helpers/devnet-stop-operator.mjs` | `be74f1ce97d67d59d26113df00dab37e5a9e6447` | verbatim |
| `http-mcp/test/helpers/durable-wallet-journal-broker.mjs` | `e4c756c43fd64a7d0d654e1ad2372fd0da4ab046` | verbatim |
| `http-mcp/test/helpers/durable-wallet-journal-browser.mjs` | `6aaf563599fcc9d34f30baf9afeb0dc6caa5b813` | verbatim |
| `http-mcp/test/helpers/durable-wallet-journal-child.mjs` | `e40dec6bf6740d4b0bb55e84e38d5428b7d26937` | verbatim |
| `http-mcp/test/helpers/durable-wallet-journal-sr2-fixture.mjs` | `c35e7affc754a58a39a4dfc983733fed171cbb21` | verbatim |
| `http-mcp/test/helpers/embedded-wallet-fixtures.mjs` | `bdc32d246028de91fc58e0e7b32c5b328d62a439` | edited: comment: internal process wording removed |
| `http-mcp/test/helpers/embedded-wallet-flow-fixtures.mjs` | `e443d6309e150ac714e110c064b00f391ef67c33` | edited: public wording: internal process and layout references reworded; then changed here: the loader checks the installed SDK against the version of the shipped bundle; the simulated node answers `getLastBlockNumber`; then changed here: a refused broadcast is expected as `outcome_unknown` |
| `http-mcp/test/helpers/embedded-wallet-transaction-chain.mjs` | `a66dce6f03d930dfdde21d0b84975a0a536daaf8` | changed here after a verbatim import: the simulated node answers `getLastBlockNumber` and gives the activation height |
| `http-mcp/test/helpers/env-contract-view.mjs` | `95131ee0b7837d1c85d6014dde96f6adee2f224e` | changed here after a verbatim import: single test root and carry-over results |
| `http-mcp/test/helpers/finalized-payment.mjs` | `ee482c1b5f09d69c1b63eb8257210e199916ba8d` | verbatim |
| `http-mcp/test/helpers/flows.mjs` | `2d4339090cf98d55c1231f23c22129e3a7db6e49` | verbatim |
| `http-mcp/test/helpers/harness.mjs` | `94ec6f91368f4c9f731e7c2bcb86a556249faae0` | changed here after a verbatim import: SDK switch configuration and TP-1 codes |
| `http-mcp/test/helpers/listener-guard.mjs` | `7915bac5268baf9bfafa259cbe710f1731caf917` | verbatim |
| `http-mcp/test/helpers/loopback-test-ca.mjs` | `bfe8faf4eea14100728ce274f186af84be20450d` | verbatim |
| `http-mcp/test/helpers/loopback-test-tls.mjs` | `669b8675efb0be64181ba3fa8137d3e9f0983ea9` | verbatim |
| `http-mcp/test/helpers/model-report.mjs` | `1910f146c7495a20491f79f418d78f4348405622` | changed here after a verbatim import: status refusal and showcase guidance |
| `http-mcp/test/helpers/mutate-dcr.mjs` | `6e457d7ffdd927067fd7b02be39c22d0694a723a` | verbatim |
| `http-mcp/test/helpers/native-agreement-payment-flow.mjs` | `413b4be520cc9629ada46929c9ee019e91518cbf` | verbatim |
| `http-mcp/test/helpers/native-agreement-payment-harness.mjs` | `a2ee2468f0dbae5c68043a50a73b404691b36ba5` | verbatim |
| `http-mcp/test/helpers/native-dem-delivery-provider.mjs` | `a900bb837a031e97a9fc34f80705bba17f52f3fb` | verbatim |
| `http-mcp/test/helpers/native-payment-evidence-flow.mjs` | `130099289985e6c5183736f18c8c589906cd50e2` | verbatim |
| `http-mcp/test/helpers/native-payment-evidence-harness.mjs` | `192ed2a44f6cd37f7b5a38ddeb6eb50a835a354c` | verbatim |
| `http-mcp/test/helpers/native-seller-timeout-flow.mjs` | `f21c3866ab90ab39d6b627914b968f329b1aa03e` | verbatim |
| `http-mcp/test/helpers/native-settlement-consumer-seller.mjs` | `68ce796bf67c3e6b703086e4b7da4efce6be6159` | verbatim |
| `http-mcp/test/helpers/node-test-child.mjs` | `350b2db07a8c1b57dfb3d4fe3531e7810c5385fd` | verbatim |
| `http-mcp/test/helpers/node2-reviewed-build.mjs` | `232ef50e896907a3e7bedb440e99b56510a99856` | verbatim |
| `http-mcp/test/helpers/oauth.mjs` | `a25931a5284890254d0e84479708e1dbd1377d1c` | verbatim |
| `http-mcp/test/helpers/offline-agreement-fixture.mjs` | `e9cd3822df6511d2b077366a694ef4157de9ff29` | verbatim |
| `http-mcp/test/helpers/overnight-acceptance-browser.mjs` | `26f197459811f2e91291bc60de99335976b6e7ba` | verbatim |
| `http-mcp/test/helpers/overnight-acceptance-dashboard.mjs` | `e8dff9fe7ac714adaf882c18f249418157ddbcd6` | verbatim |
| `http-mcp/test/helpers/overnight-acceptance-flows.mjs` | `0398518f4eba9bd1fb331bf7961a59378a25cecd` | verbatim |
| `http-mcp/test/helpers/overnight-core-fixtures.mjs` | `11aef1b2b1b0a14818adbd7ff54df31f2a8617ed` | changed here after a verbatim import: the simulated node answers `getLastBlockNumber` and gives the activation height |
| `http-mcp/test/helpers/overnight-ui-actors.mjs` | `fb490a14851bc378fa11ba2548e36d94480a9217` | verbatim |
| `http-mcp/test/helpers/overnight-ui-browser.mjs` | `ea22e972f014b51adac4b358692952e397ca4a73` | verbatim |
| `http-mcp/test/helpers/party-vet-fixture.mjs` | `7734d2e4d975a99a9bd05b9d5c9cb1202e060409` | verbatim |
| `http-mcp/test/helpers/portal-auto-dom.mjs` | `f7711a43162e316b145aa9de78850fab53462484` | verbatim |
| `http-mcp/test/helpers/portal-auto-harness.mjs` | `1d8b5fe35e95b724b401552f1e0429018e017a28` | changed here after a verbatim import: supplies the browser's shared storage and the payment notes module, and can run the default page entry and a chosen payment network; then changed here: supplies the browser's lock manager. The fixture supplies complete terms, the saved approval, the approval text and the matching payment. |
| `http-mcp/test/helpers/portal-tp1.mjs` | `b17bf0da8f3b935814cec3ff63049681460cb9b0` | added: browser fixtures for approval, handoff and changes to the wallet network |
| `http-mcp/test/helpers/public-sr2-projection-flow.mjs` | `808721834f1b1bc10178322f7f9c1ec2ef51cba8` | verbatim |
| `http-mcp/test/helpers/publication-base-surface.mjs` | `b6e9d85e3cc610fb14eaadeadc2152dfc9afb00f` | verbatim |
| `http-mcp/test/helpers/purchased-report-dom.mjs` | `4d3ed905bcb93e2c82e33a669c1008de7aa99c73` | verbatim |
| `http-mcp/test/helpers/retained-answer-fixture.mjs` | `ac95f05b892947a1e4f7f514eefdc800f9a70d3f` | verbatim |
| `http-mcp/test/helpers/seller-composition-world.mjs` | `2b2a9db77fef4620e9b61108cad7495592f1f41e` | added: exercise seller actions on local purchase records; then changed here: supply CREATE fees and expose the request key and approval link for replay checks; then changed here: use the session's own policy, the client's approval reader and the withdrawal guard |
| `http-mcp/test/helpers/seller-durable-state-lock-holder.mjs` | `f1343e1d62330b0b1647859b5648e71d2ab46756` | verbatim |
| `http-mcp/test/helpers/seller-sr2-agreement-harness.mjs` | `7beb23f213ee9f7d7386cba44c8911f91770d63d` | verbatim |
| `http-mcp/test/helpers/seller-state-lease-race.mjs` | `c194125b670458faed9375d2da7d197dce9b57d1` | verbatim |
| `http-mcp/test/helpers/seller-state-no-procfs.mjs` | `f1fcb6b70c6b28fdce13d2b89b1a58b785e17570` | verbatim |
| `http-mcp/test/helpers/settlement-crash-child.mjs` | `3bbbd00e046c2010c87202ac425075136b140c26` | verbatim |
| `http-mcp/test/helpers/settlement-crash-world.mjs` | `e5600f8cab64c2a2ac3369029a880817fba0076d` | verbatim |
| `http-mcp/test/helpers/showcase-ledger-mutants.mjs` | `bc2a01ba643ff537b13adba50bae9ba0cad55a0c` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/helpers/showcase-safety-child.mjs` | `46fe2703f179af3a3c5120b545f4980cb5cde88c` | verbatim |
| `http-mcp/test/helpers/showcase-safety-fixture.mjs` | `48f356b2bd9b5c95474c400717cebd86344d1203` | verbatim |
| `http-mcp/test/helpers/showcase-safety-mutants.mjs` | `8062a315dfe8b84cbd1fa2b0bf66c4c387f610c9` | verbatim |
| `http-mcp/test/helpers/showcase-safety-restart.mjs` | `003e00faeb3af4ccaabd9d277c20d547401b812d` | verbatim |
| `http-mcp/test/helpers/showcase-safety-status.mjs` | `4360c3b81a9e5ab355af952ce2e8d7641f564a74` | verbatim |
| `http-mcp/test/helpers/shutdown-clock.mjs` | `89ba803c1185baf801572b7bc86efbb0d3cb439f` | verbatim |
| `http-mcp/test/helpers/source-demo-delivery-context.mjs` | `af55ec94a37734d03db8c1d6d9c1330dc49d3065` | verbatim |
| `http-mcp/test/helpers/source-demo-flow.mjs` | `407e9d3ccb1db981727e9c22a2c0b9ca96443421` | verbatim |
| `http-mcp/test/helpers/source-demo-seller.mjs` | `fe1c4055b77e3a13b3cf24492a645f08fb2b190b` | verbatim |
| `http-mcp/test/helpers/start-intent.mjs` | `08995b44d101cebc97ddb40190d25b91e0d2eafe` | changed here after a verbatim import: binding of portal approvals and CREATE checks |
| `http-mcp/test/helpers/stranded-agreement.mjs` | `81cebdb13acec6a324b3794cdc1dc9208510ec8f` | added: purchases with a planned Agreement over the enabled app |
| `http-mcp/test/helpers/switch-registry-mutants.mjs` | `9b4406519a23d3f08d1c5e826ee8ae17a0038678` | edited: comments and test names: internal review and process references removed; no behaviour change; then changed here: single test root and carry-over results |
| `http-mcp/test/helpers/synthetic-finality-app.mjs` | `0dd73119b63792e797f8f4eab9641f9e54fdc382` | verbatim |
| `http-mcp/test/helpers/synthetic-finality-policy.mjs` | `e475cf904ae2c8a5e8048c697d5517bd6d0ff84a` | verbatim |
| `http-mcp/test/helpers/tester-dashboard-driver.mjs` | `1432f450f36df8ac65a8c76e859d8e45a02a034d` | verbatim |
| `http-mcp/test/helpers/transaction-domain-cases.mjs` | `d903d1deff1f224374c22acbda79fdb1d4b9b908` | added: the shared cases for the signature-form rule, run by the wallet, probe and health tests. The current version requires the denomination flag in both signing and read-only checks; then changed here: names SDK 4.0.35 |
| `http-mcp/test/helpers/wallet-extension-probe-dom.mjs` | `b328e84e3f59f884901ab985000436b351121e76` | verbatim |
| `http-mcp/test/helpers/wallet-extension-probe-mutants.mjs` | `ffcee7725c69f2d43702ef690bb8e73a6aa2b171` | edited: comments and test names: internal review and process references removed; no behaviour change; further public wording; test-name filters of two mutants updated |
| `http-mcp/test/helpers/wallet-extension-probe-sdk.mjs` | `db2e7ae52eebf6a726f526e71c40f6f07641ff89` | changed here after a verbatim import: the wallet double answers `getLastBlockNumber` |
| `http-mcp/test/helpers/wallet-write-batch-child.mjs` | `764309a83279905a9684713aab2102e70c992c1c` | verbatim |
| `http-mcp/test/helpers/wallet-write-batch-mutants.mjs` | `3dd271d9ef51d69c02c0d14cae1a250459eff6df` | verbatim |
| `http-mcp/test/identities.test.mjs` | `62b94c4242b1d2545ff11fabd91ebfce3daff19e` | edited: comments and test names: internal review and process references removed; no behaviour change; then changed here: TP-1 holds, labels and refusal guidance |
| `http-mcp/test/identity-actions.test.mjs` | `0b1edc65471375ca30eaf6dd2b47add79a42e743` | verbatim |
| `http-mcp/test/immutable-readbacks.test.mjs` | `f8dd18c87541eacb81c19031caa1e43d19c14723` | verbatim |
| `http-mcp/test/known-failures.json` | `6bbaf16ddb3eb917d8265035332806335e4b1b8c` | edited: the reason text says the entry does not apply in this repository; then changed here: carry-over entries for 67 more test files (53, then 14); then changed here: the entry for the probe routes test's switch-off case is removed, because the case passes with the re-pinned `portal.js` digest; then changed here: one entry follows the new name of its test; then changed here: entries whose cases pass with SDK 4.0.34 or the pinned client are removed. The current version refreshes only the quoted transaction signature module in the existing asset comparison |
| `http-mcp/test/legacy-publication-cancel.test.mjs` | `a8b549ac765fab7fba49b8bbc250b7a3a55581c7` | changed here after a verbatim import: explicit Agreement mode when starting a purchase |
| `http-mcp/test/listing-http-unavailable.test.mjs` | `f43c769cf92b4767fbeaa5b312a4fb48ad3ca739` | verbatim |
| `http-mcp/test/log-redaction.test.mjs` | `018668e4f002f953f73628b9fffc65ba2c57d63e` | added: check log fields and portal request redaction |
| `http-mcp/test/loopback-test-tls.test.mjs` | `aa3c5624eb24b6db6232aaf669c371ce0463629b` | verbatim |
| `http-mcp/test/mcp-error-envelope.test.mjs` | `080afcc8535abef5885d70e9dd3aec078ef1ba41` | changed here after a verbatim import: labels for disabled listing verification; then changed here: fixed texts of purchase refusals |
| `http-mcp/test/mcp-listing-envelope.test.mjs` | `dfb869b039f8f38cc19878961d4d7bf7a3c50b90` | verbatim |
| `http-mcp/test/mcp-repository-envelope.test.mjs` | `827ddc965c7d9fcf38c6e9f633acdd1fba415890` | verbatim |
| `http-mcp/test/mcp-resource-contract.test.mjs` | `6e158defa7603712be2179420f33cf4187e74d28` | verbatim |
| `http-mcp/test/mcp-seller-content-integration.test.mjs` | `a7ba94dd88479dd3faaed0b65f930e71c3bab17b` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/mcp-seller-content.test.mjs` | `8254361a2f0c67e503d1e78c350072f76237916e` | edited: comments and test names: internal review and process references removed; no behaviour change; a commit id in a comment replaced by neutral wording; then changed here: a comment about how the baseline was recorded reworded; then changed again: a test covering each of the four seller-text fields through the three purchase tools; then changed here: TP-1 holds, labels and refusal guidance |
| `http-mcp/test/mcp-seller-data-decoder.test.mjs` | `ad7b00d033a4db455b329a4efe947338d7184d22` | verbatim |
| `http-mcp/test/mcp-seller-diagnostics-errors.test.mjs` | `aea3f247abfaa56f8c80ca53ae78efb097d5e22d` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/mcp-seller-diagnostics-settlement.test.mjs` | `c392cf635a6c0f41698e0b5b3d6293e8ea66045c` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/mcp-seller-diagnostics.test.mjs` | `2ecb6d03294c168d84423e6f4ae917922d51388d` | edited: fixture key literals passed through idem() so they are not credential-shaped; comments: internal references removed; test name: PR reference removed; then changed here: the event-name test also accepts two historical seller session events |
| `http-mcp/test/mcp-transport.test.mjs` | `21dd2ebc7050cf51ba05c04bd59cc1ebe1f3f5b2` | changed here after a verbatim import: purchase hold coverage |
| `http-mcp/test/mutant-helper-verdicts.test.mjs` | `6feb67ebdc2e7ab8cd5c63f01157935e00d9cb33` | changed here after a verbatim import: the public-text and seller controls are removed because they read modules that are not carried; the wallet and showcase controls are unchanged |
| `http-mcp/test/mutate-dcr.test.mjs` | `2eab79588fb09ec2f73afbac582299abbb9fb610` | verbatim |
| `http-mcp/test/native-agreement-payment.browser.test.mjs` | `ebd6348c283d2a2adce343034bcbf84be077cf10` | verbatim |
| `http-mcp/test/native-agreement-payment.test.mjs` | `6ca9fda96702a116649d2772b8e3e4c227de4fdd` | verbatim |
| `http-mcp/test/native-agreement-readback-cache.test.mjs` | `9f91e05d2616a00806b409d0e5d45bf51d428417` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/native-payment-cancel-equivalent.test.mjs` | `7af83976c35f827c137a9e80c1cbb722adda6e05` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/native-payment-cancel-failed-lane.test.mjs` | `8873705a1cc4c121a961131e4fe3e560ad40a277` | verbatim |
| `http-mcp/test/native-payment-cancel-out-of-order.test.mjs` | `3c13d5f7ed51f4ba2bf1ec94bb624c9330dc70dd` | verbatim |
| `http-mcp/test/native-payment-cancel-refused.test.mjs` | `8db37e978f0810751910e61bc41f21dedbaee736` | verbatim |
| `http-mcp/test/native-payment-cancel-send.test.mjs` | `26e333ce0abc9f630bf25bad70165323be0c2530` | changed here after a verbatim import: wording for the purchase cancellation hold |
| `http-mcp/test/native-payment-evidence.test.mjs` | `8b621484673ce423199ee32ae9810dc030e6912f` | verbatim |
| `http-mcp/test/native-seller-timeout-reproduction.test.mjs` | `ddd996882c71e7f7a1ca57de178eec4f2bd00ef8` | verbatim |
| `http-mcp/test/native-settlement-consumer.test.mjs` | `7dc4758f418dadf71d5ec87eb32485d71c78b8a8` | verbatim |
| `http-mcp/test/node-test-child.test.mjs` | `056e6d958dc6c6896cf37cd60cd793cfa363830e` | verbatim |
| `http-mcp/test/node2-native-transfer-readback-prefixed.test.mjs` | `5d930f8db254f4173fa92ee8fd6e4149e1bfdc94` | verbatim |
| `http-mcp/test/oauth-auth-diagnostic.test.mjs` | `7b431bb8e8fea8253974cac9391a7ea3acbf1bc0` | verbatim |
| `http-mcp/test/oauth-cimd-timeout.test.mjs` | `10e2385ed4d6b1402c71c42c3cbd67ebeb82d0ae` | verbatim |
| `http-mcp/test/oauth-logout.test.mjs` | `622bb4b816d1fdbf16a0c13967f377548dd19718` | verbatim |
| `http-mcp/test/oauth-loopback.test.mjs` | `db62907d2903efca139fa213f42f0d75cbe0505c` | edited: address replaced by a documentation address; credential-shaped URL built at test time |
| `http-mcp/test/oauth-refresh.test.mjs` | `a815b40e5b0f6fe546fa5fd2b283888955f8da45` | verbatim |
| `http-mcp/test/oauth.test.mjs` | `b0a1b9e14a13148d29dcee6f4d33dcbd3b5e36ea` | edited: public wording: internal process and layout references reworded; then changed here: explicit Agreement mode when starting a purchase |
| `http-mcp/test/offline-tester-package.test.mjs` | `be7ac724cb1df9255b7b1738fc2d8b34bd3f52f1` | edited: comment: internal log references removed; example checkout path made neutral; then changed here: the expected secret-scan labels are built so the file holds no issue-style reference; then changed here: Demos SDK version and packaging |
| `http-mcp/test/offline-tester.test.mjs` | `4a6b2a9db2fba243f8bcd135d47b8574163fd051` | edited: public wording: internal process and layout references reworded |
| `http-mcp/test/operator-session-lifecycle.test.mjs` | `5127a0005d6bdd79cd664f62a66b95123e8a0c68` | verbatim |
| `http-mcp/test/ops-health-lost-attempt.test.mjs` | `095bdd17b880f52f7ed9bf5d8511a164ac97d964` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/ops-health-native-evidence-race.test.mjs` | `c0e70e28b6de051c31d9d069f39c8944057b26c1` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/ops-health-native-transfer-records.test.mjs` | `386d1606db68cf931ac562eeb8172b1b0181b9a1` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/ops-health-sdk.test.mjs` | `29c11f34f6266f224bad8679b36b17a1860141a5` | added: includes the denomination flag in network answers for retained transfer checks; then changed here: its CREATE delivery row has a fee limit |
| `http-mcp/test/ops-health-signature-authority.test.mjs` | `1c14127035abf002ba974dc56aac8edf4f4fce6f` | added: ops health checks a retained failed transfer's signature in the form the node selects, and lists unavailable or mismatched forms; then a test that health reads the store's schema version 3 and refuses 2; then changed here: tests against public SDK entry points. The current version supplies denomination data for the missing domain, malformed domain and chain ID cases; then changed here: the schema version is 4 |
| `http-mcp/test/ops-health.test.mjs` | `613bb154ab79c183c89936008504e372d174f6a7` | edited: comments and test names: internal review and process references removed; no behaviour change; then the valid schema version written back is the store's 3; then changed here: the schema version is 4 |
| `http-mcp/test/overnight-acceptance-core.test.mjs` | `5ac353e1ecb715e3183990ac0364262aa5cf01f9` | edited: public wording: internal process and layout references reworded; then changed here: testnet pin and authority route checks |
| `http-mcp/test/overnight-acceptance-ui.test.mjs` | `2099f64506281dbf705a3c8c0519c57f5fa719ae` | verbatim |
| `http-mcp/test/overnight-acceptance.test.mjs` | `10ccca946ca51d0c158b812baeb42392442c7b1b` | changed here after a verbatim import: explicit Agreement mode when starting a purchase |
| `http-mcp/test/overnight-core-seller.test.mjs` | `3d5b2b7e75c2a08a794e08ec869359cacc089ad7` | edited: held-gate id renamed; comments: internal references removed; expects the reworded held-write reason; then changed here: expects SDK 4.0.35 |
| `http-mcp/test/overnight-package.test.mjs` | `8bd0a3c4aff7936e145d8d55172a24c0d879f114` | changed here after a verbatim import: the Node-floor check no longer reads `deploy/Dockerfile`, which is not carried; then changed here: the clean-install case reads the client version from `package.json` and refuses any other version; then changed here: the other versions are derived from the pinned one; then changed here: expects SDK 0.1.0-alpha.2 |
| `http-mcp/test/overnight-ui.test.mjs` | `ee29f12c9ed915c4a6822ce67af93a507cbe9660` | edited: public wording: internal process and layout references reworded |
| `http-mcp/test/package-paths.test.mjs` | `7072517013e0e5643653f37c49625551f018fa9a` | edited: sample list shortened with the exclusion pattern |
| `http-mcp/test/portal-auto-advance-hooks.test.mjs` | `b2592697551a0be4ff60e7d71c32e4cff34ae34f` | edited: comments and test names: internal review and process references removed; no behaviour change; then changed here: test expectations for the switched modules |
| `http-mcp/test/portal-auto-advance.test.mjs` | `a3fd970d666ca6f960c270908d21af2d37c40563` | edited: comments and test names: internal review and process references removed; no behaviour change; then changed here: isolation of record imports and payment context. The tests use matching payments and approval text and cover changes to the requested payment. |
| `http-mcp/test/portal-auto-assets.test.mjs` | `be7b12ce7f3d76c44e5bf6bf5481c71963c8db95` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/portal-auto-create-reload.test.mjs` | `717d660fa15e289ac7344463557b3a3d6f9db867` | verbatim |
| `http-mcp/test/portal-delivery-evidence-label.test.mjs` | `0488bb34bfcfabc5b0a66e588901a6676745271f` | edited: comments and test names: internal review and process references removed; no behaviour change. The render test supplies the statuses that remove a saved approval. |
| `http-mcp/test/portal-embedded-wallet-profile.test.mjs` | `cfcaa3c957e0aab5312479d62b9639f3fb440371` | added: wallet profile tests with the page's approval store |
| `http-mcp/test/portal-seller-session-delegation.test.mjs` | `659d927183ade5d10288309b35a36bde8bd6308d` | changed here after a verbatim import: TP-1 debit and approval checks |
| `http-mcp/test/portal-source-binding.test.mjs` | `2f4c26c02659182573d30fe6b0b494b55a8052c7` | verbatim |
| `http-mcp/test/portal-states.test.mjs` | `063101821d3ef4c92c734c7288a57adddeb2c393` | changed here after a verbatim import: refusal texts, the payment limit and status, and ending a purchase on the page |
| `http-mcp/test/portal-unknown-payment.test.mjs` | `6c564b47ccc39048143ec562bff0279e60fd3edd` | added: tests of payment notes and uncertain outcomes across tabs and attempts |
| `http-mcp/test/portal-view-bounds.test.mjs` | `f85083237fa5b6a5beea56c6d137a30903389215` | added: tests of the bounds of portal answers, and of a delivered report from the view route to the page |
| `http-mcp/test/portal-wallet-sign.test.mjs` | `660cd223027bcc74100a0de6772836d7297edf73` | added: what the portal's `walletSign` returns for each wallet answer, run from the shipped `portal.js` |
| `http-mcp/test/protocol-revision-races.test.mjs` | `12f7071276863c0e962f6da65e9b070cce776bfb` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/public-sr2-projection.browser.test.mjs` | `35d69e1df452cb36e9c2594cc8a867dc8c229fd2` | verbatim |
| `http-mcp/test/public-sr2-projection.test.mjs` | `7a9d2bc74e19595d45f5ec8a9f108a8fdb7fbe8a` | verbatim |
| `http-mcp/test/purchase-abuse-limits.test.mjs` | `f9d0b429fe4322b896a5641dcab066bcbaa32a7e` | verbatim |
| `http-mcp/test/purchase-model-view.test.mjs` | `6d9e34f181d9fcf16bf22e4c9369c92431482411` | edited: comments and test names: internal review and process references removed; then changed here: the test that read `paymentEvidence` fields raw from the model copy now decodes the seller-data envelope and asserts the same values; then changed here: identification of seller data in purchase fields |
| `http-mcp/test/purchase-plugin-stores.test.mjs` | `874309b63b91cd9f15a878e4b4ebfeec1da9f2ee` | added: check purchase replay, concurrent requests and approval binding |
| `http-mcp/test/purchase-poll.test.mjs` | `821f5e69e883f39f05419d3cc26cf35ab3f81eb8` | verbatim |
| `http-mcp/test/purchase-readback-cache.test.mjs` | `3834900cf08748ad9c935a1e1c1904abc49d095d` | changed here after a verbatim import: test expectations for the switched modules |
| `http-mcp/test/purchase-receipt.test.mjs` | `e1cfe4977b26a51002382ec092b0afe17005dee1` | edited: address replaced by a documentation address |
| `http-mcp/test/purchase-reviewed-body.test.mjs` | `1c33ec5827b1e30c06872d861e7942e4ed439427` | verbatim |
| `http-mcp/test/purchase-step-log.test.mjs` | `f14929daa5c829820d159db44b8db75cafcc94c5` | verbatim |
| `http-mcp/test/purchase.test.mjs` | `69cc870939a3bd7bbc7c1f311825492f29171422` | edited: comments and test names: internal review and process references removed; no behaviour change; then changed here: two assertion messages and a comment reworded to describe only the network guard; the checks are unchanged; then changed here: a refused broadcast is expected as `outcome_unknown` |
| `http-mcp/test/purchased-report.test.mjs` | `1e84b71942bbce5b3a0791ba73bfe1c0129ef43e` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/relink-gate.test.mjs` | `7cf6c666690c504f7c7e0f23833e4a6d7f949bb2` | added: check seller actions and retained readback across a new wallet link; then changed here: the session policy refuses the uncommitted purchase |
| `http-mcp/test/run-test-files.test.mjs` | `2e22fd81b823094275b46f025a5eab97d60d7750` | changed here: check the expected list size after removing two passing tests; then changed here: expects the current length of the shipped expected-failure list |
| `http-mcp/test/seller-composition-slots.test.mjs` | `3bd37b159365a3d76274dd3e8fe2e539f034011b` | added: check seller verification and recovery for each buyer session; then changed here: correct a comment about the session policy |
| `http-mcp/test/seller-http-failure-cause.test.mjs` | `0fc5307e17bed8255862ac379fa1e7355982480e` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/seller-identities-integration.test.mjs` | `32f9623cf450814a63ef5365303a563026783904` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/seller-identities.test.mjs` | `6ccde00559a57d98f0dfd5f5bfebf8cb9650a655` | edited: comments and test names: internal review and process references removed; no behaviour change; then changed here: the sliced page render is given an empty set of payment notes. The render test supplies the statuses that remove a saved approval. |
| `http-mcp/test/seller-native-delivery-lock-fence.test.mjs` | `3c074074e5ab114c84db297b4e47062373d21c04` | verbatim |
| `http-mcp/test/seller-payment-recovery-repair-prefixed.test.mjs` | `82530e0672b577dfe3fbd082aa27e8a526a16a41` | verbatim |
| `http-mcp/test/seller-policy-delivery-evidence.test.mjs` | `80af6437abec94e51a02bbcf0bde9c1b9f258d14` | edited: fixture key literals passed through idem() so they are not credential-shaped; comments: internal references removed |
| `http-mcp/test/seller-session-concurrent-recheck.test.mjs` | `3c58e0661bc3b3e6934b0f281be1b30710c5ad28` | verbatim |
| `http-mcp/test/seller-session-delayed-evidence.test.mjs` | `02a114b46424570692661c7967962787cac9c9c5` | verbatim |
| `http-mcp/test/seller-session-final-readback.test.mjs` | `e95b02a728095e1941562f4bcba93e0b2c02ba77` | verbatim |
| `http-mcp/test/seller-session-final-recheck.test.mjs` | `23b22e5b3bccb3cc1f5565e9586b9639a0b4defe` | verbatim |
| `http-mcp/test/seller-session-final-time.test.mjs` | `b35e4baa3bc2ed5542fa4edb386e7b1d594e5942` | verbatim |
| `http-mcp/test/seller-session-key-secrecy.test.mjs` | `4f4b164d357836a120556cac51f7d60ec14978cf` | verbatim |
| `http-mcp/test/seller-session-late-recheck.test.mjs` | `3dfa891c79f423ac31b2eb3537b91f32b573258f` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/seller-session-legacy-operator.test.mjs` | `069298a3d39ee6e3f1a64504a52eda14bbf5d3f4` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/seller-session-open-access.test.mjs` | `7502bf1a33d3e0ded0c9628ee30798a39766bf8e` | verbatim |
| `http-mcp/test/seller-sr2-agreement.browser.test.mjs` | `70fab5089c5586a687a3f92d4bd6a226d7cead3e` | verbatim |
| `http-mcp/test/seller-sr2-agreement.test.mjs` | `c08ee672a374af1f78d65c74bb8523da9d79b1a2` | verbatim |
| `http-mcp/test/seller-uncertain-payment-recovery-prefixed.test.mjs` | `6e76194153d416bc3a4a530d8636abf833ff8967` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/session-restart-lifted.test.mjs` | `d7ced07edc0e7286cfb30d88219864ac2fe7e230` | added: check recovery reservations and retained wallet records in isolation; then changed here: its CREATE carries a fee limit |
| `http-mcp/test/session-restart.test.mjs` | `606c1dbda38b107eb60b78b2cfc96c3d44c2352b` | added: check passive recovery after a restart |
| `http-mcp/test/session-wallet-parts.test.mjs` | `c37424d189cbfcaeda80af8f89453259bbc38254` | added: check the keyless source and shared journal through session changes; then changed here: prepares its purchases in the Agreement mode; then changed here: the session protocol is also given the delivery reader; then changed here: the session policy refuses the uncommitted purchase |
| `http-mcp/test/settlement-kind-bridge.test.mjs` | `ed0a5ccf289098e042ad24c0043ce59754744be0` | verbatim |
| `http-mcp/test/settlement-pointer-race.test.mjs` | `65b21f20c9954df5ba39a3ecf1f7065cd8896648` | verbatim |
| `http-mcp/test/settlement-process-death.test.mjs` | `ceb44b94f6d5ef37b87b2237adf22767aead9328` | verbatim |
| `http-mcp/test/showcase-ledger-integration.test.mjs` | `cceca13d703f73d2f4e7af38339519b3c2900370` | edited: fixture key literal passed through idem() so it is not credential-shaped |
| `http-mcp/test/showcase-ledger-native-integration.test.mjs` | `10c77b62599d4988d0e42a836d4464e411642878` | verbatim |
| `http-mcp/test/showcase-live-operator.test.mjs` | `546056044622cbe6dea2d6e148d04a3dfded8121` | edited: comments and test names: internal review and process references removed; no behaviour change; then changed here: TP-1 holds, labels and refusal guidance |
| `http-mcp/test/showcase-progress-render.test.mjs` | `e975bfeaab1b2a5d8281f41fedf9a200a8929941` | verbatim |
| `http-mcp/test/showcase-progress.test.mjs` | `2b3eb9642e42aa21e4e61b6d49898157dbb9cc40` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/showcase-receipt-config.test.mjs` | `027c9dce0615af772abc25cab8d62948acf8fff3` | verbatim |
| `http-mcp/test/showcase-report-commit-on-signature.test.mjs` | `4d0eaa2c84b3e24a52d886e3f27e2a36c91192f9` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/showcase-report-main-switches.test.mjs` | `0311a0e6e8a00865082a3f4f4ac8aa8797dd8e29` | edited: public origin example replaced by a reserved example host; its origin-preflight test rejects any placeholder origin, and the file fails at load here because the code it tests is not carried |
| `http-mcp/test/showcase-report-seller-identities.test.mjs` | `d143301d41a75abdab4299ac5cc4a8f03a92eb27` | edited: comments and test names: internal review and process references removed; no behaviour change; then changed here: combined instruction text. The render test supplies the statuses that remove a saved approval. |
| `http-mcp/test/showcase-report-settlement.test.mjs` | `fdf68c3813090c5c2b8d9f8d1aea7859cfb058b9` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/showcase-safety.test.mjs` | `33592ba9db541a08c7da0b6ab3886e11aba9ba44` | verbatim |
| `http-mcp/test/showcase-walkthrough.test.mjs` | `e6fafe6c95d07a87a7e41b1d85a9325d816af058` | changed here after a verbatim import: status refusal and showcase guidance |
| `http-mcp/test/source-demo-e2e.test.mjs` | `f434aa15f6507683b7729b508519aa9d1e8c1cd3` | verbatim |
| `http-mcp/test/source-demo-profile.browser.test.mjs` | `75a3ba39567db0f573ba9461ccd0ce60ff32d439` | verbatim |
| `http-mcp/test/start-intent-compose.test.mjs` | `d5d458db5217bb07ca3ab279e5a12f481b51f3db` | verbatim |
| `http-mcp/test/start-intent-create-fence.test.mjs` | `1fa0a60367e2c9fafa55377711fbf22927f2498d` | edited: comments and test names: internal review and process references removed; no behaviour change; then changed here: check the approval prompt against the signature count for each profile |
| `http-mcp/test/start-intent-devnet.test.mjs` | `8d340e3cbac6066652a35e3eb1e7a1837a0e1cd7` | verbatim |
| `http-mcp/test/start-intent-flow.test.mjs` | `cfd5dbf9f417c0a2339c634c46372e7ecdcfab20` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/start-intent-journal.test.mjs` | `37b65b1a41d8158cd5c788142c46d6b895313307` | verbatim |
| `http-mcp/test/start-intent-operator-auth.test.mjs` | `2487a08ef6aadfe090cd1591244f941a26a4c919` | edited: comments and test names: internal review and process references removed; no behaviour change; then changed here: check the TP-1 claim disclosure and both source phase hooks |
| `http-mcp/test/start-intent-peer-write.test.mjs` | `b275c67d75befb4ac3e337af11a4bfce79f2bfdc` | verbatim |
| `http-mcp/test/start-intent-production.test.mjs` | `0d79405dea10af3ff55718eb5c370f2e780471a8` | verbatim |
| `http-mcp/test/start-intent-retry.test.mjs` | `846ce19be4f36bf41900fdb30e064e10e8823aad` | verbatim |
| `http-mcp/test/start-intent-review-assets.test.mjs` | `623b3ce533518885b9a7187b12eb2105bed07fa2` | verbatim |
| `http-mcp/test/start-intent-review-server.test.mjs` | `44c82d74136f3752ebf514ea2ef7f4150d702ce8` | verbatim |
| `http-mcp/test/start-intent-review-wallet.test.mjs` | `2cb2509b93526245275403d7b81014ffea435a39` | changed here after a verbatim import: removal of unused test names |
| `http-mcp/test/start-intent-switch.test.mjs` | `bfd12a5d743a1b6441f5f9bfd05b894a951e9ca6` | verbatim |
| `http-mcp/test/start-intent-wallet.test.mjs` | `159042ec7bbada0623e76b5794f79f43f7455a70` | changed here after a verbatim import: binding of portal approvals and CREATE checks |
| `http-mcp/test/store-transaction.test.mjs` | `7a4a97a9749bd441f0e21ffaa4826696962d5967` | changed here after a verbatim import: transactional purchase store in the application database |
| `http-mcp/test/switch-on-sessions.test.mjs` | `0628922864b284d34d541b21d32cfbf998f0ca6b` | added: buyer session tests, including purchase links that end during reads; then changed here: its CREATE carries a fee limit |
| `http-mcp/test/switch-registry-mutants.test.mjs` | `e274cb82de1c2493586bdebd13f23bdf20b5e8fa` | verbatim |
| `http-mcp/test/switch-registry.test.mjs` | `a8c5c206ced5a7e1cfda7bcd79738381d6f35e2d` | changed here after a verbatim import: TP-1 debit and approval checks |
| `http-mcp/test/tester-dashboard.test.mjs` | `e925abe14db23674ccf48680f79a4d89b9312814` | verbatim |
| `http-mcp/test/tester-quickstart.test.mjs` | `8184338dcaf1abe02922c86b3306f301bbba5d95` | changed here after a verbatim import: the link check's list names the references in packed docs that are marked source-checkout-only; then changed here: the list drops the deployment checklist's removed runbook reference; then changed here: gate and purchase checks for the pinned SDK; then changed here: the line of the README link in that list |
| `http-mcp/test/ui-status.test.mjs` | `6d50785684261ceb915f5f29332049ed3bd06d3a` | edited: comments and test names: internal review and process references removed; then changed here: the list of fields known to reach the model raw is removed and the test expects none; then changed here: TP-1 instructions and CREATE evidence |
| `http-mcp/test/unit.test.mjs` | `cc2305f59d73dbf4a6e9a34186ca1fa5718affea` | edited: client address replaced by a documentation address; then changed here: single test root and carry-over results |
| `http-mcp/test/unsent-agreement-decline.test.mjs` | `6451203ea3c6c91f4743f3238dca0d687930e014` | added: No and a page that ran out before the fetch |
| `http-mcp/test/unsent-agreement-held.test.mjs` | `83e1b6ddb4f673b798a5dc18d5809674cbaceedc` | added: the closed hold and status reads |
| `http-mcp/test/unsent-agreement-release.test.mjs` | `7d692391a4c8ce665089d078cac1a659b986ceea` | added: the wallet release behind cancel and prepare |
| `http-mcp/test/unsupported-node-fee.test.mjs` | `f5559258e76df9cc5852e9d13825dcd552c1a19e` | verbatim |
| `http-mcp/test/untrusted-output-inventory.test.mjs` | `14f0795ad9d92a9e01d07faec83a7d2cbcb092e3` | added: the inventory of surfaces that carry outside text, and tests of their size bounds |
| `http-mcp/test/v2-health.test.mjs` | `ffe4ce270556664372c03148aafc09bc3b13e767` | verbatim |
| `http-mcp/test/v2-publication-removal.test.mjs` | `6bf71e6a944d456415203a6d7f35839f399c2e3b` | edited: two tests that read deploy scripts that are not carried deleted; unused imports removed; then changed here: wording for the purchase cancellation hold |
| `http-mcp/test/wallet-additional-fee-hold.test.mjs` | `4aa49aae05fa719992cc71c19ae3fd3ad5e13d34` | verbatim |
| `http-mcp/test/wallet-demo-plan-admission.test.mjs` | `b608db84f142991e7d4347cbe6cece89828b41f2` | verbatim |
| `http-mcp/test/wallet-extension-probe-mutants.test.mjs` | `77a0c826dc69d56ea8df166cc42b9a2cb1c631c8` | verbatim |
| `http-mcp/test/wallet-extension-probe-r4.test.mjs` | `b5a0ca08caab79ff4d001bbcc4179a47de0d5d72` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/test/wallet-extension-probe-r5.test.mjs` | `642d7f5fae1903aa01fc3cd22e77752c97440c80` | edited: comments and test names: internal review and process references removed; no behaviour change; further public wording; a pinned documentation sentence updated |
| `http-mcp/test/wallet-extension-probe-routes.test.mjs` | `34ff7ab54711100da639f2bb874f54b919a73347` | edited: comments and test names: internal review and process references removed; no behaviour change; the pinned `portal.js` digest is the published file's; then changed here. In this version, the probe pins the portal script with its link reminder and its comparison with the approved purchase, and supplies the denomination flag in the network route fixtures.; then changed here: pin the portal script that can end a purchase |
| `http-mcp/test/wallet-extension-probe-tx-domain.test.mjs` | `9978689fb5bb850e6eb0f6034a26c393d6276c54` | added: the probe checks a wallet's transaction signature in the form the node selects; message checks stay exact-text; then changed here: names SDK 4.0.35. The current version checks malformed answers before and after signing and in the server verifier |
| `http-mcp/test/wallet-extension-probe.test.mjs` | `263600d37d0dd5e4816729a6131853c7d95e0b56` | edited: comments and test names: internal review and process references removed; no behaviour change; further public wording; one test renamed and its stub simplified; one test fixture field and one assertion message reworded; two test fixture values changed |
| `http-mcp/test/wallet-write-batch.test.mjs` | `1ac41ee542005e3dc2444addb7a5dfaddb607db8` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `http-mcp/wallet-build/.gitignore` | `c2658d7d1b31848c3b71960543cb0368e56cd4c7` | verbatim |
| `http-mcp/wallet-build/build.mjs` | `bc0fb0e1d32902a8bd435831e096b9c1a57b780a` | changed here after a verbatim import: names SDK 4.0.35 |
| `http-mcp/wallet-build/entry.mjs` | `6b4dfd3d3d99de5eb67be7216783554b4ed7952b` | changed here after a verbatim import: names SDK 4.0.35 |
| `http-mcp/wallet-build/package-lock.json` | `7e19159aa6397edd67096b3cbcfdba11432b426b` | changed here after a verbatim import: the lock resolves SDK 4.0.35; then changed here: avsc comes from the registry |
| `http-mcp/wallet-build/package.json` | `966c70d9b854157e1b5be0aa7b41a64ef78ac34b` | changed here after a verbatim import: pins SDK 4.0.35; then changed here: an avsc override |
| `http-mcp/wallet-build/shims.mjs` | `b90f32a3c063bf436cd25a96ab7b27d61491c43c` | verbatim |
| `package-lock.json` | `8d3847fcdb05e1b80c4fd43e7e5b8b0bff76166c` | added: lockfile of the root package; then changed here: the root package metadata declares Node 22 or later |
| `package.json` | `3e921c439224ac21428af8afd4a8a3c270a58375` | added: root package with the gate scripts and the test command; then changed here: the `test:all` script; then changed here: declares Node 22 or later for the root test command |
| `public-gate.config.json` | `56a55bca517cf3ffb7eeddfdb83687a503bf7675` | added: gate limits, text extensions and binary dispositions; then changed here: `.py` and `.exp` in `textExtensions`; then changed here: the generated-file list and the reviewed dispositions follow the bundle and lockfiles of SDK 4.0.35; then changed here: the reviewed dispositions follow the buyer lockfile with the server dependencies; then changed here: the reviewed dispositions follow the http-mcp lockfile with TypeScript; then changed here: the lockfile dispositions follow the locks of the new SDK pin; then changed here: the lockfile dispositions follow the SDK archives; then changed here: the lockfile dispositions follow the locks of SDK 0.1.0-alpha.2; then changed here: the reviewed dispositions follow the stdio and buyer lockfiles with axios 1.21.1 |
| `scripts/ci/import-check-capability.mjs` | `f7376a2b09083adcb116b04d6b4c2aff5e54e2fd` | added: probes the prepared import checker before the plugins are scanned |
| `scripts/ci/import-check-known-findings.json` | `49fade5b2a174f4881fe7f5633619eaa02ab8fa5` | added: checked-in list of known import-check violations and unverifiable counts |
| `scripts/ci/import-check-known.mjs` | `cd22c7b5051a090396c1c2c624371166f70a6e9c` | added: compares finalized import-check reports against the checked-in known-findings list |
| `scripts/ci/verify-buyer-archives.mjs` | `437f1c97b7cf497ce77b42bfbbf1746e5e4c7971` | added: compares the approval record of the SDK archives with every lock before an install |
| `scripts/lib/choice.mjs` | `956d09e077317733b45898e1836f44dff3a48e0b` | added: public-content gate source; then changed here: rejection of a flag used as a value |
| `scripts/public-gate/check-report.mjs` | `9d0b5797e4b26eb31ed5c6a9f32776050bea237a` | added: public-content gate source; then changed here: scanner executable digest in the report |
| `scripts/public-gate/classify.mjs` | `32f20313f8cfa2274fce6b4263ef9f13a4ac8493` | added: public-content gate source; then changed here: the doc comment states that the text rule follows `textExtensions` |
| `scripts/public-gate/gate.mjs` | `5dc0a3d2a9aee96c5facc6edc59f4d9c44e5e72b` | added: public-content gate source; then changed here: validation of checker results and evidence |
| `scripts/public-gate/history.mjs` | `d6aef61b1eb348ad3c0bb3bfebc1b5c66270d7a5` | added: public-content gate source; then changed here: history message line numbers |
| `scripts/public-gate/objects.mjs` | `11307f54b9b8b783332e2ce0fbf9a2e9bafcae65` | added: public-content gate source; then changed here: reporting unreadable commit objects |
| `scripts/public-gate/redact.mjs` | `4c35c737b5a15300055b284cc7b78616bc7f99ca` | added: public-content gate source; then changed here: import check reports; then changed here: the output route of the SDK archive check |
| `scripts/public-gate/rules-private.mjs` | `0becce923e30d40d4f73e296b5fee5ea52805f82` | added: public-content gate source; then changed here: import check reports |
| `stdio-mcp/.claude-plugin/marketplace.json` | `d84732871f473d7f9e0bc6a1144bae8b0646af0f` | verbatim |
| `stdio-mcp/.claude-plugin/plugin.json` | `2484d1ba9ba45887611ab6607fb08d6ac88a3466` | edited: RPC and opt-in descriptions name no host and do not direct testnet writes to the mainnet opt-in; then changed here: the DACS Directory URL option |
| `stdio-mcp/.gitignore` | `db95153686d0c7bbbc1ffe2b84468bf9a5f979af` | verbatim |
| `stdio-mcp/.mcp.json` | `8d95666d475cae1188a491e6992c2690d13fc309` | changed here after a verbatim import: passes the DACS Directory URL option to the server as `DACS_DIRECTORY_URL` |
| `stdio-mcp/BUYER.md` | `5fdc7147bbd06a8028079d3d515b53819280b888` | added: guide to the limits, locks and marker of the buyer wallet; then changed here: say which server holds the lock and for how long, and what to do when it stays |
| `stdio-mcp/LICENSE` | `7d73a34f494ae4d87e549308c2b4559497dc7ffb` | verbatim |
| `stdio-mcp/README.md` | `f7d06f771900d6fae3b3c22af19d62cfec8b6e8f` | edited: no link to the network site; no built-in RPC default; testnet writes and faucet requests are refused in this release; no references to documents that are not carried; keystore examples use neutral paths; a "state of this release" note; install directory corrected; flows this release refuses marked; then changed here: the note on the CI workflow names the workflow file; an "Install in Claude Code" section and `/demos-find` in the command lists; then changed here: the install section says the GitHub form needs the root marketplace on the default branch and gives the local-clone form, says to remove an added `stdio-mcp` marketplace first, and the install and onboarding steps use the full command names `/demos:demos-find` and `/demos:demos-onboard`; then changed here: the remove step warns that saved settings and secrets are deleted, and the copy-and-build text is scoped to the GitHub route, with the local clone built in place; then changed here: both command lists name all six commands, adding `/demos:demos-onboard`, in the full `/demos:` form; then changed here: the layout line names `index.ts` and `storage_tx.ts` as the other source files that import the Demos SDK; then changed here: the install section prepares the SDK archives with `scripts/ci/sdk-archives.mjs`; then changed here: the install section seeds the cache with `scripts/ci/seed-sdk-cache.mjs` and names SDK 4.0.35; then changed here: link the buyer guide and explain the purchase lock; then changed here: say that both servers use the wallet lock |
| `stdio-mcp/SECURITY.md` | `a56ed6de20e9376d17a55d327ca13a1461828d55` | edited: testnet writes and faucet requests are refused in this release; vulnerability reports point to GitHub's private vulnerability reporting; live-run claim marked as made in the source repository; the CI description corrected to this tree; then changed here: the CI description names the workflow file; then changed here: the "What this does NOT protect" list numbers its eleven items 1 to 11, without a second 7; then changed here: a reservation whose release came while the clock was behind its day stays open for the human, and the ledger fields that record closed days are left as they are; then changed here: describe purchase locking and reconciliation; then changed here: describe how long the wallet lock is held and that it is never removed because of its age |
| `stdio-mcp/adapters/HOSTS.md` | `bb8adfc1574c71436b8ce455afb09a03af360b70` | verbatim |
| `stdio-mcp/adapters/claude/README.md` | `a83699c03384cb7e060e0a4444babad1042e19c2` | verbatim |
| `stdio-mcp/adapters/gemini/GEMINI.md` | `5a65f370f8fa8764ed5a282bc46cb215bfd4f1c8` | verbatim |
| `stdio-mcp/adapters/gemini/gemini-extension.json` | `9d06740232b63410e3baa6a94424a27118829c94` | verbatim |
| `stdio-mcp/alignment/ALIGNMENT_CARD.md` | `fda9c38e1db10ce3e02dc8473ca8de44fc57b22f` | verbatim |
| `stdio-mcp/alignment/index.d.mts` | `82ba8f6db732f3b1e051cdf33a9dd647112559b0` | verbatim |
| `stdio-mcp/alignment/index.mjs` | `6fcc3fce5bdebf221184702ed903af12b958892a` | verbatim |
| `stdio-mcp/buyer/.nvmrc` | `de889f8c2e71ed4bdfc48f042e6265f8f67f6356` | edited: from the contributed buyer source (SHA-256 `95a87ee2410c09fcf21915573826d87db2bfc4ff19b1e9c42f3b1f3bf7c3cdcb`); Node 22.23.3, the version the stdio workflow runs |
| `stdio-mcp/buyer/claude_desktop_config.buyer.README.md` | `73d9415eddd0a50e794d52eb489e9f7ac0da4e9c` | added: explain the terminal requirement and offline launch commands; then changed here: the staging command to run after each build. |
| `stdio-mcp/buyer/claude_desktop_config.buyer.json` | `ccaacdded01d5f712a8c29907f3ba1599c7ccfba` | edited: from the contributed buyer source (SHA-256 `ba241c14ceb7a9c25f9e0d84bb5fd85044eaf15ed2d4df3a8b44eb8a0d1767cc`), show a direct Node invocation in offline mode. |
| `stdio-mcp/buyer/expected-failures.json` | `fe51488c7066f6687ef680d6bfaa4f7768ef205c` | added: empty list of expected buyer test failures |
| `stdio-mcp/buyer/known-failures.json` | `fe51488c7066f6687ef680d6bfaa4f7768ef205c` | added: an empty list; no buyer test may fail. |
| `stdio-mcp/buyer/package.json` | `5862b1e2892824ce3dd3392eac6e42742550e929` | edited: from the contributed buyer source (SHA-256 `25625470debb59551bec62bf8efcdbb7b72bcb1b46281630edeb90ab0c3b0d23`); the core SDK by exact registry version instead of a vendored `file:` archive; no server start script and no server dependencies yet; the core's Node range; then changed here: core, client and node by exact version, the avsc override, and every module in `src` in the package; then changed here: MCP and zod for the server modules; then changed here: every staged built file, and the two packages those files import; then changed here: the approval guard is in the package; then changed here: pins SDK 0.1.0-alpha.2; then changed here: the seller text formatter is in the package |
| `test/ci/import-check-capability.test.mjs` | `1ccd12954701693081210f897def76d535f64a76` | added: tests of the import checker probe |
| `test/ci/import-check-flow.test.mjs` | `3b5a92d0168d1e57f27e4c66f432a390d98a3318` | added: tests of the import-check job with npm replaced |
| `test/ci/import-check-known.test.mjs` | `bf26adf0e831915133a960e700b389afee0e21b7` | added: tests of the import-check known-findings list and release refusal |
| `test/ci/import-check-real-graph.mjs` | `7ccc02ecc760473507a5cecc196cd7d1b73ee3ff` | added: accepts the finished scan reports of a real import-check run |
| `test/fixtures/checker-without-argument-positions/check-thin-plugin.mjs` | `3384f9bc717fb0c441e7ffc8658dce6f748310bd` | added: a test copy of the import checker before it read tool names from call positions |
| `test/fixtures/checker-without-argument-positions/thin-plugin-scan.mjs` | `645d8de90d7fd8bc246b63812109facfe599f4a5` | added: a test copy of the import checker before it read tool names from call positions |
| `test/fixtures/import-check-capability/manifest.json` | `454bfef2f606eaa343a0f5b7393580cd6cc80bd9` | added: the probe files' hashes and checker configuration |
| `test/fixtures/import-check-capability/src/app-forbidden.mjs` | `cb734742a79594a53d780bf9bcd3b194a373bb03` | added: a probe file for the import checker; nothing runs it |
| `test/fixtures/import-check-capability/src/app.mjs` | `bed29d23a3fdb4815303735c127ad993ffb0ecac` | added: a probe file for the import checker; nothing runs it |
| `test/fixtures/import-check-capability/src/dacs/blocked.mjs` | `9a49d5785db86998c56908fcc0e683803966aea4` | added: a probe file for the import checker; nothing runs it |
| `test/fixtures/import-check-capability/src/tool.mjs` | `6c1d2188588135b282fa02e9b0347d5714c1fb49` | added: a probe file for the import checker; nothing runs it |
| `test/lib/buyer-fetch-double.mjs` | `138941590e71f4813a171643105c56ed54baa1ed` | added: local fetch double and archive builder for buyer verifier tests |
| `test/lib/import-check-flow-fixtures.mjs` | `a1cf070bf100e75ded95bd934f914034bf8ed3aa` | added: fixtures for the import-check job tests |
| `test/lib/matrix-fixtures.mjs` | `336295a1041f82cd0978f10bf90f7e9bf814476a` | added: fixtures for the tests of `npm run test:all` |
| `test/lib/real-graph-acceptance.mjs` | `d5341502b4315b8ff8efedbca568d742ef04e57f` | added: what a finished scan of the real http-mcp graph must hold |
| `stdio-mcp/buyer/package-lock.json` | `7a59833ccafe75e8d94dde607f5abfba7e081efc` | added: generated from the core candidate's registry record and sha512 and its dependency records; replaces the contributed lock (SHA-256 `dc56f1455588c9caff03dd507c822bca7a37247c416efe67be27863432628824`); then changed here: regenerated for the core, client and node archives and the avsc override; then changed here: the server dependencies MCP and zod; then changed here: the two packages the staged built files import; then changed here: the archives of the SDK commit that both plugins use; then changed here: the core and client archives of the SDK with the 18 DEM total limit; then changed here: the SDK archives include the delegated purchase approval reader and wallet release before signing; then changed here: the archives of SDK 0.1.0-alpha.2; then changed here: axios 1.21.1 and follow-redirects 1.16.3 |
| `stdio-mcp/buyer/scripts/demo-offline.mjs` | `336d945becde95240e8ddcb512ccd22ff9c59460` | edited: from the contributed buyer source (SHA-256 `345e3e322ebd4644d10f2acb33dfb04d219207778f8ed26a7b5d6fdc398f0c5d`), run the offline demonstration on a private terminal; then changed here: stage the built files first. |
| `stdio-mcp/buyer/scripts/demo-pty.py` | `ab96e5e6a145df9d711f1e1518c23b048d138d68` | added: attach a controlling terminal to the local demonstration. |
| `stdio-mcp/buyer/scripts/stage-config.mjs` | `8978016a8142b61b5cbfcd6ab230c7816b13752c` | added: stages the built storage transaction module into the buyer package; then changed here: stages every built file the buyer sources import, and the files those import |
| `stdio-mcp/buyer/src/activation.mjs` | `6ae1ad80bc3f030bc45816e929ff67fd05e506a8` | added: keeps the plugin's own purchase switch on hold, apart from the SDK's |
| `stdio-mcp/buyer/src/adapters.mjs` | `5d2ce4b1c7430010286fbcd91ca57d6231453c57` | edited: from `src/adapters.mjs` (blob `09f64f8bbbabcf2f1449718ddc4bfd031cb14886`). The loopback reader aborts a slow request or body and discards late results. Both simulated actions record their step. |
| `stdio-mcp/buyer/src/admission.mjs` | `7a92eec250ca8cd5b265da83965c6e36909aed7a` | edited: ported from the earlier buyer runtime (source SHA-256 `4cf82b9355d0d2ae1261a62ab58bd2fbc801499e35940180a924bbf2b8f11f23`). Reword comments, require an injected fetch, enforce canonical HTTPS, bound streaming reads, retain reader errors, check the saved connection at both effect fences and let overlapping checks take turns within their own deadlines. |
| `stdio-mcp/buyer/src/approval-guard.mjs` | `7d469edcec004b0d057e3405eaa8731b951e19e8` | added: decides whether the wallet may sign one request of an approved purchase, and makes room in the journal before a new Approval 1; then changed here: a purchase starts only with room for its largest whole record, new texts have limits, and one step finishes a purchase that a full journal stopped; then changed here: a step whose two clocks moved apart is refused; then changed here: an approval can be checked under one named live owner |
| `stdio-mcp/buyer/src/approval-paid-writes.mjs` | `0102cf687189c7cdf9e30a4aaef3cff829fd396f` | added: records, claims once and reads back the two paid writes of an approved purchase, each under its own fee limit; then changed here: a payment is claimed only with room for all that may follow it |
| `stdio-mcp/buyer/src/approval-records.mjs` | `7ad7cca450adfcf17859d115cd9a1567b040d2fb` | added: builds, checks and reads the buyer approval records, names what a fresh preview may change, and shares the SDK's purchase ID check with the journal; then changed here: finished approvals move to a sealed archive file, and one rule says when a purchase is over; then changed here: a limit for each new text, and the most a purchase can still save |
| `stdio-mcp/buyer/src/chain-reader.mjs` | `d3c0af68112df34c96a3a757475f2c9514f480a8` | added: read one storage program or one account from the testnet RPC, with a deadline, a size limit and no redirects |
| `stdio-mcp/buyer/src/approval-terminal.mjs` | `d635fb4be4720f7ef5b2fbef2d8390fc4fb672a2` | added: acquire the controlling terminal and check complete writes. Prepare and revoke links under each lease. |
| `stdio-mcp/buyer/src/demo.mjs` | `8bc7c20a487b22e752162b1289652404a773e397` | edited: from the contributed buyer source (SHA-256 `e7b7c5f886943a6ea7bf58fca8b93829afcdb4de50ad5ff7c9efe7aff0117a8c`), run the production buyer factory with local approvals and keep simulated receipts separate from tool results. |
| `stdio-mcp/buyer/src/directory.mjs` | `5a0953acd70dc62df53981d35a41ff72bab5add1` | edited: combine the buyer projections with bounded Directory reads, required HTTPS origins, coded errors and duplicate evidence |
| `stdio-mcp/buyer/src/engine.mjs` | `185d7cec9e19a6aa39d49e38456a29a3efc0d96c` | changed here after a verbatim import: use public offline planning and receipt checks, check coordinates by wallet mode, await budgets and publish completion after saving; the `STOP` file also stops writes, like `KILL`, so the engine and the wallet obey the same files; then changed here: import the built files from inside the package |
| `stdio-mcp/buyer/src/fees.mjs` | `b53323abf573a39dd94a3559cc0d2e8e628fa4b3` | added: splits the price and the storage reserve between the two stage debits under the SDK fee ceiling |
| `stdio-mcp/buyer/src/guards.mjs` | `674d1b167587148310e1c1e4f1f992dbeef0958f` | added: the stop file, approved testnet and activation checks before a purchase action; then changed here: also check for STOP beside the keystore |
| `stdio-mcp/buyer/src/journal.mjs` | `96c0b0a54be617a2901a48994c0051fdbd875ee6` | edited: from the contributed buyer source (SHA-256 `43c31e599cfd66667a21f183a75569b8ac57f2e12c44d476373833e34cd5a414`), compared with its later revision (SHA-256 `a094165bc41c43691fb8253ac99cc7010879221bfbe4e761093acc82d0dc1039`); one constructor from the keystore path; asynchronous calls; updates under the wallet lock with a nested-update refusal; a strict key schema instead of a secret-name list, with both write states and an optional group of six wallet fields in version 2; entries under the SDK's purchase ID or a UUID, with a reservation of the same form; one active holder for an outcome that may have left the process; retryable durable writes and an uncertain-commit state; a store with the three engine calls; then changed here: validate offline purchase records and status rows on save and reopen; then changed here: reservation and move records, and updates under a live owner of the wallet lock; then changed here: finished approvals move to a second file whose hash the journal keeps, and a moved purchase gets no new approval; then changed here: it keeps the room that a payment which may be out still needs, and says so when the history is full; then changed here: finish wallet initialization under the lock and expose frozen entries to the owner |
| `stdio-mcp/buyer/src/listing-evidence.mjs` | `fcd2658c61f9e385683f1c77d93f2cd505a52bd2` | added: check the Directory Listing anchor kind and project contract problems, catalog observations and bounded error details |
| `stdio-mcp/buyer/src/listing-terms.mjs` | `dbbcdde1ecfaaebe2344bb506c52563f9d74775e` | added: check claims and capture the terms of a fixed-price testnet Listing; then changed here: import the built files from inside the package; then changed here: say why the wallet and engine do not load the Listing reader |
| `stdio-mcp/buyer/src/listing.mjs` | `26bb40ec9a084189b78279db6c57f08d5485a37e` | edited: check Directory problems and anchor kinds before reads, retain every observation and report bounded Directory causes; then changed here: take the support check and the price limit from the protocol contract file |
| `stdio-mcp/buyer/src/offline-start.mjs` | `bb93452ef486a1c430b2bfbd89b5aec3607b7058` | added: construct and check the four unsigned writes and simulated receipt; then changed here: import the built files from inside the package |
| `stdio-mcp/buyer/src/page.mjs` | `59ce36af2788d8174fc5cf9ac8cfe47508d798d8` | edited: from `src/page.mjs` (blob `e5ffaddf1be0a59a94ff30c1307b5216ea71d767`). The buyer holds a loopback port for inert approvals until terminal display, checks expiry and serializes decisions. Card fields and response protections follow the shared approval server; then changed here: import the built files from inside the package. |
| `stdio-mcp/buyer/src/payee.mjs` | `53282585c1d79a000663d14e07cbc5382093a5e6` | edited: from `3540f0975beaf6944b25a182be41ae8c316e1ad4` at `stdio-mcp/buyer/src/wallet.mjs` (source SHA-256 `8dffbc3469459e37af3a08b8852ef66ae154c45ee809c7d00df64fc7a6780d35`, destination SHA-256 `f845141bc9e46c9b10936fd8c486bfcb9c93679a0e66c35133f96fa46fc40dd2`). The address pattern is shared by the purchase intent and public buyer claim. |
| `stdio-mcp/buyer/src/protocol-contract.mjs` | `47ba9e4e82a58676bdb69263548f0b80927e8663` | edited: from `3540f0975beaf6944b25a182be41ae8c316e1ad4` at `stdio-mcp/buyer/src/protocol.mjs` (source SHA-256 `beff215ccac9e438e2518908ed796eee51f85cc4e5b81c356adbd78dcd2f689f`, destination SHA-256 `d609aaa3b813db6695608c8a3fae1e4df5101a3d2efa97fd774e07d8c391d548`). Only the fixed price bound is retained; then changed here: name every support requirement that a Listing fails, without an import. |
| `stdio-mcp/buyer/src/purchase-record.mjs` | `70a1ef5380da61c68d84fb27565793d041657a92` | added: closed schema for offline purchase records and nested plan checks |
| `stdio-mcp/buyer/src/reservation-lane.mjs` | `696d04c01464d6363dfcc567a5a7c87e3b732a89` | added: reserves and releases a purchase's spending budget in the journal and the ledger; then changed here: a move is done only when the ledger took it, and a clock behind the charged day gets a try-later refusal; then changed here: a move the ledger took is marked done before another move is saved, and a repeated reservation gets the try-later refusal too; then changed here: save unlinked debits again before linking and check all stages still due against the shared daily limit before moving them; then changed here: a repeat saves an unlinked debit again before it is linked; then changed here: it reports the released stages of a purchase that holds nothing |
| `stdio-mcp/buyer/src/runtime.mjs` | `4f2654e0645b29a86da6786922bb24858ebe7dd4` | edited: from `src/runtime.mjs` (blob `bec0c1556ab10db2227696b91a8f3349256e4b55`). The runtime selects offline fixtures or requires a Directory origin and awaits testnet admission and wallet actions. Readers share the configured endpoint and admission; then changed here: import the built files from inside the package; then changed here: pass the configured state directory to the wallet |
| `stdio-mcp/buyer/src/seller-data.mjs` | `59179cd4de55ef9a43b8f4a024b756df4ccf1a16` | added: label, escape and bound seller text; a copy of the formatter in `http-mcp/src/mcp/seller-content.mjs` (blob `53550272ef36f3647cc548029a71db4b74d4355d`) and of its JSON writer in `http-mcp/src/mcp/bounded-json.mjs` (blob `84c486061e5164571a277fbefabcc49bc9c76640`), without the `member` argument |
| `stdio-mcp/buyer/src/server.mjs` | `565c1bf67718120f45d2c1c4985983386757c3da` | edited: adapt the contributed server (SHA-256 `d3c015ab3448d183ece0e4f20f3fce7cf7f523f37b2747867b72f69d9d8fd49e`) to register four tools on an unconnected server with a bound buyer and limited results. Bind runtime, page approvals, closed purchase results and stdio disconnects. Malformed input gets a closed refusal; then changed here: import the built files from inside the package; then changed here: print why a start is refused when the wallet lock is taken |
| `stdio-mcp/buyer/src/tools-discovery.mjs` | `84268073c4f6e4274661a05c423c0a25b0ac324e` | edited: adapt the contributed discovery tools (SHA-256 `e1da5b4569fb3eb8b7ee9d28a537fe1176aab34e86a953dbab3fbc27353715ed`) to register read-only handlers with injected readers and common error handling. Malformed input gets a closed refusal. |
| `stdio-mcp/buyer/src/wallet-seam.mjs` | `f817d82cd3ae4a02107e3c719444d0a98e599097` | edited: from `3540f0975beaf6944b25a182be41ae8c316e1ad4` at `stdio-mcp/buyer/src/wallet.mjs` (source SHA-256 `8dffbc3469459e37af3a08b8852ef66ae154c45ee809c7d00df64fc7a6780d35`, destination SHA-256 `1808f98b8ffe6c3d309d90f17bb30238c0e1e58950ce863f3a20008eb9035fcc`). Purchase-only wallet actions open the keystore journal and check the supplied fee ceiling in base units; then changed here: import the built files from inside the package; then changed here: use the packaged ledger, reserve both writes under the wallet lock and write the marker last; then changed here: say what to do when the wallet lock is taken |
| `stdio-mcp/buyer/src/wallet.mjs` | `89d2e232e421dbdc55999235263d3022657689e2` | edited: from `3540f0975beaf6944b25a182be41ae8c316e1ad4` at `stdio-mcp/buyer/src/wallet.mjs` (source SHA-256 `8dffbc3469459e37af3a08b8852ef66ae154c45ee809c7d00df64fc7a6780d35`). The wallet checks storage creation against the approved terms and a separate transaction preview. Changed here to re-export the purchase-only actions; then changed here: use the offline fee and shared price bound; then changed here: import the built files from inside the package; then changed here: take the signed message size limit from the approval records; then changed here: delegate the public funded check to the seam gate |
| `stdio-mcp/buyer/src/write-fee.mjs` | `dc7baab7a162c85ccc0a1f13e3d356a7f8931ad1` | added: offline fee in DEM and base units; then changed here: import the built files from inside the package |
| `stdio-mcp/buyer/test/buyer/admission.test.mjs` | `3408b3c5dc94e54b11e2c2a0b7c366e54e474596` | edited: ported from the earlier buyer runtime (source SHA-256 `2fafe48ec6a20e88f0be2c86e06e270c6d745e03c036e6ff02aad9da500b854e`). Use reserved hosts, deterministic clocks and a configured live endpoint. Compare the SDK record and check fetch injection, reader limits, causes, repeat reads, saved bindings at both fences and overlapping checks. |
| `stdio-mcp/buyer/test/buyer/approval-archive-child.mjs` | `6768daa3a7cccf1ea608992da6132207fdeace38` | added: finished purchases for the archive tests, and the processes those tests stop or race; then changed here: fills a journal until a purchase has exactly the room it needs |
| `stdio-mcp/buyer/test/buyer/approval-archive.test.mjs` | `95f6cec1226328ee3a2e6291d4e1bc7f3e4fa5d7` | added: tests of the approval archive on real files, with a kill at every file step |
| `stdio-mcp/buyer/test/buyer/approval-records.test.mjs` | `44374bee0a84fb94488c871bed2c7093c50402bc` | added: tests of the buyer approval records, and of one save that marks an approved write and its purchase entry as issued; then changed here: check the live view with purchase entries |
| `stdio-mcp/buyer/test/buyer/approval-terminal.test.mjs` | `97b13558952042c69c9b2326133c34ca87dd4b6c` | added: detached terminal and injected file operations exercise lease failures and closure. Check order, disconnects, stopped writes and the fee cap through the buyer; then changed here: load the real Listing reader; then changed here: exercise the budget with a positive storage reserve |
| `stdio-mcp/buyer/test/buyer/budget.test.mjs` | `f0664603cbfcdfb8c9a81596cd4a2fb45c07c637` | added: tests of the stage debits and the fee ceiling; then changed here: reservation, rollover, binding and recovery cases; then changed here: released stages are reported only when nothing is held; then changed here: import the staged built files; then changed here: require an over-limit move to leave both files unchanged |
| `stdio-mcp/buyer/test/buyer/chain-reader.test.mjs` | `500a4eec008101417cb3e1e6c3abbf9e60f9a236` | added: check the chain reader's requests, limits, refusals and cleanup |
| `stdio-mcp/buyer/test/buyer/delegation-fixture.mjs` | `c6b8ecc1901e10725f72137012718bcc55c09677` | added: a synthetic session delegation for the approval record tests |
| `stdio-mcp/buyer/test/buyer/demo.test.mjs` | `cf8e5aae0a421dd46addf9a889220b53526fd55c` | edited: from the contributed buyer source (SHA-256 `ca5a214e71342c8048529fff4694ec710c101d766f9945fa8bcf950d7b444a24`), use the buyer launcher and isolated temporary directory. Compare the demo buyer with the CLI. |
| `stdio-mcp/buyer/test/buyer/directory.test.mjs` | `2129ad32f9660ffda227348aecc5e11466c75eea` | edited: integrate offline client and transport tests with the buyer projection tests and check response limits and duplicate handling |
| `stdio-mcp/buyer/test/buyer/engine-writes.test.mjs` | `cf8a7bf76e794d36322aaec18764feee2a573ee1` | added: exercise real journal saves, coordinate checks, budget waits and restart behaviour; then changed here: distinguish the zero storage refusal from the daily limit |
| `stdio-mcp/buyer/test/buyer/engine.test.mjs` | `5e7d171671a9dd4406f8e18c1ebb1042111a9a72` | changed here after a verbatim import: check text versions, seller identities, concurrent reads and the retained outcome on save failure |
| `stdio-mcp/buyer/test/buyer/fixtures/directory-duplicates.mjs` | `94bcca798274b88c6b05e91107929939c1f30d77` | added: matching Directory rows in both orders for contract and observation checks |
| `stdio-mcp/buyer/test/buyer/fixtures/directory-rows.mjs` | `9df03f6470350d31fe887c3adeadc5130e80ea54` | added: new Directory row builders based on the stdio Directory test fixtures |
| `stdio-mcp/buyer/test/buyer/fixtures/indexed-row.json` | `0dd852f2a0573f85fb8b0c22c5d3d306060af207` | added: unmodified Listing summary from the Community Directory indexer at 12811dce using a signed test Listing and local reads |
| `stdio-mcp/buyer/test/buyer/fixtures/indexed-row.md` | `1fd743a192332518050309f2aa6bebfd87d819bc` | added: source revision, hashes and offline reproduction command for the Directory Listing fixture |
| `stdio-mcp/buyer/test/buyer/fixtures/listing.mjs` | `53f57d68b00eae46b62577bde90a674dafdffe62` | edited: move shared deterministic Listing fixtures, vectors and reader setup from listing.test.mjs; then changed here: a Listing of a given size is measured without its signature |
| `stdio-mcp/buyer/test/buyer/fixtures/recording-wallet.mjs` | `1b3a85b7d0f932086c9daa41978fa191b4cb9f91` | added: record cloned wallet arguments before a simulated call |
| `stdio-mcp/buyer/test/buyer/funded-hold.test.mjs` | `6b9a131858f39f105c7d137383c8ac365f725dae` | added: funded Start and Pay are refused, and each purchase input check holds on its own; then changed here: check both stop locations and the storage reserve |
| `stdio-mcp/buyer/test/buyer/guards.test.mjs` | `ddf6e00473e8cf4d050e964164c1d0552eb6d248` | added: tests of the stop file, testnet and activation checks; then changed here: check STOP beside the keystore |
| `stdio-mcp/buyer/test/buyer/install.test.mjs` | `76a8204050db308165057792994e32035b21ddaa` | added: checks the buyer manifest, lock, checker pin and scripts against the approved core candidate; then changed here: checks core, client and node, and that the package holds every module in `src`; then changed here: checks the server dependencies; then changed here: checks the staged built files and loads every file of the unpacked package; then changed here: no file of the package may fail to load; then changed here: the archives of the SDK commit that both plugins use; then changed here: the core and client archives of the SDK with the 18 DEM total limit; then changed here: the SDK archives include the delegated purchase approval reader and wallet release before signing; then changed here: the archives of SDK 0.1.0-alpha.2; then changed here: check the packed wallet dependencies and the commands in the buyer guide |
| `stdio-mcp/buyer/test/buyer/journal.test.mjs` | `45858294c62ca0e7a7fbbf2db3b68ef6e2241444` | edited: from the contributed buyer source (SHA-256 `c1edd424d2bc26b9ed23f1fbc2d4b84af84c7eafe0be526b942f39529bc89480`), compared with its later revision (SHA-256 `65acb83779b367906f80b616372c86443275401d5a9443730c57fa2cc138f83a`); follows the journal's changes and adds fault, lock, schema and holder tests, including version 2 wallet fields, both purchase ID forms and refusal of version 1; then changed here: lock owner and reservation record cases, and optional fields in both record kinds; then changed here: import the staged built files; then changed here: include entries in the live view |
| `stdio-mcp/buyer/test/buyer/keystore-lock-worker.mjs` | `323260a8e4dd084dbbe77611b43a3cff61e44d37` | added: the server processes of the wallet lock test |
| `stdio-mcp/buyer/test/buyer/keystore-lock.test.mjs` | `e9d3da2cef070a66253109ba57f1105aed76c8c2` | added: checks the wallet lock with two real server processes and a local node |
| `stdio-mcp/buyer/test/buyer/listing-evidence.test.mjs` | `80db30edde701de29d858eb4d59748b27adfc93c` | added: check the Directory indexer anchor, contract marks, ordered observations and error filtering |
| `stdio-mcp/buyer/test/buyer/listing-coverage.test.mjs` | `b90609f739e7833bd886ea579397473393b68c59` | added: check deferred Listing titles and keep test modules out of source, build output and the package; then changed here: names every case whose missing modules all exist; then changed here: every Listing case runs in the buyer test glob, by name |
| `stdio-mcp/buyer/test/buyer/listing-reader.test.mjs` | `7c573c6ecd80324e55067bc778f8f3b6fa49bf6d` | edited: separate the offline reader cases from listing.test.mjs, retaining the assertions for Standard vectors, anchor checks, duplicates and failure causes; then changed here: load the real Listing reader, put the identity, revocation, rail and price cases first and check the rail refusal and the price limit through the reader |
| `stdio-mcp/buyer/test/buyer/listing-real-protocol.test.mjs` | `338f13552dfd13db4c84b8ca219aaebd9535090f` | added: check that no stand-in answers for the Listing reader or its protocol contract file, with a closed list of the files that use a loader hook; then changed here: names the two test files that came with the SDK 0.1.0-alpha.2 pin; then changed here: name the wallet lock test and its worker in the closed list |
| `stdio-mcp/buyer/test/buyer/listing.test.mjs` | `54b127a35fa8e1b71c42954e03c203165ef3fd1c` | edited: retain the Listing cases requiring real protocol answers, tools, server or purchase engine; then changed here: run them on the real server start with a simulated wallet, and check the support reasons |
| `stdio-mcp/buyer/test/buyer/offline-start.test.mjs` | `b22e5a3fc1cb71a413c29b91de6c9dcabe729a8b` | added: check listing terms, offline writes and fee units; then changed here: import the staged built files |
| `stdio-mcp/buyer/test/buyer/page-unit.test.mjs` | `08097fb2e6e9b75c11740e19f894cbe7b2b33653` | edited: from `test/buyer/page.test.mjs` (blob `a0d3037f267f0c6daa58ec4460e0c6e0df1e3da0`) and `test/buyer/sweep-regressions.test.mjs` (blob `2e273b4e4b954791d80cabce3f60e0690a7b62e0`). Extracted approval and fixture cases with coverage for listener lifetime, competing decisions and bounded fixture reads. |
| `stdio-mcp/buyer/test/buyer/page.test.mjs` | `23c83712d712e934e8717684adcf0498b0bd37ba` | edited: from the contributed buyer source (SHA-256 `e3ba9cc278819f4dce37de6a929b5d11cf30d4dbfad907199080a4d09d302773`), use prepared pages and verify each decision through the engine. |
| `stdio-mcp/buyer/test/buyer/pty-child.test.mjs` | `9461ae2bc081b13f128173a4991b3d63091972df` | added: drive the CLI over pipes and observe terminal decisions and simulated effects. |
| `stdio-mcp/buyer/test/buyer/public-imports.test.mjs` | `dd93b0b8c803f93eb77961e6b597b8b81a7ed5fe` | added: check public module loading, fee bindings, the copied job ID pattern and failure manifests; then changed here: check the funded gate and public wallet exports |
| `stdio-mcp/buyer/test/buyer/purchase-room.test.mjs` | `504b6aa9a1479bb52301a4e0946db81e367244f9` | added: tests that a purchase starts and pays only with room to finish, at both journal bounds to the byte |
| `stdio-mcp/buyer/test/buyer/runtime.test.mjs` | `55ba2cd4946bd3c659911bd0abb52f28b4de1bf0` | edited: from `test/buyer/runtime.test.mjs` (blob `ef8ceae9a47e448d0e5aa110be4f265461d0b23a`). The tests use the production admission and wallet actions, reserved origins, a local journal and a recording chain reader; then changed here: import the staged built files; then changed here: check that the wallet receives the state directory |
| `stdio-mcp/buyer/test/buyer/signer-world.mjs` | `1e506d67efa1a01d2aeac692f1757180073df1ef` | added: the approval guard over the real journal, lane, stop checks and installed wallet, for the signer tests |
| `stdio-mcp/buyer/test/buyer/signer.test.mjs` | `62a97d04be601f6941c4de623b6b62a4da3017d1` | added: tests of the approval guard with an installed wallet session and a counted key; then changed here: a step whose clocks move apart, and the approval check with a named owner |
| `stdio-mcp/buyer/test/buyer/seller-data.test.mjs` | `15168054c4cabd35bcbe480ed2c2641ce0259016` | added: compare the seller text formatter with the established one on fixed answers, for marks, hidden characters, long, deep and cyclic values, throwing getters and the number of children read |
| `stdio-mcp/buyer/test/buyer/stdio.test.mjs` | `c91fe5c8f887fac479e33f57e88ac52c4d49d188` | added: direct registrations and handler tests using the tool names and calls from the contributed stdio tests (SHA-256 `792a53c7916de0d5f9d6ef9fda27950507aba6b7482167b846432e5ab8d44a48`). Exercise the real CLI, mode selection, status, deadlines and reader binding. Check malformed input and the published schemas of all four tools. |
| `stdio-mcp/buyer/test/buyer/storage-copy.test.mjs` | `542293d6604d174d87f0f1c3f2a6933c69001a98` | added: tests of the staged storage transaction module; then changed here: covers every staged built file |
| `stdio-mcp/buyer/test/buyer/sweep-regressions.test.mjs` | `dc647db5c5b930eec0e7f165d4063953cc865b99` | edited: from the contributed buyer source (SHA-256 `c1480d5a4ff90d438be4bb3c97069270e6233e828cb57f0dec705695b0d25012`), exercise the public engine, local admission, Directory and funded hold; then changed here: load the real Listing reader. |
| `stdio-mcp/buyer/test/buyer/wallet-integration.test.mjs` | `689022f008fb76752a79cb622dae660891891070` | added: the public wallet with its real journal, ledger, guards and lane; then changed here: the order and failures of disk saves, and a missing daily limit |
| `stdio-mcp/buyer/test/buyer/wallet-intent.test.mjs` | `8e0e08b377712bc2a93d28bda238282c8c187753` | added: check each member of an Agreement storage creation against the approved fields, including a changed program name or storage address on its own; then changed here: import the public wallet directly; then changed here: a wrong hash of the CREATE payload is refused; then changed here: import the staged built files; then changed here: a price one OS above the maximum reserves nothing |
| `stdio-mcp/buyer/test/buyer/wallet-journal.test.mjs` | `0954641e435035b7f9d01bb2bf7040452dbae63a` | added: reopen, lock and refusal cases of the wallet journal, and that every paid action refuses without opening the keystore; then changed here: import the public wallet directly; then changed here: check a stop between opening the journal and saving the marker; then changed here: expect the shared text of a taken lock from both servers |
| `stdio-mcp/buyer/test/buyer/wallet-seam.test.mjs` | `e3e532888066710aa334485f3c252793ec0b16dc` | added: offline checks for purchase-only wallet actions, budget checks and journal recovery; then changed here: the import check also allows the purchase record and the Directory patterns; then changed here: import the staged built files; then changed here: the protocol contract file exports the price limit and the support check only; then changed here: check retained reservations, fee limits and the order of the lock and marker; then changed here: expect the shared text of a taken lock, and allow the built settings module in the import check |
| `stdio-mcp/buyer/test/buyer/wallet-worker.mjs` | `45fab1986f92eb35f810cd1e45824253d5de259a` | edited: from `3540f0975beaf6944b25a182be41ae8c316e1ad4` at `stdio-mcp/buyer/test/buyer/wallet-worker.mjs` (source SHA-256 `a74ff651d0288911af6e8caec6eb186d5f74bd657b3e9f5a54633754f95a661e`). The fixture builds an Agreement with the storage helper and records its approved hashes and size; then changed here: derive the fixture fees from the offline ceiling; then changed here: run a reservation or rollover in its own process and stop it at a chosen write; then changed here: import the staged built files |
| `stdio-mcp/buyer/test/buyer/wallet.test.mjs` | `89987880955eab1e653a8826fd536b19feb7f718` | edited: from `3540f0975beaf6944b25a182be41ae8c316e1ad4` at `stdio-mcp/buyer/test/buyer/wallet.test.mjs` (source SHA-256 `0e60be469fc4a184511bf4eb519c760080c8ec567f6fbedd395220fd520a9287`). The runtime test omits unused imports and an unused fixture that wrote a different journal format; then changed here: exercise the public wallet directly, including the cap, marker and funded refusals; then changed here: import the staged built files; then changed here: check the wallet surface, marker and storage reserve |
| `stdio-mcp/buyer/test/fixtures/activation-held.mjs` | `80698ccffff3f025ac4e8225436ab36ec3053ab1` | added: the held activation value for a test process |
| `stdio-mcp/buyer/test/fixtures/activation-testnet-tp1.mjs` | `af065269d28705c332fcc88fafdd0d1a07a3dfa5` | added: the testnet activation value for a test process |
| `stdio-mcp/buyer/test/fixtures/client-hold-open.mjs` | `8864c0ef5ba78a1f4ba925503d7c4dec2ee249f9` | added: the client's testnet admission value for the isolated fee test |
| `stdio-mcp/buyer/test/fixtures/fee-ceiling-client.mjs` | `25d0e3e482872fa6447b719e7514477afbad8217` | added: the fee ceiling value for the isolated fee test; then changed here: forward the other client exports |
| `stdio-mcp/buyer/test/helpers/activation-hook.mjs` | `7ed315234535cdd13e44731595997efd3242ebd8` | added: selects an activation fixture in a test process only |
| `stdio-mcp/buyer/test/helpers/client-hold-hook.mjs` | `6fe05052fe2192a042c7b45834df01fe42a25d8b` | added: opens the installed client's known purchase switch in a test process only |
| `stdio-mcp/buyer/test/helpers/fee-ceiling-hook.mjs` | `fd3df430acb7027d912716c5525cca9b266f7d79` | added: supplies the fee ceiling fixture in a test process only; then changed here: allow the fixture to import the client |
| `stdio-mcp/buyer/test/helpers/fee-only-child.mjs` | `cf3b329a15625272c1e95ed48f50597453de6f4c` | added: prepares one purchase in the installed client and reports whether the fee check passed; then changed here: the purchase carries native Agreement terms; then changed here: the payment fixture keeps the signed CREATE charge |
| `stdio-mcp/buyer/test/helpers/wallet-spies.mjs` | `87c7da210768166876027d6b6b2bb2bdb6d33132` | added: observers for what the wallet builds from, in a test process only |
| `stdio-mcp/buyer/test/installed/install-archive.test.mjs` | `0b269ba209aadabdf41f9c9f4151528c01b66b6b` | added: compares an installed core with the approved archive and its `./wire` export; then changed here: compares the client and node archives too, and checks the installed client's fee ceiling, purchase admission and identity presentation; then changed here: the approval rules of a seller-held session; then changed here: the core and client archives of the SDK with the 18 DEM total limit; then changed here: the SDK archives include the delegated purchase approval reader and wallet release before signing, and the tests check approval before signing and the total fee after CREATE; then changed here: the archives of SDK 0.1.0-alpha.2 |
| `stdio-mcp/buyer/test/installed/purchase-floor.test.mjs` | `3d0544e24f893e18e61d2bdecd2090ec1f81004e` | added: check the runtime refusal before state access on Node 20; then changed here: supply the state directory |
| `stdio-mcp/commands/demos-attest.md` | `02bdbc279d52aaac7171e83bb508dacfc3e3227b` | verbatim |
| `stdio-mcp/commands/demos-balance.md` | `826440407f8fc34e3838fcc56fd98abd217a70a4` | verbatim |
| `stdio-mcp/commands/demos-buy.md` | `88ae81ae7d279a3ba2c1b4634b4e75648cc09d74` | verbatim |
| `stdio-mcp/commands/demos-find.md` | `fb0d337f056e7c252306b6a28963876422435027` | added: searches the public Directory and checks the signed Listing the user picks; an empty page is reported from its `withheld`, `cursor` and `total`; then changed here: `withheld` and `cursor` are also reported when hits are shown, an error from the listing check is reported as not checked, and the rules for a hit marked `revoked` agree; then changed here: a withdrawn hit is reported before its decision, and other hits start with their decision |
| `stdio-mcp/commands/demos-onboard.md` | `7c2f187772845f801d0cced18a967a0c52442a2c` | verbatim |
| `stdio-mcp/commands/demos-verify-receipt.md` | `3859eb3b0c8375a3e08cff9d0d733e87b0a3c47e` | verbatim |
| `stdio-mcp/docs/MANDATES.md` | `ddfa22924388adcc07fc785ab870aebc1e3b6631` | verbatim |
| `stdio-mcp/docs/thin-plugin-workflow.yml` | `85a45bda45249bfa87b51e6b4eb1f23692826681` | added: an example of the pending checker job, written fresh; it is not an installed workflow |
| `stdio-mcp/docs/thin-plugin.md` | `1d17caa26f61f98f0e6fa40bba8cb5f6d5c6f59d` | added: the guide to the purchase-path checker, written fresh from the checker's source; then changed here: describe when a pinned SDK archive counts as a package |
| `stdio-mcp/package-lock.json` | `f88678a486eed8270f1624659965f42dfe3bf980` | changed here after a verbatim import: declares ajv, which a Directory unit test imports, as a devDependency; then changed here: core, client and node by exact version, demosdk 4.0.35 and the avsc override; then changed here: the core and client archives of the SDK with the 18 DEM total limit; then changed here: the SDK archives include the delegated purchase approval reader and wallet release before signing; then changed here: the archives of SDK 0.1.0-alpha.2; then changed here: axios 1.21.1 and follow-redirects 1.16.3 |
| `stdio-mcp/package.json` | `103f7b3c623ac8196ed108f84a4c0bb2a915a813` | changed here after a verbatim import: add the buyer test command with per-title failure checks. The buyer tests stage the built storage transaction module first.. Add the buyer launch command; then changed here: every command that runs buyer code stages the built files first; then changed here: ship the buyer guide; then changed here: pins SDK 4.0.35; then changed here: pins SDK 0.1.0-alpha.2 |
| `stdio-mcp/scripts/launch.mjs` | `dce5b8037684221b23a52eabcd7928d8bef33ef6` | changed here after a verbatim import: quotes the plugin folder for a POSIX shell in the missing-build command |
| `stdio-mcp/scripts/thin-plugin.config.json` | `8fbdbfb17ca401ab0ad80b186b7881b577aaf95c` | changed here: locate the two optional discovery tools in their registration module.; then changed here: the SDK archives used by both plugins; then changed here: the SDK archives include the delegated purchase approval reader and wallet release before signing; then changed here: the archives of SDK 0.1.0-alpha.2 |
| `stdio-mcp/skills/demos-onboard/SKILL.md` | `913f8094cbb7852c1b9f73acf4a6f27bfc311e6d` | verbatim |
| `stdio-mcp/skills/demos-safe-flow/SKILL.md` | `0f73a1740f64355ed641c0713465207c2279599c` | verbatim |
| `stdio-mcp/src/amount.ts` | `85820ceb4cd07d5908d3f19ea3174cd1dbbe42c5` | verbatim |
| `stdio-mcp/src/approval.ts` | `49717c3bfa9dd850d78f649cc88f790edd1832ff` | verbatim |
| `stdio-mcp/src/chain.ts` | `777fba833ae1f960bbd2bb05e9d8efd278266468` | edited: comment no longer points to a document that is not carried; then changed here: each broadcast poll gives its status read and execution read one 10-second window, never later than the outer wait, and the execution read goes through `execution_read.ts`; a transaction lookup keeps the node's own error reply, and one that throws is an error, not "not found"; then changed here: an error reply to the execution read of an included transaction is reported as a failed read; the listed DACS messages are signed as exact bytes |
| `stdio-mcp/src/config.ts` | `364f8720f808520fe266ce1384accc8d7ae95a8e` | edited: no built-in RPC or faucet host (reserved .invalid placeholders); testnet host list empty (testnet writes are refused); refusal message names no opt-in; behaviour change: testnet writes off a known testnet RPC are refused even with the mainnet opt-in; then changed here: check the purchase lock at both paths and check the marker again after the lock; then changed here: pass over the lock of the current call only, and give both servers one text for a taken lock |
| `stdio-mcp/src/confirm-text.ts` | `2455d73648c54fb36a56b1f062cada9d21d051db` | verbatim |
| `stdio-mcp/src/confirm.ts` | `23e0eea697daf0ab5f46e7448122261fc2a54d64` | verbatim |
| `stdio-mcp/src/dacs/agreement.ts` | `4fa41505e8564520a43a6059825b88c13c1919fb` | verbatim |
| `stdio-mcp/src/dacs/jcs.ts` | `7bf1b3801113ed690d7c3797e8b6ff2054d95db0` | verbatim |
| `stdio-mcp/src/dacs/listing.ts` | `175ad3abe5885ce8297e1c566840e054b4c8f689` | changed here after a verbatim import: a presentation signature is checked only for a canonical key that is not of small order |
| `stdio-mcp/src/dacs/sig.ts` | `6e4bfe1c5d5ae41bf9ca4b5bd76024548e3dcacc` | changed here after a verbatim import: adds isUsableKey; domain signatures are checked only for a canonical key that is not of small order |
| `stdio-mcp/src/dacs/verify.ts` | `626d37f81ed38a73086de24e4b8ce95620c88b5c` | verbatim |
| `stdio-mcp/src/execution_read.ts` | `232b08256151916af12012e9f38384638256c66b` | added: the broadcast execution read, posted to the configured RPC with a byte cap before decoding, a deadline and redirects refused |
| `stdio-mcp/src/http_transport.ts` | `316faaa22aeb893f8f83bb167f4752ffe895dcfc` | verbatim |
| `stdio-mcp/src/index.ts` | `86acbed88d3bf9c69ff76c6d3ca1931d7cc3ba53` | verbatim |
| `stdio-mcp/src/json.ts` | `07614f5b83300adf9f896d073bd1dd71d39fd422` | verbatim |
| `stdio-mcp/src/keyless.ts` | `f0391f4b3c7202dc35e54c6f104c58b1d417ff04` | verbatim |
| `stdio-mcp/src/keystore-lock.ts` | `3885309ce2ef9f03ea94f195d0af803a05b43431` | added: the wallet lock a call holds while it uses a keystore: saved before the work, removed only while it is still the same file, with a failure shown |
| `stdio-mcp/src/keystore.ts` | `791b33b25fe8e29e92857b346965533228813d65` | verbatim |
| `stdio-mcp/src/log.ts` | `9164ef9bd5557aaa34ca0983806f12ed019a8728` | verbatim |
| `stdio-mcp/src/mandates.ts` | `55fb569fe0137cc5d8a20c5e816ceb8cd1bff2a1` | verbatim |
| `stdio-mcp/src/onboard.ts` | `1dc8c039850e65440237fdb528e346afcec837e0` | changed here after a verbatim import: re-check STOP/KILL before wallet creation and after address lookup; then changed here: sign the proof text under the wallet lock, and name a wallet in use as its own step |
| `stdio-mcp/src/prepare_core.ts` | `70d5ac863b27c7103f8a230ab3db8cc65d472a57` | verbatim |
| `stdio-mcp/src/receipts.ts` | `3fb97e6ebe93a840a1df422d5ba6917b1c9d3578` | verbatim |
| `stdio-mcp/src/secrets.ts` | `ca0c3736baf1961a77fab94f9db8844749de64f5` | verbatim |
| `stdio-mcp/src/server.ts` | `f85aa64b542c81a52b72de541d1b81deffd364eb` | changed here after a verbatim import: share the existing STOP/KILL marker predicate with onboarding; then changed here: a refused release does not replace the reason why nothing was sent, and after a sent payment the answer says when the clock kept its reservation open; then changed here: hold the wallet lock from the checks before the signature until the result of the send is known |
| `stdio-mcp/src/spend.ts` | `a4e5a8db83f9c230a2789702fc7b13aeec2c2399` | verbatim; changed here: a day a stage moved off, or whose total was removed, takes no new debit; then changed here: a file that records a closed day has version 2, and releasing or settling waits while the clock is behind the charged day; then changed here: count both ledgers against the strictest limit and sync each debit before the journal links it |
| `stdio-mcp/src/storage_tx.ts` | `9b7dc80438415ec47d414e60bc668633f3ba1b74` | added: the storage CREATE helpers for one Agreement anchor (program name, address, static fee, the exact payload and its check against independently approved values) |
| `stdio-mcp/test/fixtures/listing-preserve-unknown-v0.1.json` | `6e64f1110858e005b52b2fe8559810bd41514943` | verbatim |
| `stdio-mcp/test/helpers.ts` | `d3268f22e3aa85f7436ee7788372c1b1cb5291cc` | edited: mock RPC uses a reserved .invalid host and counts as the known testnet as a test double |
| `stdio-mcp/test/integration/testnet-read.test.ts` | `c98ead67551b8f5e1f2233eae41e26cb973f5abd` | edited: RPC comes from DEMOS_RPC_URL; the test skips without it |
| `stdio-mcp/test/live/testnet-write-cycle.ts` | `8d2fcf26bb53751e43eeba5bddc3c5ce69dd5df2` | edited: RPC comes from DEMOS_RPC_URL; the driver skips without it |
| `stdio-mcp/test/thin-plugin-inventory.test.mjs` | `f904f8731451dc69b55439a0779b823feedb9032` | changed here: check the optional module for each buyer tool; then changed here: compare the checker guide and its example workflow with the checker.; then changed here: the SDK archives used by both plugins; then changed here: the SDK archives include the delegated purchase approval reader and wallet release before signing; then changed here: the archives of SDK 0.1.0-alpha.2 |
| `stdio-mcp/test/unit/alignment.test.ts` | `93121f7475c19cd5b5e7db79fdb9bde9331a1c49` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `stdio-mcp/test/unit/buyer-stage-key.test.ts` | `995570142d7663f3a4c82c879f2d4e167a568e9d` | added: tests that the buyer's reservation keys match the spend ledger's |
| `stdio-mcp/test/unit/confirmation.test.ts` | `f640b29fe6ecd72a4adf79995e9317e04ee6fc5a` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `stdio-mcp/test/unit/dacs.test.ts` | `2c47ef0f00fedf5574f4507966d56e211d856931` | edited: comments and test names: internal review and process references removed; no behaviour change; then changed here: a test added for ordinary, wrong-message and small-order keys on a domain signature |
| `stdio-mcp/test/unit/directory.test.ts` | `bf9a2096f5d6f36108cf078536d87c053af0ed82` | edited: use the Directory storage-program kind for Listing and revocation marker test anchors |
| `stdio-mcp/test/unit/guard.test.ts` | `21da5541cc58f8fce07313f3c4b821d411134a33` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `stdio-mcp/test/unit/keyless-http.test.ts` | `9574b7eaceef3f45a1f00da924317a4532234dbf` | verbatim |
| `stdio-mcp/test/unit/keystore-and-reads.test.ts` | `d8e40a28f796868c2cd55a0b34f4eb8cb60f67d2` | verbatim |
| `stdio-mcp/test/unit/keystore-lock.test.ts` | `fad31fd01002493d40e97216c283de969b253038` | added: checks of the wallet lock for each signing path, each result, changes before the lock, faults, linked folders and two payments at once |
| `stdio-mcp/test/unit/launch.test.ts` | `b3c826103b693cfd67228ce94f92fbe8e0f142b5` | added: checks the missing-build command from paths containing spaces, quotes and shell metacharacters |
| `stdio-mcp/test/unit/listing.test.ts` | `908e337450b6cf3030ff97bd4d039550f601a43a` | changed here after a verbatim import: tests added for ordinary and small-order keys on listing and presentation signatures; then changed here: a test added for the SDK wallet signing the presentation and then the listing |
| `stdio-mcp/test/unit/no-key-leak.test.ts` | `7d28d7c24e969954ae11bb97ab45facb77cdeb3c` | edited: comments and test names: internal review and process references removed; no behaviour change |
| `stdio-mcp/test/unit/onboard.test.ts` | `faf961b7f1289967005118d4eafaca86c4f52cc1` | edited: expects the reserved faucet placeholder; the faucet refusal case uses an explicit mainnet setup, since unlisted testnet RPCs no longer take writes; changed here: add STOP and KILL races during address lookup |
| `stdio-mcp/test/unit/prism.test.ts` | `a7a82d5b508cbe4083ce90131de0cfa39b40ff16` | edited: comments and test names: internal review and process references removed; no behaviour change; then changed here: a header comment reworded to neutral text; no behaviour change |
| `stdio-mcp/test/unit/spend-and-policy.test.ts` | `a09d4216aa0fb24ad6335f0872073f1118957f74` | edited: testnet RPC example replaced by a reserved .invalid host; adds the sanitized-defaults guard test; adds a regression check that the mainnet opt-in does not open testnet writes |
| `stdio-mcp/test/unit/workflow-pins.test.ts` | `b26d61061a24bfd5812d1e0d79d7a0eb0f19bc5d` | edited: header comment: internal identifiers removed; skip message and comment reworded; then changed here: the skip wording says "without the workflow file"; then changed here: lists the cache action's pin and counts each action's uses |
| `stdio-mcp/test/unit/workflow-settings.test.ts` | `2db2fcb4d76998c5e6d0515009a7667362098361` | edited: header comment: internal identifiers removed; skip message and comment reworded; then changed here: the shared-input path filters and the SDK input validation step are expected, with two refusal cases; then changed here: the `npm run test:thin-plugin` step and its script are expected, with a refusal case for dropping the step; then changed here: checks the SDK archive steps, and CI claims against the lint and buyer workflows; then changed here: the push filter names main and phase0-completion, with a refusal case for every branch; then changed here: expects the seed script |
| `stdio-mcp/tsconfig.json` | `3cf94395ce469d74d6c8ba7abcb763df04e51863` | verbatim |
| `test/ci/carry-state.test.mjs` | `c485c97276f95617ca9aed75ff3bcd58696f1f43` | added: tests of the public-content gate and of the carried-file inventory; then changed here: SDK startup with purchases off |
| `test/ci/claude-install.test.mjs` | `beae889edc2a3426d946f7929442f24bd25e7b3a` | added: tests of the root marketplace, the plugin manifest and the `/demos-find` command |
| `test/ci/root-script.test.mjs` | `1113534311581054298466b4a169d518b8afc40b` | added: tests of the public-content gate and of the carried-file inventory |
| `test/lib/choice.test.mjs` | `e3da47464d80468f0bd91aea5ce66b60ad5fead0` | added: tests of the public-content gate and of the carried-file inventory; then changed here: check structured stdout and status without requiring empty stderr; then changed here: import check reports |
| `test/lib/gate-fixtures.mjs` | `15fc902de738192ad80d8407151acc66115094fe` | added: tests of the public-content gate and of the carried-file inventory; then changed here: isolated Git environment for fixtures |
| `test/public-gate/address.test.mjs` | `9daeaa6f05a86bb8b6062d738b1e2ef3621e0907` | added: tests of the public-content gate and of the carried-file inventory; then changed here: the reviewed chunk and its token lines follow the bundle of SDK 4.0.35 |
| `test/public-gate/check-report.test.mjs` | `982e2aeedfaf03082be7207e3aadf63d1d13a6c2` | added: tests of the public-content gate and of the carried-file inventory; then changed here: scanner identity in report diagnostics |
| `test/public-gate/engine.test.mjs` | `bf73b5dc16e223b19bf29d78d69c7c3e7cf14d1b` | added: tests of the public-content gate and of the carried-file inventory; then changed here: `.py` and `.exp` files in the classification test |
| `test/public-gate/eval.test.mjs` | `9d9434860141cdc1e4aedfecc1450cb3cd0c874c` | added: tests of the public-content gate and of the carried-file inventory; then changed here: the generated-file list follows the bundle of SDK 4.0.35 |
| `test/public-gate/history.test.mjs` | `02c8e85df49516e78286496ccd564d1ded56d05f` | added: tests of the public-content gate and of the carried-file inventory; then changed here: history message line numbers |
| `test/public-gate/private-list.test.mjs` | `617318029f41523c86ea292051f70d5b5e22dabf` | added: tests of the public-content gate and of the carried-file inventory; then changed here: shared deadline for private list queries |
| `test/public-gate/private-matcher.test.mjs` | `29a85b25c38b7d568190dd59ec51c90107c6abf1` | added: tests of the public-content gate and of the carried-file inventory; then changed here: scan deadline around the case folding table |
| `test/public-gate/private.test.mjs` | `26034bbb08bef947691def408362712b07034438` | added: tests of the public-content gate and of the carried-file inventory; then changed here: evaluation rule and parser checks |
| `test/public-gate/redact.test.mjs` | `4779ef1fb5bc438afaab34f0bcaebb2e2c408790` | added: tests of the public-content gate and of the carried-file inventory; then changed here: private match handling on refusal; then changed here: the output route of the SDK archive check |
| `test/public-gate/report.test.mjs` | `57c62e4cf100d60a399dcb6b66e6fe97fc35948a` | added: tests of the public-content gate and of the carried-file inventory; then changed here: combined report entry limit |
| `test/public-gate/text.test.mjs` | `7aa1008bade64dd28c10805fb1d257a464b18500` | added: tests of the public-content gate and of the carried-file inventory; then changed here: the stdio lockfile disposition rows follow its new blob and lines; then changed here: the lockfile dispositions follow the new lockfiles; then changed here: the lockfile dispositions follow the http-mcp lockfile with TypeScript; then changed here: the lockfile dispositions follow the locks of the new SDK pin; then changed here: the lockfile dispositions follow the SDK archives; then changed here: the lockfile dispositions follow the locks of SDK 0.1.0-alpha.2; then changed here: the lockfile dispositions follow the stdio and buyer lockfiles with axios 1.21.1 |
| `http-mcp/public/portal/embedded-wallet/runtime-chunks/chunk-2C5NSABF.mjs` | `cf04bdec0ada14aeee4e4de7116b46645213b729` | added: generated by `http-mcp/wallet-build/build.mjs` from SDK 4.0.35 |
| `http-mcp/public/portal/embedded-wallet/runtime-chunks/chunk-3JD52L77.mjs` | `cf04bdec0ada14aeee4e4de7116b46645213b729` | added: generated by `http-mcp/wallet-build/build.mjs` from SDK 4.0.35 |
| `http-mcp/public/portal/embedded-wallet/runtime-chunks/chunk-BML2JVMX.mjs` | `d3bd90143da01c5a7872bd3850ce05fb6f83891e` | added: generated by `http-mcp/wallet-build/build.mjs` from SDK 4.0.35 |
| `http-mcp/public/portal/embedded-wallet/runtime-chunks/chunk-GXSW4E6A.mjs` | `7b687354d0488cef64417f643bc275f899ca83ad` | added: generated by `http-mcp/wallet-build/build.mjs` from SDK 4.0.35 |
| `http-mcp/public/portal/embedded-wallet/runtime-chunks/chunk-H5XVR5LA.mjs` | `d1586b847578a10ebe4617908b42dd7a08f7b421` | added: generated by `http-mcp/wallet-build/build.mjs` from SDK 4.0.35 |
| `http-mcp/public/portal/embedded-wallet/runtime-chunks/chunk-MUNJXEFH.mjs` | `cf84237f13fb432bf0d8d1ec3936910c1444317a` | added: generated by `http-mcp/wallet-build/build.mjs` from SDK 4.0.35 |
| `http-mcp/public/portal/embedded-wallet/runtime-chunks/chunk-ODTVX7ZC.mjs` | `ebe0f98191fca5db134f62f7a85719939bd2b236` | added: generated by `http-mcp/wallet-build/build.mjs` from SDK 4.0.35 |
| `http-mcp/public/portal/embedded-wallet/runtime-chunks/chunk-PJAAA3Q6.mjs` | `a13630572f0ac944a00cac05fea9f93d9144e644` | added: generated by `http-mcp/wallet-build/build.mjs` from SDK 4.0.35 |
| `http-mcp/public/portal/embedded-wallet/runtime-chunks/chunk-PPJ7QY6A.mjs` | `4f7cbd20264be171d8116e8f7c1dc4ae829cb020` | added: generated by `http-mcp/wallet-build/build.mjs` from SDK 4.0.35 |
| `http-mcp/public/portal/embedded-wallet/runtime-chunks/chunk-QSVLQI3F.mjs` | `1ed8dafff24f8ac8e70bd268505da8b1ea82c226` | added: generated by `http-mcp/wallet-build/build.mjs` from SDK 4.0.35 |
| `http-mcp/public/portal/embedded-wallet/runtime-chunks/chunk-URFK6TWI.mjs` | `dc5ca022a58e834f760e59f1181d94d17ae9ba47` | added: generated by `http-mcp/wallet-build/build.mjs` from SDK 4.0.35 |
| `http-mcp/public/portal/embedded-wallet/runtime-chunks/chunk-X7ZGB7RP.mjs` | `58b7bdb1c70aeb06f34591e47d1badb6a0d07892` | added: generated by `http-mcp/wallet-build/build.mjs` from SDK 4.0.35 |
| `http-mcp/public/portal/embedded-wallet/runtime-chunks/chunk-YTA3QHX4.mjs` | `9fa82d6ce9ec3eee3b795844e39306531b103812` | added: generated by `http-mcp/wallet-build/build.mjs` from SDK 4.0.35 |
| `http-mcp/public/portal/embedded-wallet/runtime-chunks/chunk-ZSP3X36D.mjs` | `cf04bdec0ada14aeee4e4de7116b46645213b729` | added: generated by `http-mcp/wallet-build/build.mjs` from SDK 4.0.35 |
| `http-mcp/public/portal/embedded-wallet/runtime-chunks/entry-EUWZF7NH.mjs` | `9ae292c971e012d007a47ba75851059e75b23d52` | added: generated by `http-mcp/wallet-build/build.mjs` from SDK 4.0.35 |
| `http-mcp/src/sdk/approval-withdrawal.mjs` | `cf11adbc0a95ce63049dada5b1809c2010a70175` | added: save a withdrawn purchase approval and refuse its approval and payment |
| `http-mcp/src/sdk/seller-transport-inputs.mjs` | `f0553f933f1303366b462d0bc836dac015a68ccd` | added: the seller session policy of a buyer session and the refused endpoint proof |
| `http-mcp/test/approval-withdrawal-facade.test.mjs` | `a6eb3b678fa95c357f2edfbf852ab16c0a1c842d` | added: check the withdrawal and the seller session policy in the shipped composition |
| `http-mcp/test/approval-withdrawal-held.test.mjs` | `dcb7bc1f61405330c95f3802ae0b1f0bfe474442` | added: check the withdrawal while purchases are held or off |
| `http-mcp/test/approval-withdrawal.test.mjs` | `d270007f16b8746928edc6b5d36600ba47dde058` | added: check the withdrawal against a restart, a begin, an approval and a payment |
| `http-mcp/test/seller-sdk-proof-handoff.test.mjs` | `2aab7f93f9fe7b45e40af7cf03bc7472e03511a2` | added: check the seller origin and claim of delegated requests |
| `http-mcp/test/seller-transport-bindings.test.mjs` | `f00ffa33bdc3147db8c9d0863c715e0c9f7d20d1` | added: check one delegated seller transport for each buyer session |
| `http-mcp/test/seller-transport-inputs.test.mjs` | `535298beea3a6aa690d75efee167e43188169e16` | added: check the seller session policy |
