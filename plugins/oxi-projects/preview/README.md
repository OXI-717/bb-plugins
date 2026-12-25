# Isolated settings preview

Run `npm ci`, `npm run build` and `npm run preview:build` in the plugin directory with Node 24, then serve `preview/dist` with any static HTTP server. The page renders the settings sections that `app.tsx` registers, using the SDK's test runtime and synthetic data. It never connects to BB, GitHub or a tracker. The headings around the sections imitate the host.

Query parameters: `theme=light|dark` and `scenario=default|loading|error`. The scenarios change the machine list; the project settings section has no data of its own.

The board, task cards, credential form and thread panels are not part of this preview. Check them as described in [VISUAL-QA.md](../VISUAL-QA.md).
