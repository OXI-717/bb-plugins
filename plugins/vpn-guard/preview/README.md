# Isolated panel preview

From the plugin directory, run `npm ci`, `npm run preview:build`, then serve `preview/` with any static HTTP server. This renders the actual `GuardPage` component with synthetic in-memory RPC data. It never connects to BB, VPN hosts, providers or the automation controller. Generated bundles are ignored by Git.

Query parameters: `lang=ru|en`, `theme=light|dark`, `pane=320|390|1024`, `long` for a long machine name, and `scenario=loading|unknown|recovery|error|host-block|controller`. `lang` saves the choice like the RU/EN buttons do; without it the page uses the saved choice, then the browser language. The default shows a connected machine and no recovery pending. Unknown evidence disables restore; recovery opens native plugin settings; loading never answers the status read; error simulates a failed one. Preview actions are local simulations and unsupported actions return an explicit error.

Check mobile viewports and a narrow `pane=320` inside a wide desktop viewport. Normal vertical page scrolling remains available when detailed configuration is open; the component does not add a nested scroll container.

`controller` shows a refused recovery while the next attempt is already running: the reason must stay visible.

`host-block` displays two selected synthetic machines, one independently blocked while the other remains available. Each machine button changes only its own in-memory manual block.
