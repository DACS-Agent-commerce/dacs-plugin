# Purchase-path checker

`scripts/check-thin-plugin.mjs` checks that the purchase tools stay thin: they
use the DACS client and hold no protocol code of their own. It parses source
text. It never imports or runs the modules it checks.

## What it checks

The checker starts from five tools: `dacs_search`, `dacs_get_listing`,
`dacs_buy_prepare`, `dacs_buy` and `dacs_purchase_status`. It reads the modules
configured for each tool and follows their imports. It reports:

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
| `entries` | Each tool, the modules found for it, and whether all of them reach the client (`reachesClient`). |
| `modules` | Every module read. |
| `edges` | Every import it could resolve: `from`, `to`, `kind` and `typeOnly`. |
| `violations` | The broken rules. |
| `unverifiable` | What could not be checked. |
| `waivers` | Each waiver in use, with its `file`, `line`, `primitive` and `reason`. |
| `skipped` | Optional modules that are absent. They were not checked. |

| Family | Keys | What it counts |
| --- | --- | --- |
| `graph` | `violations`, `unverifiable`, `status`, `rules` | Findings in a module reached from a tool. |
| `inventory` | `violations`, `unverifiable`, `status`, `rules` | Findings about a manifest, lock, configuration or tool entry. |
| `overall` | `violations`, `unverifiable`, `status`, `exitCode` | All findings together. |

`rules` counts the findings of each rule. A finding has a `rule`, `file`, `line`
and `detail`, plus `entry`, `chain` and `chainKind`. In a `graph` finding,
`chain` is the shortest import path from a tool's module to the file. An
`inventory` finding has no import path, and its `entry` is `null`.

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
| `registrationCalls` | no | More function names that register a tool, besides `registerTool` and `register`. |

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

## Waivers

A line comment on a declaration, or on the line before it, allows that one
function for that one kind of code:

```js
// thin-plugin-waiver primitive:<family> -- <reason>
```

`<family>` is a kind from the table above. The reason needs at least eight
characters. Every waiver in use is listed in `waivers`. An unused waiver, or one
with a shorter reason, is a violation.

A waiver never covers a whole file or the function's callers. A function that
calls a waived `execution-readback` function, even through an alias or an
import, is reported in turn. A readback waived for display therefore cannot
quietly decide that a payment was made.

## The signing and transmission seam

This is the intended boundary for the five purchase tools, `dacs_search`,
`dacs_get_listing`, `dacs_buy_prepare`, `dacs_buy` and `dacs_purchase_status`,
including their modules under `buyer/`. The client prepares and transmits the
purchase, then reads the result back independently. The stdio server may later
hand over a guarded signer that signs only the action it was authorized for.
The tools must add no signing, transmission or readback code of their own. Today
there is no such signer and no funded purchase: with a wallet, the buyer refuses
with `funded_purchase_unavailable`. The separate `demos_*` write tools are outside
this boundary: they still open a wallet, sign and broadcast themselves.

## In CI

The `stdio-mcp` workflow runs the checker's own tests with
`npm run test:thin-plugin`. One of those tests expects the checker to exit `1`
and to name five missing tool registrations, so it has to change once the tools
are registered. A green step means the checker works as tested, not that this
package passes it. CI does not run `npm run check:thin-plugin`.

The command matrix in the root `README.md` has a `Checker regression suite` row
for a separate job in `import-check.yml`. That row is pending and the job does
not exist yet. [`thin-plugin-workflow.yml`](thin-plugin-workflow.yml) is an
example of its steps. It is not installed and checks nothing.

That job would not make the checker pass either. This package does not depend on
`@kynesyslabs/dacs-client`, which is the violation `missing-dacs-client`.

## Current result

Over this package the checker exits `1` (`violation`). Run it for the full list.
A pass needs at least these three to be resolved:

- `missing-dacs-client`: `package.json` and the lock do not have
  `@kynesyslabs/dacs-client`. The buyer in `buyer/` depends on
  `@kynesyslabs/dacs`, which is a different package and does not count.
- `missing-handler-registration`: `src/server.ts`, the plugin's entry, registers
  none of the five tools.
- `entry-does-not-reach-client`: every module of a tool must reach
  `@kynesyslabs/dacs-client` through imports that run. While anything else is
  unverifiable, this is reported as `entry-client-unverifiable` instead.
