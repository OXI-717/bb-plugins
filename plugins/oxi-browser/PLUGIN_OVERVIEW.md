# OXI Browser

Let BB agents work inside your live, signed-in [BrowserOS](https://github.com/browseros-ai/BrowserOS) Chromium profiles — strictly pinned per project or per thread with no fallback to Default, while blocking privileged `run`, raw CDP, saved passwords, and payment cards locally before any network call.

## What it does

- **Explicit profile bindings:** Map exact BB project IDs (`projectProfiles`) or single thread IDs (`threadProfiles`) to native BrowserOS Chromium profiles. Unbound projects and threads receive no browser tools, and there is no fallback to the Default profile.
- **Per-thread session isolation:** Every thread keeps its own MCP transport session and serialized request queue. On HTTP 404, stale sessions are retired; only a plain tab listing continues in a new session, and no action is retried, so unrelated tabs and tab groups stay untouched.
- **Granular browser tools + bounded navigation:** Exposes typed `project_browser_*` tools (`tabs`, `tab_groups`, `navigate`, `snapshot`, `diff`, `act`, `read`, `grep`, `screenshot`, `pdf`, `upload`, `download`, `wait`, `evaluate_in_page`, `history`, `windows`) plus `project_browser_pursue` for multi-step goals (`maxSteps` 1-40).
- **Local fail-closed security gate:** Privileged `run`, raw CDP, profile/target management, saved credentials/payment tools, and skill management are omitted from discovery and refused locally on both server and host before any network traffic.

## Quick setup

1. Run BrowserOS neo on an enrolled BB host with your target Chromium profiles open. Keep BrowserOS **remote MCP disabled** — BB's host entry talks only to the local loopback listener (`http://127.0.0.1:9010/mcp`) on that same machine (`curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:9010/mcp`).
2. Find your IDs via `bb machine list` (**Settings -> Machines**) and `bb project list` (**Settings -> Projects**), then configure **Settings -> OXI Browser**:
   - `browserHost`: enrolled host ID running BrowserOS.
   - `projectProfiles`: JSON map `{"proj_example": "Work"}`.
   - `threadProfiles` *(optional)*: JSON map `{"thr_example": {"projectId": "proj_example", "profile": "Research"}}` (`bb thread list`).
3. Start a fresh agent session in a bound project to load `project_browser_*` tools.

Full docs and license notices: [OXI Browser README](https://github.com/OXI-717/bb-plugins/blob/main/plugins/oxi-browser/README.md) · [Security boundary](https://github.com/OXI-717/bb-plugins/blob/main/plugins/oxi-browser/SECURITY.md).

## Recommended Stack

- **[OXI 1Password](https://github.com/OXI-717/bb-plugins/tree/main/plugins/oxi-op)** — keep secrets out of browser prompts with routine vs. approved admin profiles.
- **[OXI VPN Guard](https://github.com/OXI-717/bb-plugins/tree/main/plugins/vpn-guard)** — pause protected agent sessions automatically whenever host VPN connectivity drops.
- **[OXI Projects](https://github.com/OXI-717/bb-plugins/tree/main/plugins/oxi-projects)** — pair project-bound browser profiles with per-project GitHub, Linear, and Jira boards.
- **[OXI Account Pool](https://github.com/OXI-717/bb-plugins/tree/main/plugins/account-pool-balanced)** — sustain long browser-assisted sessions across multiple provider accounts.

```sh
bb marketplace add git:https://github.com/OXI-717/bb-plugins@main
bb plugin install oxi-browser@oxi-public
bb plugin install oxi-op@oxi-public
bb plugin install vpn-guard@oxi-public
bb plugin install oxi-projects@oxi-public
# Disable BB's built-in account-pool before enabling account-pool-balanced:
bb plugin install account-pool-balanced@oxi-public
```

Full stack recipes, documentation & issues — star on GitHub if useful: [OXI-717/bb-plugins](https://github.com/OXI-717/bb-plugins)
