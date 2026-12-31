# Changelog

## 0.1.16

A thread with a role that runs on `bb-harness` now gets a short reminder of that role with every message: the role, its address if it has one, and the text of the new **Where a role thread finds its rules and track** setting (`roleRecoveryNote`, up to 320 characters, empty by default). That provider summarizes long chats by itself, and the summary drops the text of a role skill read earlier. The reminder is at most 600 characters, stays the same between messages and never contains the track. Threads without a role and all other providers get exactly what they got before.

## 0.1.15

The thread menu no longer has **Check executor admission**, and its report dialog is gone. **Restart session** is unchanged. A row action setting that still names the removed action is safe: the row skips it, and the row action editor shows its key until you replace or hide it.

## 0.1.14

Thread roles, machine groups and marks, **Continue**, **Restart session** and **Check executor admission** are available in Russian and English, with their dialogs and messages. They follow the browser language: Russian for a Russian browser and English for any other. **Language** in a sidebar header menu changes it. The choice applies at once and is shared with the other OXI plugins and open tabs (#605).

The names that come with BB's own list stay English, and messages sent to an agent do not depend on the language. A machine group without a name is now always last. Role storage, commands and RPC methods are unchanged.

## 0.1.13

The plugin page has a short overview and English action names. The names in the interface are unchanged. **Restart session** has a reload icon instead of a lightning bolt. The command summary mentions role addresses, and the recommended stack moved to the README.

## 0.1.12

Role threads can have a logical address, `<project>:<domain>`, such as `demo:memory`. `role address set|unset|list` manage the registry with revisions and the last 20 changes. `role resolve <address> --json` returns the live thread and its status; an unknown address, an archived thread, a deleted thread, a missing role and an unavailable BB each have their own exit code. The `listRoleAddresses` and `resolveRoleAddress` RPC methods read the same data.

`role rebind <address> <newThreadId> --dry-run` lists the copies of the old thread id in BB automations and Auto Archive, marks scripts that keep the recipient or its provider in their own state, and names what it could not check. It changes nothing; applying a move is not available yet.

Addresses use the new `role-addresses:v1` key. The role and conductor commands, RPC methods and stored lists are unchanged.

## 0.1.9

Standardized English marketplace overview with HTTPS links, category/keywords metadata, and English README cleanup (#476).

## 0.1.8

The sidebar keeps the last known machine marks when a refresh fails or times out. A successful response still updates the marks or clears them when the setting is disabled (#422).

## 0.1.7

The orchestrator's starting prompt no longer assumes a single level under a conductor. It describes both ways of working: under a parent conductor, taking tasks from it and reporting back with verifiable results, or on its own, working directly with the owner in plain language and asking questions through a choice card. The shared duties stay the same in both modes.

The header role menu locks role changes while a role prompt is being sent, including **Назначить … и отправить промпт**, so reopening the menu mid-send can no longer change the role in parallel.

## 0.1.6

Threads now have three roles: **Обычная**, **Оркестратор** and **Дирижёр**. The thread header's compact role menu replaces the **Дирижёр** toggle; choosing a role never sends a message. An orchestrator's machine mark is a calm teal, `light-dark(#0d9488, #2dd4bf)`, with a hub-and-nodes glyph when no machine mark applies; conductors keep the blue and the crown. A failed thread keeps the destructive red with a dot in its role colour.

The same menu sends a role's short, generic starting prompt into the thread in one click, optionally assigning the role first. It refuses archived, deleted, running and offline threads, bounds each call to 15 seconds, ignores double clicks and confirms with a toast.

`bb oxi-thread-list role list|set|unset` and the `listRoles`/`setRole` RPC methods manage roles. Existing conductors stay in `conductors:v1` unchanged, orchestrators use the new `orchestrators:v1` key, and the `conductor list|set|unset` commands and RPC methods keep their 0.1.5 behaviour; `conductor unset` leaves an orchestrator unchanged.

## 0.1.5

The conductor highlight in the list and the header **Дирижёр** toggle accent switched from amber to a calm blue, `light-dark(#2563eb, #60a5fa)`, so a conductor stays distinct from red error marks. A failed conductor still keeps the destructive red with a small blue dot.

## 0.1.4

Threads can be marked as conductors from the thread header's **Дирижёр** toggle or `bb oxi-thread-list conductor set|unset`. A conductor's machine mark turns amber in the list; failures keep their red. Marks are stored in one key and update every window in realtime.

A stuck session can be recovered with **Перезапустить сессию** from the row menu, the context menu or the thread header menu. After confirmation it stops the thread, waits up to 12 seconds for it to settle, then clears the model context; a thread that does not settle is never cleared. Children, history and bindings stay unchanged, and an optional recovery prompt is off by default.

## 0.1.3

A failed sidebar section can now be retried while sibling sections remain usable. Threads without machine metadata remain readable during refresh. BB retains its built-in thread list fallback for root failures.
