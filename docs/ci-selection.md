# Plugin CI coverage

Each selected plugin job runs its package's full typecheck, test command and
build with the published BB CLI. Linux means `ubuntu-latest`. Mac means
`macos-latest`. All automatic workflows run on Linux. Mac coverage in the
table is available only through manual dispatch in GitHub Actions.

| Plugin | Job | Platforms | Change triggers and additional coverage |
|---|---|---|---|
| `account-pool-balanced` | `check` | Linux, plus Mac for platform-sensitive changes | Pool files select the package suite. The hygiene job also tests the Claude host diagnostics. `cursor-gateway` checks the Python launcher on Linux in CI. A separate manual workflow checks it on Mac. |
| `automation-catalog` | `check` | Linux and Mac | Catalog files select the package suite and Python collector tests. |
| `vpn-guard` | `check` | Linux and Mac | Guard files select the package suite. Shared VPN evidence selects the full matrix. |
| `oxi-projects` | `check` | Linux and Mac | Projects files select Node tests in `test/` and the separate Vitest UI and integration suite. Vitest excludes `test/`. Visual acceptance is separate. |
| `model-connections` | `check` | Linux and Mac | Model Connections files select the package suite. |
| `federation-pilot` | `check` | Linux and Mac | Federation files select the policy and Node integration tests in the package suite. |
| `pool-maintenance` | `check` | Linux and Mac | Pool Maintenance files select the package suite. |
| `oxi-browser` | `check` | Linux and Mac | Browser files select the package suite and Python profile-copy helper tests. |
| `account-pool-route` | `check` | Linux and Mac | Route files select the package suite. |
| `auto-archive` | `auto-archive` | Linux | Auto Archive files select the package suite. No hosted Mac job. |
| `oxi-op` | `oxi-op` | Linux and Mac | OP files and the Pool modules loaded by its native-task fixture select the package suite. |
| `oxi-thread-list` | `session-tree` | Linux | Runs for Session Tree changes and full plans. Otherwise its job reports an unchanged plugin. No hosted Mac job or Session Tree job in Extended compatibility. |
| `oxi-provider-icons` | `provider-icons` | Linux | Provider Icons files select the package suite. No hosted Mac job. |

Pool has separate Linux jobs. `pool-build` checks types and the build.
`pool-tests` divides the package suite into four parallel shards.
[`test-shards.ts`](../plugins/account-pool-balanced/test-shards.ts) divides the
slowest files by test and Vitest divides the others by file. `pool-check` has
the protected name `check (ubuntu-latest, account-pool-balanced)`. It always
runs and compares both results with the selection.

## What runs when

| Moment | Checks |
|---|---|
| Pull request | Checks selected by the changed files. |
| Release pull request that changes only versions and changelogs | The same selection without the Pooler tests, because the code has not changed. |
| Merge to `main` | Only the permanent jobs, if the pull request passed `CI` with exactly the same files. |
| Release tag | Only the permanent jobs, if every commit since the previous release of the plugin has such a run. |
| Pull request title or description edit | Only the text check in [`pr-text.yml`](../.github/workflows/pr-text.yml). |
| Every night | The compatibility suite for all packages and all previews in Chromium and WebKit, in [`nightly.yml`](../.github/workflows/nightly.yml). |

[`ci_reuse.py`](../scripts/ci_reuse.py) asks the GitHub API for the earlier
runs. It compares the file tree of the merged commit with the tested head. A
successful run of `main` for the commit counts too. A missing answer, a
different tree, more than 40 commits or a commit without a run selects the
checks from the table below. Pull requests and manual runs never reuse a result.

A pull request gets a new `CI` run when its commits change. A base branch
change fails the text check, also after later text edits, until a new commit or
a reopen starts `CI` for the new range.

`plan`, `public-hygiene`, `secrets`, `session-tree` and `release-gate` always
run in CI. Linux and Mac `check` contexts for Pool and Catalog always exist
for branch protection. As a transition, the two required Mac names are
compatibility rows on Linux with `run: false`. Their summaries explain that
no tests ran. They do not prove Mac compatibility. Unselected Linux rows
also skip checkout and builds. The [manual macOS workflow](../.github/workflows/macos-post-merge.yml)
has distinct check names and reports failures independently of the release gate.

Publication hygiene
checks tracked files, manifest identity, the VPN contract, release contracts and
doc links once per workflow. Secrets scans all fetched history. The separate `Plugin tracking migration`
workflow runs Linux tests on PRs touching its script, tests or workflow, and on
manual request.

[`check-star-policy.mjs`](../scripts/check-star-policy.mjs) runs in the same
hygiene job and again after each plugin build. It fails if code, a bundle, a
script or a workflow stars a repository, and if text for agents or CLI output
asks for a star. The app of a plugin may show the request as one plain link to
this repository, a store card may contain it once. A plugin without a link
passes.

[`check-manifests.mjs`](../scripts/check-manifests.mjs) also checks the page BB
shows for each plugin, with the rules in
[`plugin-pages.mjs`](../scripts/plugin-pages.mjs). `PLUGIN_OVERVIEW.md` may have
500 characters, has no `#` heading and no `bb plugin install`, and ends with the
star line. The icon is an SVG file inside the plugin or a name from
[`bb-icon-names.json`](../scripts/bb-icon-names.json), which records the BB
version that added each icon. The oldest BB version of the plugin must have it.
The same rule holds for names written in the interface: `<Icon name="...">`,
`icon="..."` and `icon: '...'`. Names that come from data, tests, previews and
own copies of BB components are not checked. The `title` of a registration and the
`summary` of a command are English, because BB prints them in Capabilities. Other
Russian text in an app is not checked. `UNFINISHED_PAGES` in `plugin-pages.mjs`
lists the plugins whose pages are not ready. `KNOWN_WRONG_ICONS` lists
icons that wait for the next version of a plugin. An entry of either list that is
no longer needed fails the check.

## Browser checks

`ui-smoke` selects only registered previews whose UI, frontend, preview,
Playwright, compiler/UI build config or shared UI-contract inputs (including
transitive runtime UI dependencies) changed in the tested range, plus
non-version dependency edits in their `package.json`/`package-lock.json`.
Changes under `scripts/ui-smoke/` or `.github/workflows/ci-extended.yml`
select all registered previews (`scripts/ui-smoke/` without selecting unrelated
package suites).

Pure backend/server hotfixes (such as `src/server.ts`, `src/codex-relay.ts`,
`src/proxy-secrets.ts`, `src/browser-profiles.ts`, `src/browser-host.ts` and
coherent version-only release bumps without UI edits) skip `ui-smoke` on pull
requests and on verified server-only release tags (`*/v*` with a valid prior
tag baseline) — running only the fast required gate (`plan`, `public-hygiene`,
`secrets`, affected package `check`/unit/integration/build, auxiliary jobs,
CodeQL and `release-gate`).

When UI/preview/UI-contract files do change, a pull request runs Chromium for
the affected previews, and a verified release tag runs both Chromium and WebKit
for those affected previews. Every push to `main`, any release tag without a
verified baseline, and any manual `CI` dispatch runs all registered
previews in Chromium and WebKit. Pushes that reuse earlier runs skip the
browser checks, and the nightly run covers both browsers. CI calls only the browser matrix in Extended
compatibility; the legacy jobs do not run on this call. The release gate
requires success for every selected browser check. The separate Provider Icons
tap test is unchanged.

See the [preview runner](../scripts/ui-smoke/README.md) for local reproduction.

## Event rules

| Event | Range and scope |
|---|---|
| Pull request | Compare the tested head with its merge base. Select affected plugin and auxiliary jobs. |
| Push to `main` | Reuse the pull request run when possible. Otherwise select affected checks from the push's before-to-head range when it has a verified linear baseline. Missing or divergent baselines run all checks. |
| Plugin release tag | Reuse earlier runs when possible. Otherwise compare against the highest lower reachable version of the same plugin. Select affected jobs and apply the metadata rules below. |
| Manual `CI` | Always run all CI jobs (including Chromium and WebKit browser checks, Cursor and Session Tree on Linux); partial dispatch is disallowed on protected contexts. |
| `macOS compatibility (manual)` | Run all Mac package, host diagnostics and OP checks by default. Deselect `full` to compare the chosen commit with its first parent. |
| `Cursor gateway on macOS` | Run the Mac gateway suite on manual request only. |
| `Extended compatibility` | Run the Linux matrix, Cursor, Auto Archive, OP, hygiene and secrets every night, on manual request and on pushes to `release/account-pool-0.4.x`. The main push does not also trigger this workflow. |

Renames count as deletion and creation. Workflow, planner, shared and unknown
repository paths select full coverage. Markdown outside `.github/` generally
needs only the always-run jobs on PRs. Missing main or tag baselines retain the
full plan. Invalid PR ranges fail planning and therefore the release gate.

For Pool, a partial manual Mac run skips UI/CSS and an explicit list of
portable modules, including the HTTP hub and its synthetic server suite.
Browser, host, native, launcher, dependency and unclassified backend changes
select Mac coverage in that mode. The Cursor wrapper selects the package and gateway suites.

## Cursor and release metadata

`cursor-gateway` imports `plugins/account-pool-balanced/scripts/cursor-route.py`
from `scripts/test_cursor_route.py`. The suite uses Python's standard library,
a synthetic `cursor-agent` and a localhost HTTP server. It needs no Cursor
account, BB process or live provider. Run it for the wrapper, its harness and
other Python files in Pool’s scripts directory that could be shared helpers.
The known Claude host diagnostics have their own check.
Run the Pool package suite for TypeScript changes, including the Cursor HTTP
contract in both BB and standalone mode. Unknown paths, shared code and changes
to the planner or workflows retain the gateway suite. The standalone AGY
Python helper tests have no hosted job.

The [Mac gateway workflow](../.github/workflows/cursor-macos.yml) runs the
same Python 3.12 suite with the same 12-minute limit. A test failure fails
that workflow independently. The release gate and updater only wait for the
Linux gateway within CI. Extended compatibility runs the Linux gateway too.

Cursor can skip a release range containing unrelated plugin changes and
coherent version bumps. A real Cursor input, relevant CI file, shared or
unknown path in that range selects Cursor. A coherent bump changes only the
package version, lockfile and lock root version, and the matching marketplace
range for each affected plugin. Other fields, schemas and the inventory must
match structurally. Duplicate keys, missing records, dependency changes and
unknown layouts retain full coverage.

A release changing only coherent metadata for one or more known plugins and
their optional changelogs selects those plugins and their associated checks.
For example, a Pool, Guard and Session Tree release runs their Linux suites. Mixed release and code changes keep the conservative fallback,
except for the existing path selection for Pool-only changes.

The stable `release-gate` requires every selected job to succeed, including
the Linux Cursor gateway when selected. Skipped, cancelled, failed or missing
selected jobs fail the gate. Hygiene and secret checks must always succeed.
See [CI workflow](../.github/workflows/ci.yml) and
[Extended compatibility](../.github/workflows/ci-extended.yml).

Run `python3 -m unittest discover -s scripts -p 'test_ci_*.py' -v` to check
routing with synthetic Git histories and validate the inventory in this table.
Run `python3 scripts/ci_mutations.py` when reviewing changes to selection,
the release gate or gateway behavior. It injects representative regressions
and verifies that their targeted tests fail with assertions.
