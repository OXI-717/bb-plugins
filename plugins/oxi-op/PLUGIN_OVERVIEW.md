# OXI 1Password

Give BB agents controlled, project-scoped access to 1Password secrets while keeping raw passwords and tokens out of model arguments, prompts, and conversation transcripts.

## Key features

- **Native credential intake:** Collect Login, API Credential, Password, and Secure Note entries through native BB forms backed by private JSON templates and separate read-back verification.
- **Separated routine vs. admin profiles:** Run routine API operations unattended with a scoped 1Password Service Account while gating administrative or critical credentials behind BB approval cards and 1Password desktop authorization.
- **Safe command execution:** Agents run owner-configured operations or `oxi_op_exec` referencing key aliases rather than plaintext secrets; critical entries require explicit operator approval naming the command and requested items.
- **No Keychain scraping:** Uses only the official 1Password CLI (`op`), native BB secret storage, or host environment variables — never direct OS Keychain reads.

## Requirements

- Requires BB 0.50+ and the 1Password CLI (`op`) installed on the target enrolled host. Configure per-project access profiles in BB plugin settings.

Full setup, profile configuration, and security boundaries: [OXI 1Password README](https://github.com/OXI-717/bb-plugins/blob/main/plugins/oxi-op/README.md).

## Recommended Stack

Part of **Stack B · Zero-Secret-Leak Autonomous Ops** (project -> approved secret access -> network check):

- **[OXI Projects](https://github.com/OXI-717/bb-plugins/tree/main/plugins/oxi-projects)** — align per-project 1Password profiles with per-project repositories and issue trackers.
- **[OXI VPN Guard](https://github.com/OXI-717/bb-plugins/tree/main/plugins/vpn-guard)** — combine scoped secret approvals with fail-closed host VPN admission control for protected providers.

```sh
bb marketplace add git:https://github.com/OXI-717/bb-plugins@main
bb plugin install oxi-projects@oxi-public
bb plugin install oxi-op@oxi-public
bb plugin install vpn-guard@oxi-public
```

Full stack recipes, documentation & issues — star on GitHub if useful: [OXI-717/bb-plugins](https://github.com/OXI-717/bb-plugins)
