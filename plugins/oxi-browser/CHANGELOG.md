# Changelog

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
