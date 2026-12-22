# Use an account until exhausted

Open an account card and enable **Использовать до исчерпания** (Use until exhausted).
The account bypasses the pool's progressive weekly cap, quota reserve, schedule and
early-switch threshold, and can serve traffic even when its saved role is reserve.
Requests prefer it inside the projects it is already allowed to serve, and warm
conversations there move to it. A conversation with a saved home account (an outgoing
proxy profile) or a manual thread choice stays where it is. If several accounts are
armed, the normal routing strategy chooses between them.

This option alone does not open other projects: a **Selected only** restriction stays
in force, and accounts assigned to a project stay ahead of general ones.

## Temporary access to all projects

While draining is on, the card offers a second switch,
**Временно пустить во все проекты с высшим приоритетом** (temporarily admit to all
projects with top priority). With both switches on, the account ignores its
**Selected only** restriction, serves every project as well as requests without a
project, and ranks above both project and general accounts. It suits a quota that would
otherwise go unused. Do not enable it for an account that must stay isolated, such as a
client account under an NDA.

- The autopilot permission, client account scopes, disabled and draft accounts,
  authentication errors, model rules and provider limits still apply.
- The switch saves no new home account, so a conversation it let in returns to its own
  project's accounts once the switch is off. A home saved earlier keeps its recorded
  outgoing route.
- A manual thread choice made while the switch is on remains. After the switch is off,
  that thread is refused until the choice is changed.
- Turning draining off turns this switch off too. The RPC
  `account.setDrainOnce` takes it as `allProjects` and rejects it when draining is off.
- An older plugin version ignores the switch and keeps the project restriction.

## When it turns off

Draining turns off when the pool observes the first exhausted provider quota, whether
shared or model-specific, in response headers or a quota refresh. A confirmed quota
rejection also turns it off. Both switches go off together. Generic pacing (429),
network errors and provider outages do not turn them off. Codex windows are taken from
provider data; no five-hour window is assumed.

Draining cannot increase subscription limits. Redeem a saved reset in the provider's
own interface, then refresh quotas in the pool. The saved role, cap and project
restriction apply again; the options stay off until manually enabled. No saved reset is
redeemed automatically. Both switches survive a pool restart, as does their automatic
off state.
