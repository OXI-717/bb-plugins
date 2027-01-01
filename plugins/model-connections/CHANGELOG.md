# Changelog

## 0.1.15

- A press beside a button in the list of models, such as the line of hidden providers or the title of a group, no longer closes the list. A hidden provider can be restored from there again.
- The search takes the models that BB keeps for the machine, so it also answers at once in a chat with its own folder. An opened provider shows that list first, and the answer for the chat itself replaces it.
- The list starts from the groups that the pool confirmed last after a restart or an update of the plugin too.
- The panel and the list show the icon that BB shows for a provider, including one from another plugin such as OXI Provider Icons. The own letters are gone.

## 0.1.14

- A **Models** button at the message field opens a list of every provider with its name: a sheet from the bottom on a phone, a window above the field on a computer. BB's own model button stays where it is.
- The list shows the providers of BB at once. What the machine and the pool say about them comes later: it changes the text of a row and never moves the rows. When the pool does not answer, you can still choose.
- Groups: **Favorites**, **Via the pool** and **Direct**. A provider stands in the pool group only after the pool has confirmed it. Until the first answer there is one group without such a claim.
- One search covers providers and models. The models of a provider are asked for when you open it or search, two providers at a time.
- A star keeps a model in Favorites. Hiding a provider hides it in this chooser only, and the search still finds it with a button to restore it.
- A choice sets the model at the message field and keeps the text. In a started chat the list says before the tap that another provider opens a new chat.
- A provider that cannot be used is listed with the reason.
- Hiding or restoring a connection in the panel no longer waits for the pool.

## 0.1.13

- In a chat of an engine that runs in the BB server, such as `bb-harness`, the list shows what works in this chat and what works as a child chat, instead of local and pooled connections. Each row still says whether it goes through the pool.
- For another engine the panel says there that it works in a child chat on a machine, and that you can create it here or ask the harness. Other chats look as before.
- NeuralDeep is listed among the Pooler connections instead of asking for a local check.
- Antigravity through the pool (`acp-agy`) is listed there too instead of as a local sign-in. It is open when the route is on and the client is ready on the machine: the pool does not tell other plugins about its Antigravity accounts. The Antigravity client that BB brings itself stays local.

## 0.1.12

- A new thread that BB refuses for good no longer blocks the next attempt. This covers a thread tree that is too deep, a busy workspace, a disabled provider and other refusals after which BB leaves no thread. An unclear outcome, such as a lost connection, a timeout or any 5xx answer, still holds the request, so that no second thread is created.
- The creation form shows why the request did not complete. For a thread tree that is too deep it says what to do.
- A pool that did not answer within 8 seconds is asked once more, within the limit of 20 seconds for the whole list. If it is late again, the list says that the pool did not respond in time instead of calling it unavailable. Its connections stay closed, and an earlier answer is never shown as the current one.
- `catalog` and `bb model-connections list` carry `poolTimedOut` and the detail code `poolTimeout` for this case.

## 0.1.11

- Providers that BB runs in its own server, such as `bb-harness`, can be selected. They report no sign-in state, so the chooser asks BB for their models instead: with at least one model the row is available and says that it runs on the BB server, without any it stays closed and points to the sign-in. A sign-in state that a provider does report still decides.
- The panel, `apply` and `bb model-connections list --thread` work in threads of such a provider, which have no environment. Other threads without an environment are refused as before.
- A new thread with such a provider needs no machine. Other providers still require one.
- A changed provider option in the creation form, such as the account, no longer makes the request fail. It reaches BB as chosen.
- Catalog rows carry an optional `placement`. With BB versions that do not report it, nothing changes.

## 0.1.10

- Added Russian and English interface support. The panel opens in the browser language (Russian for `ru*`, English for other locales) and provides a live RU/EN switch in the panel header that applies immediately without reloading.
- The language preference is shared with other OXI plugins via the common storage key and stays in sync across open tabs.
- Connection rows carry a `detailCode` alongside the existing `detail` text; RPC contracts, CLI JSON output, and server error semantics remain backward-compatible.
- The thread header button keeps its compact width and label unchanged across languages.
