# Browser smoke tests

Use Node 22, a local Playwright browser, and dependencies from both lockfiles:

```sh
npm ci --prefix scripts/ui-smoke
npm ci --prefix plugins/vpn-guard
node scripts/ui-smoke/run.mjs vpn-guard
node scripts/ui-smoke/run.mjs vpn-guard --engine webkit
node scripts/ui-smoke/run.mjs vpn-guard --engine webkit --theme dark
```

The runner never installs browsers. Set `PLAYWRIGHT_MODULE` to an existing
Playwright module if needed. Screenshots and `card.json` go into the ignored
`.task-runner/ui-smoke/<plugin>/<engine>` directory or a fresh directory
specified with `--receipts DIR`. CI uploads only the card.

In CI a pull request runs Chromium. A pull request that changes the version of
a plugin runs its preview in WebKit too, even when nothing else changes: main
and the release tag reuse that result. WebKit runs the light and the dark theme
in two jobs side by side, each with both negative controls. Every preview has
exactly these two themes.

For a new preview, follow [VPN Guard](../../plugins/vpn-guard/preview/smoke.json):
declare a local build command (argv, relative to the package), the served
directory, explicit asset list, root, landmark, screens, themes and scenarios.
Use synthetic fixtures only. The runner supplies `scenario`, `lang`, `theme`
and optional scenario parameters, a fixed UTC clock and no external network.
Add any UI helper paths not covered by the planner. Export
`checks(page, scenario, check)` from `preview/checks.mjs`: wait for the state,
then call `check(condition, reason)` at least once. Use fixed, public reasons.

The two negative controls must independently produce a page error and
horizontal overflow. A missing signal is FAIL (exit 3). The first failing
regular case stops the matrix after a diagnostic retry; a passing retry
is still FAIL (`unstable`, exit 1). Setup failures are BLOCKED (exit 2).
Only a completed matrix is PASS (exit 0).
