# Disposable journal replay

The [workflow](../../.github/workflows/stand.yml) runs only on GitHub-hosted
Ubuntu machines. Use its manual dispatch to reproduce the measurements. It
also runs daily and on changes to this directory, the workflow or the OP
plugin. It tests the two **released** versions, not the current PR's plugin
implementation.

- Node 24 installs the pinned npm package. `stand.mjs <plugin-version> [bb-version]`
  defaults to BB 0.52.0. The driver requires a published immutable GitHub
  release and a matching pinned tag. It uses BB's managed Git installer with
  an exact semver selector and verifies the installed source after each start.
  The BB launcher and matching CLI use a fresh data directory, loopback ports,
  no in-app updates and an isolated environment. No agent or account is required.
- Each version runs both sizes sequentially on one machine. For each size:
  install the plugin, verify services, stop BB, replace the disposable
  OP partition with v0.1.20 records, then restart. Five percent are legacy
  display receipts. The rest are settled operations distributed across nine
  days. No notification is pending. The initial maintenance marker is absent.
- After 60 seconds of warmup, sample server user + system CPU ticks over
  180 seconds. Only the server process owning the listener is measured.
  Count server stall events timestamped in that window, including those
  naming `plugin_kv` in the longest synchronous work. Verify the journal
  after shutdown. The summary compares CPU ratios within each runner.
- The regression must reproduce (at least 2×). The fixed version must stay
  at or below 1.5×, have zero matching stalls and complete migration at
  both sizes. Passing the negative control means the old release exhibited
  the regression. Incomplete evidence blocks the replay.

The artifacts contain only measurement cards, a missing-release control and
a structured timeline of phases and stall metrics. The data directories,
raw application logs and CLI output are not uploaded. Exit codes: PASS 0,
FAIL 1 and BLOCKED 2.

CI requires a complete timeline: each size has an installation run followed by
a measurement run, including readiness, warmup, sampling and shutdown. Runs
must fit in order within the replay. Independent wall and monotonic readings
may differ by up to 2 ms. For historical pairs without launch timestamps,
`report.mjs` without `--require-timeline` checks the minimum possible gap
(both subsequent launches plus warmup); individual launch boundaries cannot
be reconstructed from those receipts. Mixed and partial timelines are blocked.
