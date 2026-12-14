# Changelog

## Unreleased

Threads can be marked as conductors from the thread header's **Дирижёр** toggle or `bb oxi-thread-list conductor set|unset`. A conductor's machine mark turns amber in the list; failures keep their red. Marks are stored in one key and update every window in realtime.

## 0.1.3

A failed sidebar section can now be retried while sibling sections remain usable. Threads without machine metadata remain readable during refresh. BB retains its built-in thread list fallback for root failures.
