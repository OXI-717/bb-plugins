# Changelog

## 0.4.127

- Preserve scoped Pooler credentials when the remote BB proxy replaces Authorization (#373). Native admission accepts the dedicated pool header and keeps legacy Bearer support for direct clients.
- Pass the dedicated header to Claude Code and through the Cursor gateway. Add a loopback bridge for pooled Grok and OpenCode sessions. Follow the [remote launcher instructions](docs/remote-admission.md) after updating the server.
