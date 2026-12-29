# Headers between a caller and a provider

Since 0.4.172 Pooler passes every header of a request to the provider, also the ones it does not
know. Before, each provider had a list of allowed names, and a new header was lost until the next
release. What does not pass is in one list for all providers and for the Codex relay to an external
pool: [`src/forward-headers.ts`](../src/forward-headers.ts).

## What stops on the way to a provider

| Headers | Why |
| --- | --- |
| `host`, `connection` and everything it names, `keep-alive`, `proxy-connection`, `transfer-encoding`, `te`, `trailer`, `upgrade`, `expect`, `content-length`, `http2-settings` | They describe the connection to Pooler. Pooler opens its own. |
| `accept-encoding` | The transport offers the codings that it can unpack. Another one would reach the caller packed, without the header that says so. |
| `authorization`, `proxy-authorization`, `cookie`, `x-api-key`, `api-key`, `x-goog-api-key`, `x-xai-token-auth` | The caller has a key for Pooler only. Pooler sets the access of the account. |
| `chatgpt-account-id`, `openai-organization`, `openai-project`, `anthropic-organization-id`, `x-goog-user-project` | They name an account at the provider, and Pooler chooses the account. |
| `forwarded`, `via`, `x-forwarded-*`, `x-real-ip`, `true-client-ip`, `cf-*`, `cdn-loop`, `tailscale-*` and the names that other proxies use for the address of a caller | They come from proxies and tunnels in front of Pooler. The provider would see the addresses of different people on one account. |
| `x-original-url`, `x-rewrite-url`, `x-http-method-override` | They ask for another path or method than the request has. Pooler has checked the request itself. |
| `x-bb-*` | Between BB, Pooler and their launchers. |
| `x-request-id` of exactly 32 lowercase hexadecimal characters | The label of a gateway in front of Pooler. Other values are the caller's own and pass. |
| Any header that contains the key of the caller | A copy of the key under a name that Pooler does not know. |

`content-encoding` passes, because the body does too. When Pooler changes the body (Claude, Kimi,
Devin), a checksum of the original body (`content-md5`, `digest` and its variants) does not pass.

A body may come packed (`zstd`, `gzip`, `br`, `deflate`). For a provider with model rules Pooler unpacks a copy to read the model and
the conversation, and the provider gets the bytes of the caller. A copy over 16 MiB counts among the
[large requests](external-clients.md) while it is read. Copies are read one after another, and 128 MiB is the most.
A copy of more than 1 MiB or 20,000 JSON values is read in a thread of its own. If that takes more than 10 seconds, the answer is 413 `POOL_REQUEST_TOO_COMPLEX`.
A body that does not unpack to one whole JSON object gets 415 `POOL_BODY_CODING`, because the rules for its model
could not be checked. That includes several codings at once and a `zstd` body of several frames.

A body that is not packed must be a JSON object with a readable model as well, at the addresses that take nothing but JSON: messages,
token counting, responses and chat completions. Otherwise the answer is 400 `POOL_BODY_JSON`. Pictures, files and other calls pass in any form.

JSON of more than 250,000 values, more than 1,000 levels or with a field name of 16 KB, packed or not and of any size, gets 413 `POOL_REQUEST_TOO_COMPLEX`.

A read of the Codex model list serves several callers. It carries no conditions (`if-*`, `range`,
`cache-control`) and no identifiers of one request (`x-client-request-id`, `traceparent` and similar).

## What stops on the way back

| Headers | Why |
| --- | --- |
| Those of the connection, `content-encoding` | The transport has already unpacked the body. |
| `set-cookie` | It is the session of the account. |
| `alt-svc`, `strict-transport-security` | They are about the provider's own address. |
| `x-bb-*` | Only this Pooler speaks in its own name. |
| `anthropic-organization-id`, `openai-organization`, `openai-project`, `chatgpt-account-id` | They name the account. Only BB on its own machines gets them, not an issued key, not another plugin and not the relay. |
| Quotas in the relay to an external Codex pool: `x-codex-primary-*`, `x-codex-credits-*`, `x-ratelimit-*` and similar | They belong to an account of another pool. The relay did not pass them before either. |

An issued key gets the quota headers (`x-codex-primary-*`, `anthropic-ratelimit-*` and similar) as before, because
clients warn about a limit with them. `retry-after` always passes.

## Exceptions

- **The Codex model list.** Several callers get one stored answer, so it has only the headers that are
  true for all of them.
