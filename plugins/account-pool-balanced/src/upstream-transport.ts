import { EnvHttpProxyAgent,buildConnector,type Dispatcher } from "undici";
import { assertBodyKept, bodyPieces } from "./sent-body.js";

/** Set only by keepEncoding() below; an upstream value under this name is always dropped. */
export const KEPT_ENCODING_HEADER = "x-bb-pool-kept-encoding";
/** Asks a pool transport to hand over the compressed bytes as they arrived. */
export interface KeepEncodingInit extends RequestInit { keepEncoding?: boolean }

/**
 * Fetch inflates a body in 16 KiB steps, and every step waits for the event loop. A large
 * response then needs dozens of turns of a busy loop. Hide the content coding from fetch so
 * that a caller which reads the whole body anyway can inflate it once, within its own limit.
 */
export function keepEncoding(dispatcher: Dispatcher): Dispatcher {
  return dispatcher.compose(dispatch => (request, handler) => dispatch(request, new Proxy(handler, {
    get(target, key: keyof Dispatcher.DispatchHandler) {
      if (key === "onResponseStart") {
        return ((controller, status, headers, message) => {
          const { [KEPT_ENCODING_HEADER]: _untrusted, ...rest } = headers;
          const coding = rest["content-encoding"];
          // Anything but one known coding stays with fetch.
          if (typeof coding === "string" && /^(?:gzip|br)$/i.test(coding)) {
            delete rest["content-encoding"];
            rest[KEPT_ENCODING_HEADER] = coding.toLowerCase();
          }
          return target.onResponseStart?.(controller, status, rest, message);
        }) satisfies Dispatcher.DispatchHandler["onResponseStart"];
      }
      const member = target[key];
      return typeof member === "function" ? member.bind(target) : member;
    },
  })));
}

/**
 * Fetch copies the bytes it is given, and copies them again when it may follow a redirect. For
 * large prompts those copies force full garbage collections. Give the dispatcher the bytes
 * in pieces instead, with the Content-Length that fetch itself sends. Every dispatch, a redirect included,
 * starts from the whole body. The caller must not change it, and may release it after the answer.
 */
export function fetchWithoutCopy(input: Parameters<typeof fetch>[0], init: KeepEncodingInit | undefined, base: Dispatcher): Promise<Response> {
  const dispatcher = init?.keepEncoding ? keepEncoding(base) : base;
  const body = init?.body;
  if (body instanceof ArrayBuffer) assertBodyKept(body);
  if (!(body instanceof ArrayBuffer) || body.byteLength === 0) return fetch(input, { ...init, dispatcher } as RequestInit);
  const size = body.byteLength;
  const sending = dispatcher.compose(dispatch => (request, handler) => {
    // After a 303 fetch asks with GET and no body.
    if (request.method === "GET" || request.method === "HEAD") return dispatch(request, handler);
    return dispatch({
      ...request,
      headers: { ...request.headers as Record<string, string>, "content-length": String(size) },
      body: bodyPieces(body) as unknown as Dispatcher.DispatchOptions["body"],
    }, handler);
  });
  return fetch(input, { ...init, body: null, dispatcher: sending } as RequestInit);
}

/**
 * How long one address of a provider may take to connect before the next one is tried. Node allows
 * 250 ms and looks at the clock before it looks at the socket, so a server that was busy for longer
 * drops a connection that is already open. When an unreachable IPv6 address comes last, the request
 * then fails with ETIMEDOUT. Three such waits still fit into the 10 s limit for the whole connection.
 */
const CONNECT_ATTEMPT_MS = 2_500;

export function createUpstreamTransport() {
  const dispatcher = new EnvHttpProxyAgent({ allowH2: false, connect: { autoSelectFamilyAttemptTimeout: CONNECT_ATTEMPT_MS } });
  const proxyEndpoints=['HTTP_PROXY','HTTPS_PROXY','http_proxy','https_proxy'].map(key=>process.env[key]).filter((v):v is string=>!!v);
  const ipv4Tls={family:4} as Parameters<typeof buildConnector>[0];
  const ipv4Dispatcher=new EnvHttpProxyAgent({allowH2:false,connect:{family:4},proxyTls:ipv4Tls,requestTls:ipv4Tls});
  const ipv4Fetch:typeof fetch=(input,init)=>{
    const url=new URL(input instanceof Request?input.url:String(input));
    for(const proxy of proxyEndpoints){
      if(new URL(proxy).hostname.includes(':'))throw new Error('IPv6 proxy endpoints are not covered by VPN IPv4 evidence.');
    }
    if(url.hostname.includes(':')) throw new Error('IPv6 literals are not covered by VPN IPv4 evidence.');
    return fetchWithoutCopy(input,init,ipv4Dispatcher);
  };
  const upstreamFetch: typeof fetch = (input, init) => fetchWithoutCopy(input, init, dispatcher);
  return {
    fetch: upstreamFetch,fetchIpv4:ipv4Fetch,
    destroy: async () => {await Promise.all([dispatcher.destroy(),ipv4Dispatcher.destroy()]);},
    /** Refuses new requests. Open responses finish, so do not wait for this during a stop. */
    close: async () => {await Promise.all([dispatcher.close(),ipv4Dispatcher.close()]);},
  };
}

const TRANSPORT_CODES = new Set([
  "ERR_HTTP2_INVALID_SESSION",
  "ERR_HTTP2_GOAWAY_SESSION",
  "UND_ERR_DESTROYED",
  "UND_ERR_CLOSED",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "ECONNRESET",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
]);

export function transportErrorCode(error: unknown): string {
  let cause = error;
  for (let depth = 0; depth < 6 && cause instanceof Error; depth++) {
    if (
      "code" in cause &&
      typeof cause.code === "string" &&
      TRANSPORT_CODES.has(cause.code)
    ) {
      return cause.code;
    }
    cause = cause.cause;
  }
  return "unclassified transport error";
}
