# Changelog

## 0.4.212

**Pooler now keeps the cause of every refusal, and `bb pool refusals` shows it.** Until now only the HTTP status was kept, and only for a day. Nobody could say later which limit had stopped a chat, for how long, and what else had been open.

- A stop shows the provider, the code, the window, the share used, the threshold, the step of a weekly rule and the opening time. They are the same numbers as in the text of the refusal. For a 429 of the provider it shows the number that the provider put into its body, if there is one.
- It shows who was refused (chats, Autopilot, issued keys, plugins), how long each waited for an answer, and which other providers were open to the project when the stop began.
- `--days <1..30>`, `--provider <provider>` and `--json` narrow or export the list. It has the stops that were open in the period; each is counted whole, from its beginning. The command only reads.
- The record lasts 30 days and has at most 4,096 rows, in one private file. It holds no text of requests or answers, headers, keys, chat titles, account names or addresses.
- Answers to clients, the choice of accounts, wake-ups and repeats are the same as before. The record begins with this version and does not cover Antigravity chats, which do not pass through this route.

## 0.4.211

**A refusal for quota now speaks of one account and gives one time.** With several accounts the text mixed them: the share used and the next step came from one account, and the time of the reset from another.

- The share, the threshold and the time now belong to the account that opens first. The time counts the resets of its windows, the steps of a weekly rule, a pause and the allowed schedule. It is the time at which Pooler wakes a waiting chat.
- The text has one date, `Opens: …`, instead of `reset`, `Next step` and `Retry no earlier than`. When no time is known, it says so.
- Codes, statuses and headers are the same as before.

## 0.4.210

**A chat of `bb harness` now learns at once that the quota in Pooler is spent.** Pooler answered with HTTP 403 and the error type `api_error`. The harness repeated the request three times and then told the person to sign in again, although the sign-in was good.

- A request of a plugin that is refused for quota now gets an HTTP 400 with the error type `invalid_request_error`, which is not repeated. This is for `POOL_QUOTA_THRESHOLD` and `POOL_QUOTA_EXHAUSTED`, for Claude and Codex.
- The text is the same as before. It names the share used, the threshold and the time of the reset.
- Nothing changes for other clients, and plugins get the other refusals, such as one for a project, as before.

## 0.4.209

**The owner can now decide which models of a provider are used freely.** The Pooler page has a new setting, **Models without approval**, for Claude, Codex, Kimi, Z.AI, OpenCode Go, NeuralDeep and Grok. It is a list of exact model ids. Every other model of that provider is refused before an account is chosen and before anything leaves the server. An empty list, the default, limits nothing.

- A refusal names the model, what to use instead and where the owner can open it, in Russian and English. It is an HTTP 400 with the code `POOL_MODEL_NOT_OPEN`, which clients do not repeat. It does not pause the account, count as its error or move the chat to another one.
- The page lists recent refusals. **Allow this chat** opens the model for that chat only, for 1, 4 or 24 hours. A client that names no chat gets it for its key. The permission ends by itself or with **Close now**, lasts over a reload and is written to the journal. A response that has begun is never cut off; a request that still waits for a place is not sent.
- `bb pool models [--json]` shows the lists, the open permissions and the refusals. It changes nothing.
- This keeps agents from spending on the wrong model by mistake. It does not hold off an agent that sets out to get around it: BB does not tell a command run by an agent from the page of the owner. See [the README](README.md#models-without-approval).
- While a list is set for Codex, requests to a connected external Codex pool are refused, because Pooler does not read the model there.

**An error of Pooler on the Messages path of OpenCode Go now has the form that its clients read.**

**A request that Pooler rejects with HTTP 400 now has the error type `invalid_request_error`.** It was `api_error`, a fault of the server, and `bb harness` repeated such a request three times whatever the status.

**The page names the Google AI Ultra provider as the model menu does:** Google AI Ultra · Direct.

## 0.4.208

**Prepared for the way newer versions of BB look for the pool.** From the 0.52.2 preview on, `bb harness` no longer calls `account-pool.v1.route`. It looks for the service `account-pool/route`, which BB accepts only from a plugin written for its new API. Without it the rows **Claude through Account Pooler** and **ChatGPT through Account Pooler** are missing. Pooler now answers a small companion plugin, `account-pool-route`, that provides this service.

- The companion passes on the id of the plugin that asked, as BB stated it. The key, the project, VPN Guard, limits and the journal stay those of that plugin, for example `plugin-bb--harness`. The companion has no access of its own and gets no key.
- No other plugin, page, command or agent can ask in the name of a plugin.
- BB 0.52.1 and older go on with `account-pool.v1.route` and need no companion.

**The quota of a Cursor account is now read while the account works.** A check that met a running request was given up and shown as an error, and an account with much work kept old numbers for long. The check only reads, uses the same token and the same lock on it as the requests, and the Cursor client asks the same question while it works. Codex accounts have been read this way since 0.4.39.

- The interval between checks has not changed. A manual refresh of a busy Cursor account works too. Other providers wait for the end of the request, as before.

## 0.4.207

**A chat with a reminder for later now makes room for one that waits.** When all places of an Antigravity account are taken, Pooler asks an idle chat to stop its process. BB counts a message for later among the messages that wait, so a chat that had set itself a reminder kept its place all the time until then, and others left the queue without one. Such a message no longer counts until a minute before it is due. The reminder starts the chat again, with its history.

- A chat with a message that waits now, is held by a plugin or has failed keeps its place, as before.
- The same holds for a chat that was moved to another account and ends its process there once it is idle.

**A session that goes without a place now leaves a record of the reason.** It says how long the session waited, how many places were taken, how many of them idle chats held, how many chats were asked to make room and did, and why each of the others could not be asked. `bb pool diagnostics` shows the records in `nativeQueue`, with counters of how many waited, got a place, went without and how many places became free on request.

- The last 100 records and the counters of 14 days are kept, across restarts. There is no text of messages in them.
- Limits, the priority reserve and the order of the queue have not changed.

## 0.4.206

**A pause of an Antigravity session without a connection now leaves a trace, also when all went well.** So far only a turn that ended showed that there had been a pause. The log of the plugin gets one line per pause: machine, chat, how long there was no confirmed connection, and how it ended: `resumed`, `expired`, `guard-refused`, `launcher-gone` or `ended`.

- `bb pool diagnostics` counts these outcomes for the chosen period in `nativeLinkPauses`. The count is kept in memory and begins with the start of the plugin (`countedSince`).
- Terms, places and the rules of admission have not changed.

## 0.4.205

**An update no longer leaves an error of the previous version behind.** When an account was recovering from a hold of its provider and a long response was still open, the stopped version set one more timer. It read the database that BB had closed by then, and BB showed `The database connection is not open` at the plugin. A stopped version sets this timer no more. The open responses go on as before.

- A status question of an Antigravity session that ends after the stop no longer starts a new line for the log.

**A request that waited while its accounts reached the threshold now gets the real reason.** It was refused with `POOL_ACCOUNT_POLICY`, "No enabled account is allowed for this client purpose". Now it gets the same answer as a request that comes later: the threshold, the part used and the time of the reset. Which account serves a request has not changed.

## 0.4.204

**A turn that was cut off goes on also when the screen of the Mac was locked meanwhile.** The launcher opens an SSH connection before it starts Antigravity. macOS gives the passphrase of the key only while the screen is unlocked, unless the SSH agent holds the key already. The message that continues the turn then failed at once, and Pooler did not try again.

- Such a continuation has not reached the agent. It does not count as one of the three.
- The chat shows the reason of the launcher once, and the log of the plugin has one line about it. After that Pooler asks the machine whether the screen is unlocked or the agent holds a key: every minute, after half an hour every five minutes, up to six hours after the cut. Asking starts nothing and leaves nothing in the chat.
- If the machine has the key and it is refused all the same, five more tries follow, each after a longer wait. Then a person has to look.
- Only this one text of the launcher counts, and only for a message of Pooler. A message of a person is not sent again. A new message, a stop or an archive ends the waiting, as before.

## 0.4.203

**A running Antigravity turn can wait for a lost connection instead of ending.** On a machine that reaches the pool through a VPN a turn ended 30 seconds after the last answer of Pooler. A launcher that can suspend its client now says so, and Pooler allows it to hold the turn for up to three minutes. Nothing of the client runs and nothing of it is sent meanwhile. When the connection is back, the same turn goes on.

- The term of a session is not longer than before. After 30 seconds without an answer it counts as unconfirmed, as before, and keeps its place.
- Only the launcher of exactly this process brings it back, only from a pause, and only with a new permission of VPN Guard. A refusal ends the turn at once.
- It holds over an update or a crash of Pooler during the pause.
- After the three minutes the turn ends as before and is continued by a message.
- Launchers that do not ask for it, sessions with the long term of 90 seconds, lists of models and external clients work as before.

## 0.4.202

**An Antigravity turn goes on also when the term of its session ran out before the launcher could ask again.** That happens when the launcher itself stood still, or its last answer came too late. It then reports `Pooler admission deadline expired` instead of a failed poll, and the chat stayed failed.

- The text counts only for a turn that was already running. The same words from a queue, a launch, a pause of the machine or a refused session do not count.
- A turn is continued only if the agent has got its message. A launch that was cut before that, and a message that the launcher of a server had not handed over yet, are left to the person. Until now such a chat could be told to go on with work that it had never received.
- The six hours count from the end of the last term that Pooler has confirmed. BB hears of a cut on a sleeping computer only when that wakes up, so a turn from the evening before looked new in the morning.

## 0.4.201

**An Antigravity turn goes on also when the report of its launcher has no poll left.** The launcher keeps its last three failed requests. On a bad connection, or while Pooler was being replaced, the attempts to give back the slot pushed the polls out of the report, and the turn was not recognised as cut off.

- The reason that the launcher names decides now. It counts only if nobody has answered: a term that ran out, a lost connection, no name server or route, a gateway without an answer, a Pooler that is being replaced, a network check that has not come back. Refusals, closed accounts, pauses, an expired admission and unknown texts do not count.
- How the slot was given back does not matter, also when Pooler has refused that because it was free already.
- After an update the plugin looks up to five times for turns that were cut off meanwhile, if BB does not answer at once.

## 0.4.200

**An Antigravity turn that a lost connection has cut off goes on by itself.** The launcher ends a running turn when Pooler has not confirmed its session in time. The chat then stayed failed until a person asked for a retry. Pooler now recognises this one failure by the report of the launcher and sends the chat a short message of its own: the turn was cut off, check what the last command has done, then go on. The agent keeps its session, and the first message is not sent again.

- It is sent only when the machine is admitted again, the account takes the turn, and the old process is confirmed as stopped.
- One message gets at most three continuations, after 10 seconds, 2 minutes and 10 minutes. Six hours after the cut none is sent.
- A person comes first. Nothing is sent after a new message, a retry, a stop or an archive, nor to a chat with an open question or one that was moved to another account.
- Refused sessions, closed accounts, pauses of a machine and other failures with the same exit code are left as they were.
- It survives a reload of the plugin, and a turn that was cut off during the reload is found afterwards.

## 0.4.199

**A request no longer waits for the storage of BB.** On a busy server BB lets each read of its storage wait for a quiet moment. Before Pooler sent a request it read the accounts and their settings five to seven times, one read after another, and some of these reads also held up the other requests. A list of models could take several seconds that way. The accounts, their weekly limits, the temporary admission of all projects and the routing switch of each provider are now read once and then kept in memory. Only Pooler writes them, and each write also updates the memory. An account that was disabled, removed or closed to a project is no longer chosen from that write on, as before. A write that failed leaves nothing in memory, and a record that cannot be read admits nobody.

## 0.4.198

**An account no longer counts as unready because its limits were read a moment ago.** The budget answers (`codex-budget`, `zai-budget` and those of the other providers) took the time first, then waited for the network check and the list of accounts, and only then read the limits. An observation stored during the wait was newer than that time, so it was refused as one from the future, and the account got `budgetReady: false` until the next question. The time is now taken after the last wait, and `observedAt` of the answer is this same time. An observation that is really from the future is refused as before. The readiness and the status of the pool had the same order and are corrected too.

## 0.4.197

**A Codex account no longer counts as unready for some seconds every five minutes.** Its limits were read every five minutes and also expired after five minutes, so each time there was a gap until the new answer arrived. A program that asked `codex-budget` in it got `budgetReady: false` for every account at once. The limits of Codex are now read every three minutes. They still expire after five, so a check that really fails is seen as before. The limits of the other providers are read as often as before: those of ZAI already every two minutes, and the others are good for ten.

## 0.4.196

**A large Devin request no longer holds up the other chats.** Its key is inside the body, so Pooler unpacks the body, puts the key of the account into it and packs it again. Anything above 256 KB unpacked is now done in a thread of its own, one body after another and within the limits of memory for large requests. The thread ends with the request, after 10 seconds at the latest. Devin gets the same bytes as before. All frames of one body together may unpack to 128 MB.

## 0.4.195

**Model rules also hold for a request whose body Pooler cannot read.** Where the provider takes nothing but JSON (messages, token counting, responses, chat completions), a body that is no JSON object with a readable model gets 400 `POOL_BODY_JSON`, as a packed one already gets 415. This holds for all providers with model rules. Pictures, files and other calls pass on in any form.

The documentation names the plugin of `bb harness` as BB does, `bb--harness`, and the sign-in that it needs once.

## 0.4.194

**A chat whose settings came too late goes on by itself.** BB waits five seconds for the settings of a turn. When they fail or take longer, it starts the agent without the pool, and the turn fails, for example with `Not logged in`. Pooler now remembers such a chat and repeats that turn once, by the rules that already hold for an update of the plugin: the agent that started without the settings is stopped first. Chats outside the pool, turns that a person has stopped and turns that were repeated before are left alone. This holds for all providers.

**The settings come faster on a busy server.**

- New chats on one machine no longer wait for each other's key to be written. A new key works at once, and the answer waits at most one second for its file. If the file cannot be written, the chat works all the same, and the key is written at its next use.
- The routing switch and the bypass of a chat are read at the same time. Both are still read for every turn.
- The record that a chat uses the pool is written without holding up the answer.
- Settings that took two seconds or more leave one line in the plugin log with the time of every step.

## 0.4.193

**An Antigravity session whose stop nobody has confirmed holds only its own place.** Until now one such session, for example on a laptop that went to sleep, closed the whole account on every machine.

- The other places of the account go on, on this machine and on the others, also right after BB was restarted. The chat of the lost session still gets no second process, and its place stays taken until the stop is confirmed or the owner releases it.
- If such sessions hold every place, the reason in the queue is still the unconfirmed stop, not a lack of places. The account then shows an error, as it does when an unfinished check or unlock holds it whole; with a free place left it stays at work.
- The account window names the machine and how many places it holds.
- Checking an account and unlocking still run alone and do not begin next to an unconfirmed session. The exit and the projects cannot be changed and the account cannot be removed until its stop is confirmed. An account check or an unlock that waits for this leaves the free places to ordinary chats.
- A session that a restart of BB has cut off is checked right after the start and then every two seconds. If its machine shows that the process is gone, the place is free at once instead of after up to 90 seconds. A machine that connects later is asked again and does not hold up the others.
- A live process, a silent machine or a session without a process to check changes nothing: the owner can take the place back until the term ends, also while the machine is being asked.

## 0.4.192

**The `bb harness` agent of BB 0.52.0 works with Claude and ChatGPT through the pool.** It looks for a plugin that offers `account-pool.v1.route`, and until now only the bundled Account Pooler did. Press **Sign in** once in the settings of `bb harness`, at **Claude through Account Pooler** and at **ChatGPT through Account Pooler**. Keep the bundled `account-pool` plugin off.

- Only a plugin gets an answer. BB itself states who calls, and a page, the `bb` command and an agent in a chat are refused.
- Each plugin has one key of its own, shown as `plugin-<id>` next to the machines. The cleanup of machines leaves it alone. When the plugin is switched off or removed, its next request is refused and the key is deleted.
- The rules are those of chats: VPN Guard, limits, priorities, failover, model rules, queue, journal and usage. A conversation stays with its account. The answer is `unavailable` while routing of the provider is off, its network is closed or no account can take a request. A key that was given before does not pass then either: the same is checked for every request, and again when it leaves the queue. With routing off or an external Codex pool the answer is 503 `POOL_ROUTING_DISABLED`.
- A plugin does not tell its project, so it does not get an account that is limited to selected projects. If all of them are, give the plugin a project: `bb pool client project bb--harness --project <project-id>`. Its requests then follow the rules of that project. Without `--project` the command shows the project, `--off` takes it away. A change holds from the next request, is written to `bb pool journal` and is shown on the page. When a plugin gets nothing because of projects, the plugin log says so once, with this command.
- See [other plugins of this BB](docs/external-clients.md#other-plugins-of-this-bb).

**Model rules also hold for packed requests** (`zstd`, `gzip`, `br`, `deflate`) of every provider that has them: Claude, Codex, Z.ai, OpenCode Go, NeuralDeep and Grok. `bb harness` packs every Codex body.

- Pooler unpacks a copy to read it, and the provider gets the bytes of the caller. That happens one body after another and keeps to the limits of memory for large requests. A body of more than 1 MiB or 20,000 JSON values is read in a thread of its own, so other chats do not wait for it. The thread ends with the request, after 10 seconds at the latest. A body that cannot be unpacked whole gets 415 `POOL_BODY_CODING`.
- A packed request also keeps its conversation on one account and shows its model in the journal. OpenCode Go sends it to the right address, and NeuralDeep no longer refuses a packed chat.
- The model of a request is read whatever form its `metadata` has.

**A request may have up to 250,000 JSON values,** 1,000 levels of nesting and field names just under 16 KB, whatever its size. Reading more would hold up the other chats. A long conversation has some thousands of values. The answer to more is 413 `POOL_REQUEST_TOO_COMPLEX`, for packed and other requests of all providers that send JSON.

## 0.4.191

**The Antigravity accounts of one machine can be paused for a short time, for example while its launcher is updated.** Until now the accounts had to be switched off for that, and a new chat that began meanwhile failed.

- `bb pool native pause <host-id> [--minutes <1-30>] --json` begins a pause, `resume` ends it early, `pauses` lists those that go on. A pause ends by itself, also when BB was restarted in the middle of it. Asked for again, it can become longer, but never lasts more than 30 minutes from its start.
- New chats and messages to old ones wait in the queue of BB. The queue says until when. Answers that run are finished, and what waits starts by itself.
- After the pause only as many chats start as there are free slots, the oldest first. The others wait in the queue instead of failing after the launcher's time limit.
- **Send now** during a pause does not get around it. The turn goes back into the queue with the pause as its reason and is repeated by itself.
- The accounts stay as they are. One that the owner has switched off stays off and gives its own reason. A pause never moves a chat to another account, and other machines are not concerned.
- The Antigravity section of the page names a paused machine, the end of the pause and how many sessions are still open. The journal records who began and ended it.
- A client without a chat in BB waits in the queue of Pooler with the new reason `paused` and `pausedUntil`.

## 0.4.189

- The VPN Guard check before, during and after a request to any provider takes two calls through the BB server instead of three when the pool server is a direct machine. Until now Guard looked the machine up and Pooler looked it up again right after. On a busy server every such call waits for its turn, and a request makes up to three checks. Now Guard answers from its policy alone, and the later look of Pooler decides. The order stays: policy first, then the machine. Nothing is kept between checks, and all refusals and time limits stay the same. This needs VPN Guard 0.1.56; with an older one the check works as before. Install the two in any order.
- The log line of a slow Guard check has a new field, `guardMs`: how long Guard itself took. The rest of `guard-rpc` was spent on the way.
- The command for Antigravity accounts on a machine now gets `SSH_AUTH_SOCK`. Without it the check of an account said that the exit was not reachable when the key of the exit was only in the SSH agent, although chats worked. Proxies, variables of BB and those of other providers are still not passed on.

## 0.4.188

- The quota check of an Antigravity account tells the launcher the account, in `OXI_AGY_NATIVE_ACCOUNT`, as a chat already does. A launcher that chooses the profile and the exit by account would otherwise refuse the quota of an account connected with the button. Older launchers ignore the variable.

## 0.4.187

**The former gateway for Antigravity is removed together with its Google sign-in.** It kept Google tokens on the pool server and sent Antigravity requests through the pool. The page of that sign-in, the routes `/agy/v1beta/...`, the variables `OXI_AGY_POOL_BASE_URL` and `OXI_AGY_POOL_AUTH_TOKEN` and `bb pool account add --provider agy --login` are gone.

- An account signed in that way no longer works: remove it and connect it anew.
- Until the first Antigravity account is connected, Pooler sets nothing for Antigravity chats, and Google's client keeps to its own sign-in.
- `/budget/agy` now answers `supported: false`, because the numbers came from that sign-in. The quotas of Antigravity accounts are in `bb pool status` as before.

**An Antigravity account is connected with buttons.** Until now this took a terminal on every machine. **Antigravity → Add account** asks for the machines and for a free network exit, leads through the Google sign-in on each machine and checks the result. Google's official client signs in on its machine and keeps the keys there; Pooler neither sees nor stores them.

- A new account is off on each machine until that machine passes its first check: sign-in, network, models and hooks. Then it switches on by itself. Neither the switch nor the command line goes around that.
- A connection that was left halfway goes on from the same place. No second account appears. A second machine can be added later.
- One exit belongs to one account and is the same on all its machines. Both machines must be signed in with the same email, and no other account of the pool may have it.
- The card shows the four points for each machine with the time of the last check, and at most one button to put things right: **Sign in**, **Sign in again** or **Repair**. Checks run only by button and right after a sign-in or a repair. A machine without the command or without Google's own client is named as a fault, a sleeping one only as silent.
- Without a free exit the page says which account has each one.
- **Sign in again** always makes a new sign-in, and the former one works until it succeeds. If the email is another one now, the page says so. Once all machines of the account have the new email, the account takes it, and its name too unless you gave it one of your own. Chats that are open stay with the former sign-in until they are opened again.
- A chat of Antigravity is told its account together with its executor, in `OXI_AGY_NATIVE_ACCOUNT` next to `OXI_AGY_NATIVE_EXECUTOR`. A launcher can choose the profile and the exit before it asks for a place. Older launchers ignore it.
- An account that was connected before is shown as connected the old way and can be checked. Nothing about it changes.
- The page needs the command `oxi-agy-account` on the machine. Where it is missing, the page says on which machine. See [connecting an Antigravity account](docs/antigravity.md).

**The windows for removing an account and for adding a key say why it did not work.** The reason used to appear on the page behind the window, so the button looked dead. This was the same for every provider.

## 0.4.186

**Large prompts no longer hold up the BB server while their answers are on the way.** The pool kept every request in memory until its answer had ended, so a few long conversations at once made Node go through all of its memory again and again, and all of BB waited for that.

- The memory of a request is given back as soon as no other attempt can need it, while the answer still arrives. If the provider answers before it has read everything, the request is sent to the end first.
- What a provider receives is unchanged. Requests up to 256 KB take the same way as before.
- After a refusal the next account gets exactly the same bytes, as before.
- A Codex request is read once on its way through the pool. Before, it was read up to four times.
- The key of an archived or deleted chat no longer stays for up to a day if BB asks for it at the very moment Pooler looks whether the chat has ended. Pooler asks about the chat again after 15 seconds.

## 0.4.185

**The pool key of a chat now ends with the chat.** BB gives every chat its own key for the pool. It used to stay valid until the key of the machine was replaced or the machine was removed, so the pool kept thousands of keys of old chats.

- The key goes at once when the chat is archived or deleted. If a turn, an answer, a background agent or an Antigravity process of the chat still runs, it goes right after that, so nothing is cut off.
- Two limits: background agents keep the key for a day at most, and a background workflow of Claude Code in an archived chat does not keep it, because BB does not report such workflows to Pooler. Its requests are refused until the chat is back from the archive and gets a message.
- A chat that comes back from the archive gets a new key with its next message. Nothing has to be done.
- Keys of chats that ended earlier are removed in the background, beginning a minute after the start. BB is asked in small groups in between its other work, and the look is repeated once a day.
- A key is removed only when BB itself says that its chat is archived or gone. If BB does not answer or its list is empty, all keys stay and Pooler looks again ten minutes later.
- `bb pool browser` no longer says that the profiles are busy when an unrelated connection happens to use the port that guards them. The guard now stands on a port that the system does not hand out to connections.

## 0.4.184

**Google AI Ultra in OpenCode is signed in with a button.** Until now this took a terminal on the machine. The section **Google AI Ultra** stands below the Antigravity accounts and is shown only where the `opencode-route` command is installed. Requests of this plan do not go through the pool.

- **Sign in** opens the Google page and takes the address of the page that opens afterwards. That page does not load, and the window says so. A wrong or foreign address is refused before it reaches the client.
- Each refusal by Google has its own text: a ban by the administrator of the domain, an account that is not let in, no access to the plan, a stale code, no connection. **Sign in with another account** starts anew with one click, and the Google page always asks for the account.
- Google promises the pilot to personal `@gmail.com` accounts. Another address is not blocked, the page only says that Google may refuse it.
- The section shows until when the sign-in lasts: Google asks for a new one every seven days.
- **Allowed projects** are switched on one by one. Next to the switches stands the warning that Google may read prompts and code and train models on them. Nothing is allowed by default and an existing list is kept. The page tells the next step: switch on a project, then choose **OXI · Google AI Ultra** in a new chat.
- The sign-in runs in the client on its machine and the tokens stay there. Pooler neither stores nor logs the pasted address. `bb pool journal` records sign-ins, sign-outs and changes of the list. See [Google AI Ultra](docs/google-ultra.md).

## 0.4.183

**The quotas of Gemini and of Claude with GPT on an Antigravity account count apart.** Google gives every account both, each with five hours and a week of its own. Pooler judged a chat by the two together. With Gemini used up and Claude used once the account counted as open, so a Gemini chat started, failed and did not move on. With Claude not used at all the account counted as used up, and a Claude chat was not let in. A cap reached by one group stopped the chats of the other.

- A chat is judged by the group of its model: `claude-*` and `gpt-*` are one group, `gemini*` the other. This holds for the start, the queue, the account of a new chat, the moves that Pooler makes itself and the time when the account opens. The model is read again for every turn.
- Caps, personal limits and the weekly rule are still one value per account. Each group is held to it on its own.
- A group that a fresh reading leaves out has not been used yet and is free. The page says **окно не начато** (**window not started**).
- The row of the account, its card, the window of a chat, `bb pool status` and `bb pool account list` show both groups. The window of a chat begins with the group of its model. An account with one group used up reads **В работе, кроме Gemini** (**Active, except Gemini**).
- A chat that waits for quota says which one and until when. If the other group has quota, it says that a model of that group can be chosen. Pooler never changes the model.
- `modelGroups` in `native.accounts` and in the JSON of both commands gives each group already judged: free, used up or closed by a limit of the owner, with the share used, the reset and the limit in force. The read-only snapshot of `bb pool status` has the same field, with the access and the role of the account in the project taken into account; its schema stays at version 1.
- `bb pool readiness` no longer answers `no-enabled-account` for Antigravity while its accounts work. It is ready while one group takes new chats, and `groups` lists both. See [provider readiness](docs/provider-readiness.md).
- If the model of a chat cannot be told, both groups count as before, and the plugin log says so once per chat. A client without a BB chat can name its model in the header `x-bb-native-model` of each request. See [two groups of models](docs/native-agy.md#two-groups-of-models).

## 0.4.182

**Account Pooler no longer slows the BB server a little more with every request.** Every request and every network check left records on signals that live as long as the plugin, and they stayed until the next update or restart. All of BB waits while Node 22 goes through them at a full garbage collection. In a test on Node 22.22.1 a million such records took 180 MB and made each full collection half a second longer. After a burst of 16,000 network checks BB also stood still for 5.6 seconds once, which it logs as `unattributed`; now it is 0.02.

- A finished request leaves nothing behind. In the same test the memory of the pool stays level over 4,800 requests; before, it grew by about 1.6 KB with each.
- A client that leaves, a pause, a stop of the plugin and all time limits end a request as before, also while its answer is still being read.
- VPN Guard 0.1.55 does the same for its own checks. Install both; the order does not matter.

## 0.4.181

**A begun Antigravity chat goes on by itself when its account is off or out of quota.** This needs `pinnedFailover` (**Переход между выходами** on the page); with it off such a chat waits, as in 0.4.180.

- With its next message, or with one that already waits, the chat goes to the account that a new chat of the same project and machine would get. The agent does not remember the earlier conversation there; it is told once to read the log and the files of the thread.
- Reasons are an account that is off or closed to the project, a used up quota or cap, and the hours of the account. After a switch-off Pooler waits ten seconds. A running answer is always finished. An idle process that cannot be asked to stop is ended through BB before the move.
- A chat does not go back by itself. For quota or hours it moves again after six hours at the earliest.
- If no other account can take the chat, it waits, and the queue of BB and the page give the reason and the time.
- A turn refused before its start is repeated once on the new account. A turn that Google broke off half way is not repeated.
- The question before switching off says how many chats go and where, and which ones stay. `bb pool journal` shows every such move with the source `pooler`, the reason and both accounts; `bb pool account chats` and `account disable` tell the chats that move from those that wait. See [moves that Pooler makes itself](docs/native-agy.md#moves-that-pooler-makes-itself).

**The chat window of an Antigravity account says when the account is off, and moves the chat with one button.** The header called such an account ready by its quota, although nothing could start there. Choosing another account in the list only opened a second step below, which was easy to miss.

- The header and the window say **account is off, the chat waits**, in the colour of a warning. The same holds for an account that is closed to the project or machine of the chat.
- The window of such a chat begins with the reason and one button, **Move to** the account that can take the chat. With several accounts there is a choice above it. The warning that the agent forgets the conversation and **Repeat the failed turn** are visible before the click. If no account can take the chat, the window says so.
- For a chat on a working account the move still takes two steps. After the choice the window says **Not moved yet** next to the button, and the button stays in sight.
- An idle process that cannot be asked to stop, as on a Mac, no longer blocks a move by hand: Pooler ends it through BB first. While an answer runs, nothing is stopped.
- Each place names the loss of the memory in one sentence, and a running reply only where there is one.
- After the move the window confirms it and the header changes at once. An error is shown at the button.
- **The closed row of a Google account says how many chats wait for it.** Before, only the open card did. The page asks once for all accounts.

**The account page reads better on a wide screen and on a phone.**

- An open account is named once and has one **Collapse** button. Its row shows only the state; the quotas are in the card below.
- On a phone a row uses the full width, and no field is wider than the screen.
- When an account is switched off, only its data is dimmed, not its buttons.
- The role, priority and ceiling dialogs name the account. The ceiling is entered in percent, with a label for each field. A ceiling of 100 % is not repeated next to every quota.
- The question at switching off is shorter and keeps its buttons in one line; on a phone they stand below one another. After **Disable and move** the window says how many chats went where.
- The confirmation for one waiting chat opens under that chat. After a move the card says how many chats went where.
- Settings in the card line up: fields have one width, a help text stands right under its checkbox, and buttons of one form stand in one row.
- The journal of changes fits the screen of a phone.

## 0.4.180

**Switching off an Antigravity account no longer breaks its chats.** A chat that has begun stays with its account. When that account was off or closed to the project of the chat, the next message failed with a 403 and the turn was lost. Now the message waits in the queue of BB with the reason, and goes out by itself when the account is on again or the chat has been moved. Pooler still never moves a chat on its own.

- A turn that has already failed for this reason is repeated once, before the messages that wait behind it. That holds for the last 24 hours only; an older one stays as it is, because its work may have been done elsewhere by now.
- A chat can be moved without its failed turn: clear **Repeat the failed turn** in the confirmation, or send `"repeatFailedTurn": false` with `native.moveThread`. The turn is not repeated later either. The checkbox is shown only if there is such a turn.
- The card of the account shows how many chats wait, with their names and state. One of them or all can be moved to another account after a warning that the agent forgets the conversation. A chat that cannot be moved now shows why.
- `bb pool account disable` prints the chats that are left waiting. `bb pool account chats [<id>] --json` gives them to scripts.
- The page asks before it switches off an account with chats: it names them with their state and offers to switch off only, or to switch off and move the chats to a chosen account. An account without chats is switched off at once, as before.
- After a move the agent is told once that it remembers nothing, and to read the log, the files and the role of the thread before it answers. The confirmation of a move now says that the agent reads them on the new account.
- Automated clients with a key of their own do not wait: they get the refusal as before. Other providers do not tie a chat to an account, and nothing changes for them.

See [chats of a closed account](docs/native-agy.md#chats-of-a-closed-account).

Also:

- **Codex through an external pool stops when the client leaves.** The pool that serves this BB is told at once and does not go on with the answer.
- **`bb pool maintenance status --json` shows the pause without the UUID of its owner.** That UUID ends the pause; only the commands that name it get it back. `status --owner <uuid> --json` adds `owned`: whether this owner holds the pause. The journal does not show the UUID either.
- **An update leaves less in the memory of the BB server.** The previous version is released once its last answers have ended; before, a connection of BB or a wait of up to 30 seconds could keep it. What BB itself keeps of every version it has loaded shrank from 12.9 to 11.4 MB. Only a restart of the BB server frees that part.

## 0.4.179

**Requests go to the provider's own servers.** Pooler accepts an https address on a server of the provider, with any path, and checks it again before each request. A refusal names the accepted servers. It follows no redirects.

- An address saved earlier goes on working. The page and `bb pool status` say that it is not the provider's own.
- The owner of the BB server can allow a server of their own. See [addresses of the providers](README.md#addresses-of-the-providers).

**An issued key gets answers without the owner of the account.** Cursor, Devin and Grok clients still get the profile they ask for, without a name, an email address or a team. The refusal for a pinned model gives the reason and the time without the name of the account. Plugins and marketplaces of a Cursor account can be read, not changed. The owner sees everything as before. See [issued clients](docs/external-clients.md#what-an-issued-key-does-not-see).

**One limit for the size of a request.** Through BB and in the standalone server it is 128 MiB, as much as Anthropic accepts. Before, the standalone server took 16 MiB. Requests over 16 MiB share 1 GiB of memory, 512 MiB for one client, and each counts twice because it is copied on its way; one that does not fit gets `POOL_LARGE_REQUESTS_BUSY` and can be repeated shortly.

**Grok with an API key goes through Pooler.** Newer versions of Grok take their address from `GROK_XAI_API_BASE_URL`; Pooler now sets it together with `GROK_CLI_CHAT_PROXY_BASE_URL`. On remote machines install the current `scripts/acp-pool.mjs`, see [remote hosts](docs/remote-admission.md#grok-and-opencode).

`x-original-url`, `x-rewrite-url` and `x-http-method-override` no longer go to the provider.

## 0.4.178

**A chat that failed because Pooler was being updated goes on by itself.** BB does not wait for the plugin when it starts a turn. In the few seconds of an update the agent started without the settings of the pool and failed, for example with `Not logged in`, until somebody repeated the turn by hand. Now Pooler finds such turns after its start and repeats each of them once. It leaves alone chats that were stopped or went on, work that automations and workflows repeat themselves, and real sign-in failures. This works from the next update on: 0.4.177 leaves no mark of its stop, so the update from it looks back only one minute. More in [docs/updating.md](docs/updating.md).

Also:

- **The English page has no Russian texts left from the server.** The last refusals, the account without a name and the proxy of one account now follow the language of the page.
- **The journal shows a moved Antigravity chat as "from → to".** Before, it named the new account twice. Entries of 0.4.175 to 0.4.177 show only where the chat went.

## 0.4.177

Two small corrections on the Pooler page:

- **The journal of account changes names its time zone.** Its times are now in Moscow time and say so, like the other times on the page. Before, they followed the time zone of the browser without naming it.
- **The common weekly rules look like the blocks next to them.** The block had a second frame inside its card.

## 0.4.176

**A chat refused for quota goes on by itself when the quota is back.** Before, such a chat stood until somebody repeated its turn by hand. BB took the refusal in a Claude chat for a sign-in error and did nothing; in a Codex chat it took it for a lost connection and used up its retries within minutes. Now Pooler queues one retry for the moment when its rules admit an account of that chat again: the reset of a window, the next step of the weekly schedule or the end of a pause.

- The queue of the chat shows the reason and the time in Russian and English. Chats that wait for the same reset start up to two minutes apart.
- Pooler checks the quota once more before the turn is sent, and moves the retry if there is none yet. It retries a turn four times at most and does not wake a chat after six hours. When it does not know the time, it does not retry.
- A new message of yours, a stop or another provider cancels the retry. It survives a restart of BB and of Pooler.

**Messages for such a chat are kept, not used up on the same refusal.** BB starts a message of an agent, a report about a child thread or a run of an automation at once, also in a failed chat. Each of them was refused in its turn. Now they wait in the queue behind the failed turn and then go in their order. Your own message is never held: it is sent at once.

- This needs BB 0.52 or later. An older BB does not say who sends a message, so there only automations and workflows wait.
- Automations, workflows and autopilot still repeat their own work, so Pooler does not retry it for them.
- Antigravity chats are not covered: their refusals come from their own launcher.
- Chats that already stand when this version is installed have to be repeated once by hand. See [errors and responses](../../docs/pool-errors.md).

Thresholds, roles, limits and the choice of accounts have not changed.

## 0.4.175

**The Pooler page keeps a journal of account changes.** The new block shows what was changed by hand, when, from where, and what the value was before: a switched on or off account, its role, limits, projects and proxy, the sign-ins, the routing and the common settings. Refused actions stand there too, with the reason. You can filter it by provider and account.

- `bb pool journal` prints the same entries, with `--provider`, `--account`, `--limit`, `--offset` and `--json`.
- Keys, tokens, sign-in codes and passwords of a proxy never get into the journal. It keeps the last 2,000 entries, at most 2 MB. A failure of the journal does not stop the action. See [management access](docs/management-access.md).
- The journal starts with this version. Of the earlier changes it shows only those of Antigravity that Pooler already kept.

**The whole page is in Russian or English.** Before, parts of it mixed the two, for example the Codex cache block and the note about team keys. The page follows the language chosen in any OXI plugin, then the language of the browser. The new switch in the first line changes it at once, without a reload. Dates, numbers and the texts for screen readers follow too.

- Error codes and the answers of `bb pool` have not changed. A rare technical refusal of the server may still be shown in English.

Also fixed:

- **A busy server no longer takes an open connection for a late one.** Pooler gave one address of a provider 0.25 seconds to connect. When the server was busy for longer, it dropped a connection that was already open, and requests to Z.ai and Kimi failed with a false `ETIMEDOUT`. Now an address has 2.5 seconds, for all providers. The limit of 10 seconds for the whole connection stays.

## 0.4.174

**Requests use less memory on their way to the provider.** Pooler copied every request body several times: a 2 MB prompt took 8 to 10 MB. Now it takes 4 MB, and sending the request to a second account adds nothing. Such copies can make the BB server stop for a second or more to clean its memory. The provider receives the same bytes with the same Content-Length.

BB itself makes the two copies that remain, before the request reaches Pooler.

## 0.4.173

**A Kimi account whose monthly limit is used up leaves routing.** Before, Pooler did not recognise this refusal: Kimi names the monthly limit only in the text of the answer. The client got the refusal although another Kimi account had room. Now the request goes on to the next account, and the used up one waits.

- Kimi does not say when the month ends. So at most one ordinary request per hour checks the account, and a success brings it back. A check that ends without an answer, for example because its client left, may be repeated after a minute. The mark survives a restart of Pooler and the regular reading of the 5-hour and weekly quota.
- The account shows the monthly limit as used up, with an unknown reset. When no other account is left, the refusal names the monthly limit too.

Also changed:

- **A request no longer waits for the last use of its key to be saved.** This happened once a minute for each key, and on a busy server it could take longer than the request was allowed to. The time is now saved behind the answer, once for all keys of a file. A removed or replaced key does not come back through it, and stopping the plugin waits for the last write.
- When VPN Guard refuses an Antigravity launch, the answer names the reason in `x-bb-native-guard-reason`, for example `probe_failed` for a VPN that dropped or `manual_block`. An account that was switched off has no such header, so a launcher can tell the two apart. See [Antigravity accounts](docs/native-agy.md).

## 0.4.172

**Providers now get every header of a request, also the ones that Pooler does not know.** Before, each provider had a list of allowed names, and the relay to an external Codex pool had an even shorter one. It lost six headers that Codex sends, among them the one that says how to read the body. Now one short list for all providers says what stops: the connection, keys and cookies, names of accounts, addresses and marks of proxies, and `x-bb-*`. See [provider headers](docs/provider-headers.md).

- This applies to Claude, Codex, Kimi, Z.ai, OpenCode Go, NeuralDeep, Cursor, Devin and Grok, to the Codex relay and to the launchers `acp-pool.mjs` and `devin-pool.mjs`.
- Answers keep their headers in the relay too, for example `retry-after` and the request ID of the provider. Cookies of the account no longer reach the caller.
- An issued key no longer sees the organization of the account. It still gets the quota headers, so Claude Code keeps warning about a limit.
- **After the update copy `acp-pool.mjs` and `devin-pool.mjs` again** where they are installed as separate files. An old copy keeps losing headers.

Also new:

- Pooler counts the input, cached, output and reasoning tokens of Codex answers by hour, account and key. The card of a Codex account shows for the last 24 hours what share of the input came from the cache and how large a request is on average, for the account, for BB and for each key. `bb pool history --json` has the details, and `bb pool client limits <name>` the last 24 hours of one key. An answer that reported no tokens is "not measured", not 0%. See [token counts](docs/request-observations.md#codex-token-counts-and-the-prompt-cache-04172).
- Reads of a model list are no longer counted as requests to a model in the statistics. They have counters of their own. Hours before the update keep both together.

Also fixed:

- **A moved Antigravity chat starts on its new account with the next message.** Before, a chat that its old account had refused was still refused after the move, message after message, until it was stopped in BB by hand. Pooler now unloads the chat once itself: at once when it is idle, after the answer when one is running.
- **A short connection failure no longer clears the accounts on the settings page.** The page and the account in the thread header keep what they show and try again. After about a minute a quiet line tells how old the data is. An error is shown only when nothing was loaded yet or when the server refused the request.
- Saving thread keys and account observations takes much less server time (#624).

## 0.4.171

Two things behave differently after the update:

- **A reserve Antigravity account without a ceiling of its own follows the common reserve rules.** Before, new chats could use up the whole week of such an account. Now they stop at the common reserve ceiling, which grows from 15% at the start of the week to 98% at the reset, and the account joins the primary ones in the last hours before the weekly reset (24 by default). A ceiling set for the account stays in force and goes first. Chats that have begun and priority threads are not held by the common ceiling (#586).
- **A chat on an Antigravity account that was switched off finishes its answer and then closes.** The same happens when its project is removed from the account or automation is withdrawn. Before, none of this could be changed while the account had a session. The history stays with the account, and the chat goes on once the account serves it again. Pooler cannot ask an old launcher or an external program without a BB thread to stop: such a session stays open until it is closed there. The card of the account says how many are left and how many of them have to be closed by hand (#604).

Also new:

- Antigravity accounts have the same rows, menus, cards and settings as every other provider, in the same places and words: weekly rule with steps, manual ceiling, personal limits and schedule, use until exhaustion, hours of reserve use, email, exit and proxy. The `account.*` calls and the `bb pool` account commands accept them too. What only one provider has is in one block of the card, "Особенности …". Saved settings are not rewritten. The number of requests, model rules and the account browser stay unavailable for Antigravity, and the page says why (#586, #591).
- "Обновить квоты" is in the same place for every provider, now also for Antigravity: first under "Аккаунт и действия" and in the menu of the row. It shows that it waits, then the result: new numbers or the reason why there are none (#591).
- A new Antigravity account is added from the same menu and dialog as the others. Grok accounts can be prepared before sign-in and signed in again from the page (#591).
- The thread header names a refusal by the personal schedule of an Antigravity account and says when it opens (#591).
- The subscription in the thread header turns into an icon when the header is narrow, also in a wide window with an open side panel, so it no longer covers the thread menu (#591).
- The owner journal also records who changed the permission for automation of an Antigravity account. 0.4.170 does not know this entry: after a rollback its journal starts from empty (#586).

## 0.4.170

- The quota of an Antigravity account is read on the machine of the Pooler server even when that executor is switched off. It still gets no chats and no model list, and its settings are not written. A switched off executor needs a launcher that marks the reading; with an older one the card asks to update it. When a quota cannot be read, the card now names the reason. See [Antigravity](docs/native-agy.md#quota-and-the-choice-of-an-account) (#597).
- The owner journal (`bb pool native status --json`, `managementAudit`) records who switched an Antigravity executor on or off, when and from where. An older version starts this journal from empty after a rollback (#597).
- The "Только VPN" switch is there for every provider, now also for Kimi, Z.ai, OpenCode Go and Grok. For these four it is off until the operator turns it on, so nothing changes with the update. After a return to an older version they work without the requirement (#596).
- NeuralDeep accounts are held to the pool's ceilings like the others: the weekly window to the weekly threshold, the account's policy and its progressive limit, the session window to the threshold for other windows. Before, the page showed these ceilings but requests passed them. NeuralDeep reports no reset time, so a reading that cannot be renewed for more than ten minutes no longer holds the account (#595).
- A caller who leaves while Pooler reads the key of an account is recorded as canceled (`499`), not as a failed credential. The log and the statistics no longer show such cancellations as `credential_failed` and `503`; a key that cannot be read is still reported (#599).

## 0.4.169

- The quota of Devin accounts is collected again. Devin refuses a quota request that does not name a client and its version with HTTP 400, so Pooler now sends them (#589).
- When the quota of an account cannot be read, the settings page says why: the provider refused, the connection failed, the answer could not be read, or VPN Guard or the exit stopped the request. The server log names a new reason once (#587).
- `bb pool status --read-only --monitor --json` says which accounts have no quota data, why, and since when, so a monitor can notice that collection stopped. For ordinary accounts the time starts again after a restart of the pool (#592).

## 0.4.168

- The owner can move a begun Antigravity chat to another account from the thread header. The agent forgets the chat, its messages stay in BB, and until the first answer on the new account the chat can go back. A running answer is finished first, then the process on the old account stops. The move needs a launcher that can stop on request; with an older one the dialog says why the chat cannot be moved while it is open. See [Antigravity](docs/native-agy.md#chats-that-have-begun) (#564).
- A running Antigravity chat on a direct machine can outlive 90 seconds without an answer from the BB server, for example during a restart, instead of 30. The launcher has to ask for the longer term; with an older one the 30 seconds stay. A refusal by VPN Guard, a revoked key and maintenance end the chat as fast as before, and machines that require VPN keep the limit of 30 seconds. If a machine disappears, its slot stays taken for up to 90 seconds (#576).
- Grok accounts can be signed in again from the CLI with `bb pool account add --provider grok --login --account-id <id>`, and prepared before sign-in with `--draft --email <email>`. The settings page does not offer this yet (#583).
- The cards of providers that cannot be given an exit (Cursor, Kimi, Z.ai, NeuralDeep, OpenCode Go, Devin and Grok) show it as a plain value with one line of explanation instead of a list that is always disabled (#582).
- The plugin card in BB is short and entirely in English. The list of features, the requirements and the install commands are now in the README (#584).
- The link to the repository at the top of the settings page is one quiet grey line with the GitHub icon, in the same style as in the other plugins (#584).

## 0.4.167

- The settings page starts with the link to the repository and "Маршрутизация", which leads to the routing block with the switch "Переход между выходами". Both used to stand below all accounts, so on a pool with many accounts people did not find them. The link no longer repeats at the end of the page, and no setting changes (#580).

## 0.4.166

- Codex through an external pool survives short interruptions. Before a turn starts, Pooler asks the pool a second time if the first try got no usable answer. If the same address and key worked within the last ten minutes, a pool that is slow, busy or restarting no longer stops the turn, and neither does VPN Guard on this BB when it gives no answer in time. The request itself still goes only to that pool and only with a fresh permission from Guard. A refused key, a ban, a block by Guard, a missing VPN and maintenance stop the turn at once, as before. A subscription that became unavailable returns by itself after the next good answer or a background check, without a visit to the settings. A pool that cannot read its model list now answers `503` to `GET /v1/subscription` instead of reporting Codex as unavailable, so connected BBs keep the saved description. See [Connect this BB to an external pool](docs/external-clients.md#connect-this-bb-to-an-external-pool) (#574).
- A refusal says so when only the account pinned to the conversation is unavailable and the client may use others. It names the reason and the reset time if known, and in a BB thread also what to do; the status and the error code stay the same. The new switch "Переход между выходами" under "Маршрутизация" in the settings lets a conversation move for a time to a permitted account with another network exit, and return after the reset. It is off by default, and an account chosen by hand always stays. The accounts that such a move may use are now compared by remaining quota and load, and a free reserve account can take the request while the main ones are full. See [Account exits](docs/account-egress.md) (#571).

## 0.4.165

- Antigravity chats that already run on a direct machine, one that needs no VPN, no longer end with `poll-failed` when the BB server is slow. Every few seconds a running chat confirms that it may go on, and Pooler asked VPN Guard each time and waited for the answer. Now a chat goes on at once if Guard confirmed the machine within the last 30 seconds, and one new check for all chats of that machine runs in the background. If Guard is late or cannot check, chats go on for up to 90 seconds after its last confirmation. A refusal by Guard, such as a manual block, ends this and stops the chat at its next confirmation at the latest. New chats, waiting ones, model lists and machines that require VPN are checked as before. The 90 seconds need VPN Guard 0.1.46; with an older one only the 30 seconds apply. See [Antigravity](docs/native-agy.md#a-running-session-on-a-direct-machine).
- Codex turns on a connected BB no longer fail because the model list came too late. Pooler keeps the last list of each account in memory and gives it to clients with an issued key at once for ten minutes. After that it asks the provider first, and if there is no answer in time it uses the saved list for up to six hours. A revoked key, a disabled account or a changed scope still stops access at the next request, and a refusal by the provider or VPN Guard during a refresh erases the saved list. Connected BBs do not need an update for this. See [Codex model discovery](README.md#codex-model-discovery) (#573).

## 0.4.164

- Pooler's internal thresholds no longer stop team keys. A team key is an external key with a project and chosen accounts, not one for `autopilot`. The thresholds keep room for the work of this BB, so such a key can now use that room too; to hold some back, set a remaining limit for the key. A refusal saved earlier for a key stays in force. The key's own limits, provider refusals and a fully spent window stop it as before. When an account reaches a threshold, its card says how many team keys go on, how many stop earlier at a limit of their own and how many are stopped. After a return to an older version the thresholds apply to these keys again, unless an exception is saved for the key. See [Client account scope](CLIENT-ACCOUNT-SCOPE.md) (#568).
- Open responses are no longer cut off when VPN Guard could not check a direct machine in time, for example while the BB server stalls for a few seconds. Pooler repeats the check once. If there is still no confirmation, open responses go on for a limited time (30 seconds from the first failed check) and new requests get a temporary refusal. The log names the cause: a late check, a machine that is not connected, or a refusal. Refusals and machines that require VPN work as before. This needs VPN Guard 0.1.46; the two plugins can be updated in any order. See [VPN policy](docs/vpn-policy.md#a-direct-machine-that-guard-could-not-check-in-time) (#569).

## 0.4.163

- Antigravity accounts follow the same quota rules as other providers. `bb pool account cap <id> <early> <late>` limits both windows, the five-hour and the weekly one: at the limit only priority threads start, and an exhausted window is closed for everyone. A new chat goes to a permitted account that can start it, a reserve account only when the main ones cannot or were nearly spent at the last reading, and a limit of `0 0` keeps ordinary chats out for good. A chat that has begun stays with the account that holds its history. A refusal gives the reason and the time. No account has a limit until its owner sets one. See [Antigravity](docs/native-agy.md#quota-and-the-choice-of-an-account) (#561).
- Google accounts look and work like Claude and Codex accounts in the settings: one kind of row, scales, card, menu and thread header. The card shows at once whether an account is the main one or a reserve and who may use it up; an old or failed reading is marked with its cause. The overview at the top is Russian like the rest of the page, and quota windows have the same names for every provider. On a phone a long name in a list no longer widens the page in WebKit (#551).

## 0.4.162

- "Open browser" works for accounts with an SSH exit. The browser may run on another machine: its connections go to the Pooler server over BB's own channel, with no new ports, keys or settings. All its traffic takes the assigned exit, and nothing goes direct if the exit or the tunnel fails. Before the launch Pooler checks the addresses that the provider's sign-in needs and names the closed ones. The timezone can come from the country that the provider reports; if that country has several, set it with `bb pool egress timezone`. `bb pool browser open` on the server now uses the exit of the account too. See [Account exits](docs/account-egress.md) (#556).
- The read-only views of the whole pool, `bb pool status --read-only` with `--monitor` or `--all-projects`, also work from a BB schedule, a thread or a project. Versions 0.4.156 to 0.4.161 refused them there. See [Management access](docs/management-access.md) (#552).

## 0.4.161

- One slow VPN Guard check no longer refuses a whole group of Antigravity sessions. A confirmation that arrives near the end of a slow check gets its own check, with at most two at a time per machine and kind of request. If a new check cannot finish in time, the launcher gets a temporary refusal that it repeats, and refusals of one group are spread out. A prohibition by Guard, a stale confirmation or a changed machine still refuses all waiting requests at once. See [Antigravity](docs/native-agy.md) (#548).

## 0.4.160

- Running Antigravity sessions survive an update or a restart of Pooler. The next confirmation from the same owner makes a session active again, after the usual checks. This already holds for the update to this version. A request that falls into the pause itself is answered by BB, and the session goes on only if the launcher repeats it. See [Updating Pooler](docs/updating.md#what-happens-to-antigravity-sessions) (#547).

## 0.4.159

- Google (Antigravity) accounts: choose the exit node in the account settings and add accounts with a button, like the other providers. An exit can be changed only while the account has no sessions, and there is no direct or second route if it fails. Accounts keep their current launch settings until someone picks an exit. See [Antigravity](docs/native-agy.md) (#539).
- A lost reply no longer blocks the Antigravity model list and quota. A catalog session starts only when the launcher confirms it; an unconfirmed one lapses within 30 seconds. A session that is already stuck still needs one manual release (#545).
- `bb pool native remove <account-id> --confirmed` removes a switched-off Antigravity account together with its executors, preferences, routing, session numbers, priority reserve, exit, saved quota and the notes about which threads used it last. It refuses and changes nothing when the account is unknown, has an enabled executor or holds a lease. History stays, and other accounts keep their settings. See [Removing an account](docs/native-agy.md#removing-an-account). (#544)

## 0.4.158

- Updates are short again on servers with many threads. Pooler kept one key file per thread, and BB copies every file while the plugin is down: 6,700 files took half a minute. All thread keys now live in at most 16 files. The update to this version still copies the old files; later ones do not. After the old files are gone, returning by hand to a version before 0.4.158 makes running sessions lose their pool key until they restart. See [Updating Pooler](docs/updating.md) (#542).
- Codex model lists arrive more reliably when the BB server is busy. A list is compressed in two steps instead of one per 16 KiB, and a reader that accepts plain JSON gets it when little time is left. Lists that BB refreshes on its own use at most half of an account's places, so waiting sessions go first. A list request that takes a second or longer can add a debug line with the time of each step (#524).
- A reader that refuses plain JSON never gets it with HTTP 200. If gzip is impossible for it, the answer is 406 or 503 with `POOL_CATALOG_ENCODING` (#524).
- Priority threads of an Antigravity account are chosen by title, with the project, machine and creation time. One button adds all conductors marked in OXI Session Tree. A chosen thread that BB archived, hid or deleted stays until you clear it (#515).
- The account card explains errors in Russian and shows machines and prepared exits by name (#515).
- The old installer, its scripts and its RPC methods are gone. Update Pooler with `bb plugin update account-pool-balanced`. `bb pool diagnostics --json` no longer has the `update` field. The deprecated `bb pool management` commands stay (#537).
- The header of a managed Antigravity thread shows its pool account, also while it waits for a session. The dialog adds the role in the project, used slots and stored quotas. Opening it starts no quota collection, and there is no manual account choice for these threads (#543).

## 0.4.157

- The Antigravity section of the settings opens again when an account has no quota data yet. In 0.4.156 and earlier, one such account made BB reject the whole list with "is not a JSON value (undefined)".

## 0.4.156

- Updating Pooler no longer needs a pause of the sessions. The old version stops at once, responses in progress arrive in full, and requests without a response get a 503 that Claude Code and Codex repeat. The update to this version still follows the old rules, later updates use the new ones. See [Updating Pooler](docs/updating.md).
- A login refresh that is running during an update is saved before the new version starts.
- The settings page shows the version and points to the ordinary BB update. The buttons that waited for or stopped every session are gone.
- `bb pool` commands work directly, without an operator key or a temporary permit. `bb pool management unlock|execute|lock` still answers, so existing monitors keep working, but it is deprecated and no longer checks a key. Other installed plugins keep the same short list of allowed reads (#535).

## 0.4.155

- Codex sessions that use another pool through this server no longer lose access five minutes after launch. Session access now lasts until 24 hours without a request or a new launch. Model list access still lasts five minutes and never allows inference. Permission is checked again on every request, and a session that loses it stays revoked (#529).
- Upgrades that stop sessions now ride out short BB server stalls. Failed status reads and hold releases are retried within a limited time, so a stall no longer leaves new sessions blocked. Refusals and foreign holds still fail at once (#501).
- Proxy assignments stay available when the egress registry fills up. Older decisions move to the plugin database, and a new conversation is sent through an assigned exit only after that exit is saved. `bb pool egress retire` hides old proxy profiles from new assignments (#514).

## 0.4.154

- Codex model catalog reads without a session prepare their route while the first Guard check is still running, so older relays with a 4-second limit lose fewer reads when Guard answers slowly. Nothing is sent upstream, no token is refreshed and no account choice is recorded before Guard allows the read. The check after the response stays, permissions are not cached, and time limits are unchanged (#510).
- Callers join a running Guard check only during its first second, so a stalled check no longer holds later reads. A refusal, or a server machine that changed, disconnected or was removed, closes every running check of that provider (#510).
- The catalog log lists the Guard checks that a slow or failed read waited for. A gateway can add an `X-Request-Id` of 32 lowercase hexadecimal characters to match its own log. Pooler records only a short hash of it (#510).

## 0.4.153

- Codex model catalog reads, Guard checks and assigned routes no longer wait for BB to check every remote access provider. Pooler identifies the server machine from BB's local `host-id` file, after BB has confirmed it, and from the live machine record. This prevents 4-second timeouts at older relays when that BB answer is slow (#505).
- Guard now requires the server machine to be connected and active both before and after each decision. Pooler refuses a removed machine, a machine name that changes during the check, and an unusable `host-id` file. No answers or permissions are cached, and time limits are unchanged (#505).

## 0.4.152

- Pooler recognizes a Codex Responses event stream that arrives without `Content-Type` by its SSE framing, not by provider event fields. Extra fields and new event names no longer cause an HTTP 502 at older relays. Existing media types and replay rules are unchanged (#494).
- Codex model catalog reads take fewer event-loop turns. Readers with the same credential, account, request and route share a download in progress, with up to four downloads and 24 readers per account. Truncated or oversized gzip and Brotli catalogs are refused. Guard is still checked on entry, right before dispatch and after the response, and `no-store` catalogs are still never cached (#494).
- When a remote account browser does not open, Pooler now names the cause, such as a proxy timeout, rejected proxy credentials or a missing VPN. Messages contain no addresses, credentials or raw errors. The exit timezone lookup tries up to four services through the same account proxy and still refuses to open the browser without a valid timezone (#492).

## 0.4.151

- Pooler now sets a missing `Content-Type` on verified Codex Responses event streams. This prevents gateways from defaulting to plain text and older relays from rejecting a successful stream with HTTP 502. Existing media types and retry rules are preserved.

## 0.4.149

Standardized English marketplace overview, category/keywords metadata, and README cleanup (#476); includes OpenCode Go pooled session permission checks (#475), issued client key spend limits/rebinding (#472), draining-account cross-project admission switch (#471), 24 native Antigravity sessions with priority reserves (#469), and external Codex pool connection from settings (#468).

## 0.4.148

- Usage now shows live daily and weekly quotas for Devin Local via `GetUserStatus`. Quota checks fail closed if account egress or VPN requirements cannot be met. Protobuf decoding is bounded (#458).
- The Pooler update panel lets you stop all sessions and update immediately or cancel a wait before the updater seals admission. Confirm either action in the panel without entering a terminal grant. Both drain stages show what is blocking the update and how long you have waited (#460).
- Egress refusal logs use fixed reason codes, stages and timings without secrets or raw error messages. Model catalog diagnostics now distinguish HTTP 403 responses caused by project restrictions (#463).
- Pooler summarizes routine native polls once a minute per host and still logs refusals, slow checks, Guard decision changes and recovery immediately. Updated `undici` to 7.30.5 and `zod` to 4.6.7 (#463).

## 0.4.147

- Cancelling an unread response preserves its HTTP status. After a 401 during a quota check, Codex and Claude can refresh their OAuth tokens and retry the request (#456).

## 0.4.146

- Pooler forwards a validated catalog `ETag` so Codex can skip redundant refreshes. Weak tags survive gzip. Strong tags are preserved only with the original bytes (RFC 9110 §8.8.3.3). An unexpected upstream 304 fails as an incomplete catalog instead of reaching the client (#455).
- Codex can reuse validated model catalogs for up to 30 seconds within the same credential, account, request and route. Shorter upstream limits and storage restrictions still apply. Clients that accept gzip can receive compressed catalogs from 32 KiB up. Diagnostics report bounded reasons for cache bypasses and policy refusals (#453).
- Operators can opt in to host discovery with `codexHostCatalogs` for project-only accounts. Each binding lets an enrolled machine read one project's model catalog without granting inference access. Discovery fails closed if enrollment cannot be verified (#453).
- The public Codex reset monitor test now waits for confirmation before checking the displayed result (#449).

## 0.4.145

- Native AGY polls for active task leases now have up to eight seconds to tolerate brief local RPC delays. Lease acquisition and VPN checks keep their existing deadlines. An explicit network denial still blocks the request, and expired or revoked leases cannot be renewed (#442).
- Codex model discovery now accepts catalogs up to 2 MiB so clients can use the full context window advertised by each model. Authorization, network checks and retrieval share a five-second deadline. Pooler checks the catalog structure without hardcoding model options and excludes malformed or expired responses from the cache (#445).

## 0.4.144

- An optional monitor shows public Codex reset announcements separately from each account's saved reset credits. It is off by default and does not change routing or start jobs (#437).
- Authorized project clients can check `GET /codex/reset-signal`. An announcement alone is not enough for `ready`: a new regular reset must coincide with fresh usage reports showing an early drop within the same quota window on an eligible account (#437).

## 0.4.143

- The account list shows available Claude reset credits and highlights those nearing expiry. The shared route picker hides generated account proxies while keeping the current selection visible (#425, #426).
- When an account reaches its quota threshold, automatic routing for Claude and Codex can temporarily switch to another eligible account on the same saved route and profile version. Manual selections stay pinned. Broader automatic failover requires `pinnedFailover=true` (#427).
- A dedicated BB client can connect to a trusted external Codex pool for a configured project and machine. The BB server keeps the pool credential and gives the Codex bridge a five-minute relay credential (#429).
- Cursor now retries transient usage lookup failures at startup within a 25-second budget. Background quota checks get one retry across Guard, token exchange and usage without extending the lifetime of quota evidence (#430, #433).
- Native AGY polls have 4.5 seconds from HTTP entry through authentication, network checks and lease updates. Disconnected or expired polls cannot activate or renew a lease (#432).
- Codex model discovery uses a separate queue so inference traffic cannot occupy its slots. Matching requests can reuse a valid catalog for five seconds. Each reader still needs current authorization and network approval (#433).
- CI runs automatically on Ubuntu. macOS checks remain available on demand (#428).

## 0.4.142

- **Migration required for monitors:** before upgrading, switch to `management execute --request-stdin` with a renewed `read` grant and `status --read-only --monitor --json` to keep the five-field v1 response. See [management access](docs/management-access.md) for grant rotation and restart handling (#421).
- Read-only status and readiness now require a verified thread project by default. They report the project scope and restrict accounts and quota data to that project. Status includes effective roles and only the project's native leases. Use an operator grant for cross-project reads, including `--all-projects` (#421).
- Native requests no longer join expired Guard checks after a delay. A validated V4 timeout returns a retryable 503 without another enrollment lookup. Other unconfirmed responses still require verification (#420).

## 0.4.141

- Cursor keeps the last confirmed quota during refresh without extending its expiry or billing cycle. A failed usage check invalidates the corresponding evidence, and a late response cannot overwrite a newer observation (#416).
- The overview marks stale data, hides unreliable totals and flags providers with no eligible accounts. HTTP requests and Antigravity leases have separate counters because a lease can stay active between turns (#416).

## 0.4.140

- Set optional weekly limits for Codex and Claude in settings or through the configuration API (#414). Both provider rules default to off. Accounts inherit their provider's rule unless an account rule or temporary override takes precedence. The overview shows inherited limits and the next scheduled change. Account details show the current limit and its source.
- Only operators with a `manage` grant can enable or withdraw an exception to internal quota limits for a scoped Codex client without reissuing its key (#414). Exceptions are off by default, including for previously issued clients. Other sessions keep their limits. Provider refusals, holds, access controls, network checks and shared quota accounting remain in force.
- Account Pooler 0.4.139 already included the overview KPIs for pool readiness, queued requests and providers needing attention (#412), along with support for dynamic VPN interfaces (#413).

## 0.4.139

- Accept complete, fresh VPN Guard evidence for INCY Network Extension's dynamic `utun` interfaces instead of requiring only the legacy `utun244`. Probe freshness, epoch identity, core PID and all other fail-closed checks are unchanged.

## 0.4.138

- Remote Cursor usage checks now send the scoped pool token in the `x-bb-account-pool-token` header so they stay authenticated when the BB machine proxy replaces `Authorization` (#409).
- The launcher distinguishes denied access from unavailable usage data and reports a model exclusion only after verifying the subscription. Model listing and startup with an explicit model fail closed if the check cannot confirm access.

**Client update required.** Update the standalone `cursor-route.py` launcher separately on each client machine. Updating the plugin alone leaves existing launchers unchanged.

## 0.4.137

- Fix slow Cursor gateway startup on macOS by binding directly to IPv4 loopback without waiting for a reverse DNS lookup (#407). Routing and model selection policies are unchanged.
- This release also includes the Cursor changes from #405 described in 0.4.136 below.

**Client update required.** Update the standalone `cursor-route.py` separately on each client host, start fresh Cursor sessions and refresh the model catalog.

## 0.4.136

**Client update required.** Deploy the standalone `cursor-route.py` launcher separately to each client host, start fresh Cursor sessions and refresh the model catalog. Updating the plugin alone leaves existing launchers unchanged (#405).

- Build the pooled Cursor catalog at launch from the models included in the current plan, as reported by `autoBucketModels` (#405). The picker and prompt handler check the same combination of model, Fast mode and reasoning effort. If a saved choice is no longer included, select an allowed variant before sending another prompt.
- When Cursor replies only with “Add a payment method to continue”, report `CURSOR_PAYMENT_REQUIRED` instead of a successful turn (#405). Pooler does not retry the turn or place the account on hold.
- Show Cursor usage in a separate `billingCycle` in read-only status (#405). When available, include the remaining percentages for API and Auto/Composer usage, the plan name and the included usage period. Read-only status uses cached data and makes no provider requests.

## 0.4.135

**Before rolling back**, drain every external task lease that carries a process claim. Older versions cannot start while the stored leases contain that field (#401).

- Automatically recover expired external task leases when the executor host verifies a privileged launcher's receipt and confirms a reboot or that the controller, unit and cgroup have all stopped (#401). A client claim alone is insufficient. The owner's `release` is idempotent across restarts while the acknowledgement record is retained.
- Use Settings buttons to release one uncertain lease or edit the task and catalog caller lists for one idle executor (#402). Both actions check revisions and record a bounded audit trail. Emergency release neither stops the process nor proves it has stopped.
- Any program with BB client RPC access can perform both actions without a separate grant (#402). Pooler cannot distinguish the Settings page from another BB client. CLI grant requirements and plugin restrictions remain in place.
- Show the global `role` (`primary` or `reserve`) for both regular and native accounts in read-only status (#403). Native accounts default to `primary`. Project overrides do not apply to this view.

## 0.4.134

- Ask VPN Guard `networkDecisionV4` first for native admissions (#399). Skip Pooler's own enrollment lookup only when V4 reports `hostConfirmed` for a decision made after Guard's machine-list read in the same check. Otherwise, including `outside_scope`, `observe` and other decisions made before that read, check enrollment after the decision; a missing host still wins over a Guard denial.
- Keep compatibility with older VPN Guard versions (#399). Without V4 the original order applies: enrollment, then V3, then V2. A missing V4 is remembered for 60 seconds; permissions are never cached.
- Share in-flight enrollment lookups between concurrent native checks (#399). A completed machine list is never reused.
- Add Guard stage timings (`guardTimings`) and the lookup owner (`hostLookup`) with the check ID to the debug diagnostic for failed checks and for allowed checks slower than 1 second (#399).

## 0.4.133

- Prepare Codex accounts before sign-in, as Claude accounts already can (#394). A draft has no secret, never routes and cannot be enabled before sign-in. CLI: `bb pool account add --provider <claude|codex> --draft --email <email>`.
- Sign a Codex draft in on the same account id through its own egress route (#394). The sign-in must return the draft email, and the account stays disabled until it is enabled explicitly. Name, priority, projects and proxy binding are kept.
- Report the HTTP status when the Codex device login token exchange or user-code request fails (#394). Previously such a session could keep answering `pending`.

## 0.4.132

- Bound the Grok home lookup by host with a 3-second deadline and cache successful results for 10 minutes (#384). Concurrent lookups share one request and failures are not cached.
- Prefer native AGY accounts below the quota pressure threshold (an active alert at 90% or more) when choosing an executor (#384). Fall back to the full candidate set when every candidate is under pressure.
- Keep disabled accounts in Settings only (#386). Status, diagnostics, the thread picker and the Codex, Z.ai and provider budget lists show enabled accounts only.
- Turn Grok routing off by default unless an enabled Grok account exists (#386). An explicit provider setting still takes precedence.

## 0.4.131

**Before upgrading**, make and verify a separate private backup of `account-egress-v1` from BB `plugin_kv`. Older readers cannot load `z1:` values. Reconcile later changes and restore compatible state before rolling back.

- Recognize early Codex overloads in streams with service metadata and headers, even when Content-Type is missing (#382). Service headers are neither forwarded as HTTP headers nor logged.
- Count each early overload once per upstream attempt for circuit breaker health, regardless of retry eligibility. Record circuit openings and the first reserve dispatch in the request journal.
- Losslessly compress large egress decision maps in a single write. Expire routes by age only when both last use and confirmed thread deletion are more than 30 days old.

## 0.4.130

- Count each completed Codex response once, whether it arrives as SSE or JSON (#380). A stream ending without a completion event no longer counts as success.
- Detect overloads across fragmented SSE frames regardless of the reported content type. Opt-in retries use a bounded buffer and deadline. Scoped clients keep their original account and egress profile version.
- Use a circuit breaker to avoid overloaded routes. Only authenticated internal threads with portable, unbound text input can switch to an explicit project reserve.
- Shorten the update pause by running preflight checks before `--pause-sessions` takes effect. Add `--pause-sessions --stop-warm-native` for verified idle shutdown and log phase timings, including the full pause.

## 0.4.129

- Buffer up to 512 KiB or 64 chunks before output for opt-in Codex overload retries (#378). Default limits are unchanged.
- Record `retry_skip_reason` in the stream journal for each observed overload.
- Allow eligible internal BB threads to retry once on a reserve account. Scoped external clients stay on their original account and egress profile.

## 0.4.128

- Allow local Claude catalog fallback during initial authenticated machine discovery when project rules exclude all enabled accounts (#375).
- Isolate pooled OpenCode Go credentials from saved logins and report quota exhaustion to authenticated threads.
- Support authenticated GET catalog requests for Go and Z.ai, honor project restrictions for AGY catalogs and keep Grok routing isolated.
- Retain hourly Codex overload counts by account, model and error code. Diagnostics show totals and omitted counts.

## 0.4.127

- Preserve scoped Pooler credentials when the remote BB proxy replaces Authorization (#373). Native admission accepts the dedicated pool header and keeps legacy Bearer support for direct clients.
- Pass the dedicated header to Claude Code and through the Cursor gateway. Add a loopback bridge for pooled Grok and OpenCode sessions. Follow the [remote launcher instructions](docs/remote-admission.md) after updating the server.
