---
name: provider-icons
description: Set provider icons in BB's model picker, the pool badge and extra icons for other provider ids.
---

# OXI Provider Icons

Draws theme-aware icons for agent providers in the model picker, the provider
usage header and other BB surfaces. Providers behind the account pool carry a
"P" badge. Eight provider ids have an icon without any setting: `acp-agy`,
`acp-oxi-google-ultra`, `acp-opencode-kimi`, `acp-oxi-cursor`,
`acp-oxi-devin-pool`, `acp-opencode-go`, `acp-opencode-zai` and
`acp-opencode-neuraldeep`.

## Add an icon for another provider

The setting `extraIcons` holds one line per provider: the id, then one or two
letters or a ready mark, then `pool` if the provider goes through the pool.

```sh
bb plugin config oxi-provider-icons        # read the current list first
bb plugin config oxi-provider-icons set extraIcons 'acp-example-one EX
acp-example-two @gemini pool'
```

`set` replaces the whole list, so include the lines that should stay. Ready
marks: `@antigravity`, `@claude`, `@codex`, `@cursor`, `@devin`, `@gemini`,
`@kimi`, `@opencode`, `@neuraldeep`, `@zai`. BB refuses a wrong line and names
it. Open pages show the change after a reload.

`codex @codex pool` and `claude-code @claude pool` mark the providers built
into BB. Do this only when they really use the pool.

Private provider ids belong in the setting, never in the code of this plugin.
Without a line, and with the plugin disabled, BB draws its own icons.
