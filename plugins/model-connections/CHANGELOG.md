# Changelog

## 0.1.10

- Added Russian and English interface support. The panel opens in the browser language (Russian for `ru*`, English for other locales) and provides a live RU/EN switch in the panel header that applies immediately without reloading.
- The language preference is shared with other OXI plugins via the common storage key and stays in sync across open tabs.
- Connection rows carry a `detailCode` alongside the existing `detail` text; RPC contracts, CLI JSON output, and server error semantics remain backward-compatible.
- The thread header button keeps its compact width and label unchanged across languages.
