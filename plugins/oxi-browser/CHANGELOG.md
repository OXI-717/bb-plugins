# Changelog

## 0.1.11

- A thread without a storage folder, such as one whose provider runs on the BB server, is no longer told to copy files into `$BB_THREAD_STORAGE/browser-files`. `upload` gives one clear refusal for every name and path it cannot take there, and the hints for agents say that only paths from `download` and `pdf` work. These paths are accepted as before.
- Which files `upload` accepts has not changed.

## 0.1.10

- `upload` works from a managed folder. Copy a file into `browser-files` in the storage of the thread (`$BB_THREAD_STORAGE/browser-files`) and pass its name. Files in folders below it are not accepted. This works the same way on every machine: the plugin reads the file where the thread runs and hands its content to the browser. The limit is 3 MB (3,000,000 bytes) for all files of one call. Either all files are selected or none.
- Paths returned by `download` and `pdf` can be passed to `upload` in the same thread, with both kinds of BrowserOS servers. The plugin keeps its own copy of each download, so the file stays available if the original is moved.
- Other paths are refused with a hint. **If your agents passed paths from elsewhere on the browser host, they now have to copy the file into the folder first.**
- Copies are private to the thread and are removed after seven days, when the plugin next cleans up, or earlier if space is needed. They take up to 64 MiB and 200 files per thread, and 512 MiB and 1,000 files on the browser host.

## 0.1.9

- New tabs, navigation and `pursue` destinations pass one address check, the same for both kinds of BrowserOS servers. Link-local and cloud metadata addresses are closed, and on the browser host also the ports of BrowserOS and BB. Other local ports stay open for checking your own sites.
- New setting `closedLocalPorts`, `38886, 38887` by default. Add your ports if BB uses others. To let agents open the BB interface in the project browser, remove its port from the list.
- With separate BrowserOS tools, addresses must be complete, such as `https://example.com/`, as with the script tool.
- The check covers the address given in a call and is not a network filter; see [Limitations](SECURITY.md#limitations).

## 0.1.8

- `pursue`, `read` as markdown and tab groups work again for tabs opened after a pause. After about five minutes without calls, BrowserOS starts a new work session and refuses these functions for all earlier tabs. The plugin kept opening new tabs in the earlier set, so they were refused too. It now starts a new set when needed and keeps the earlier tabs as the thread's own.
- For a tab opened before the pause, the reply says why BrowserOS refuses and what to do instead. `read` returns plain text for such a tab instead of failing. Snapshots, actions and navigation work as before.
- A second `pursue` with a new goal starts, even if BrowserOS handed the previous goal back.
- `act` with `diff: summary` explains the case when BrowserOS lists no separate changes because they take up more than half of the page.

## 0.1.7

- `history` and `pdf` work again with BrowserOS servers that offer only the script tool. `history` lists visits of the assigned profile. `pdf` saves a tab of the thread as a private file on the browser host and returns its path. The limit is 16 MiB, and files are removed after seven days.

## 0.1.6

- The browser works again with BrowserOS servers that replaced their separate tools with one script tool, `run`. The `project_browser_*` tools keep their names and arguments. Servers with the earlier tools are used as before.
- The plugin decides by the tools a server offers, not by its version. If neither set is there, the error names the server version, the missing tools and the offered ones.
- Agents still cannot call `run`. The plugin sends its own fixed scripts and passes arguments as data. Each script first checks that it runs in the assigned profile and otherwise does nothing.
- Errors about profile selection now include the text of BrowserOS, shortened.
- With the script tool, only tabs opened by the thread can be read, changed or closed. They stay with the thread after its session expires. Tab groups and windows close only when all their tabs belong to the thread.
- With the script tool, some replies differ. A dialog is answered during the action that opens it, so `dialog_accept` and `dialog_dismiss` apply to the next action. Screenshots ignore `size`. A fixed pause is limited to 60 seconds. Only website addresses can be opened, not pages of the browser itself. Long page text and results are cut, without a file on the browser host.
- `history` and `pdf` are not available with the script tool yet and say so.

## 0.1.5

- The plugin page has a short overview. The README names the required BB version.

## 0.1.4

- Listing tabs works again after BrowserOS ended an idle session. The plugin opens a new session with the same bound profile, lists the tabs once and says that the session was renewed. Every other call still stops without a retry, because it may refer to a page or group of the old session.
- If the new session cannot confirm the profile, no tabs are listed, and the error names both causes.
- HTTP 404 before any session exists is reported as a BrowserOS error, not as an expired session.
- A refused `project_browser_pursue` call names the argument and its rule, for example a reserved word in a label. It never repeats the text you passed.

## 0.1.3

Added `project_browser_pursue` for bounded multi-step browser navigation (`maxSteps` 1-40) with profile ownership verification and sensitive-input rejection.

## 0.1.2

Removed privileged `run` discovery and enforced local server/host denial before network traffic, with independently authored typed tool schemas.

## 0.1.1

Initial per-project and per-thread BrowserOS profile bridge for BB agents with isolated MCP sessions and an operator profile-copy helper.
