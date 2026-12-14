# Changelog

## 0.1.5

The conductor highlight in the list and the header **Дирижёр** toggle accent switched from amber to a calm blue, `light-dark(#2563eb, #60a5fa)`, so a conductor stays distinct from red error marks. A failed conductor still keeps the destructive red with a small blue dot.

## 0.1.4

Threads can be marked as conductors from the thread header's **Дирижёр** toggle or `bb oxi-thread-list conductor set|unset`. A conductor's machine mark turns amber in the list; failures keep their red. Marks are stored in one key and update every window in realtime.

A stuck session can be recovered with **Перезапустить сессию** from the row menu, the context menu or the thread header menu. After confirmation it stops the thread, waits up to 12 seconds for it to settle, then clears the model context; a thread that does not settle is never cleared. Children, history and bindings stay unchanged, and an optional recovery prompt is off by default.

## 0.1.3

A failed sidebar section can now be retried while sibling sections remain usable. Threads without machine metadata remain readable during refresh. BB retains its built-in thread list fallback for root failures.
