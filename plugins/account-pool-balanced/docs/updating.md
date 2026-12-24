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

An update installed over 0.4.155 or an older version still follows the old
rules: responses in progress get three seconds and then end.
