# Changelog

## 0.1.5

- Every provider behind the account pool carries the same "P" badge in the lower right corner: Antigravity, Z.ai, Kimi, OpenCode Go, NeuralDeep, Cursor and Devin. It replaces the two dots on Cursor and Devin and the arrow on OpenCode Go, and stays readable at 14 px. The Antigravity provider of the pool no longer looks like the one built into BB.
- New setting "Extra icons": one line per provider with its id, one or two letters or a ready mark, and the word `pool` if it goes through the pool. It works for any provider id, also for `codex` and `claude-code`, and can replace an icon of this plugin. Nothing is added by default.
- BB refuses to save a wrong line and says what is wrong in Russian and English. A wrong line that is already saved is skipped, and the other icons work. The plugin page shows the saved icons, skipped lines and ready marks.
- New ready marks for the setting: `@codex` and `@claude`.

## 0.1.4

- Short plugin page; React is now a development dependency only.

## 0.1.1

- Marks switched from naked inline SVGs to the native BB mask-span pattern. The 0.1.0 SVGs carried no intrinsic width and height, which broke the host wrapper's `min-w-max` sizing and displaced tap targets in the model picker on a phone. The shapes did not change.

## 0.1.0

- Initial registry of seven marks.
