# Experimental bridge contract

These internal browser routes are registered under the federation plugin on the primary BB. They use BB's installation trust boundary. BB's local request guard checks browser origin and JSON mutation requests. The separate native tools are documented under [agent reads](AGENT-READ.md) and [agent actions](LEVEL-B.md).

| Endpoint | Behavior |
| --- | --- |
| `GET /config` | Returns enabled state and server labels, project IDs and browser read grants. Connection details stay server-side. |
| `GET /check` | Checks bridge and project availability. |
| `GET /diagnostics` | Returns the last 30 connection errors, without request bodies or query strings. |
| `POST /proxy` | A JSON envelope with `serverId`, `method`, `path` and `body: null`. The upstream method must be GET or HEAD. |
| `POST /image-upload` | Returns 403 before parsing the upload. |
| `GET /image-content` | Reads a saved raster by exact server, project and single stored filename. |
| WebSocket `/remote-ws` | Forwards scoped subscriptions and change notifications on the selected connection. |

`POST /proxy`, `GET /image-content` and `/remote-ws` serve the BB page. Other direct requests need `allowAgentReads` on the connection; otherwise the answer is 403, or a closed socket.

The proxy maps exact collection paths to `list`, and exact resource/thread-history paths and scoped execution selectors to `read`. It validates resource ownership and rejects duplicate or out-of-project routing selectors. Personal projects, permissions, approval routes, settings, credentials, file routes and arbitrary thread/project subpaths are excluded. Explicit action grants never widen this proxy. The send and stop transports have separate, fixed native endpoints. WebSocket forwarding rebuilds approved subscriptions from the permitted fields.

A primary ownership collision returns 409 and a server-generated `x-bb-federation-primary` header so the browser can drop a tentative remote owner. Failed checks are refusals. Remote response headers cannot inject this marker.

Saved image reads use the `read` scope. Responses carry a validated raster content type, no-store, nosniff and a restrictive sandbox CSP. Remote headers and redirects stay upstream.

The owned thread events route accepts BB's bounded latest stop-boundary filter (GET/HEAD, `limit=1`, `order=desc`, and the two exact filter types). The bounded completion wait accepts one GET with `type=turn/completed`, `afterSeq` and `waitMs=12000`. These exceptions apply to encoded event names in the query. Encoded paths remain invalid.
