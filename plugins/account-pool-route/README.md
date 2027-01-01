# OXI Account Pool Route

Connects `bb harness` to [OXI Account Pool](../account-pool-balanced/README.md).

## Do you need it

Yes, if you have BB 0.52.2 or newer and `bb harness` uses Claude or ChatGPT through OXI Account Pool. Without it the
rows **Claude through Account Pooler** and **ChatGPT through Account Pooler** are missing in the settings of
`bb harness`, and its chats lose their access within ten minutes.

On BB 0.52.1 and older it changes nothing: there `bb harness` asks the pool directly. Install it before you update BB.

## Install

OXI Account Pool has to be 0.4.208 or later. An older one gives no route: the sign-in of `bb harness` then says that
Account Pooler needs an update.

```sh
bb plugin update account-pool-balanced
bb plugin install account-pool-route@oxi-public
```

There is nothing to set up. A sign-in that `bb harness` already has goes on.

## How it works

Newer versions of BB look for a pool by the service `account-pool/route`, and take a service only from a plugin that
is written for the new plugin API. OXI Account Pool is not yet. This plugin provides the service and passes each
question on to the pool, together with the id that BB gave it of the plugin that asked.

- The pool answers for that plugin. Its key, its project, VPN Guard, limits and the journal are the same as without
  this plugin.
- This plugin has no key, no settings and no access to accounts. The pool refuses it a route of its own, and takes
  the name of another plugin from nobody else.
- A person, the `bb` command and an agent in a chat get no route.
- If BB's bundled `account-pool` is on as well, BB prefers it and shows this plugin as *On standby*. OXI Account Pool
  goes on working for all other chats. Keep the bundled one off.

## When it is no longer needed

Once OXI Account Pool provides the service itself. Its release notes will say so; then remove this plugin with
`bb plugin remove account-pool-route`. Without it nothing of the pool is lost.

## По-русски

Плагин соединяет `bb harness` с OXI Account Pool. Он нужен с BB 0.52.2, если `bb harness` работает с Claude или ChatGPT
через пул. В BB 0.52.1 он ничего не меняет, поэтому поставьте его до обновления BB. Пул должен быть версии 0.4.208 или
новее. Настраивать нечего, ключей плагин не хранит. Он станет не нужен, когда Account Pool начнёт отдавать эту службу
сам: об этом скажет описание выпуска пула.

## Development

```sh
npm ci
npm run typecheck
npm test
npm run build
```
