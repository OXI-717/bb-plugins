# OXI Provider Icons

Presentation-only BB plugin: one registry of local, theme-aware SVG marks for
eight public-safe OXI agent provider ids. Every surface BB draws through its
shared provider icon resolver — the model picker rows and the builtin
provider usage header — picks the marks up through the experimental
`app.slots.experimental_providerIcon` slot.

## Registered providers

| Provider id | Mark |
|---|---|
| `acp-agy` | Antigravity mark (upstream BB asset) |
| `acp-oxi-google-ultra` | Gemini four-point star (upstream BB asset) |
| `acp-opencode-kimi` | Kimi mark (upstream BB asset) |
| `acp-oxi-cursor` | Cursor mark with a two-dot pool badge |
| `acp-oxi-devin-pool` | Devin mark with a two-dot pool badge |
| `acp-opencode-go` | OpenCode mark with a chevron go badge |
| `acp-opencode-zai` | Original neutral "Z" monogram, not an official logo |
| `acp-opencode-neuraldeep` | Original neutral "ND" monogram, not an official logo |

Every mark follows the native BB provider-icon pattern: a host-sized `span`
painted through an inline CSS alpha-mask. The span adopts the host's
`className`, keeps `display: inline-block`, `pointer-events: none` and both
standard and `-webkit-` mask longhands, and takes its color from
`currentColor`, so the encoded mask geometry itself is a static, opaque-black
shape with explicit `width`/`height` — legible at 14 and 16 px, with no
scripts, external references, network access, timers or storage. The marks
never contribute an oversized intrinsic/max-content width to the host's
`min-w-max` provider-icon wrappers, which is what keeps touch hit-testing
intact on mobile.

## Fallback and disable behavior

The plugin deliberately does not claim the built-in providers (`codex`,
`claude-code`, `acp-cursor`), Grok or unknown ids: they keep the host's own
artwork. Disabling the plugin, and every surface rendered before the frontend
bundle has loaded, falls back to the host glyphs everywhere. The host keeps
the first registration per provider kind and id and warns on conflicts, so
no other plugin needs to change.

## Backend and settings

There is nothing to configure: the backend entry is intentionally empty and
the plugin declares no settings, storage, RPC, network or schedules.

## Licensing

Six marks reuse upstream BB (`get-bb/bb`, MIT License, Copyright (c) 2026
Michael Yong) `provider-acp` registry icon geometry: the Antigravity, Gemini,
Kimi, Cursor, Devin and OpenCode paths. The pool and go badges, and the Z.ai and
NeuralDeep monograms, are local original geometry. The upstream MIT notice is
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

Every one of the twelve provider tabs is tapped at its center and four
interior edge points; each tap must select that tab's provider id, and
`elementFromPoint` must resolve to that tab. Requires the Playwright browser
cache on the machine (`npx playwright install chromium` downloads it when
absent); this script itself installs nothing. To point at an existing
external Playwright installation instead of the devDependency, pass
`PLAYWRIGHT_MODULE=/path/to/node_modules/playwright/index.mjs`. CI runs the
same script in the ephemeral runner after installing Chromium there.

## History

- Unreleased — Gemini mark for `acp-oxi-google-ultra`; the registry now covers
  eight providers.
- 0.1.4 — short plugin page; React is now a development dependency only.
- 0.1.1 — marks switched from naked inline SVGs to the native BB mask-span
  pattern: the 0.1.0 SVGs carried no intrinsic width/height, which broke the
  host wrapper's `min-w-max` sizing and displaced tap hit targets on mobile
  model pickers. Shape geometry is unchanged.
- 0.1.0 — initial registry of seven marks.

Requires BB 0.50.1+ and Plugin SDK 0.6.157.
