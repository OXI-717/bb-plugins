# OXI Browser for BB

Let BB agents work inside your live, already-signed-in [BrowserOS neo](https://github.com/browseros-ai/BrowserOS) Chromium profiles — strictly bound to the exact project or thread you choose, with zero fallback to the Default profile and local blocking of privileged `run`, raw CDP, saved passwords, and payment cards before any network traffic.

The plugin ships an independent, MIT-licensed BB adapter contract that communicates with the separate BrowserOS neo application (AGPL-3.0) over local loopback MCP without enabling global browser agent integrations.

## Install

Requires BB 0.48+ (Plugin SDK 0.6.104+).

Once published to the BB marketplace, install directly from BB's built-in store (**Settings -> Plugin marketplaces**) or via CLI:

```sh
bb plugin install oxi-browser
```

Or install from the `oxi-public` marketplace catalog:

```sh
bb marketplace add git:https://github.com/OXI-717/bb-plugins@main
bb plugin install oxi-browser@oxi-public
```

Or pin an immutable release tag directly from Git:

```sh
bb plugin install git:https://github.com/OXI-717/bb-plugins.git@^0.1.6 --subdirectory plugins/oxi-browser --tag-prefix oxi-browser/
```

No frontend bundle is required; the plugin runs a BB server entry and a host entry on your chosen enrolled machine.

## Configuration

### 1. Local loopback vs. remote MCP

Keep BrowserOS **remote MCP disabled** and its external agent integrations disconnected. BB's host entry runs on the same machine as BrowserOS and connects strictly to the local loopback endpoint `http://127.0.0.1:9010/mcp` — nothing is exposed over the network, and no external MCP entry is added to agent configs.

Quick self-check on the host running BrowserOS (any HTTP response confirms port `9010` is listening locally):

```sh
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:9010/mcp
```

### 2. Plugin settings in BB

First look up your exact IDs via CLI (or in the BB UI):

- Enrolled host ID: `bb machine list` (alias `bb host list`, or **Settings -> Machines**)
- Project ID: `bb project list` (or **Settings -> Projects**)
- Thread ID *(optional)*: `bb thread list`

Then configure **Settings -> OXI Browser**:

- `browserHost`: enrolled BB host ID running BrowserOS neo (for example `host_example123`).
- `projectProfiles`: JSON object mapping exact BB project IDs to exact native Chromium profile names, for example `{"proj_example":"Work"}`. No fuzzy matching and no fallback to the Default profile. Native profiles must already exist and have a normal browser window open. Unbound projects receive no browser tools.
- `closedLocalPorts`: ports of the browser host that agents cannot open, `38886, 38887` by default (the BB server and its host daemon). Add your ports if BB uses others. The port of BrowserOS is always closed. Other local ports stay open, so agents can check sites that you develop.
- `threadProfiles` *(optional)*: JSON object mapping exact thread IDs to `{"projectId": "proj_example", "profile": "Research"}`. A thread binding overrides the project default and refuses reuse if the thread moves to another project. To dedicate a profile to a single thread, omit that project from `projectProfiles`.

## Usage

Bound projects receive `project_browser_*` tools when a new provider session starts. Verify the active session's tool catalog before use: resuming or compacting an older session may keep its original tool list until a fresh session is created.

An operator diagnostic CLI is also provided:

```sh
bb project-browser call tabs '{"action":"list"}' --json
```

The CLI follows the invoking thread/project binding and cannot switch to an unbound profile.

### BrowserOS versions

The plugin asks BrowserOS which tools it offers and supports two kinds of servers:

- **Separate tools** (earlier BrowserOS versions): calls are forwarded to the tool of the same name.
- **One script tool, `run`** (BrowserOS neo server 0.0.116 and later): the plugin does the same work with its own fixed scripts. Agents see the same `project_browser_*` tools and cannot send scripts themselves.

With the script tool, a few things work differently:

- A thread can use only the tabs it opened, including popups from them. The tab list still shows the other tabs of the profile, marked `user` or `other-agent`.
- BrowserOS closes a dialog before the next call could answer it. A confirmation is dismissed and reported. To accept it, call `act` with `dialog_accept`, then repeat the action that opens the dialog.
- Numbers on an annotated screenshot are labels. The reply lists the centre of each one for `click_at`.
- `pdf` prints only the thread's own tabs, up to 16 MiB.
- `history` lists visits of the assigned profile, up to 1000. A long list is cut, and the reply says so.
- `upload` needs the reference of the file input.

### Files for websites

`project_browser_upload` selects files from two places:

- **The folder `browser-files` in the storage of the thread.** The agent copies a file directly there, not into a folder below it, and passes its name:

  ```sh
  mkdir -p "$BB_THREAD_STORAGE/browser-files"
  cp report.pdf "$BB_THREAD_STORAGE/browser-files/"
  bb project-browser call upload '{"page":1,"ref":"e5","file":"report.pdf"}'
  ```

  The steps are the same on the browser host and on any other machine. The plugin reads the file on the machine of the thread and passes its content on.
- **Files that `download` and `pdf` returned in the same thread.** Pass the returned path. If the plugin could not keep a copy of a download, the reply says so.

Any other path is refused, and so are hidden files, links, folders and special files. The files of one call may have up to 3 MB (3,000,000 bytes) together, and up to 20 files are accepted. If one file is refused, none is selected. The website gets the original file name without a path.

The plugin keeps downloads and PDF files in its data folder on the browser host, up to 64 MiB and 200 files per thread, and 512 MiB and 1,000 files in total. Copies older than seven days are removed at the first browser call after the plugin starts and whenever it keeps another file; without such calls they stay longer. When space is needed, the oldest copies go first. With the separate tools, the browser gets the path of a copy and reads the file only when the website sends it, so copies for uploads are kept there too. They are the last to go, and not within the first hour. If there is no space for a new one, `upload` is refused before anything is selected. The browser also keeps its own file of a download, which the plugin does not remove. With the separate tools on macOS, the system may ask whether BB may access the Downloads folder.

A thread without a storage folder, such as one whose provider runs on the BB server, or on a machine that does not answer, can upload only its own downloads and PDF files. The other browser tools are not affected.

### Session isolation and tabs

Every thread owns a separate MCP transport session persisted privately on the host across idle worker restarts. Requests within a thread are serialized, and the bound profile target is reasserted before every operation. BrowserOS can end a session while its thread is idle, and answers the next request with HTTP 404. The stale session is then retired:

- **Listing tabs** (`tabs` with action `list` and no `groupId`) continues once in a new session, with the same bound profile confirmed again. The reply starts with a note that the session was renewed.
- **Every other call** fails and is **not** automatically retried, because it may refer to a page or group of the old session. List tabs on the next call.

With the separate tools, tabs opened earlier then no longer belong to the thread. Pass your recorded `groupId` to reclaim only your own tab group. With the script tool, the plugin remembers the thread's own set of tabs on the browser host, so open tabs are listed as `mine` again. A browser restart ends that set.

With the script tool, BrowserOS also starts a new work session after about five minutes without calls. Tabs opened before it stay `mine`: snapshots, actions, navigation, `grep`, plain text and ordinary screenshots work. BrowserOS then refuses `pursue`, `read` with links or console messages, annotated screenshots, and changes to groups and windows for them. The reply says so. Open the address in a new tab to use these functions; `read` as markdown falls back to plain text.

### Multi-step navigation (`project_browser_pursue`)

Use `project_browser_pursue` with an owned tab ID and a target `goal` for multi-step navigation before visual verification. The host confirms that the tab belongs to the current session and confirmed profile before forwarding the call. Pass only non-sensitive text in `values` and labeled URLs in `destinations` — keep passwords, tokens, and card details out of arguments. A label in `values` that contains a word such as `password` or `token` is refused even if its text is harmless; choose a different label. Errors name the argument and its rule, never the text you passed. Optional `maxSteps` defaults to `12` (range `1-40`). After completion or hand-back, inspect the page with `project_browser_read` or `project_browser_screenshot`. BrowserOS neo requires Ultrafast and a configured decisions worker for `pursue`.

## Security boundary

The plugin exposes granular browser tools and `pursue`. The script tool `run`, raw CDP, profile/target management, saved credential/payment tools, and skill management are omitted from discovery and rejected locally in both server and host policy before any network traffic. See [SECURITY.md](SECURITY.md) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

HTTP calls enforce a 90-second host deadline (100s RPC budget), or 130s/140s for `pursue`. Arguments are capped at 256 KiB and upstream output at 6 MiB, with no automatic retry on ambiguous mutations, redirects, or connection errors.

## Native profiles and operator copy helper

Use native Chromium profiles in BrowserOS's standard profile menu rather than separate `--user-data-dir` instances. Profile provisioning is an explicit operator step, never an agent tool.

When both source and destination browsers are closed, you can preflight a profile copy with:

```sh
python3 copy-profile.py <source-profile-directory> <BrowserOS-data-root> <display-name>
```

Add `--apply` to copy into a new native profile, back up `Local State`, and verify history/bookmarks integrity. Add `--portable` for newer Chromium sources to transfer only history, bookmarks, and favicons without browser-specific settings or account files. Cookie and password encryption can differ between browsers; no Keychain access or automatic login transfer is performed.

## Recommended Stack

- **[OXI 1Password](https://github.com/OXI-717/bb-plugins/tree/main/plugins/oxi-op)** — keep credentials out of browser prompts with routine vs. approved admin profiles.
- **[OXI VPN Guard](https://github.com/OXI-717/bb-plugins/tree/main/plugins/vpn-guard)** — hold protected agent turns automatically whenever host VPN connectivity drops.
- **[OXI Projects](https://github.com/OXI-717/bb-plugins/tree/main/plugins/oxi-projects)** — pair project-bound browser profiles with GitHub, Linear, and Jira task boards.
- **[OXI Account Pool](https://github.com/OXI-717/bb-plugins/tree/main/plugins/account-pool-balanced)** — keep long browser-assisted sessions running across multiple provider accounts.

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

## Development and verification

```sh
npm ci
npm run typecheck
npm test
python3 -B -m unittest discover -s . -p test_copy_profile.py
bb plugin build .
```

The test suite exercises session isolation and persistence, explicit project/thread bindings, local denial of protected tools, `pursue` schema and tab ownership checks, timeout selection, sanitized error reporting, SSE parsing, and session renewal after HTTP 404 against a local synthetic MCP server. The scripts for `run` are executed against a fake browser, including attempts to inject code through every text argument, to reach the script from page code, and to use another profile or another tab.

## License

MIT for all OXI-authored adapter code, helper scripts, tests, and tool declarations; BrowserOS neo itself is a separate AGPL-3.0 application contacted over local MCP. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
