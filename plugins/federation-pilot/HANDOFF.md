# Independent-server handoff compatibility

The existing RPC names remain so companion clients receive a clear result during migration. `handoffTargets` returns no write targets. Options, prepare, upload and commit reject before transport, even with an explicit `spawn` grant. A thread creation grant does not authorize file uploads or permit bypassing native action policy through a legacy handoff reply.

`handoffSource` reads an ordered event page from an exact server/project/thread with a `read` grant. It verifies project membership before and after the read. It serves calls from other plugins. Any other caller also needs `allowAgentReads` on the connection, as the native agent read tools and bindings do.

`handoffStatus` can still inspect an existing operation record. Records saved as uploading or creating are reported as uncertain. The plugin never resumes those writes automatically.
