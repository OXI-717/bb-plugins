# Account Pooler settings preview

Use the [browser smoke runner](../../../scripts/ui-smoke/README.md) with a
local browser and the published BB CLI. From the repository root, build the
plugin before running the preview so it uses the current scoped stylesheet:

```sh
npm ci --prefix scripts/ui-smoke
npm ci --prefix plugins/account-pool-balanced
npm run build --prefix plugins/account-pool-balanced
node scripts/ui-smoke/run.mjs account-pool-balanced
```

The preview validates synthetic replies against the RPC output schemas at
build time. The providers case puts Claude, Codex, Cursor and Google accounts side by side.
The admissions case shows the five admission states of a Google account, including a
stale reading. The server case takes the same states from the session and quota
classes of the server on synthetic accounts, and the card case opens its card with every block.
The priority threads case opens the account settings, changes how many sessions
stay free, picks all conductors by one button and saves. Its threads include two
with one title, a long title and a chosen one that BB archived. The English case changes the language by the switch in the first line, opens the closed blocks, the card of
each kind of provider, a menu and a dialog, and looks for forgotten Russian text and sideways scrolling.
The unavailable
exit case opens an account card with a failed exit and names from a script.
The fixed exit case opens the card of a provider whose exit cannot be chosen.
The Google exit case opens a prepared account and chooses its exit.
The Google connection case runs the real service over two machines in memory: machines, exit, a dialog closed
halfway, a sign-in on each machine and the block of the card.
The thread cases open the dialog of the thread header: moving a begun Google chat, taking it
back, and the reason when its launcher cannot stop on request.
The failed refresh case starts with a successful HTTP account snapshot and
triggers a second read through the SDK's realtime subscription. The empty
and long-address cases use the same settings slot and styles.
