# Third-party notices and contract provenance

OXI-authored adapter code, operator helper, tests, and tool declarations are
provided under the accompanying MIT LICENSE. Do not infer rights to runtime
user data.

- **BrowserOS neo** is a separate AGPL-3.0 application contacted over local
  MCP/HTTP (`https://github.com/browseros-ai/BrowserOS`). No BrowserOS source
  code, binaries, or vendor tool descriptions are bundled in this package.
- `tool-contract.ts` contains OXI-authored descriptions and minimal typed input
  declarations for protocol interoperability. Optional input fields are passed
  through to named granular operations; no vendor output schema is copied.
- **@get-bb/plugin-sdk** (`0.6.104`): BB Plugin SDK, upstream `get-bb/bb`, MIT
  (full notice retained in `LICENSE.sdk`). SDK imports remain external in BB
  builds.
- **Zod** (locked runtime dependency): MIT (full notice retained in
  `LICENSE.zod`). Other npm development dependencies retain their own licenses.

No browser profiles, cookies, credential files, settings, logs, or backups are
part of this package. `copy-profile.py` is an explicit operator tool, never an
automatic runtime step.
