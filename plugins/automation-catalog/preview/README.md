# Catalog panel preview

The catalog panel over synthetic in-memory data. It never connects to a BB
server. Run it with the [browser smoke runner](../../../scripts/ui-smoke/README.md):

```sh
npm ci --prefix scripts/ui-smoke
npm ci --prefix plugins/automation-catalog
node scripts/ui-smoke/run.mjs automation-catalog
```

Scenarios: `live` (no warning), `archived`, `missing`, `unavailable`,
`discussion-error` (a discussion refused because the parent is archived), and
the list states `loading`, `error` and `empty`. Every scenario also checks the
single repository link below the header actions.

`build.mjs` generates the Tailwind utilities from the plugin sources over the
BB palette in `theme.css`, so the run needs no BB installation. Generated files
in `preview/dist/` are ignored by Git.
