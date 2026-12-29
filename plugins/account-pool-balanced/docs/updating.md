# Updating Pooler

Update Pooler like any other BB plugin, on the BB plugin settings page or with
one command:

```sh
bb plugin update account-pool-balanced
```

Do not stop sessions or pause their queue first. BB replaces the version in the
running server and returns to the previous one, with its data, if the new
version fails to load.

## What happens to requests

BB starts the new version only after the old one has stopped, so the old one
stops at once.

In between, BB copies the plugin's data, so that it can return to the previous
version. New requests wait for that copy, not for open responses. The copy goes
file by file, and a busy server makes it slower. Pooler therefore keeps the keys
of all threads in at most 16 files.

| Request | Result |
|---|---|
| The response has started | It arrives in full through the old connection, also through an account exit. |
| No response yet | HTTP 503 `POOL_SHUTTING_DOWN` with `Retry-After: 1`. The client repeats the request, and the provider may count it twice. |
| New, while the versions change | HTTP 503 from BB. The client repeats it. |
| A login refresh is running | The update waits up to three seconds for the new token, so that it is not lost. |

Claude Code and Codex repeat such a 503 themselves. Other clients need a retry
of their own.

The new version takes over the network check for responses that the old one left
open, and VPN Guard can still stop them. If no version starts within 30
seconds, for example after the plugin is disabled, these responses end.

Responses that the old version left open do not count towards the concurrency
limit of the new one, so an account can carry more parallel requests until they
finish.

## Turns that start while the versions change

BB does not wait for the plugin when it starts a turn. In the pause, a few seconds
long, the agent starts without the settings of the pool. Without a sign-in of its
own on that machine it fails, for example with `Not logged in`.

After its start Pooler finds these turns and repeats each of them once, also when
they fail only later. It releases the chat first, because some agents keep the
settings of their last start. The plugin log names each chat.

| What Pooler looks at | Agents |
|---|---|
| BB's record of which plugin gave settings to the start | Every agent that has started, such as Claude Code and Codex |
| The refusal of the launcher, because BB keeps no such record then | Antigravity, Cursor, Grok, OpenCode, Kimi, Devin |

Pooler does not repeat a turn:

- that started before the pause, or got the settings of the pool and failed for
  another reason;
- after which the chat was stopped, went on or is already being repeated;
- of an automation or a workflow, because they repeat their work themselves;
- while the pool is off for that agent or chat, or has no usable account;
- after the plugin was switched off, or was away for more than ten minutes.

A turn that ran in the pause with a sign-in of the machine itself has not failed, so it
stays as it is. The version before 0.4.178 leaves no mark of its stop. The first
update from it, and a start after a crash, look back one minute.

## What happens to Antigravity sessions

The official Antigravity client runs outside Pooler, so an update does not stop
it. Its launcher confirms the session about every four seconds, and the
confirmation decides whether the session goes on.

After the start the new version does not know which of these processes still run.
Each session keeps its slot and shows as unconfirmed; free slots of the account take
new sessions at once. The next confirmation from the same owner makes it active again,
after the same checks of the network, the project and the executor as always. The
turn goes on, and nothing is started anew. This holds for BB chats, external tasks
and model list reads, and for several updates in a row.

- An update does not prolong a session. It must be confirmed within 30 seconds of
  the last confirmation; after a crash, or after a version that does not
  record this time, within 30 seconds of the start.
- A session that nobody confirms in time stays unconfirmed and keeps its slot, as
  after any lost connection. Pooler frees it when the machine shows that the
  process is gone, or you release it in the settings. After a start it asks at once and
  then every two seconds, so a slot of a process that ended with BB is free again as soon
  as the machine has connected.
- A session that was unconfirmed before the update for another reason, a
  diagnostic and an unfinished unlock do not come back this way.

| Launcher request | Result |
|---|---|
| Confirmation, new session or end of a turn after the start | Accepted. A repeated request for a new session gets the same place, and its first confirmation starts it. |
| A check that the stop cut off | HTTP 502 `POOL_SHUTTING_DOWN`. The launcher repeats it. |
| Any request while no version runs | HTTP 503 from BB, not from Pooler. The session goes on only if the launcher repeats the request. A launcher that takes this answer as final closes its session. |

The update that replaces 0.4.159 or an older version already follows these rules,
because the new version applies them. A return to such a version does not: it
refuses the running Antigravity sessions, and their launchers stop them.

## Older versions

Versions before 0.4.158 kept one key file per thread. The update that replaces
such a version still copies all of them, so with thousands of threads it can take
half a minute or longer. Two minutes after its start the new version removes
them, and later updates are short. A manual return to a version before 0.4.158
after that makes running sessions lose their pool key until they restart.

An update installed over 0.4.155 or an older version still follows the old
rules: responses in progress get three seconds and then end.
