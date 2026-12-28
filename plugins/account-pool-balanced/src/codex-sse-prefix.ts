import { isUtf8 } from 'node:buffer';
import { frameJson } from './codex-frame-json.js';
import { codexTokens, type CodexTokens } from './codex-usage.js';

const MiB = 1024 * 1024;
const MIME_PREFIX_BYTES = MiB;
const MIME_WAIT_MS = 4_000;
export const prefixLimit = (requestBytes = 0) => Math.min(16 * MiB, Math.max(4 * MiB, 4 * requestBytes));
export type CodexSseOverload = 'server_is_overloaded' | 'service_unavailable_error';
const hasKeys = (value: unknown, keys: readonly string[]): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

const record = (v:unknown): v is Record<string,unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

// Extensions may carry service annotations, but never a second envelope,
// output, side effects or a moderation decision. Nonempty arrays are opaque
// in the bounded JSON projection and cannot prove absence of output.
function annotations(value:unknown, known:readonly string[]=[]):boolean {
  if (Array.isArray(value)) return value.length===0;
  if (!record(value)) return true;
  return Object.entries(value).every(([key,child])=>{
    if (known.includes(key)) return true;
    const name=key.replace(/([a-z])([A-Z])/g,'$1_$2').toLowerCase();
    if (/(^|[^a-z])(output|text|delta|content|items?|reasoning|tool|tools|calls?|action|actions|function|arguments|result|refusal|moderation|error|code|status|type|event|response|message|completed|cancelled|canceled)([^a-z]|$)/.test(name)) return false;
    return (key!=='headers' || child===null || record(child)) && annotations(child);
  });
}

function isEmptyModerationFrame(value: Record<string,unknown>): boolean {
  if (!annotations(value,['type','response_id','sequence_number','metadata']) ||
      typeof value.response_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value.response_id) ||
      typeof value.sequence_number !== 'number' || !Number.isSafeInteger(value.sequence_number) || value.sequence_number < 0 ||
      !record(value.metadata) || !annotations(value.metadata,['openai_chatgpt_moderation_metadata'])) return false;
  const moderation = value.metadata.openai_chatgpt_moderation_metadata;
  const keys = ['generation', 'prompt', 'tool_call', 'tool_response'];
  return hasKeys(moderation, keys) && keys.every(key => hasKeys(moderation[key], []));
}

function reasoningMode(value:unknown) {
  return typeof value==='string' && ['auto','concise','detailed'].includes(value);
}

function zeroUsage(value:unknown):boolean {
  return value==null || value===0 || record(value) && Object.values(value).every(zeroUsage);
}

function inputOnlyUsage(value:unknown):boolean {
  if (zeroUsage(value)) return true;
  if (!record(value)) return false;
  const {input_tokens:input, output_tokens:output, total_tokens:total, input_tokens_details:details, ...rest}=value;
  const count=(n:unknown):n is number=>typeof n==='number' && Number.isSafeInteger(n) && n>=0;
  if (!count(input) || output!==0 || !zeroUsage(rest)) return false;
  if (total!==undefined && (!count(total) || total>input)) return false;
  if (details==null) return true;
  if (!record(details)) return false;
  const {cached_tokens:cached,...other}=details;
  return (cached===undefined || count(cached) && cached<=input) && zeroUsage(other);
}

// Replay can stop for an unfamiliar envelope. Health still follows actual
// generated data, including inline output on a terminal or unknown frame.
function hasOutput(value:unknown, response=false):boolean {
  if (!record(value)) return false;
  return Object.entries(value).some(([key,child])=>{
    if (child==null || key==='headers') return false;
    if (response) {
      if (key==='tools' || key==='input' || key==='instructions') return false;
      if (key==='usage') return !inputOnlyUsage(child);
      if (key==='tool_usage') return !zeroUsage(child);
      if (key==='text' && record(child)) return hasOutput(child);
      if (key==='reasoning' && record(child)) return hasOutput(child) ||
        child.summary!=null && !reasoningMode(child.summary);
    }
    if (key==='type') return isOutput(child) || typeof child==='string' &&
      /^(?:message|reasoning|function_call|output_text|.*tool_call)$/.test(child);
    if (/^(?:output|output_text|text|delta|content|items?|reasoning|reasoning_content|tool_calls?|function_call|arguments|actions?|refusal)$/.test(key))
      return Array.isArray(child)?child.length>0:!hasKeys(child,[]);
    return hasOutput(child,key==='response');
  });
}

function emptyResponse(r:unknown):boolean {
  if (!record(r) || !Array.isArray(r.output) || r.output.length || r.completed_at!=null || r.incomplete_details!=null) return false;
  if (r.object!=null && r.object!=='response' || r.previous_response_id!=null ||
      r.parallel_tool_calls!=null && typeof r.parallel_tool_calls!=='boolean' ||
      r.tool_choice!=null && typeof r.tool_choice!=='string' ||
      [r.max_output_tokens,r.max_tool_calls].some(n=>n!=null && !Number.isSafeInteger(n))) return false;
  // Echoed configuration is distinct from generated text/reasoning.
  if (r.text!=null && (!record(r.text) || !annotations(r.text,['format']) ||
      r.text.format!=null && (!record(r.text.format) || !annotations(r.text.format,['type']) ||
      r.text.format.type!=='text' && r.text.format.type!=='json_object'))) return false;
  if (r.reasoning!=null && (!record(r.reasoning) || !annotations(r.reasoning) ||
      r.reasoning.summary!=null && !reasoningMode(r.reasoning.summary))) return false;
  if (r.moderation!=null && !hasKeys(r.moderation,[])) return false;
  if (!zeroUsage(r.tool_usage) || !inputOnlyUsage(r.usage)) return false;
  return annotations(r,['output','error','status','text','reasoning','moderation','tool_usage','usage',
    'completed_at','previous_response_id','max_output_tokens','max_tool_calls','tool_choice','parallel_tool_calls','tools']);
}

const preludeEvents = new Set(['response.created', 'response.in_progress', 'response.queued',
  'response.metadata', 'error', 'response.failed']);
const isOutput = (type: unknown) => typeof type === 'string' &&
  /^response\.(output_|content_part\.|function_call_arguments\.|reasoning|[a-z_]*tool_call)/.test(type);

type StopReason = 'byte_limit' | 'deadline' | 'output' | 'unknown_frame' | 'missing_terminal' | 'canceled';
type Options = {
  inferEventStream?: boolean;
  maxWaitMs?: number; requestBytes?: number; signal?: AbortSignal;
  onJsonCompleted?: () => void;
  /** The token counts of the finished answer, at most once. */
  onUsage?: (tokens: CodexTokens) => void;
  onOverload?: (code: CodexSseOverload) => void;
  onFailure?: (early:boolean, type?:CodexSseOverload) => void;
  onEvent?: (event: 'output' | 'error' | 'response.failed' | 'response.completed') => void;
};
type Kind = 'metadata' | 'output' | 'stop' | 'done' | 'comment' | 'response.completed' | 'response.failed' | 'error';
type Frame = { kind: Kind; opening?: boolean; sequence?:number; responseId?:string; generated?:boolean; code?: CodexSseOverload; errorType?:CodexSseOverload; unsafe?: boolean; tokens?:CodexTokens|null };
const stop: Frame = {kind:'stop'};
const decoder = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});

function classify(event: string | undefined, data: Uint8Array): Frame {
  if (data.length === 6 && decoder.decode(data) === '[DONE]' && !event) return {kind:'done'};
  const value = frameJson(data) as Record<string,unknown>;
  const generated=hasOutput(value);
  const parsed=classifyEnvelope(event,value);
  const id=record(value?.response)?value.response.id:value?.response_id;
  const finished=typeof value?.type==='string' && /^response\.(?:completed|incomplete|failed)$/.test(value.type);
  return {...parsed, tokens:finished && record(value.response) ? codexTokens(value.response.usage) : null, generated, sequence:value?.sequence_number as number|undefined,
    responseId:typeof id==='string'?id:undefined,
    unsafe:parsed.unsafe || generated || id!==undefined && typeof id!=='string'};
}

function classifyEnvelope(event:string|undefined,value:Record<string,unknown>):Frame {
  const type = value?.type;
  if (typeof type !== 'string' || (event !== undefined && event !== type)) return stop;
  if (isOutput(type)) return {kind:'output'};
  const envelope = (...keys: string[]) => annotations(value,['type','sequence_number',...keys]) &&
    (!Object.hasOwn(value,'sequence_number') || (Number.isSafeInteger(value.sequence_number) && Number(value.sequence_number)>=0));
  const response = value.response as Record<string, unknown> | undefined;
  if (type === 'response.completed') {
    return envelope('response') && (response===undefined || (record(response) && response.error == null &&
      (response.status === undefined || response.status === 'completed'))) ? {kind:type} : stop;
  }
  if (type === 'response.metadata') return isEmptyModerationFrame(value) ? {kind:'metadata'} : stop;
  const empty = envelope('response') && emptyResponse(response);
  if (type === 'response.created' || type === 'response.in_progress' || type === 'response.queued') {
    return empty && response?.error == null && (response?.status === undefined ||
      response.status === 'in_progress' || response.status === 'queued') ? {kind:'metadata'} : stop;
  }
  if (type !== 'error' && type !== 'response.failed') return stop;
  const terminal = type === 'response.failed';
  const error = (terminal ? response?.error : value.error ?? value) as Record<string,unknown> | undefined;
  const code = error?.code ?? error?.type;
  const flat = error===value;
  const safeError = record(error) && annotations(error,['type','code','message','param','response_id']) &&
    (error.message==null || typeof error.message==='string') && (error.param==null || typeof error.param==='string') &&
    (flat || error.type==null || error.type==='service_unavailable_error' || error.type==='server_is_overloaded');
  const unsafe = terminal ? !empty || response?.status !== undefined && response.status !== 'failed'
    : !(flat ? envelope('code','message','param','response_id') : envelope('error','response_id'));
  const known = code === 'server_is_overloaded' || code === 'service_unavailable_error';
  return {kind:type, code:known ? code : undefined,
    errorType:error?.type==='service_unavailable_error' || error?.type==='server_is_overloaded' ? error.type : undefined,
    unsafe:unsafe || !known || !safeError};
}

// The common single data line aliases the wire buffer. Multiline data gets
// one bounded copy, without allocating an array of lines.
function parseFrame(bytes: Uint8Array, checkOpening:boolean): Frame {
  if (!isUtf8(bytes)) return stop;
  let event: string | undefined, data: Uint8Array | undefined, joined: Uint8Array | undefined;
  for (let i=0; i<bytes.length;) {
    const lf = bytes.indexOf(10,i);
    if (lf < 0) return stop;
    const end = bytes[lf-1] === 13 ? lf-1 : lf;
    const line = bytes.subarray(i,end);
    i=lf+1;
    if (line.includes(13) || line.includes(0)) return stop;
    if (line[0] === 58) continue;
    if (line.length <= 128 && line[0] === 101 && decoder.decode(line.subarray(0,6)) === 'event:') {
      if (event !== undefined) return stop;
      event=decoder.decode(line.subarray(6)).replace(/^ /,'');
    } else if (decoder.decode(line.subarray(0,5)) === 'data:') {
      const field = line.subarray(line[5] === 32 ? 6 : 5);
      if (!data) data = field;
      else {
        if (!joined) { joined = new Uint8Array(bytes.length); joined.set(data); }
        joined[data.length]=10;
        joined.set(field,data.length+1);
        data=joined.subarray(0,data.length+1+field.length);
      }
    } else return stop;
  }
  if (!data) return event === undefined ? {kind:'comment'} : stop;
  if (!checkOpening) return classify(event,data);

  // MIME needs one complete SSE frame carrying a JSON object. The stricter
  // projection may reject that same frame for replay or observation.
  frameJson(data,'syntax');
  try { return {...classify(event,data), opening:true}; }
  catch { return {kind:'stop',opening:true}; }
}

export async function inspectCodexSse(response: Response, options: Options = {}): Promise<{
  response: Response; overload: CodexSseOverload | null; reason?: StopReason; eventStream?: boolean;
}> {
  if (response.status !== 200 || !response.body) return {response, overload:null};
  const reader = response.body.getReader();
  const limit = prefixLimit(options.requestBytes);
  const started = performance.now();
  const wait = options.maxWaitMs ?? 300;
  const infer = options.inferEventStream && !response.headers.has('content-type');
  let mimeOnly = false;
  const mimeDeadline = started + MIME_WAIT_MS;
  const deadline = started + wait;
  let eventStream: boolean | undefined;
  let state: 'PRE_OUTPUT' | 'RETRY_ALLOWED' | 'COMMITTED' | 'CANCELED' = 'PRE_OUTPUT';
  let reason: StopReason | undefined, overload: CodexSseOverload | null = null;
  let observed = false, output = false, reported=false, counted=false;
  function count(tokens?:CodexTokens|null) {
    if (!tokens || counted) return;
    counted=true;
    try { options.onUsage?.(tokens); } catch { /* telemetry only */ }
  }
  let lastSequence=-1, prefixId:string|undefined;
  let observedType:CodexSseOverload|undefined;
  function reportFailure() {
    if (!reported && observed && !options.signal?.aborted) {
      reported=true;
      options.onFailure?.(!output,observedType);
    }
  }
  function commit(why: StopReason) {
    state = why === 'canceled' ? 'CANCELED' : 'COMMITTED';
    reason ??= why;
    overload = null;
  }
  function handle({kind,code,unsafe,errorType,generated,sequence,responseId,tokens}: Frame) {
    count(tokens);
    if (kind === 'comment' || kind === 'done' && state === 'RETRY_ALLOWED') return;
    if ((kind === 'output' || generated) && !output) { output=true; options.onEvent?.('output'); }
    if (kind === 'error' || kind === 'response.failed' || kind === 'response.completed') options.onEvent?.(kind);
    if (code && !observed) {
      // Health is per upstream attempt. A precursor is evidence even
      // when the request cannot replay or the terminal frame never arrives.
      observed=true;
      observedType=errorType;
      try { options.onOverload?.(code); } catch { /* telemetry only */ }
    }
    if (state === 'COMMITTED' || state === 'CANCELED') return;
    if (kind === 'output') return commit('output');
    if (responseId!==undefined) {
      if (prefixId!==undefined && prefixId!==responseId) return commit('unknown_frame');
      prefixId=responseId;
    }
    if (sequence!==undefined) {
      if (sequence<=lastSequence) return commit('unknown_frame');
      lastSequence=sequence;
    }
    if (state === 'RETRY_ALLOWED' || unsafe) return commit('unknown_frame');
    if (kind === 'metadata' || kind === 'error') return;
    if (kind === 'response.failed' && code) { state='RETRY_ALLOWED'; overload=code; }
    else commit('unknown_frame');
  }

  // One geometrically grown buffer doubles as frame storage. Never retain a
  // view of the transport's backing store or a promise reaction per read.
  let buffer = new Uint8Array(0), size=0, frame=0, line=0, skipping=false;
  let format: 'json' | 'sse' | 'oversized' | undefined;
  function append(bytes: Uint8Array) {
    const required=size+bytes.length;
    if (required>buffer.length) {
      const next=new Uint8Array(Math.min(limit,Math.max(16384,buffer.length*2,required)));
      next.set(buffer);
      buffer=next;
    }
    buffer.set(bytes,size);
    size=required;
  }
  function scan(chunk: Uint8Array, peek: boolean) {
    // A JSON object cannot begin a Responses event. Hand it off immediately,
    // but wait for clean EOF before crediting a complete, unambiguous document.
    if (!format) {
      const first=chunk.find(byte=>byte!==32 && byte!==9 && byte!==10 && byte!==13);
      if (first!==undefined) {
        format=first===123 ? 'json' : 'sse';
        // Only a comment, event or data line can open the supported SSE dialect.
        if (infer && ![58,101,100].includes(first)) eventStream=false;
      }
    }
    if (format==='oversized') return;
    if (format==='json') {
      eventStream=false;
      commit('unknown_frame');
      if (chunk.length<=limit-size) append(chunk);
      else { format='oversized'; buffer=new Uint8Array(0); }
      return;
    }
    for (let from=0;from<chunk.length;) {
      const newline=chunk.indexOf(10,from);
      const end=newline<0 ? chunk.length : newline+1;
      const required=size+end-from;
      if (required>limit) {
        if (peek) throw Error('Prefix overflow');
        skipping=true;
        size=frame=line=0;
      }
      if (!skipping) append(chunk.subarray(from,end));
      if (newline>=0) {
        const length=skipping ? newline-from : size-line-1;
        const blank=length===0 || length===1 && (skipping ? chunk[from] : buffer[line])===13;
        if (blank) {
          if (!skipping && line>frame) {
            const checkOpening=!!infer && peek && eventStream===undefined && size<=MIME_PREFIX_BYTES;
            try {
              const parsed=parseFrame(buffer.subarray(frame,line),checkOpening);
              if (checkOpening && parsed.kind!=='comment')
                eventStream=parsed.opening===true && performance.now()<mimeDeadline;
              handle(parsed);
            } catch {
              if (checkOpening) eventStream=false;
              commit('unknown_frame');
            }
          }
          skipping=false;
          if (!peek) size=0;
          frame=size;
        } else if (peek && !mimeOnly && buffer[line]===101) {
          const name=length<=128 && isUtf8(buffer.subarray(line,size-1)) ? decoder.decode(buffer.subarray(line,size-1)).replace(/\r$/,'').replace(/^event: ?/,'') : '';
          if (!preludeEvents.has(name) && name!=='response.completed') handle({kind:isOutput(name)?'output':'stop'});
        }
        line=size;
        if (peek && mimeOnly && (eventStream!==undefined || performance.now()>=mimeDeadline)) return;
      }
      from=end;
    }
  }
  let pending: ReturnType<typeof reader.read> | undefined;
  let ended=false, overflow: Uint8Array | undefined;
  let wake: (()=>void) | undefined;
  let expired=false;
  const expire=()=>{expired=true;wake?.();};
  let timer=setTimeout(expire,Math.max(0,deadline-performance.now()));
  options.signal?.addEventListener('abort',expire,{once:true});
  try {
    const inspecting=()=>state==='PRE_OUTPUT'||state==='RETRY_ALLOWED';
    while (!options.signal?.aborted) {
      if (!mimeOnly && size>=limit) break;
      // An unfamiliar event line can end replay before its data arrives.
      if (!mimeOnly && (!inspecting() || expired || performance.now()>=deadline)) {
        // Never extend replay. A partial first event can still prove its MIME
        // within the independent bound, reusing any outstanding read.
        commit('deadline');
        if (!infer || eventStream!==undefined || size>=MIME_PREFIX_BYTES || performance.now()>=mimeDeadline) break;
        mimeOnly=true;
        expired=false;
        clearTimeout(timer);
        timer=setTimeout(expire,Math.max(0,mimeDeadline-performance.now()));
      }
      if (mimeOnly && (expired || eventStream!==undefined || size>=MIME_PREFIX_BYTES || performance.now()>=mimeDeadline)) break;
      pending??=reader.read();
      const chunk=await new Promise<ReadableStreamReadResult<Uint8Array>|null>((resolve,reject)=>{
        wake=()=>resolve(null);
        pending!.then(resolve,reject);
      });
      if (!chunk) continue; // timeout or abort; re-evaluate without starting a second read
      pending=undefined;
      if (chunk.done) { ended=true; break; }
      if (mimeOnly) {
        // Stop at the first event even if the transport coalesced the tail.
        const before=size;
        scan(chunk.value.subarray(0,MIME_PREFIX_BYTES-before),true);
        const consumed=size-before;
        if (consumed<chunk.value.length) {
          overflow=chunk.value.subarray(consumed);
          break;
        }
        continue;
      }
      if (chunk.value.length>limit-size) { overflow=chunk.value; commit('byte_limit'); break; }
      scan(chunk.value,true);
    }
  } catch { commit('unknown_frame'); }
  finally { clearTimeout(timer); options.signal?.removeEventListener('abort',expire); wake=undefined; }
  if (options.signal?.aborted) commit('canceled');
  else if (performance.now()>=deadline) commit('deadline');
  else if (overload && (!ended || frame<size)) commit('unknown_frame');
  else if (!overload) commit(size>=limit?'byte_limit':'missing_terminal');

  // Wait for the tail: an error followed by generated data is not early.
  if (ended) reportFailure();
  let retained: Uint8Array | undefined = size ? buffer.subarray(0,size) : undefined;
  // Continue observing after commitment. Release the large prefix as soon
  // as the consumer takes it, retaining only an unfinished frame.
  if (format==='json') frame=0;
  else if (!mimeOnly && size-frame>64*1024) { skipping=true; frame=line=size; }
  buffer=buffer.slice(frame,size);
  line-=frame; size-=frame; frame=0;
  const body=new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (retained) {controller.enqueue(retained); retained=undefined; return;}
        const next=overflow ? {done:false,value:overflow} as const :
          ended ? {done:true} as const : await (pending ?? reader.read());
        overflow=undefined; pending=undefined;
        if (next.done) {
          if (format==='json' && !options.signal?.aborted) {
            try {
              const value=frameJson(buffer.subarray(0,size)) as Record<string,unknown>;
              count(codexTokens(value.usage));
              if (value.status==='completed' && value.error==null && value.type===undefined &&
                  (value.object===undefined || value.object==='response')) options.onJsonCompleted?.();
            } catch { /* Invalid JSON passes through without success credit. */ }
          }
          reportFailure();
          reader.releaseLock();
          controller.close();
        }
        else { scan(next.value,false); controller.enqueue(next.value); }
      } catch (error) { reportFailure(); reader.releaseLock(); controller.error(error); }
    },
    async cancel(why) {
      try { await reader.cancel(why); } finally { reader.releaseLock(); }
    },
  },{highWaterMark:0});
  return {response:new Response(body,{status:response.status,statusText:response.statusText,headers:response.headers}),overload,reason,
    eventStream:eventStream===true && !options.signal?.aborted};
}
/** Whether a Codex request may be sent again after its first attempt was rejected. */
export interface CodexReplay {
  /** On the same route: no server-side tools and no state kept by the provider. */
  sameRoute: boolean;
  /** Also with another account: only function tools and self-contained input. */
  otherAccount: boolean;
}
export function codexReplay(value: unknown): CodexReplay {
  const no = {sameRoute:false,otherAccount:false};
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return no;
  const request = value as Record<string, any>;
  if (request.stream !== true || request.previous_response_id != null || request.conversation != null || request.store !== false ||
    (request.background != null && request.background !== false)) return no;
  const tools = (allowed: (type: string) => boolean) => request.tools == null || (Array.isArray(request.tools) &&
    request.tools.every((tool: { type?: unknown } | null) => typeof tool?.type === 'string' && allowed(tool.type)));
  if (!tools(() => true)) return no;
  return {sameRoute:true,otherAccount:request.client_metadata?.['x-codex-turn-state'] == null && request.turn_state == null &&
    tools(type => type === 'function') && portableInput(request.input)};
}

/** Only self-contained input can move between accounts. */
function portableInput(input: unknown): boolean {
  if (typeof input === 'string') return true;
  return Array.isArray(input) && input.every(item => item && (item.type === undefined || item.type === 'message') &&
    item.id == null && item.encrypted_content == null &&
    (typeof item.content === 'string' || (Array.isArray(item.content) &&
      item.content.every((part: {type?:string; text?:string}) =>
        (part?.type === 'input_text' || part?.type === 'output_text') && typeof part.text === 'string'))));
}
