# OXI Provider Icons

Gives agent providers their own icons in BB's model picker, in the provider
usage header and everywhere else BB draws a provider icon. A provider that
works through the account pool carries a "P" badge, so it does not look like
a direct sign-in to the same service.

## Registered providers

| Provider id | Mark | Pool badge |
|---|---|---|
| `acp-agy` | Antigravity | yes |
| `acp-opencode-zai` | neutral "Z" monogram, not an official logo | yes |
| `acp-opencode-kimi` | Kimi | yes |
| `acp-opencode-go` | OpenCode | yes |
| `acp-opencode-neuraldeep` | neutral "ND" monogram, not an official logo | yes |
| `acp-oxi-cursor` | Cursor | yes |
| `acp-oxi-devin-pool` | Devin | yes |
| `acp-oxi-google-ultra` | Gemini four-point star | no |

## Extra icons

The setting **Extra icons** (Settings → Plugins → OXI Provider Icons) adds an
icon for any other provider id. Write one line per provider:

```
# provider id      icon     pool, if it goes through the pool
acp-example-one    EX
acp-example-two    @gemini  pool
```

- The icon is one or two letters or digits, or a ready mark: `@antigravity`,
  `@claude`, `@codex`, `@cursor`, `@devin`, `@gemini`, `@kimi`, `@opencode`,
  `@neuraldeep`, `@zai`.
- `pool` draws the badge. Without it there is none.
- A line for a provider from the table above replaces its icon.
- The same way marks the providers built into BB, if they use your pool:
  `codex @codex pool` and `claude-code @claude pool`. This is off by default.
- Empty lines and lines that start with `#` are ignored.

BB checks the list before it is saved and names the wrong line in Russian and
English. If a saved list still has a wrong line, only that line is skipped.
The plugin page shows the saved icons and the skipped lines. **Reload the
page** to see a change in the model menu.

The same from a terminal:

```sh
bb plugin config oxi-provider-icons set extraIcons 'acp-example-one EX'
```

## How it works

Every mark follows the native BB provider-icon pattern: a host-sized `span`
painted through an inline CSS alpha-mask that takes its color from
`currentColor`. The drawing is a static, opaque-black SVG without scripts or
external references. The marks never contribute an oversized intrinsic width
to the host's `min-w-max` wrappers, which keeps taps in the model picker on
the right provider.

BB publishes the icons of a plugin after its content scripts have mounted.
The plugin uses this to read the setting first (one request to its own route
on the BB server, at most five seconds) and then adds the ids from it. If the
setting cannot be read, the icons from the table above still appear.

Providers that are neither in the table nor in the setting keep the artwork of
BB. The same applies when the plugin is disabled, and on every surface drawn
before the plugin has loaded. If two plugins claim one provider, BB keeps the
first by plugin id.

## Licensing

Eight marks reuse upstream BB (`get-bb/bb`, MIT License, Copyright (c) 2026
Michael Yong) icon geometry: Antigravity, Gemini, Kimi, Cursor, Devin and
OpenCode from `provider-acp`, Codex from `provider-codex` and Claude from
`provider-claude-code`. The names and logos belong to their owners. The pool
badge and the Z.ai and NeuralDeep monograms are local original geometry. The upstream MIT notice is
preserved in [LICENSE](./LICENSE); provenance details are in the repository's
[THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md).

## Recommended Stack

Optional companion in **Stack A · 24/7 Resilient Pool**:

- **[OXI Account Pool](https://github.com/OXI-717/bb-plugins/tree/main/plugins/account-pool-balanced)** — pair custom multi-provider pool adapters with recognizable icons.
- **[OXI Model Connections](https://github.com/OXI-717/bb-plugins/tree/main/plugins/model-connections)** — scan local and pooled provider routes visually at a glance.
- **[OXI VPN Guard](https://github.com/OXI-717/bb-plugins/tree/main/plugins/vpn-guard)** — protect pooled routes on VPN loss.

```sh
bb marketplace add git:https://github.com/OXI-717/bb-plugins@main
bb plugin install model-connections@oxi-public
bb plugin install account-pool-balanced@oxi-public
bb plugin install vpn-guard@oxi-public
# Optional:
# bb plugin install pool-maintenance@oxi-public
# bb plugin install oxi-provider-icons@oxi-public
```

## Development

From this directory:

```bash
npm ci
npm run typecheck
npm test
npm run build          # bb plugin build .
npm run preview:build  # native picker replica into preview/dist (git-ignored)
```

Serve `preview/dist/` with any static file server on a free localhost port.
The preview renders the real registration and the real mark components
against a shim SDK inside a faithful replica of the host's model-picker
drawer (outer Drawer with width/min/max auto, row gap 0.5 / padding-x 2.5,
h-7 w-6 buttons growing to h-9 w-9 on coarse pointers, 16/20 px `min-w-max`
icon wrappers, `size-full` mark children); query parameters:
`theme=light|dark`, `pane=390|768` (default desktop).

Tap regression against that replica — the P0 recurrence guard. Chromium
(1.58.2, a devDependency pinned to the prepared browser cache) checks two
contexts: 1440 px fine-pointer with real mouse clicks and 390 px
touch/`pointer:coarse` (actual `innerWidth`, actual `matchMedia`, the exact
`(max-width:767.98px) and (pointer:coarse)` branch, pre-flex-shrink tab
geometry, wrapper computed sizes) plus a coarse-pointer-at-wide-viewport
probe proving the mobile rule needs both conditions:

```bash
npm ci                       # postinstall browser downloads are not required locally
node preview/tap-regression.mjs --receipt tap-receipt.json
```

Every one of the fourteen provider tabs is tapped at its center and four
interior edge points; each tap must select that tab's provider id, and
`elementFromPoint` must resolve to that tab. Requires the Playwright browser
cache on the machine (`npx playwright install chromium` downloads it when
absent); this script itself installs nothing. To point at an existing
external Playwright installation instead of the devDependency, pass
`PLAYWRIGHT_MODULE=/path/to/node_modules/playwright/index.mjs`. CI runs the
same script in the ephemeral runner after installing Chromium there.

See [CHANGELOG.md](./CHANGELOG.md) for the history.

Requires BB 0.50.1+ and Plugin SDK 0.6.157.
