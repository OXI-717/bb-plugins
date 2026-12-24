import { EnvHttpProxyAgent,buildConnector,type Dispatcher } from "undici";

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

export function createUpstreamTransport() {
  const dispatcher = new EnvHttpProxyAgent({ allowH2: false });
  const proxyEndpoints=['HTTP_PROXY','HTTPS_PROXY','http_proxy','https_proxy'].map(key=>process.env[key]).filter((v):v is string=>!!v);
  const ipv4Tls={family:4} as Parameters<typeof buildConnector>[0];
  const ipv4Dispatcher=new EnvHttpProxyAgent({allowH2:false,connect:{family:4},proxyTls:ipv4Tls,requestTls:ipv4Tls});
  const select=(base:Dispatcher,init?:KeepEncodingInit)=>init?.keepEncoding?keepEncoding(base):base;
  const ipv4Fetch:typeof fetch=(input,init)=>{
    const url=new URL(input instanceof Request?input.url:String(input));
    for(const proxy of proxyEndpoints){
      if(new URL(proxy).hostname.includes(':'))throw new Error('IPv6 proxy endpoints are not covered by VPN IPv4 evidence.');
    }
    if(url.hostname.includes(':')) throw new Error('IPv6 literals are not covered by VPN IPv4 evidence.');
    return fetch(input,{...init,dispatcher:select(ipv4Dispatcher,init)} as RequestInit);
  };
  const upstreamFetch: typeof fetch = (input, init) => {
    const options = { ...init, dispatcher: select(dispatcher, init) };
    return fetch(input, options);
  };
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
