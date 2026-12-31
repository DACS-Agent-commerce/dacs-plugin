# Purchase-path checker

`scripts/check-thin-plugin.mjs` checks that the purchase tools stay thin: they
use the DACS client and hold no protocol code of their own. It parses source
text. It never imports or runs the modules it checks.

## What it checks

The checker starts from five tools: `dacs_search`, `dacs_get_listing`,
`dacs_buy_prepare`, `dacs_buy` and `dacs_purchase_status`. It reads the modules
configured for each tool and follows their imports:

- `buyer/src/tools-discovery.mjs` has to register `dacs_search` and
  `dacs_get_listing` (`terminal`: `directory-search` and `listing-verifier`);
- `buyer/src/server.mjs` has to register `dacs_buy` and `dacs_purchase_status`
  (`terminal`: `purchase-buy` and `purchase-status`), each paired with
  `buyer/src/runtime.mjs` as a required `composition: true` root;
- `dacs_buy_prepare` uses `sameAs` pointing to `dacs_buy`, because purchase
  begins in `dacs_buy` rather than a separate tool.

`buyer/src/purchase-tools.mjs` is listed under `scanOnlyRoots` so the plugin
entry wrapper and its full import graph are still scanned even though it
delegates tool registration to `buyer/src/server.mjs`. The checker reports:

- a module that does not register its tool, or does not reach the
  `@kynesyslabs/dacs-client` package (a type-only import does not count);
- a module under `src/dacs/`, or a local function that does the client's work,
  such as signing an artifact or deriving a job ID;
- an SDK package in a manifest or lock that comes from neither the npm registry
  nor a pinned archive;
- code it cannot follow, such as an import with a computed name. This is
  `unverifiable`, never a pass.

A pass describes the source code only. It does not show that a purchase is
safe, has been paid for or can run.

## Running it

From `stdio-mcp/`, with its dependencies installed:

```sh
npm run check:thin-plugin   # check this package
npm run test:thin-plugin    # test the checker itself
```

The JSON report goes to stdout. A short summary and one line per finding go to
stderr. To save clean JSON, run `node scripts/check-thin-plugin.mjs` directly,
because `npm run` prints its own lines to stdout first.

`--root <dir>` checks another tree and `--config <file>` uses another inventory.
Without a build and an installed `buyer/`, the report has extra
`unresolved-import` items for the buyer's imports.

## Exit codes

| Exit | Status | Meaning |
| --- | --- | --- |
| `0` | `pass` | Nothing to report. |
| `1` | `violation` | At least one rule is broken, whatever else could not be checked. |
| `2` | `unverifiable` | No broken rule was found, but something could not be checked. Bad arguments, an unreadable configuration and a missing parser also end here, with a JSON report. |

## Report

| Field | What it holds |
| --- | --- |
| `schemaVersion` | The version of the report format. |
| `status` | `pass`, `violation` or `unverifiable`. |
| `exitCode` | The exit code for that status. |
| `summary` | Counts per family; see the next table. |
| `entries` | Each tool, the modules found for it, whether all of them reach the client (`reachesClient`), whether the registered callback reaches its terminal (`callbackReachesClient`), and the rule name (`terminal`). |
| `modules` | Every module read. |
| `edges` | Every import it could resolve: `from`, `to`, `kind` and `typeOnly`. |
| `violations` | The broken rules. |
| `unverifiable` | What could not be checked. |
| `waivers` | Each waiver in use, with its `file`, `line`, `primitive` and `reason`. |
| `skipped` | Optional modules that are absent. They were not checked. |

| Family | Keys | What it counts |
| --- | --- | --- |
| `graph` | `violations`, `unverifiable`, `status`, `rules` | Findings in a tool's module or in a file it imports, a missing registration included. |
| `inventory` | `violations`, `unverifiable`, `status`, `rules` | All other findings, such as those about a manifest, a lock or the configuration. |
| `overall` | `violations`, `unverifiable`, `status`, `exitCode` | All findings together. |

`rules` counts the findings of each rule. A finding has a `rule`, `file`, `line`
and `detail`. Where the rule is about a place in the code, `detail` holds the
imported or defined name, or the piece of code as it is written: without
comments, and with one space where the source has a gap. Code over 160
characters is cut and then ends with the SHA-256 of the whole. Two places on one
line are two findings.

At the end of a check, each finding also gets an `entry`, a `chain`
and a `chainKind`, and `chainKind` decides the family:

- `import`: a `graph` finding. `chain` is the shortest import path from a tool's
  module to the file.
- `inventory`: an `inventory` finding. It has no import path, and its `entry` is
  `null`.

A bad argument or an unreadable configuration ends before that. The one finding,
`configuration-or-check-failure`, has only the first four fields and counts as
`inventory`.

## Inventory

`scripts/thin-plugin.config.json` says what to check.

| Key | Required | What it holds |
| --- | --- | --- |
| `dependencyRoots` | yes | Folders whose manifest and lock are checked: this package and the optional `buyer`. |
| `entries` | yes | The five tools and the modules that register each one. |
| `primitives` | yes | The kinds of local protocol code to look for. |
| `forbiddenDirs` | no | Folders whose modules are refused. `src/dacs/` is always refused. |
| `pinnedPackages` | no | SDK packages accepted only with the given SHA-512 integrity. |
| `conditions` | no | More `exports` conditions to use when resolving a package. |
| `registrationCalls` | no | More calls that register a tool, besides `registerTool` and `register`. A plain name reads the tool's name from the first argument. A row such as `{"callee": "registerAppTool", "nameArg": 1}` names the argument (0 or 1), with optional `handlerArg` (> `nameArg`), and a name there that is not a string literal is `unverifiable`. |
| `scanOnlyRoots` | no | Modules that are scanned like the others but need not register a tool or reach the client. |

An optional folder or module counts only once it is present. The configured
kinds of local code are separate from the report's families above:

| Kind | Local code it looks for |
| --- | --- |
| `canonical-json` | Canonical JSON encoding. |
| `artifact-crypto` | Signing or checking an artifact. |
| `job-id` | Deriving a job ID. |
| `agreement-hash` | Hashing an Agreement. |
| `payment-state` | Tracking the state of a payment. |
| `execution-readback` | Reading whether a transaction executed. |

A function that calls both `JSON.stringify` and `sort` counts as canonical JSON.
It does not count when it only compares lists of keys, or when its parts that
serialize and its parts that sort never use each other and each sort only puts
records in order by their named fields or by a map lookup.

### Pinned SDK tarballs

By default, an `@kynesyslabs/*` dependency has to come from the npm registry.
Before an SDK package is published, the checker also accepts a local `.tgz`
archive as a package boundary when that package is listed in `pinnedPackages`.

Each entry in `pinnedPackages` gives one `@kynesyslabs/` package `name` (each
name at most once) and a canonical 64-byte base64 `sha512-` `integrity` digest.
A `pinnedPackages` that is not a list, a wrong or missing `name` or `integrity`,
or a repeated `name` fails with `invalid-config` (`unverifiable`).

In a dependency root, a pinned tarball counts as a package boundary and passes
the dependency checks when all of these hold:

- **Lock record:** `package-lock.json` has a top-level record at
  `packages["node_modules/<name>"]` owned by that dependency root, with `link`
  absent or false, an exact semver `version`, a `name` equal to `<name>` if
  present, a `resolved` value matching `file:*.tgz` (with a non-empty path and
  no whitespace) or the package's npm registry tarball URL, and the exact
  `integrity` from `pinnedPackages`. Nested lock keys and keys with empty, `.`,
  `..` or `\` segments do not qualify.
- **Manifest and lock specs:** In that same dependency root, every dependency
  entry for `<name>` in `package.json` and `package-lock.json` uses either that
  exact `resolved` value or a registry spec for `<name>`, and each declared
  `@kynesyslabs/*` entry in `package.json` matches `packages[""]` in
  `package-lock.json`. A pin in one dependency root does not cover another root.
- **Installed copy:** `node_modules/<name>` on disk is a real directory inside
  that dependency root, not a symlink, and its `package.json` declares `"name"`
  equal to `<name>`.

When the lock record and installed copy qualify, imports into the package stop
at the package boundary: the checker does not scan its files as local code, and
a runtime import of `@kynesyslabs/dacs-client` counts toward `reachesClient`.

Once a package is in `pinnedPackages`, any lock record for it with a different
or missing `integrity` reports `pinned-integrity-mismatch`, even when resolved
from the npm registry; a non-registry record also reports
`non-registry-lock-resolution`. When a `file:` tarball fails any lock-record
check, or when any pinned package has a mismatched `integrity`, `link: true`,
a symlinked install directory or an installed `package.json` naming another
package, the checker treats that directory as local code. It scans those files
and does not count them as reaching `@kynesyslabs/dacs-client`. Files behind a
link that leaves the project are not scanned; the import is then unresolved and
the check fails, unless a parent folder has its own copy, which is checked
instead. If a manifest
or lock spec does not match the pinned `resolved` value (or a registry spec),
or drifts from `packages[""]`, the checker reports `non-registry-dependency`,
`non-registry-lock-spec` or `manifest-lock-mismatch`.

## Waivers

A line comment allows one kind of code in a declaration that starts on the
comment's own line or on the next line:

```js
// thin-plugin-waiver primitive:<family> -- <reason>
```

Put it on a line of its own, right before the declaration. At the end of a line
of code, it also covers a declaration that starts on the next line.

`<family>` is a kind from the table above. The reason needs at least eight
characters. Every waiver in use is listed in `waivers`. An unused waiver, or one
with a shorter reason, is a violation.

A waiver never covers a whole file or the function's callers. Using a waived
`execution-readback` function, even through an alias or an import, gives a new
finding: a violation in the function that uses it, or `unverifiable` where the
checker cannot follow the reference. A readback waived for display therefore
cannot quietly decide that a payment was made.

## The signing and transmission seam

This is the intended boundary for the five purchase tools, `dacs_search`,
`dacs_get_listing`, `dacs_buy_prepare`, `dacs_buy` and `dacs_purchase_status`,
including their modules under `buyer/`. The client prepares and transmits the
purchase, then reads the result back independently. The stdio server may later
hand over a guarded signer that signs only the action it was authorized for.
The tools must add no signing, transmission or readback code of their own. Today
the buyer's approval guard checks each request against the saved approval,
purchase, budget hold and testnet fence; the wallet session signs each approved
step, and the client prepares, transmits and reads results back. With the
purchase switch `held`,
the buyer refuses with `funded_purchase_unavailable`. The separate `demos_*` write tools are outside
this boundary: they still open a wallet, sign and broadcast themselves.

## In CI

The `stdio-mcp` workflow runs the checker's own tests with
`npm run test:thin-plugin`. One of those tests expects the checker to find no
violation in this package and to exit `2`, because of code that it cannot
follow. A green step means the checker works as tested, not that this package
passes it.
CI does not run `npm run check:thin-plugin`.

The `import-check.yml` workflow runs on every pull request and push. Its one job
prepares `http-mcp/` and `stdio-mcp/` from the commit, runs
`npm run test:thin-plugin` in the prepared `stdio-mcp/`, and checks with a small
probe that the checker tells a forbidden import from an allowed one. Then it
runs the checker over both plugins and compares the findings with the list in
`scripts/ci/import-check-known-findings.json`. It exits `0` when every finding is
in that list, `1` for a new finding or a higher count, and `2` when a step did
not finish. On `main`, and in a pull request to it, a listed finding that is gone
or has a lower count also gives `1`. A green job means no finding outside the
list, not that this package passes the checker.

The command matrix in the root `README.md` has a `Checker regression suite` row
for the tests in that job. The row is still marked pending.
`thin-plugin-workflow.yml` is an example of its steps. It is not installed and
checks nothing.

## Current result

Over this package the checker exits `2` (`unverifiable`). There are no
violations: all five configured entries pass their runtime reach and callback
proofs (`reachesClient: true` and `callbackReachesClient: true`), and
`src/dacs/` is gone. Run it for the full list. A pass needs at least these to
be resolved:

- The tracked `unverifiable` findings listed in
  `scripts/ci/import-check-known-findings.json`, almost all of them reads of a
  computed member.
- For non-discovery entries, every module of a tool must reach
  `@kynesyslabs/dacs-client` through imports that run (for `dacs_search` and
  `dacs_get_listing`, the callback proof replaces the module rule on
  `buyer/src/tools-discovery.mjs`). The core, `@kynesyslabs/dacs`, is a
  different package and does not count.
