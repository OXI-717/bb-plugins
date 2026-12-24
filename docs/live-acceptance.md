# Acceptance receipts

Every pull request needs one fenced JSON block labelled `live-acceptance`.
The required `public-hygiene` job reads the event file on open, reopen, edit,
new commits and transition to ready. The [release gate](ci-selection.md)
requires this job to succeed. Use the full **PR head** SHA, even when CI checks
out a temporary merge commit. Refresh the block after pushing a change.

CI checks structure and revision binding. Reviewers verify the stated scope,
measurements and sources. Keep evidence public-safe. Use anonymous summaries,
reproducible commands or public artifacts. Keep raw traffic, host details,
credentials, customer data and private log links out of the PR.

## Choose the scope

- Use `local` for changes confined to internal logic, documentation or tests.
  Give the reason, real input, observed result and a reproducible source.
- Use `live` for changes to network routes, providers, access, limits, UI,
  storage or delivery. Run through the actual consumer with authorized data.
  CI requires live evidence for paths under `plugins/` except Markdown,
  `*.test.ts` and `*.test.tsx`, and for top-level scripts named `upgrade-*`.
  This conservative floor includes package manifests. Review the behavior of
  every change, including files outside these paths.
- For agent instruction changes add `models`, an object keyed by distinct model
  names. Each value describes cases, decisions and evidence from a fresh session.
  CI requires at least two for AGENTS.md, CLAUDE.md, SKILL.md and changes under
  rules/ or .agents/rules/. Use `--rules` for other changes to rule delivery.

Replace the illustrative values in this local example.

```live-acceptance
{
  "scope": "local",
  "head": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "reason": "Only the release checker changed",
  "data": "Current tracked server registration with trailing RPC arguments",
  "result": "Wiring recognized, missing callback rejected",
  "source": "python3 -m unittest discover -s scripts -p test_ci_acceptance.py"
}
```

## Verify a live route

Before building a release, reproduce the failure or missing behavior on an
isolated target. Check real firewall, TLS, proxy and user permissions. Run the
same scenarios on the candidate before merge. A model listing, health check
or mock cannot establish that the consumer completed a turn. Verify a tool
call, stream continuation and the final answer in the client. Include request
counts, retries, denials and recovery where applicable. For UI, verify the
visible result and the underlying effect.

Use only one block in the PR. This live example illustrates a gateway change.

```live-acceptance
{
  "scope": "live",
  "head": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "route": "Clean client through TLS gateway to provider and back",
  "boundaries": ["network", "model", "auth", "limits"],
  "expected": ["tool-round-trip", "limit-recovery"],
  "limits": {"mode": "observe-only", "basis": "Collect a baseline", "enforced": false},
  "baseline": {
    "at": "2026-01-01T10:00:00Z",
    "source": "Client capture before fix",
    "failure": "Stream stopped after tool output"
  },
  "candidate": {
    "mode": "live",
    "at": "2026-01-01T10:15:00Z",
    "source": "Clean client trace on candidate",
    "independent": "Gateway stream and quota counters",
    "preflight": "Checked TLS, access scope and upstream route",
    "data": "One tool read, exact answer, one 429 and successful retry after reset",
    "steps": ["user", "boundary", "turn", "tool", "resume", "stream", "access", "usage", "result"],
    "results": {"tool-round-trip": "pass", "limit-recovery": "pass"}
  }
}
```

Use increasing timestamps with time zones. Each run needs different primary
and independent sources. The result keys must match the unique expected
scenarios exactly. Any observed failure, missing evidence or skipped scenario
blocks the transition. Include `user`, `result` and exactly these additional
steps for the declared boundaries.

| Boundary | Steps |
|---|---|
| network | boundary |
| model | turn, tool, resume, stream |
| auth | access |
| limits | usage |
| ui | action, visible |
| database | readback |
| host | installed |

For limits and timeouts provide a `limits` object with a `basis`. Enforced
thresholds require `mode` set to `measured`, a `period`, a positive integer
`samples` and a `margin` explanation. Observation requires `enforced: false`.

## Check the installed version

Save the JSON without its Markdown fence. Use the second command after the
first controlled installation, before expanding rollout or declaring success.
Add a `delivery` object with the same fields as `candidate`, a later run,
fresh evidence, a `target` description and the actual installed commit in
`revision`. Repeat the full route on the installed package. If the package
changes, recheck affected scenarios.

```sh
python3 scripts/live_acceptance.py --receipt receipt.json --head "$PR_HEAD"
python3 scripts/live_acceptance.py --receipt receipt.json --head "$PR_HEAD" --ready "$INSTALLED_SHA"
```

To match CI locally, add `--changed-files` with a file produced by
`git diff --no-renames --name-only -z "$BASE...$PR_HEAD"`. Local evidence
cannot certify installation. Push and tag events have no PR body. The
installation check is a separate operator action.
