---
name: model-connections
description: Inspect local and pooled model connections and select a model with the separate BB model chooser.
---

# Model connections

Open **OXI Model Connections** in a thread header or BB navigation. Local connections and Pooler are separate groups. Choose the execution machine on the navigation page; a thread panel uses that thread's environment. A row with `"placement": "server"` runs on the BB server and needs no machine; a thread of such a provider has no environment and is listed the same way.

**Models** at the message field opens the same providers as a list with favorites and a search over models. It sets the model of that message field and sends nothing. The user opens it; there is no command for it.

Read connections with `bb model-connections list --host MACHINE_ID --json` or `bb model-connections list --thread THREAD_ID --json`.

Use the panel's explicit apply action to change the current provider's model on the next turn. Do not stop the current turn. Different providers require the explicit new-thread form; review and submit it before any work starts. Hiding a connection affects this chooser only and must not be replaced with `bb provider disable`.

Inspect plugin RPC schemas before mutations. Reuse a creation request ID only for the identical request. An uncertain creation is held for inspection rather than resent; after a final refusal by BB the same request can be sent again. The detail code `poolTimeout` means that the pool did not answer in time: read the list again before calling the pool unavailable. Never claim that a configuration snapshot proves upstream reachability or selects a particular account.
