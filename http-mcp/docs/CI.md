# Plugin test CI

**State of this repository.** The workflow described below is
`.github/workflows/http-mcp-tests.yml`. `deploy/` (including `deploy/test/`) is
not carried here, and many test files cannot load (in a source checkout see `PROVENANCE.md`, "Not
carried"). `npm run test:ci`
runs every file under `test/`, browser files included; a file that cannot load
because a module it imports is not carried fails, unless the baseline holds a
`[carry-over]` entry for it (see "Carry-over entries" below). The
description below is of the source repository's CI; the counts of baseline
entries and runs it once gave are removed because they do not hold here.

The `http-mcp tests` GitHub Actions workflow runs on every pull request and push
to `main` that changes `http-mcp/**`, the workflow itself, `scripts/ci/**` or the
root `package.json` and `package-lock.json` (the shared validation tool and its
inputs). It runs on the
`ubuntu-24.04` host, with tests inside the digest-pinned Playwright 1.56.1 Noble
container declared in the workflow, Node `22.23.3` and npm `10.9.9`. Before that,
on Node `22.22.2`, it runs `scripts/ci/sdk-archives.mjs`, the one recipe that every
workflow uses. The script fetches the pinned `dacs-sdk` commit, installs and builds
it in the runner's temporary directory, packs the core, client and node packages,
and adds the published Demos SDK archive.
`sdk-input --prepare http-mcp --candidate-dir`
checks all four archives against the frozen lockfiles before
`scripts/ci/seed-sdk-cache.mjs` puts them in a fresh npm cache. The install then runs
`npm ci --ignore-scripts --omit=optional --no-audit --no-fund --prefer-offline`
with that cache in `http-mcp/` (the
optional cross-chain bridge packages of the Demos SDK are not installed), and in
`http-mcp/wallet-build/` without `--omit=optional` (the pinned Demos SDK the
embedded wallet's payment and broadcast tests need; esbuild's platform binary is an
optional package). Before each of those two installs the job runs
`node ../scripts/ci/sdk-input.mjs --prepare http-mcp` (the first time with the
candidate directory), and the `public-gate`
workflow runs `node scripts/ci/sdk-input.mjs --prepare root` before its root
install. A forbidden SDK input (a path, `file:`, `link:` or vendored spec or
resolution) fails that step with status 1 (`sdk-input-refused`); an input that
is unavailable or cannot be verified fails it with status 2
(`sdk-input-unavailable`). A registry URL with an exact version and integrity can
pass validation even while the registry returns 404. The candidate check also
requires local archive bytes matching each lock digest, so the HTTP MCP install
does not depend on those archives being published. The three SDK packages
`@kynesyslabs/dacs`, `@kynesyslabs/dacs-client` and `@kynesyslabs/dacs-node` are
pinned in `http-mcp/package-lock.json` by exact version and sha512, with no
`file:` path, no vendored archive and no bundled dependency. The package has
exact direct pins for `@kynesyslabs/dacs`,
`@kynesyslabs/dacs-client` and `@kynesyslabs/demosdk`. A tarball install keeps
those direct versions; its transitive ranges still resolve from the registry
because the tarball carries no lockfile. The root override keeps one Demos SDK
copy in this checkout's install. The job installs `expect` and `tcl-expect` at `5.45.4-3`,
resolving their dependencies only from Ubuntu's signed `20251020T000000Z`
snapshot with isolated apt sources and lists. The CLI payment and recovery tests
drive the purchase CLI on a terminal through that driver. Chromium and its system
dependencies come from the pinned container. Setup runs as root; the suite runs
as the image's `pwuser` (uid/gid 1001), with supplementary groups cleared and
umask `0022`, after giving that user the checkout and npm HOME. File ownership
and mode checks therefore run with ordinary user permissions. The workflow writes the container
digest, host image version, Chromium version and `expect` version to the summary
and the artifact (`test-results.runner.txt`), together with the test uid, gid and
umask. The checkout, setup-node and
upload-artifact actions are pinned by commit SHA (the `v4` commits the first
runs resolved), with the exact tag in a comment. The checkout uses the
default read-only `GITHUB_TOKEN` with `persist-credentials: false`; no additional
secret is needed. No server is deployed. Runtime configuration and write protections are
unchanged. These `v4` actions target Node 20, which GitHub has deprecated: it
runs them on Node 24 instead and warns. Moving to the next majors waits for a
change whose new SHAs can be checked against the actions' repositories.

The lockfile's SHA-512 pins cover the complete archive bytes, including file
modes and other tar metadata. Reproduce them with `scripts/ci/sdk-archives.mjs`:
its `PIN` holds the SDK commit, the Node and npm versions, the `022` umask and the
build and pack steps. The source install and the packs run no package scripts; the
script runs the three SDK builds itself. A digest mismatch is a
reason to inspect the build recipe and candidate archive, keeping the existing
lock integrity values as the comparison target.

The SDK source commit is typed once, in that `PIN`. The top-level
`dacsSdkSourceCommit` string in `http-mcp/package-lock.json` must name the same
commit. The source commit names the pack input; the SHA-512 values name the bytes.
The script fetches full history (no `--depth`) and checks the checkout's `HEAD`
against the pin. It then refuses unless the lockfile's `dacsSdkSourceCommit` is the
pin and every commit in `scripts/ci/sdk-required-commits.json` is in its history,
all before the source install. Each row of that list says in plain words what the
commit brings. This job restores no archive cache, so it always makes these checks.
npm may drop the custom key when it rewrites the lockfile; restore it,
or the comparison refuses before the install. A local candidate directory's
`MANIFEST.json` names the same commit as `sourceCommit`.

A change of the pin moves the script, all three plugin locks and the typed digests
in the tests together. It also adds the three records that leave the locks to the
list of earlier archives in `test/ci/sdk-pin-digests.test.mjs`, so one version
number never names two archives.

The four archives seed a dedicated temporary cache under the names the lockfiles give. `--prefer-offline`
can still request missing data from the registry; it does not disable networking
or relax integrity checks. Published dependencies still use the registry.

`npm run test:ci` discovers `*.test.mjs` files under `test/`, the only root,
excluding `fixtures/` and `helpers/` directories and
`test/dacs-loopback-fixture.test.mjs`, a shared fixture module that registers
no tests. It passes `--browser`, which adds `*.browser.test.mjs` files and
`browser/` directories; without that flag the runner leaves them out. A run
whose `test/` is missing fails at once. Each file runs sequentially in a separate
Node process, with `NODE_ENV=test`, and a 600-second deadline. A deadline kills the
entire process group; so does interrupting the run (Ctrl-C or `SIGTERM`), which
also removes the run's own `TMPDIR`. Files are
not run with `--test-force-exit`: it ends the process as soon as the last test
finishes, and results still on their way to the runner can be lost, so a file
can report fewer tests than it has and still succeed (a GitHub run
dropped tests from four files that way). A file therefore must exit on
its own; one that leaves open handles behind runs into the deadline and fails as
`[timeout]`. Some files today keep handles open for minutes after their last
test: in one GitHub run the slowest file took 262 seconds and the full
run 64 minutes; the job allows 180 minutes. The suites need `TMPDIR` set to a fresh directory you own
([TESTING.md](TESTING.md)): some tests read `process.env.TMPDIR` directly, and the
wallet extension mutant probe refuses anything but a private mode-0700
`TMPDIR`. GitHub's runner sets no `TMPDIR`, so a run without one creates a
private `dacs-test-XXXXXX` directory under the system temp directory and gives
it to every file and removes it when the run ends; a `TMPDIR` that is set is used as it is and left alone. Without this, a GitHub
run failed 39 tests in three files. JSON lines are written to
`test-results.jsonl`. Failed or timed-out
files retain TAP output, including assertion diagnostics and stacks, in
`test-results.jsonl.failures/<file>.tap` (path separators become `__`). Both are
uploaded in the same artifact even if tests fail. GitHub's step summary lists
totals, new failures, stale baseline entries and known failures that now pass.
Some existing package tests skip when their required artifacts are absent; the
results record those skips. The Chrome cases in non-browser files (the one
in `dacs-current-broker-interactions`, the one in `durable-wallet-journal`,
and `current-package-smoke`'s, which skips without a package tarball) run the
Chromium build that the locked
`playwright-core` pins (1.56.1: build 1194, Chromium 141.0.7390.37): the container
includes that build and the workflow sets
`DACS_TEST_CHROME` to its path, so they do not move with the weekly image's
`/usr/bin/chromium-browser`, which they use only when `DACS_TEST_CHROME` is unset
(as in a local run). If the browser stops working the cases fail; they do not
skip. The run step also sets `DACS_TEST_DOWNLOAD_PARENT` to a directory in
pwuser's `HOME`: the browser files that use
`test/helpers/overnight-acceptance-browser.mjs` fail without one outside `/tmp`,
and the other browser files put their downloads there too. The hosted runner's kernel and Docker still roll; the test userland and
browser bytes are fixed by the container digest. Updating the image, browser or
terminal driver is an explicit workflow/lockfile change. The Ubuntu snapshot
service and container registry must be available; setup fails if either is not.
See [Ubuntu's snapshot service](https://snapshot.ubuntu.com/) and the
[Playwright 1.56.1 image source](https://github.com/microsoft/playwright/blob/v1.56.1/utils/docker/Dockerfile.noble).

The gate fails on each failure absent from `test/known-failures.json`. Entries
match the relative file path and the test's full suite path: the names of its
enclosing `describe` blocks and its own name, joined with ` > ` (a top-level
test is just its name). Same-named tests in different blocks are therefore
separate entries. A known failure in a file does not excuse other failures in
that file. An entry excuses its test only when the failure's message or cause
matches the entry's `expect` (see [The baseline](#the-baseline)), so a known
name that fails for a different reason is a new failure. It also excuses nothing when its name belongs to more
than one result in the file (two tests with one name, a suite and a test, or a
test whose own name contains ` > `). Timeouts use the explicit name `[timeout]`;
abnormal process exits use `[process failure]` (including a file-level failure
that Node names after the file, which carries the file's exit status such as
`exit code 3`), and missing or inconsistent reporter results
use `[incomplete results]`. A file whose own process did not report its summary
(it crashed, was killed or exited early) is incomplete even when an earlier test
in it failed. What happens after the tests end is a `[process failure]` too,
even in a file that already has a failing test (where Node itself reports
nothing more):

- an uncaught exception or unhandled rejection that node:test reports as
  asynchronous activity after the test ended;
- an error that kills the process after its summary, for example one thrown in
  an `exit` handler, which leaves Node's `Node.js v…` fatal-error line on the
  file's stderr (the runner starts Node with `--extra-info-on-fatal-exception`,
  so `NODE_OPTIONS` cannot turn that line off);
- a file process that ends by a signal (`killed by SIGKILL`, `killed by SIGABRT`
  for `process.abort()`), or with an exit code other than the one its own
  summary gives, 1 when it is unsuccessful and 0 when it is successful
  (`exit code 9`, for example from `process.exitCode` or `process.exit()` in an
  `exit` handler). A failed suite whose own tests all passed (for example its `after`
  hook failed) leaves that summary successful and the file exits 0; a file
  without its summary is expected to exit 1 when a test failed. Node keeps
  this status on the file's own result even when it reports no failure for it.
  A file killed before its summary gets this beside `[incomplete results]`.

A late change that leaves the status a file would have had anyway, such as
`process.exitCode = 1` in a file whose test failed, is not a crash and is not
reported. These are separate failures, so an existing failing test cannot excuse
a timeout or crash. Malformed or duplicate baseline entries fail the run.

A baseline entry that matches no test also fails the run, as a stale entry: a
file that ran to completion did not report the test (passed, failed or
skipped), or, in a discovery run, the file no longer exists. A renamed or
removed test must leave the baseline in the same change, so an old entry cannot
hide a later test of the same name. Files that time out, crash or report
incomplete results are not judged for staleness. When files are selected
explicitly, only entries for those files are checked.

A known failure that passes also fails the run until its entry is removed, so a
fixed test cannot keep an unused allowance. Skipped tests are not reported as
passing. Do not add broad file-level exceptions.

## Run locally

From `http-mcp/`, with Node 22 and installed dependencies:

```sh
npm run test:ci
```

To select files or write results somewhere else:

```sh
node scripts/run-test-files.mjs . "$TMPDIR/results.jsonl" 600 \
  --known test/known-failures.json test/unit.test.mjs test/run-test-files.test.mjs
```

The known-file path is relative to the first argument (the project directory).
The results path is relative to the calling directory; TAP files are saved in
`<results-path>.failures/`. Omitting explicit files
runs the same discovery as CI; fixture files can be selected explicitly.

A local run is not GitHub's runner: cases that need Chrome, the npm registry or
other host facilities can fail locally and report as new failures. The baseline
describes the GitHub runner only.

## Install checks from the SDK candidate

`npm run check:package` and `scripts/check-embedded-wallet-package.mjs` install the
packed plugin into an empty project (`check-package.mjs` also replays the Dockerfile's
`npm ci`) without reaching a registry. Set `DACS_SDK_CANDIDATE_DIR` to a directory
outside the repository (one inside it is refused) that holds `MANIFEST.json`, the SDK
archives it lists with their sha512, and one `name-version.tgz` archive (`@` dropped,
`/` replaced by `-`) for every production package in `package-lock.json`. The check:

1. compares each archive's sha512 with the manifest (SDK) or the lockfile (all others);
2. serves the archives and their version metadata from a loopback registry and copies
   them into a fresh npm cache with `npm cache add`;
3. closes that registry and installs with `--offline --ignore-scripts --omit=optional`,
   so a missing archive fails and nothing falls back to another build;
4. compares the installed lockfile's integrity with the manifest and the frozen lockfile.

`test/candidate-pin.test.mjs` and `test/candidate-install-checks.test.mjs` use the same
directory; the cases that need the real archives are skipped without it.

## The baseline

An entry has exactly this shape:

```json
{
  "file": "test/example.test.mjs",
  "test": "describe block > the exact node:test name",
  "reason": "One-line explanation of the existing failure.",
  "class": "main-defect",
  "expect": "the failure's whole message, or a stable part of a one-line message"
}
```

`expect` comes from the GitHub run's results (`failures[].error` and `.cause`).
A message of several lines (an assertion diff, a list of problems) is matched
only by an `expect` equal to all of it, newlines included, so an added or
changed line, such as a second payment in a `{ creates, payments }` diff, is a
new failure. A one-line message is matched by an `expect` it contains: use the
whole message where it is stable, and otherwise the part that names the cause,
leaving out host paths, times and counts that can vary. A multi-line message
whose text varies between runs cannot be baselined; fix the test or its cause.
For `[timeout]`, `[process failure]` and `[incomplete results]` the runner
writes the message itself (for example `exit code 1`, `killed by SIGKILL` or
`no per-file test summary`). A late exception or rejection carries node:test's
diagnostic, which names the error; an error after the summary carries only
`uncaught error after the file's summary (see the TAP stderr)`, so an entry
with that text would excuse any such crash of its file: fix it instead.

`class` is one of:

- `main-defect`: the test or the code fails on `main` itself, on any host;
- `environment`: the GitHub runner lacks something the test needs that neither
  the image, the workflow nor this repository's pinned dependencies can provide
  (an unavailable external test input). A pinned dependency or an image package
  is installed by the workflow instead;
- `browser`: a browser case inside a non-browser file that fails on the GitHub
  runner because of the browser.

Only failures that happen on the GitHub runner belong in the baseline. A case
that fails only on a developer machine or in a sandbox (no Chrome, no npm
registry) stays out, so that a real regression of it on GitHub is not hidden.
The same holds for a case that failed only under parallel load: CI runs files
one at a time. Each entry needs evidence: a failure in a GitHub run, or, for a
case GitHub has not run yet, a failure that reproduces in sequential runs on
`main` itself from a cause the GitHub runner shares (a defect in the code or
the test, or something the runner lacks too).

In the source repository the baseline came from a full no-baseline run of every
discovered file, checked against a GitHub run, and a full run had to match every
entry with none stale. That is not the case in this repository (see "State of
this repository" above). Count the discovered files with the runner's discovery
rules. This file states no count, since every new test file would change it;
print the current numbers, browser files included and then without `--browser`:

```sh
node --input-type=module -e "import { discover } from './scripts/run-test-files.mjs'; console.log(discover('.', 'test', true).length, discover('.', 'test').length)"
```

### Carry-over entries

A file that cannot load because a module it imports is not carried ends with
Node's fatal-error diagnostic and no test. The runner reports it as one
`[carry-over]` failure naming the missing module, instead of `[process failure]`
and `[incomplete results]`, only when all of this holds: the file did not time
out or end on a signal, no test in it started and it printed nothing to stdout,
it has no other failure, and the reporter found exactly one missing module, with
nothing else on the file's stderr, whose path inside `http-mcp/` equals the
`expect` of the file's entry. Such an entry has `"test": "[carry-over]"` and
`"class": "carry-over"`, and its `expect` is that path (for example
`src/missing.mjs`), not a message. Nothing else is excused: another missing
module, an `ENOENT` from reading a file while the module is evaluated, an
assertion failure, a timeout, a second fatal error, any other line the file
wrote to stderr or any line it wrote to stdout all stay failures. When the file
loads again its entry fails the run as a known failure that now passes, and is
removed.

`test/known-failures.json` holds 232 entries: 181 carry-over entries, the
seller-disposition payment-path case and 50 other `main-defect` entries.

- The seller-disposition case was recorded in the source repository as
  observing 7 CREATEs instead of 5. That entry does not describe this
  repository. Its test file needs modules that are not carried, so it fails at
  load here and the entry excuses nothing; the file also has a carry-over entry,
  which is the one that matches. The entry stays because
  `test/run-test-files.test.mjs` reads it.
- The `main-defect` entries are tests in files that load since `src/app.mjs`
  boots with SDK purchases off. Each reason names the cause: a purchase or
  listing verification that the off composition refuses, a chain read its
  chain reader does not make, a module or deploy file that is not carried, or
  served bytes pinned while the file could not load.

The baseline is not a list of the failures in this tree, which are far more
numerous.

### Auditing deferred tests

The runner's `--events test-events.jsonl` writes one line per file with its exit
code and pass, failure, skip, todo and cancellation counts for each full title.
CI uploads this file and runs `node scripts/audit-deferred-passes.mjs test-events.jsonl`
after the test gate passes. Regenerate the file for each run. It carries no SDK identity.

The baseline is the frozen copy in `test/fixtures/deferred-pass-allowlist-frozen.json`
with the entries in `deferred-pass-revisions.json` applied in order. The working
allowlist must match that result. The audit rejects extra entries under current
or retired registry labels listed in `SEGMENT` in the audit script. Each listed
test still in the registry needs one failure and a recorded exit. Each removal
needs one pass. No other outcome for that title is allowed in either case.

- A keeps every row, including the browser tests that stay in all states.
- B removes some delivery or handoff rows. Their file may exit 1 only if a remaining
  registry failure explains it and all failures and cancellations are still listed.
- C removes all eight delivery and handoff rows under the same exit rule.
- D also removes the optional recovery group, when present.
- E then removes one or more complete groups of client tests, grouped by file.
  Without a recovery group, E follows C. Recovery and client removals require exit 0.

### Switch-on tests at the pinned SDK

The switch-on tests (`test/switch-on-*.test.mjs`, `test/composition-sdk.test.mjs`,
`test/composition-sessions.test.mjs`) call `createApp` directly with SDK
purchases on, because they need a scripted node and a hand-built config. The
node is a double on an `.invalid` origin. The pinned client admits a verified
`testnet-tp1` binding and rechecks authority on each action. Purchases default
to off. With the switch on, a new approval still requires the passive evidence
reader. The tests check that its absence stops preparation before a purchase
is stored. The host also holds the paid path (`src/sdk/purchase-hold.mjs`);
tests that look behind the hold lift it for their own process. The pinned
client supplies the
evidence-recorder subpath; the recorder lookup rows that need a missing or
broken subpath use a stand-in namespace or a module hook.
`test/sdk-purchases-bin.test.mjs` runs the installed server bin with the switch
on over a scripted node on real HTTPS at `127.0.0.2`, trusted through
`NODE_EXTRA_CA_CERTS`. The Agreement CREATE tests exercise the installed wallet
bridge separately. A verified receipt alone cannot release a native payment
that the transport never issued.

### Tests owned by the P303 cards

These tests guard approval, custody, seller-evidence or no-resend behaviour. Four
plan cards, P303a to P303d, own them; each card ports its tests at the public SDK
boundary. Each of the thirteen files below is kept as it is: not skipped, not
changed and not excused as dead. Each has a carry-over entry in
`test/known-failures.json` (see "Carry-over entries"), because each stops at load
on one module that is not carried; the entry names its card, and that card's PR
removes the entry. None of the thirteen fails without an entry.

- P303a, `test/seller-policy-delivery-evidence.test.mjs`: seller policy holds concurrent full debits across approval instances that share a ledger. Entry for `src/dacs/seller-agent.mjs`.
- P303a, `test/devnet-operator-approval-tty-stop.test.mjs`, two cases (terminal approval prompt and stop, and a late approval after stop): the file was deleted earlier with the demo operator it drove, so it has no entry and nothing fails today; card P303a re-creates the two cases.
- P303b, `test/buyer-chain-readback-unit.test.mjs`: the buyer-chain-readback switch (default off, strict off/on) and a bound Deliverable read back with the Listing seller as the only expected writer. Entry for `src/dacs/buyer-chain-readback.mjs`.
- P303b, `test/operator-session-lifecycle.test.mjs`: a restart with open access off retires existing keys at startup and periodically, reports failures and keeps delegation disabled. Entry for `src/devnet-demo/operator-sessions.mjs`.
- P303b, `test/seller-session-concurrent-recheck.test.mjs`: a recheck that started before a concurrent one retained the answer cannot erase that answer. Entry for `src/devnet-demo/operator-sessions.mjs`.
- P303b, `test/seller-session-delayed-evidence.test.mjs`: a delivery verified after delayed evidence publication still retires its key after the grace period. Entry for `src/devnet-demo/operator-sessions.mjs`.
- P303b, `test/seller-session-final-readback.test.mjs`: absent, rejected and unavailable fresh reads clear the current delivery, and restoration recovers it. Entry for `src/devnet-demo/operator-sessions.mjs`.
- P303b, `test/seller-session-key-secrecy.test.mjs`: an unreadable key record is reported with fixed text only, and the sweep never copies key bytes to stderr. Entry for `src/devnet-demo/operator-sessions.mjs`.
- P303b, `test/seller-session-late-recheck.test.mjs`: a late successful recheck with a seller-signed CREATE of another artifact keeps the retained answer. Entry for `src/devnet-demo/operator-sessions.mjs`.
- P303b, `test/seller-session-legacy-operator.test.mjs`: a legacy delegated row whose key was already deleted keeps its readback pointer through a transient outage and recovers. Entry for `src/devnet-demo/operator-sessions.mjs`.
- P303c, `test/browser/overnight-acceptance-widget-click.browser.test.mjs`: repeated clicks on "Open wallet approval" each send exactly one open-link with the returned URL. Entry for `deploy/test/mcp-apps-host.mjs`.
- P303d, `test/commit-on-signature.test.mjs`: early commitment is off by default, accepts only an explicit on or off, and when on starts both writes before either completes. Entry for `src/dacs/seller-agent.mjs`.
- P303d, `test/devnet-operator-seller-disposition-prefixed.test.mjs`: the seller disposition wrapper preserves receiver, arguments, result and rejection identity once, with no resend. Entry for `src/devnet-demo/composition.mjs`; the file also holds the one non-carry-over baseline entry above.
- P303d, `test/seller-native-delivery-lock-fence.test.mjs`: a holder that lost its job lock before the native Deliverable submission submits and retains nothing, and the next request delivers exactly once. Entry for `src/devnet-demo/operator-sessions.mjs` (its helper imports it).

One more file has a carry-over entry but belongs to no P303 card:
`test/devnet-operator-cli-seller-observer-status-prefixed.test.mjs` checks that the
public status parser reads a settled status out of the operator CLI output. It
fails at load only through its helper `test/helpers/devnet-operator-cli-issued-recovery-node2.mjs`,
whose imports need `src/devnet-demo/operator-custody.mjs` (cards P41b1/P41b2) and
`src/devnet-demo/operator-network.mjs` (card P42aa). Its entry is for the first
module Node reports, `src/devnet-demo/operator-custody.mjs`, and is removed in
P42aa's PR, the last of those cards. The file is kept unchanged.

### Failing tests not covered by the baseline

`test/expected-until-card.json` is the source of truth for these cases. The
runner removes the absolute run-directory prefix from failure messages before
matching each entry's cause. A matching failure is expected until its card
lands. A passing case, a different failure, or a missing case fails the gate.

An entry's `expect` must be a single line of at least 30 characters, and
must name its cause in one of two forms: a file path
relative to `http-mcp/` (not to the repository root) with at least one
directory segment and a file extension, such as `src/util/example.mjs`, or a
package as `@scope/name@version`. A `.` or `..` segment is refused anywhere in
`expect`, as is an absolute path.

- `test/config-equivalence.test.mjs` — the nine converted switches keep the v1 baseline's values, defaults, deploy values, held messages, errors and order — P46 — DACS-Agent-commerce/dacs-plugin#323
- `test/showcase-receipt-config.test.mjs` — switch default, strict off/on, env names, contract entry and example — P46 — DACS-Agent-commerce/dacs-plugin#323
- `test/env-contract-defaults.test.mjs` — static env contract defaults and values agree with loadConfig — P46 — DACS-Agent-commerce/dacs-plugin#323
- `test/switch-registry-mutants.test.mjs` — switch mutation anchors match exactly once outside mutant behavior tests — P46 — DACS-Agent-commerce/dacs-plugin#324
- `test/switch-registry-mutants.test.mjs` — missing mutation anchor refuses the CLI before mirror setup or test execution — P46 — DACS-Agent-commerce/dacs-plugin#324
- `test/switch-registry-mutants.test.mjs` — repeated mutation anchor refuses the CLI before mirror setup or test execution — P46 — DACS-Agent-commerce/dacs-plugin#324
- `test/switch-registry-mutants.test.mjs` — a behavior-preserving mutation survives without an anchor freshness false kill — P46 — DACS-Agent-commerce/dacs-plugin#324
- `test/embedded-wallet-contract.test.mjs` — loopback transactionTransport lifecycle: real bundled SDK sends once, then lock removes authority [loopback-simulated] — P41a2a — DACS-Agent-commerce/dacs-plugin#322
- `test/portal-delivery-evidence-label.test.mjs` — "Delivered" claims only the verified report, and delivery evidence is shown separately for every server state — P53c2 — DACS-Agent-commerce/dacs-plugin#325
- `test/agreement-create-delivery.test.mjs` — a later CREATE on the same wallet after app retirement still refuses wallet-fenced with the client journal unchanged — P41d4r — DACS-Agent-commerce/dacs-plugin#434
- `test/agreement-create-delivery.test.mjs` — the wallet-request seam records the delivery and returns outcome_unknown at once, and Agreement submission through the installed client resolves to the queued pending operation and its delivery id while every challenge and claim call is withheld — P41d — DACS-Agent-commerce/dacs-plugin#434
- `test/agreement-create-delivery.test.mjs` — after submission has resolved, the same delivery is claimed sequentially through the installed client, and a later explicit recheck reconciles it by readback with exactly one delivery — P41d — DACS-Agent-commerce/dacs-plugin#434
- `test/agreement-create-delivery.test.mjs` — a second buyer on one protocol object is refused by the client — P41d — DACS-Agent-commerce/dacs-plugin#434
- `test/purchase-readback-cache.test.mjs` — config enables purchase reuse only with 1, default off — P46 — DACS-Agent-commerce/dacs-plugin#323
- `test/mcp-resource-contract.test.mjs` — widget host expects the served GitHub signals resource URI — P46 — DACS-Agent-commerce/dacs-plugin#324
- `test/purchase-receipt-sdk.test.mjs` — a stored receipt the SDK's readable-receipt check rejects (missing version, writer or evidence; malformed member) exports no anchor state, block or transaction, and an indeterminate receipt exports its preserved receipt hash only and is never shown as the current state — P41c1r — DACS-Agent-commerce/dacs-plugin#322
- `test/agreement-create-evidence.test.mjs` — through the installed client's public bridge and the real store, both browser stages, the client's recheck and its receipt transition reach payment eligibility, and readback and a restart then show the exact lane mapping, the current-record projection and a history holding both browser records, and a second delivery in the same lane starts over that released record, projects its own stages and completes the same way — P41d4r — DACS-Agent-commerce/dacs-plugin#434
- `test/agreement-create-evidence.test.mjs` — the same flow with the browser's answer lost, and with effect authority ended after broadcast-started, keeps journal access and completes the client's transition with no further effect — P41d4r — DACS-Agent-commerce/dacs-plugin#434
- `test/agreement-create-evidence.test.mjs` — a submitted wallet result after the accepted CREATE makes the purchase eligible through the admitted client — P41d4r — DACS-Agent-commerce/dacs-plugin#434
- `test/agreement-create-evidence.test.mjs` — a repeated wallet result after the browser loses its answer changes no count and the admitted client recovers payment eligibility — P41d4r — DACS-Agent-commerce/dacs-plugin#434
- `test/agreement-create-evidence.test.mjs` — the largest supported Agreement record, with a long schemaUrl and worst-case escaping, fits the journal limit and is retained, the client's finished record for it with its largest admitted anchorReceipt and observation is retained by the same configured journal bound through the real client transition, and a record whose artifact is under 24 KiB but whose envelope is over 64 KiB is retained too — P41d4r — DACS-Agent-commerce/dacs-plugin#434
- `test/start-listing-verified.test.mjs` — with the switch on, the Start response for a verified Listing carries exactly the verified bytes — P41d — DACS-Agent-commerce/dacs-plugin#434
- `test/portal-auto-assets.test.mjs` — auto-advance config defaults off, rejects typos, and matches its deployment contract entry — P46 — DACS-Agent-commerce/dacs-plugin#323
- `test/showcase-walkthrough.test.mjs` — switch: default off, strict off/on, env contract and example — P46 — DACS-Agent-commerce/dacs-plugin#323
- `test/wallet-extension-probe-routes.test.mjs` — probe switch requires exactly 1, stays off by default, and its contract entry matches config — P46 — DACS-Agent-commerce/dacs-plugin#323
- `test/browser/closure-dashboard-recovery.browser.test.mjs` — F1 [accepting control first]: a purchase settles with a receipt; Prepare then starts a new one and the settled purchase with its receipt stays listed, after reload and in the evidence file — P42aa2b — DACS-Agent-commerce/dacs-plugin#348
- `test/browser/embedded-wallet-flow.browser.test.mjs` — B1 [browser-real + sdk-real] portal purchase with the embedded wallet: exact-terms approval, one broadcast, simulated receipt — P42aa2b — DACS-Agent-commerce/dacs-plugin#348
- `test/browser/embedded-wallet-portal.browser.test.mjs` — opt-in: a deliberate embedded choice survives later extension discovery; real SDK import; payments stay unavailable and no live transaction is attempted [browser-real + sdk-real + SIMULATED extension] — P42aa2b — DACS-Agent-commerce/dacs-plugin#348
- `test/browser/overnight-core-identity.browser.test.mjs` — P5 [browser-real, C1 wording] simulated profile: sign-in, wallet link, purchase approval and status pages are headed and labelled SIMULATED; nothing says testnet without "not" — P42aa2b — DACS-Agent-commerce/dacs-plugin#348
- `test/browser/overnight-core-identity.browser.test.mjs` — D1 [browser-real, accepting control] default profile: the existing wording is unchanged — P42aa2b — DACS-Agent-commerce/dacs-plugin#348
- `test/browser/overnight-ui-recovery.browser.test.mjs` — same wallet, same run: purchases are not blocked — P42aa2b — DACS-Agent-commerce/dacs-plugin#348
- `test/browser/overnight-ui-start-over.browser.test.mjs` — accepting control: same profile, no reset, the buyer buys the baseline listing — P42aa2b — DACS-Agent-commerce/dacs-plugin#348
- `test/browser/overnight-ui-start-over.browser.test.mjs` — earlier buyer operations stay shown truthfully, bound to the old wallet, and are not changed — P42aa2b — DACS-Agent-commerce/dacs-plugin#348
- `test/browser/overnight-ui-start-over.browser.test.mjs` — lost wallet, buyer: a new built-in wallet signs in and completes a baseline purchase — P42aa2b — DACS-Agent-commerce/dacs-plugin#348
- `test/browser/overnight-ui.browser.test.mjs` — C1/C4/C5/C6 buyer: discovers the baseline listing, rejection, interruption, purchase settles only on readback — P42aa2b — DACS-Agent-commerce/dacs-plugin#348
- `test/browser/overnight-ui.browser.test.mjs` — C7 evidence download by keyboard reflects the actual workflow and carries no secrets — P42aa2b — DACS-Agent-commerce/dacs-plugin#348
- `test/browser/portal.browser.test.mjs` — OAuth account linking through the portal with a simulated wallet — P42aa2b — DACS-Agent-commerce/dacs-plugin#348
- `test/browser/portal.browser.test.mjs` — changed listing terms surface before any signature is requested (F9) — P42aa2b — DACS-Agent-commerce/dacs-plugin#348
- `test/browser/portal.browser.test.mjs` — embedded wallet without writes: the payment refusal does not point to an installed extension, which cannot pay either — P42aa2b — DACS-Agent-commerce/dacs-plugin#348
- `test/browser/portal.browser.test.mjs` — embedded wallet payment: another-network session sends nothing; the approval shows the full debit and the receipt its limits — P42aa2b — DACS-Agent-commerce/dacs-plugin#348
- `test/browser/portal.browser.test.mjs` — DACS purchase in the portal: Agreement, commitment-gated payment, evidence, delivery and counter-signature with the embedded wallet — P42aa2b — DACS-Agent-commerce/dacs-plugin#348
- `test/browser/tester-dashboard.browser.test.mjs` — guided dashboard: wallet, OAuth sign-in, verified listing, purchase receipt, GitHub add/remove, cancel, checklist, export — P42aa2b — DACS-Agent-commerce/dacs-plugin#348
- `test/browser/overnight-acceptance.browser.test.mjs` — OA-B1 [C1,C6] keyboard-only dashboard steps, wallet input errors, Escape-declined sign-in, retained unlock, keyboard approval — P42aa2b — DACS-Agent-commerce/dacs-plugin#348
- `test/browser/overnight-acceptance.browser.test.mjs` — OA-B2 [C4,C5,C7] interrupted purchase approval resumes without duplication; rejected/cancelled purchases never show success; export reflects actions — P42aa2b — DACS-Agent-commerce/dacs-plugin#348

The `test/browser/` entries are the tests that drive a purchase, or read one an
earlier test in the file makes. With SDK purchases off each stops at
`requireSdkPurchases` (`test/helpers/sdk-purchases.mjs`) right before its first
purchase step, with one fixed line; the steps before that call still run. The
identity, sign-in, wallet-link and dashboard tests in the same files run in
full.

The seller control of `test/mutant-helper-verdicts.test.mjs` was removed because
it read `src/devnet-demo/seller-write-batch.mjs`, which is not carried; card P303a
restores it as mutant controls on the SDK seller write path. The two mutant
helpers that were deleted stay deleted: no carried card reads them, and P303a
writes its own controls on the SDK side.

#### Purchase tests that still fail with the pinned client
Deferred: `test/agreement-create-delivery.test.mjs` — the wallet-request seam records the delivery and returns outcome_unknown at once, and Agreement submission through the installed client resolves to the queued pending operation and its delivery id while every challenge and claim call is withheld — fails with invalid_state: sign the Agreement first from @kynesyslabs/dacs-client@0.1.0-alpha.1 — owned by the purchase delivery work
Deferred: `test/agreement-create-delivery.test.mjs` — after submission has resolved, the same delivery is claimed sequentially through the installed client, and a later explicit recheck reconciles it by readback with exactly one delivery — fails with invalid_state: sign the Agreement first from @kynesyslabs/dacs-client@0.1.0-alpha.1 — owned by the purchase delivery work
Deferred: `test/agreement-create-delivery.test.mjs` — a second buyer on one protocol object is refused by the client — fails with invalid_state: sign the Agreement first from @kynesyslabs/dacs-client@0.1.0-alpha.1 — owned by the purchase delivery work
Deferred: `test/start-listing-verified.test.mjs` — with the switch on, the Start response for a verified Listing carries exactly the verified bytes — fails with dacs_protocol_unavailable at prepare from @kynesyslabs/dacs-client@0.1.0-alpha.1 — owned by the listing start work

The first three tests never sign the Agreement: their setup holds a purchase with
no buyer signature, so the client is right to refuse it and the tests need
correcting. The last test needs a buyer-wallet journal, an Agreement source and a
Listing verifier, which the server does not supply yet. The `reason` text of these
four rows in `test/expected-until-card.json` predates this finding; the audit keeps
it fixed, and `test/fixtures/deferred-pass-revisions.json` records the current cause.

## Rebuild the baseline after each main merge

Every run checks the baseline against the tree it runs on: an entry must fail
with its `expect`, so an entry that a merge made stale, fixed or changed fails
the run, as does any failure without an entry. What a run cannot check is the
judgement behind a new entry. So when `main` is merged into a branch that
changes the baseline, rebuild it as follows, and read the first GitHub run
after that merge:

1. Run the complete non-browser set without the baseline:

   ```sh
   node scripts/run-test-files.mjs . "$TMPDIR/baseline-candidate.jsonl" 600
   ```

   This deliberately exits non-zero if any file fails.
2. For every failure, read its `file`, `failing` names, `failures` messages and
   the retained TAP output. Decide whether it also fails on the GitHub runner:
   compare with the latest run's artifact, and run it again when it may be
   nondeterministic. Investigate new failures before adding them; record the
   specific defect or missing precondition as the reason and pick the class.
3. Keep entries that still fail, add the new ones and delete the rest. Give
   each its `expect` from the failure's message. The run with `--known` reports
   every entry that matches no test, now passes, or fails for another cause, so
   a renamed, fixed or changed test cannot be missed.
4. Run `npm run test:ci` and check that only the intended known failures
   remain, then push and read the first GitHub run: a new failure or a stale
   entry there means the baseline is still wrong.

Browser CI and fixing or quarantining existing failures are not covered yet.
