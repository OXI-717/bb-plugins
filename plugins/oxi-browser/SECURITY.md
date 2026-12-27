# Security boundary

`oxi-browser` is an explicit adapter between BB agents and a local BrowserOS
neo instance (`http://127.0.0.1:9010/mcp` on the configured enrolled host).

## Enforced adapter boundaries

- **Explicit binding required:** Projects and threads receive no browser tools
  unless explicitly mapped in `projectProfiles` or `threadProfiles`. There is no
  fuzzy matching and no fallback to the Default browser profile.
- **Privileged operations denied locally:** `run`, raw CDP, profile/target
  management, saved credential/payment tools, and skill management are omitted
  from discovery and rejected in both server and host policy before any network
  request. No JavaScript regex or parser is claimed as a sandbox.
- **Fixed scripts for `run`:** Some BrowserOS versions offer only `run`, which
  executes JavaScript with access to the whole browser. The plugin never exposes
  it, neither as an agent tool nor through the CLI. It sends only script
  templates that are part of the plugin. Arguments travel as one JSON string
  that the script parses; they are never inserted into the code.
- **Profile check in every script:** The profile is selected in a separate run.
  Each script then compares the active profile with the confirmed one before it
  uses any page or tab list. On a mismatch, or without a selected profile, it
  returns without doing anything.
- **Own tabs only:** With `run`, page tools work only on tabs of the thread's own
  BrowserOS tasks. Other tabs appear in the tab list by address and are not
  touched. A group or window closes only if each of its tabs is confirmed as the
  thread's own, checked again on every call.
- **Websites only:** New tabs, navigation and `pursue` destinations accept `http:`, `https:` and `about:blank`. Browser pages, extensions,
  `view-source:`, local files and script addresses are refused before a call.
- **Closed addresses:** The same check, for both kinds of BrowserOS servers,
  refuses link-local addresses (`169.254.0.0/16`, `fe80::/10`) and known cloud
  metadata names and addresses. On the browser host itself it refuses the
  BrowserOS port and the ports in `closedLocalPorts`. Other local ports are
  open. The address is compared in its parsed form, whatever way it is written.
- **History and PDF:** `history` returns visits of the assigned profile, including
  those of the user, as untrusted page text. `pdf` prints only tabs of the thread.
  Its files are readable only by the account that runs the plugin on the browser
  host.
- **Files for websites:** `upload` takes files only from the folder
  `browser-files` in the storage of the thread, and copies that `download` or
  `pdf` returned in the same thread. The file is read once, on the machine of
  the thread, without following links. On Linux the system confirms the place of
  the opened file; on other systems a weaker check compares the folder and the
  file before and after the reading. With `run`, the browser gets the content,
  not a path.
  Hidden, linked and special files, files in folders below `browser-files` and
  other paths are refused; the reply does not repeat the path. A path of another
  thread gets the same answer whether the file exists or not.
- **Copies:** Downloads and PDF files are kept in a private folder per thread,
  within a fixed space. Copies older than seven days are removed at the first
  browser call after the plugin starts and whenever it keeps another file;
  without such calls they stay longer. Cleaning touches only files that the
  plugin created. Scripts that carry file contents or paths are marked
  so that BrowserOS keeps them out of its journal.
- **Page code stays in the page:** The code of `evaluate_in_page` is passed to
  the page as text. It cannot reach the surrounding script or its browser access.
- **Per-thread session isolation:** Each thread owns an independent MCP session
  and serialized request queue. On HTTP 404, the stale session is retired. Only
  a plain tab listing, which changes nothing, continues once in a new session
  after the same profile is confirmed again. No other call is retried.
- **Errors do not quote arguments:** A refused `pursue` call names the field, its
  rule and, for a label, the reserved word in it. Values, whole labels and
  unknown names stay out of errors and logs. With `run`, an error that repeats
  any part of an entered value is replaced by its code, and with `sensitive` the
  text is always left out. This also covers dialogs, and a `sensitive` dialog answer
  makes the action that enters it sensitive. Scripts that carry entered values are marked so that
  BrowserOS keeps them out of its journal. Errors about the profile or the tool
  set include the shortened text of BrowserOS.
- **Uncertain results are not repeated:** If BrowserOS cannot confirm an action,
  the reply says that it may have been performed. The plugin does not retry it.
- **Bounded payloads and timeouts:** Arguments are capped at 256 KiB and
  upstream responses at 6 MiB. Host deadlines are 90s (130s for `pursue`).
- **Loopback-only transport:** BrowserOS remote MCP and external agent
  integrations stay disabled; the BB host adapter connects only to local
  `127.0.0.1:9010/mcp`.

## Limitations

`evaluate_in_page` executes page-context JavaScript inside the assigned browser
tab. Web pages and downloaded files remain untrusted; this plugin is not an OS
sandbox.

The upload folder limits which files a call can name. An agent that can read a
file elsewhere can also copy it into the folder; use file permissions and the
approval settings of your agent to control that.

BrowserOS versions with separate tools take uploads as paths. They get the path of
a private copy, which includes the file name, and may record it in their journal.

The website decides how large a download is, and the browser saves the whole file.
The plugin checks the size after that and removes a copy that is too large at once,
so the browser host needs free space for downloads.

The address check covers the address given in a call. It is not a network
filter; use a firewall or network policy where one is needed.
