# Isolated settings preview

Run `npm ci`, `npm run build` and `npm run preview:build` in the plugin directory with Node 24, then serve `preview/dist` with any static HTTP server. The page renders the settings sections that `app.tsx` registers, using the SDK's test runtime and synthetic data. It never connects to BB, GitHub or a tracker. The headings around the sections imitate the host.

Query parameters: `theme=light|dark` and `scenario=default|loading|error`. The scenarios change the machine list; the project settings section has no data of its own.

`panel=<name>` shows one panel from `language-scenes.tsx` with the synthetic answers of `language-fixture.ts`, in the language of the browser or in the one chosen with the RU/EN switch.

`check-language.py` opens the main panels of the built preview in Russian and German browsers at 1280 and 390 pixels in both themes. It looks for Russian text on English pages, sideways scrolling and cut controls, checks that the switch reaches an open tab and survives a reload, and saves screenshots: `uv run --with playwright python preview/check-language.py <output> --chromium <path>`.

The task board, the task card and the credential form are not part of this preview. Check them as described in [VISUAL-QA.md](../VISUAL-QA.md).
