
### Guard timing observations

Selected model flights record `guard-check` events for checks before dispatch,
after response headers and after cooldown waits. Timing measures only the actual
Guard call, using a monotonic clock; local VPN evidence and queue time are not
included. Fixed outcomes distinguish direct permission, allowed, blocked,
timeout, invalid decision, RPC failure and unavailable Guard. No raw errors,
headers or credentials are recorded. The request/account/provider identity is
inherited from the existing flight trace. Background enforcement and quota or
login checks are outside this coverage. `observations.guardChecks` summarizes
all retained events, independently of the displayed row page, within existing
journal retention and size limits. It does not reconstruct older failures or
claim provider reachability. Observer failures never change admission decisions.
