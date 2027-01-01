# OXI Model Connections

A standalone model and connection chooser for [BB](https://github.com/get-bb/bb) that presents local provider authentications and supported [OXI Account Pool](../account-pool-balanced/README.md) routes in one searchable view. It adds a **Models** button to the message field, an **OXI Model Connections** button to the thread header, a panel beside threads and the new-thread form, and a navigation page without patching or hiding BB's native model menu.

## Install

```sh
bb marketplace add git:https://github.com/OXI-717/bb-plugins@main
bb plugin install model-connections@oxi-public
```

Or install a tagged release directly:

```sh
bb plugin install git:https://github.com/OXI-717/bb-plugins.git@^0.1.1 --subdirectory plugins/model-connections --tag-prefix model-connections/
```

Requires BB 0.46.1+ (Plugin SDK `>=0.6.49`) and Node/npm.

## The list at the message field

**Models** opens a list of all providers with their names: a sheet on a phone, a window above the field on a computer.

- **Choosing:** open a provider and tap a model. It is set at the message field and the text stays. In a started chat another provider means that BB continues in a new chat; the list says so before the tap.
- **Groups:** **Favorites**, **Via the pool** and **Direct**. The pool has to confirm a provider before it stands in its group.
- **Search** covers providers and models. Models are asked for when you open a provider or search, two providers at a time.
- **Star** a model to keep it in Favorites on every machine. **Hide** a provider to remove it from this chooser on this machine; it keeps working, and the search finds it again.
- **State:** the list opens with what BB knows. The check of the machine and the pool comes later and never moves the rows; **Update the order** appears when it would place them differently. A connection that was not checked can be chosen, as in BB's own menu. One that is known not to work shows the reason and cannot be chosen.

BB folds the buttons of more than three plugins at the message field behind **More plugin actions**. In the collapsed field neither this button nor BB's model menu is shown.

## How connections are grouped

- **Local connections:** Provider-owned authentication reported ready on the selected execution machine.
- **On the BB server:** A provider that BB runs in its own server, such as `bb-harness`, occupies no machine and may report no sign-in state. It is listed with the local connections once it offers at least one model, marked as running on the BB server.
- **Pooler:** Supported OXI Account Pool routes with enabled routing and at least one enabled account. The pool does not tell other plugins about its Antigravity accounts, so that route is open when the client is ready on the machine. This reflects current configuration state, not a live network health check or a guarantee about which account handles the next request. When Account Pool sends Codex to an external pool, Codex also appears here and is selectable only while that connection is usable.
- **In a chat on the BB server:** Such an engine occupies no machine, and every other engine works for it in a child chat. There the list has two other groups, **In this chat** and **As a child chat**. Each row still says whether it goes through the pool.
- **Hidden & unavailable:** Missing installations, unknown authentication states, server providers without models, and entries you chose to hide on the current machine. Hiding affects only this chooser on that machine; it does not disable providers, alter Pooler routing, or interrupt running work.

Native provider artwork is shown when available, with compact letter/symbol fallbacks for custom pooled connections.

## Switching models and providers

- **Same provider:** Selecting a model updates the thread's sticky model and reasoning through BB's public SDK without interrupting an active response. Selecting a non-default service tier opens a new thread because BB's thread-update SDK method does not modify service tiers.
- **Different provider:** Opens BB's native new-thread composer after an explicit click, pre-seeded with a reference to the source thread and its workspace inside the same project. You can review prompt, attachments, environment, and permission mode before sending. The source thread is not stopped; the new thread is created as its child.

- **Provider on the BB server:** Its threads have no environment. The panel works in them too: a model change applies to the next turn, and another provider opens a new thread on the machine you choose. The environment in the creation form is only a hint for such a provider.

## Safety and data boundaries

- Model catalog loading, reasoning reconciliation, draft handling, and submission controls remain BB-owned. Confirmed selections are revalidated before mutation: if execution routing changes between open and submit, the action fails closed instead of silently switching groups.
- Thread creation uses a bounded persistent journal so an uncertain spawn is never resent automatically, even across plugin reloads.
- The chooser reads only a read-only subset of OXI Account Pool's `status.get` and `thread.account` RPCs. It never receives API keys, tokens, or account emails. If Account Pool is unavailable, known pooled routes stay unavailable rather than being relabeled as local. If it does not answer within 8 seconds, the chooser asks once more and then says that the pool did not respond in time.

## Works well with

The chooser works on its own for local providers. Install any of these with `bb plugin install <id>@oxi-public`. The [plugin stacks](../../README.md#3-curated-plugin-stacks) show complete sets.

- [OXI Account Pool](../account-pool-balanced/README.md) (`account-pool-balanced`): fills the Pooler group with quota-balanced routes for several accounts. Disable BB's built-in `account-pool` first.
- [OXI VPN Guard](../vpn-guard/README.md) (`vpn-guard`): VPN admission control for protected routes.
- [OXI Pool Maintenance](../pool-maintenance/README.md) (`pool-maintenance`, optional): holds turns during pool upgrades.
- [OXI Provider Icons](../oxi-provider-icons/README.md) (`oxi-provider-icons`, optional): local theme-aware marks in the model picker and usage header.

## CLI and RPC

```sh
bb model-connections list --host <MACHINE_ID> --json
bb model-connections list --thread <THREAD_ID> --json
```

Inspect the `catalog`, `picker`, `favorite`, `visibility`, `apply`, and `create` RPC methods with:

```sh
bb plugin rpc inspect model-connections
```

## Development

```sh
cd plugins/model-connections
npm ci
npm run typecheck
npm test
bb plugin build .
```

All test fixtures are synthetic. Visual checks cover narrow and wide viewports, loading/error states, and keyboard navigation.

## License

MIT. See [LICENSE](../../LICENSE).
