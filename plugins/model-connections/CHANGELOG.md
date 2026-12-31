# Changelog

## 0.1.11

- Providers that BB runs in its own server, such as `bb-harness`, can be selected. They report no sign-in state, so the chooser asks BB for their models instead: with at least one model the row is available and says that it runs on the BB server, without any it stays closed and points to the sign-in. A sign-in state that a provider does report still decides.
- The panel, `apply` and `bb model-connections list --thread` work in threads of such a provider, which have no environment. Other threads without an environment are refused as before.
- A new thread with such a provider needs no machine. Other providers still require one.
- A changed provider option in the creation form, such as the account, no longer makes the request fail. It reaches BB as chosen.
- Catalog rows carry an optional `placement`. With BB versions that do not report it, nothing changes.

## 0.1.10

- Added Russian and English interface support. The panel opens in the browser language (Russian for `ru*`, English for other locales) and provides a live RU/EN switch in the panel header that applies immediately without reloading.
- The language preference is shared with other OXI plugins via the common storage key and stays in sync across open tabs.
- Connection rows carry a `detailCode` alongside the existing `detail` text; RPC contracts, CLI JSON output, and server error semantics remain backward-compatible.
- The thread header button keeps its compact width and label unchanged across languages.
