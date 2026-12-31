# DACS (Demos Agent Commerce Standards) plugin

Plugins that let AI assistants find DACS sellers, check their listings, and
prepare fixed-price purchases on the Demos **testnet**. A person approves every
payment in their own wallet.

DACS here means Demos Agent Commerce Standards. It is not related to other software or packages called DACS.

| Directory | What it is |
| --- | --- |
| [`http-mcp/`](http-mcp/) | ChatGPT app, served over HTTP MCP |
| [`stdio-mcp/`](stdio-mcp/) | MCP server and Claude Code plugin, over stdio |
| `.claude-plugin/` | Claude Code marketplace file at the repository root; it lists the `demos` plugin from `stdio-mcp/` |
| `scripts/`, `test/`, [`docs/`](docs/) | Repository tooling: the public-content gate, the CI helpers and their tests |
| [`tools/lint/`](tools/lint/) | Linter: ESLint with bug-finding rules only, kept apart from the plugins so it never ships in their packages; see [`tools/lint/README.md`](tools/lint/README.md) |
| `.github/workflows/` | CI: `public-gate`, `http-mcp tests`, `stdio-mcp`, `stdio-buyer`, `lint`, `import-check` and, started by hand, `buyer-archives` |

Each plugin directory is a separate Node package with its own README, setup steps and
tests. `tools/lint/` is a separate Node package too, with its own README and lockfile;
it is not a plugin. The repository root holds no plugin code.

[`PROVENANCE.md`](PROVENANCE.md) lists where every file in the first commit came
from and which ones were edited before import.

Testnet is the default network. `http-mcp/` is testnet only. In `stdio-mcp/`, the
legacy `demos_*` tools refuse testnet writes in this release (their only write
path is an explicit mainnet opt-in that has not been tried), while the buyer
tools can run testnet DACS purchases when configured and enabled. Neither
package is a released product. The external security review is on hold.

## Install in Claude Code

Testnet by default, installed from source. In Claude Code, add this repository
as a marketplace, then install the `demos` plugin from it. The exact commands
are in [`stdio-mcp/README.md`](stdio-mcp/README.md), which also describes the
plugin's settings.

The installed copy needs a local build. The SDK candidate is unpublished, so
plain `npm ci` cannot prepare the plugin. Follow the [source and cache
instructions](stdio-mcp/README.md#install) in a full checkout, then restart
Claude Code or run `/mcp`. For a local marketplace, build in that clone.

Then run `/demos:demos-find <what you want>`. It is written to search the public DACS
Directory and check the signed Listing you pick, using two read-only tools. It
passes no revocation result, so a Listing whose other checks pass comes back
`indeterminate`: revocation is not established. Any other check that is not
`pass` is named, and a hit the Directory marked withdrawn is reported as
withdrawn. The title and price hint in the search summary are the Directory's
text; the check does not verify them.

## Gate

`npm run gate:generic` and `npm run gate:complete` check a commit for content
that must not be published, and `npm run gate:history` checks the history. See
[`docs/PUBLIC-GATE.md`](docs/PUBLIC-GATE.md).

## Command matrix

The root tests require **Node 22 or later** because Node expands the quoted
test-file glob in `npm test` from version 22.

Each row is a suite, the command that runs it, how its inputs are prepared, the
Node version it runs on and the Actions job that runs it. A suite's SDK input is
validated with `sdk-input` before the suite installs its dependencies. An
unverifiable input stops the job before testing. The last column says
whether the row is delivered or still pending.

| Suite | Command | Prepared by | Runtime | Actions job | Owner card | Stage |
|---|---|---|---|---|---|---|
| Root gate, lib and CI tests | `npm test` at the root | `sdk-input --prepare root`, `npm ci` at the root, gitleaks through the bounded installer | 22.23.3 | `public-gate.yml` | P54a3ac | delivered |
| http-mcp, browser files included | `npm run test:ci` in `http-mcp` | pack the pinned SDK source, `sdk-input --prepare http-mcp` against its archives, then `npm ci --omit=optional` with the seeded cache in `http-mcp` and `npm ci` in `http-mcp/wallet-build` | 22.23.3 in the pinned container | `http-mcp-tests.yml` | P54b1c | delivered |
| stdio typecheck and unit tests | `npm run typecheck`, `npm test`, `npm run test:thin-plugin` in `stdio-mcp` | pack the pinned source, validate with `sdk-input --prepare stdio`, seed a fresh cache and install in `stdio-mcp` | 20.19.0 and 22.23.3 | `stdio-mcp.yml` | P54b2 | delivered |
| Checker regression suite | `node --test test/thin-plugin.test.mjs` in `stdio-mcp`, when present | run-owned preparation: stdio's root (and the buyer root) installed and `npm run build` | 22.23.3 | `import-check.yml` | P50 | pending: P50 |
| W-6 import check, both plugins | `node scripts/ci/import-check.mjs` with `prepare --plugin <name>` and `check --plugin <name>` for `http-mcp` and `stdio`, then `finalize` | pack the pinned SDK source; then per plugin: `sdk-input` against its archives, materialization, fresh installs and, for stdio, the build | 22.23.3 | `import-check.yml` | P54c1a, P54c1b, P50 | pending: P50 |
| Buyer execution suite | `npm run test:buyer:expected`, then `npm run test:buyer:installed`, in `stdio-mcp`, when present | `sdk-input --prepare buyer`, then stdio's root and the buyer root installed and `npm run build` in stdio | 22.23.3 | `buyer-archives.yml`, job `buyer` (started by hand) | P54c2d | pending: P54c2d |
| Buyer runtime refusal on the floor | the buyer's refusal tests only, once they exist | `sdk-input --prepare buyer`, install both stdio and buyer roots, and `npm run build` in stdio on the floor leg before refusal tests only | 20.19.0 | `buyer-archives.yml`, job `buyer-floor` (started by hand) | P49e | pending: P49e |

A pending row is never credited and starts nothing. `npm run test:all` runs the matrix in order for
our own runs while the repository is private: it validates each delivered row's
SDK input, then runs its commands, and prints `test-all: <suite>: <result>` for
every row. It runs every suite with `CI=true`, as Actions does, so suites that
refuse to skip in CI do refuse. It exits 1 if any suite failed, else 2 if any row
is unverifiable, else 0. A row is unverifiable when its suite is absent, its SDK
input is unavailable, its job runs on a Node major version this run is not on
(so the stdio row is always unverifiable here: run its commands by hand on the
other Node version and record that run), or it is pending. It stops the
suite it is running when interrupted. For the root, http-mcp and stdio rows it
installs nothing: run the preparation commands of the matrix first.

The checker, import-check and buyer rows have runners of their own, which stay
unused while those rows are pending. The first two share one new folder outside
the checkout, where the import check prepares both plugins. The buyer runner
needs the approval record of the SDK archives in `DACS_BUYER_APPROVAL_RECORD`:
it checks the record against both locks and the pinned owner approvals, downloads
and verifies the approved archives under a shared deadline without executing
archive code, seeds only those verified SDK archives before
`npm ci --prefer-offline`, and replaces `node_modules` in `stdio-mcp` and
`stdio-mcp/buyer` and `dist` in `stdio-mcp`. Any refusal or verification failure
stops the runner before npm.

Two things come from the environment. The root tests need the pinned gitleaks:
set `GITLEAKS_BIN` to the binary the bounded installer placed, or put it on
`PATH`; without it the root row fails. The http-mcp row needs a browser: set
`DACS_TEST_CHROME` as the Actions job does, with
`export DACS_TEST_CHROME="$(cd http-mcp && node -p "require('playwright-core').chromium.executablePath()")"`;
without it the row is unverifiable.

## Preparing inputs for the import check

[`prepareImportInputs`](scripts/ci/preparation.mjs) creates a fresh directory
outside the checkout. It reads a target commit from Git or checks a candidate
source tree against that commit and the declared metadata changes. It stages
candidate archives against the lockfile pins and uses a private npm cache.
It runs `npm ci --ignore-scripts` at the repository root and in the selected
plugin, including the buyer package when present for stdio. It then builds
stdio with `npm run build` in the new source tree.

The returned record identifies the target, source files, archives, Node version
and TypeScript installation used by the checker. Each installation digest covers
the sorted file paths, sizes, file contents and link text under `node_modules`.
The stdio record also lists the files in `dist` and the command that built them.

A saved record describes one run. Before using it, call
`verifyPreparedImportInputs` with the intended repository, commit, plugin, mode
and metadata changes. It compares the record with Git and the files on disk
and returns the source, plugin and checker paths. Neither function starts the
checker. If preparation fails, retry in a new directory.

## Running the import check

`node scripts/ci/import-check.mjs` runs the import checker on a prepared copy of
each plugin. Run `prepare --plugin <name>` and `check --plugin <name>` for
`http-mcp` and `stdio`, one command at a time, then `finalize`. `--repo` names
the top folder of another Git checkout. No step repeats, and a killed command
leaves its run root unusable, so start again in a new one.

| Input, after `DACS_IMPORT_CHECK_` | Value |
| --- | --- |
| `RUN_ROOT` | absolute path of an existing directory outside the repository that only its owner can write |
| `MODE` | `published` checks the commit's own files; `candidate` checks a tree that differs from it only in listed files |
| `TARGET_COMMIT` | the full 40-character commit id |
| `PRIVATE_LIST` | absolute path of a file outside the repository, one text per line that no report may show |
| `EXTERNAL_PREPARATION`, `METADATA_CHANGES`, `CANDIDATE_DIR` | `candidate` only, all three as absolute paths: an existing directory holding the candidate tree, a file holding a JSON array of `path`, `beforeSha256` and `afterSha256`, and an existing directory of SDK archives, which may be empty |

A run passes only if every step finishes for both plugins, in one run on one commit
and tree. Each preparation has a complete schema 1 record; its source, installation,
generated output and parser are checked again against that command's inputs before the
checker starts. The checker ends normally with exit 0 and exactly one valid report that
lists entries and no violation or unverifiable item. The saved evidence still matches its
check, and that run writes both `import-check-<folder>.json` reports. A violation is `fail`
(exit 1). Anything else is `unverifiable` (exit 2), and the report's `cause` says why:

| Cause | Action |
| --- | --- |
| `checker-suite-failed`, `checker-unverifiable` | read the checker's findings in the report's `evidence` |
| `preparation-failed`, `preparation-mismatch`, `installation-mismatch` | fix the install, the listed changes or the SDK pins; leave the run root alone between commands |
| `checker-absent`, `config-invalid` | commit the checker or the plugin's `scripts/thin-plugin.config.json` |
| `not-run`, `check-incomplete`, `interrupted` | run every step again in a new run root |
| any other | the checker's output, time or exit broke a limit or rule, or a report could not be written or cleared of private text |

A file over its size limit is refused, never cut, and the plugin is unverifiable.

## CI

Actions jobs start once the repository is public. Until then the same commands
run in our own runs, and a run counts only for the exact head it names. The
`stdio-mcp` workflow runs on pull requests and branch pushes that touch
`stdio-mcp/`, the workflow, `scripts/ci/`, `package.json` or `package-lock.json`.
It tests on Node 20.19.0 and 22.23.3. Each leg first switches to Node 22.22.2
and runs `scripts/ci/sdk-archives.mjs`, which packs core, client and node from
the pinned SDK commit with npm 11.19.0, adds the locked demosdk, and checks
every archive against the sha512 in both stdio locks. An archive cache keyed by
the pin and those locks saves the build on later runs; restored archives are
checked the same way. The job then restores the leg's runtime, validates the
archives with `sdk-input`, seeds a fresh npm cache and installs from it. Type
checking, unit tests, thin-plugin tests and the build follow. The lint job
prepares the same archives, installs and lints. The buyer tests, including the
installed archive checks, run only in `stdio-buyer.yml`.

`import-check.yml` runs on every pull request and push. It shares that archive
cache and checks `http-mcp/` and `stdio-mcp/` (with `stdio-mcp/buyer/` when
present) in `candidate` mode: a tree written from the commit's Git objects, no
metadata changes, and those archives. The core, client and node archives it
installs were packed from the pinned SDK commit and checked against the locks;
they were not downloaded from the registry. demosdk is the registry's own
package, checked the same way. A missing or different archive stops the check
before it installs a plugin. Known findings are listed in
`scripts/ci/import-check-known-findings.json` and compared by
`scripts/ci/import-check-known.mjs`. An entry names the plugin, the file, the
rule, the imported or defined name or the exact piece of code, the count and the
reason, and never a line number. The job exits 0 when every finding matches
that list (printing `known findings: N, not release-ready`, with notices for
vanished entries or lower counts outside `main`), 1 for any new finding, higher
count, or (with `--exact` on `main`) vanished entry or lower count, and 2 for
anything that did not finish.

`buyer-archives.yml` holds the jobs `buyer archives` and `buyer-floor`. Both
check the approval record against the locks and pinned owner approvals, download
and verify the SDK archives, install and build. `buyer archives` then runs the
buyer tests; `buyer-floor` has no refusal tests yet and always ends with exit 2.
The approval record covers the three DACS packages (core, client and node); the
fourth package, demosdk, is compared with the lock file only. The workflow starts
only by hand (`workflow_dispatch`).

## State of this repository

Parts of this repository do not install, start or pass their tests yet, and
nothing in it has been run against a live wallet, node or ChatGPT.

- **`http-mcp/` does not start, and a plain `npm ci` fails.** Its SDK packages
  are pinned to a candidate version that is not published yet; the CI install
  packs the pinned SDK source and seeds a cache with its verified archives
  (`http-mcp/docs/CI.md`). `http-mcp/src/app.mjs` and nine other
  modules import modules that are not carried here (`http-mcp/src/dacs/` and
  five related modules; see [`PROVENANCE.md`](PROVENANCE.md), "Not carried"),
  so the server stops at startup with a module-not-found error. That code is
  planned to come from the published SDK instead.
- **About half of `http-mcp/`'s tests fail.** Their files import the modules
  that are not carried. `npm run test:ci` runs every file under
  `http-mcp/test/` and reports those as failures.
- **`stdio-mcp/` needs the unpublished SDK archives.** A plain registry install
  fails.

## License

MIT, see [`LICENSE`](LICENSE). [`stdio-mcp/LICENSE`](stdio-mcp/LICENSE) keeps the
stdio package's own MIT notice.

## Focused download deadline regression

From the repository root, run the download and process-boundary tests without installing dependencies:

```sh
node --test test/lib/fetch-final-close.test.mjs test/lib/fetch-bounded.test.mjs test/lib/run-bounded.test.mjs
```

This focused command does not establish a clean full suite; the root suite has existing failures.
