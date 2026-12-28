import { describe, expect, it, vi } from 'vitest';
import { codexReplay, inspectCodexSse } from './codex-sse-prefix.js';

const encoder = new TextEncoder();
const headers = { 'content-type': 'text/event-stream; charset=utf-8' };
const event = (type: string, value: object, nl = '\n') =>
  `event: ${type}${nl}data: ${JSON.stringify({ type, ...value })}${nl}${nl}`;
const created = event('response.created', { response: { output: [] } }, '\r\n');
const overload = event('error', { code: 'server_is_overloaded' }, '\r\n');
const failed = event('response.failed', { response: { output: [], error: { type: 'service_unavailable_error' } } });
const delta = event('response.output_text.delta', { delta: 'café' });
const stream = (...chunks: string[]) => new Response(new ReadableStream({
  start(c) { for (const chunk of chunks) c.enqueue(encoder.encode(chunk)); c.close(); },
}), { headers });

describe('Codex Responses prefix', () => {
  it.each([[overload, 'server_is_overloaded'], [failed, 'service_unavailable_error']] as const)(
    'detects allowlisted errors across split frames and preserves exact bytes',
    async (error, code) => {
      const expected = ': heartbeat\r\n\r\n' + created + error;
      const out = await inspectCodexSse(stream(expected.slice(0, 27), expected.slice(27, -2), expected.slice(-2)));
      expect(out.overload).toBe(error===failed?code:null);
      expect(await out.response.text()).toBe(expected);
    },
  );

  it.each([delta, event('response.output_item.added', {}), event('synthetic.unknown', {}),
    event('response.created', { response: { output: [{}] } })])('does not retry after possible output', async first => {
    const out = await inspectCodexSse(stream(first + overload));
    expect(out.overload).toBeNull();
    expect(await out.response.text()).toBe(first + overload);
  });

  it('does not inspect beyond the byte cap or infer an overload from arbitrary text', async () => {
    const long = ':' + 'x'.repeat(20_000) + '\n\n' + overload;
    const arbitrary = event('error', { message: 'server_is_overloaded' });
    for (const text of [long, arbitrary]) {
      const out = await inspectCodexSse(stream(text));
      expect(out.overload).toBeNull();
      expect(await out.response.text()).toBe(text);
    }
  });

  it('hands off the pending read if the prefix deadline expires', async () => {
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const out = await inspectCodexSse(new Response(new ReadableStream<Uint8Array>({
      start(c) { source = c; c.enqueue(encoder.encode(created)); },
    }), { headers }), { maxWaitMs: 5 });
    expect(out.overload).toBeNull();
    source.enqueue(encoder.encode(overload)); source.close();
    expect(await out.response.text()).toBe(created + overload);
  });

  it.each([false, true])('observes text/plain overload eleven seconds later, with initial output: %s', async hadOutput => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    try {
      let source!: ReadableStreamDefaultController<Uint8Array>;
      const first = created + (hadOutput ? delta : '');
      const onOverload = vi.fn();
      const awaiting = inspectCodexSse(new Response(new ReadableStream<Uint8Array>({
        start(c) { source = c; c.enqueue(encoder.encode(first)); },
      }), { headers: { 'content-type': 'text/plain; charset=utf-8' } }), { onOverload });
      await vi.advanceTimersByTimeAsync(300);
      const out = await awaiting;
      expect(out.overload).toBeNull();
      const reader = out.response.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe(first);
      expect(onOverload).not.toHaveBeenCalled();
      const next = reader.read();
      await vi.advanceTimersByTimeAsync(10_700);
      source.enqueue(encoder.encode(overload.slice(0, -1)));
      expect(new TextDecoder().decode((await next).value)).toBe(overload.slice(0, -1));
      expect(onOverload).not.toHaveBeenCalled();
      source.enqueue(encoder.encode(overload.slice(-1) + failed)); source.close();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe(overload.slice(-1) + failed);
      expect((await reader.read()).done).toBe(true);
      expect(onOverload).toHaveBeenCalledExactlyOnceWith('server_is_overloaded');
    } finally { vi.useRealTimers(); }
  });

  it('does not classify plain text without framing and resynchronizes after a large frame', async () => {
    const onOverload = vi.fn();
    const text = '{"type":"error","code":"server_is_overloaded"}';
    const plain = await inspectCodexSse(new Response(text), { onOverload });
    expect(await plain.response.text()).toBe(text);
    expect(onOverload).not.toHaveBeenCalled();
    const huge = 'data: ' + 'x'.repeat(20_000) + '\n\n';
    const out = await inspectCodexSse(stream(huge, failed), { onOverload });
    expect(out.overload).toBeNull();
    expect(await out.response.text()).toBe(huge + failed);
    expect(onOverload).toHaveBeenCalledExactlyOnceWith('service_unavailable_error');
  });

  it('propagates a real read failure rather than recasting it as an overload', async () => {
    const out = await inspectCodexSse(new Response(new ReadableStream<Uint8Array>({
      start(c) { c.error(new Error('synthetic failure')); },
    }), { headers }));
    expect(out.overload).toBeNull();
    await expect(out.response.text()).rejects.toThrow('synthetic failure');
  });

  it('limits request replay to stateless Responses without server-side tools', () => {
    const input = [{ type: 'message', content: [{ type: 'input_text', text: 'Hi' }] }];
    const safe = (body: object) => codexReplay({ stream: true, input, ...body });
    const both = { sameRoute: true, otherAccount: true }, same = { sameRoute: true, otherAccount: false }, no = { sameRoute: false, otherAccount: false };
    expect(safe({ store: false, tools: [{ type: 'function' }] })).toEqual(both);
    expect(safe({ store: false, tools: null, input: 'Hi' })).toEqual(both);
    for (const opts of [{ previous_response_id: 'resp_test' }, { conversation: 'conv_test' },
      { background: true }, { store: true }, { stream: false }, { tools: {} }, { tools: [null] }]) expect(safe({ store: false, ...opts })).toEqual(no);
    // Bound to the account or the provider's own tools: only the same route may repeat it.
    for (const opts of [{ tools: [{ type: 'web_search' }] }, { turn_state: 'state' }, { client_metadata: { 'x-codex-turn-state': 'state' } }, { input: undefined },
      { input: [{ type: 'reasoning', encrypted_content: 'x' }] }, { input: [{ id: 'msg_1', content: 'Hi' }] }]) expect(safe({ store: false, ...opts })).toEqual(same);
    expect(safe({})).toEqual(no);
    for (const value of [null, [], 'text', undefined]) expect(codexReplay(value)).toEqual(no);
  });
});

describe('scoped replay prelude', () => {
  const emptyModeration = { generation: {}, prompt: {}, tool_call: {}, tool_response: {} };
  const meta = (moderation = emptyModeration) => event('response.metadata', {
    response_id: 'resp_fixture', sequence_number: 2,
    metadata: { openai_chatgpt_moderation_metadata: moderation },
  });
  const strict = { maxWaitMs: 12_000 };
  it('accepts the exact empty metadata and waits for response.failed, not a precursor error', async () => {
    const prelude = created + meta() + overload;
    const out = await inspectCodexSse(stream(prelude, failed), strict);
    expect(out.overload).toBe('service_unavailable_error');
    expect(await out.response.text()).toBe(prelude + failed);
    const incomplete = await inspectCodexSse(stream(prelude), strict);
    expect(incomplete.overload).toBeNull();
    expect(await incomplete.response.text()).toBe(prelude);
  });
  it.each([
    meta({ ...emptyModeration, tool_call: { result: true } }),
    event('response.metadata', { metadata: {}, response_id: 'resp_fixture', sequence_number: 2 }),
    event('response.reasoning_summary_text.delta', { delta: 'fixture' }),
    event('response.function_call_arguments.delta', { delta: '{}' }),
    delta,
    event('unknown.fixture', {}),
  ])('does not replay past a non-allowlisted prefix', async prefix => {
    const out = await inspectCodexSse(stream(created + prefix + overload + failed), strict);
    expect(out.overload).toBeNull();
    expect(await out.response.text()).toBe(created + prefix + overload + failed);
  });
  it.each([': trailing\n\n','data: [DONE]\r\n\r\n'])('accepts a split safe tail %s',async tail=>{
    for(let i=0;i<tail.length;i++) {
      const out=await inspectCodexSse(stream(failed+tail.slice(0,i),tail.slice(i)),strict);
      expect(out.overload).toBe('service_unavailable_error');
    }
  });
  it.each(['<html>\n\n','{}\n\n','data: {bad}\n\n',': unsafe\revent: response.output_text.delta\n\n',
    'data: {"type":"response.created","response":{"output":[1],"output":[]}}\n\n'])('commits ambiguous input %#',async prefix=>{
    const out=await inspectCodexSse(stream(prefix,failed),strict);
    expect(out.overload).toBeNull();
    expect(await out.response.text()).toBe(prefix+failed);
  });
  it.each([
    event('response.failed',{response:{error:{code:'server_is_overloaded'}}}),
    event('response.failed',{response:{output:[{}],error:{code:'server_is_overloaded'}}}),
    event('response.failed',{response:{output:[],status:'completed',error:{code:'server_is_overloaded'}}}),
    event('response.created',{response:{output:[]},delta:'unsafe'}) + failed,
    event('error',{code:'server_is_overloaded',output:['unsafe']}) + failed,
    event('response.metadata',{metadata:{unknown:true}}) + failed,
    failed + delta,
  ])('refuses ambiguous or output-bearing overload %#', async text => {
    const out = await inspectCodexSse(stream(text), strict);
    expect(out.overload).toBeNull();
    expect(await out.response.text()).toBe(text);
  });
  it('never retries a failure arriving after twelve seconds of silence', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    try {
      let source!: ReadableStreamDefaultController<Uint8Array>;
      const pending = inspectCodexSse(new Response(new ReadableStream<Uint8Array>({
        start(c) { source = c; c.enqueue(encoder.encode(created + meta())); },
      }), { headers }), strict);
      await vi.advanceTimersByTimeAsync(12_000);
      const out = await pending;
      source.enqueue(encoder.encode(overload + failed)); source.close();
      expect(out.overload).toBeNull();
      expect(await out.response.text()).toBe(created + meta() + overload + failed);
    } finally { vi.useRealTimers(); }
  });
});

it.each(['response.output_text.delta','response.reasoning.delta','response.function_call_arguments.delta','fixture.unknown'])(
  'hands off as soon as the event line identifies %s', async type => {
    vi.useFakeTimers({toFake:['performance','setTimeout','clearTimeout']});
    try {
      let source!: ReadableStreamDefaultController<Uint8Array>;
      const line = 'event: ' + type + '\r\n';
      const pending = inspectCodexSse(new Response(new ReadableStream<Uint8Array>({
        start(c) { source = c; c.enqueue(encoder.encode(line)); },
      }),{headers}),{maxWaitMs:12000});
      const delivered = vi.fn();
      void pending.then(delivered);
      await vi.advanceTimersByTimeAsync(1);
      expect(delivered).toHaveBeenCalledOnce();
      source.enqueue(encoder.encode('\r\n'+failed)); source.close();
      expect(await (await pending).response.text()).toBe(line+'\r\n'+failed);
    } finally { vi.useRealTimers(); }
  },
);

it('bounds large requests and hands off a crossing chunk intact',async()=>{
  const {prefixLimit}=await import('./codex-sse-prefix.js');
  const mib=1024*1024;
  expect([0,2*mib,20*mib].map(n=>prefixLimit(n))).toEqual([4*mib,8*mib,16*mib]);
  const padding=':'+'x'.repeat(4*mib-4)+'\n\n';
  const out=await inspectCodexSse(stream(padding,failed),{maxWaitMs:12000});
  expect(out.reason).toBe('byte_limit');
  expect(await out.response.text()===padding+failed).toBe(true);
});

it.each([[48524,146588],[572812,1719452]])('recognizes the five-frame wire fixture without MIME (%i)',async (size,total)=>{
  const error={code:'server_is_overloaded',type:'service_unavailable_error',param:null,message:'synthetic',headers:{}};
  const response={output:[],status:'in_progress',instructions:'x'.repeat(size),error:null,tools:[]};
  const metadata={openai_chatgpt_moderation_metadata:{generation:{},prompt:{},tool_call:{},tool_response:{}}};
  const wire=[{type:'response.created',response},{type:'response.in_progress',response},
    {type:'response.metadata',response_id:'sample',metadata},{type:'error',error},
    {type:'response.failed',response:{...response,status:'failed',error}}]
    .map(({type,...fields},sequence_number)=>event(type,{...fields,sequence_number})).join('');
  const bytes=encoder.encode(wire);
  expect(bytes.byteLength).toBe(total);
  const onFailure=vi.fn();
  const result=await inspectCodexSse(new Response(bytes),{requestBytes:size,maxWaitMs:12000,onFailure});
  expect(result.overload).toBe('server_is_overloaded');
  expect(onFailure).toHaveBeenCalledExactlyOnceWith(true,'service_unavailable_error');
  expect(await result.response.text()===wire).toBe(true);
});

it('ignores service extensions but rejects nested effects and contradictory failures',async()=>{
  const extra={headers:{'x-fixture':'private-marker'},diagnostics:{region:'sample'}};
  const error={code:'server_is_overloaded',type:'service_unavailable_error',...extra};
  const moderation={generation:{},prompt:{},tool_call:{},tool_response:{}};
  const metadata=event('response.metadata',{response_id:'sample',sequence_number:1,
    metadata:{openai_chatgpt_moderation_metadata:moderation,...extra},...extra});
  const failure=(fields={})=>event('response.failed',{response:{output:[],error,...fields},...extra});
  const prefix=metadata+event('error',{error,...extra});
  const ok=await inspectCodexSse(stream(prefix+failure()));
  expect(ok.overload).toBe(error.code);
  expect(ok.response.headers.has('x-fixture')).toBe(false);
  for(const signal of [{text:'x'},{delta:1},{reasoning:{summary:['x']}},{action:{}},{type:'function_call'},
    {items:[{}]},{tool_calls:[]},{output:[{}]},{moderation:{blocked:true}},{status:'completed'},{error:{code:'other'}}]){
    for(const text of [prefix+failure({extension:signal}),event('error',{error:{...error,extension:signal}})+failure(),
      metadata.replace('"sample"}','"sample","payload":'+JSON.stringify(signal)+'}')+failure()]){
      expect((await inspectCodexSse(stream(text))).overload).toBeNull();
    }
  }
  for(const text of [prefix+failure({error:{...error,type:'invalid_request_error'}}),
    prefix+failure({error:{...error,code:'other'}}),prefix+failure({error:{...error,message:{delta:1}}}),
    prefix+failure({text:'output'}),prefix+failure({reasoning:{content:'x'}}),prefix+failure({tool_usage:{calls:1}})]){
    expect((await inspectCodexSse(stream(text))).overload).toBeNull();
  }
});

it.each([null,{}, {'content-type':'synthetic','retry-after':['1','2'],type:null}])(
  'treats service headers as opaque data %#',async headers=>{
    const error={code:'server_is_overloaded',headers};
    const wire=event('error',{error})+event('response.failed',{response:{
      output:[],error,usage:{output_tokens:0},tool_usage:{calls:0},text:{format:{type:'text'}},reasoning:{effort:'low'}}});
    const result=await inspectCodexSse(stream(wire));
    expect(result.overload).toBe(error.code);
    expect(result.response.headers.has('retry-after')).toBe(false);
    expect(await result.response.text()).toBe(wire);
  });

it.each([
  [event('response.metadata',{metadata:{unknown:true}})+overload+failed,true],
  [event('fixture.service',{})+overload,true],
  [event('response.created',{response:{output:[{type:'message'}]}})+failed,false],
  [event('response.failed',{response:{output:[{type:'function_call'}],error:{code:'server_is_overloaded'}}}),false],
  [event('response.created',{response:{output:[],reasoning:{content:['x']}}})+failed,false],
  [overload+delta+failed,false],
  [event('response.function_call_arguments.delta',{delta:'{}'})+failed,false],
] as const)('reports health independently of a rejected replay %#',async(wire,early)=>{
  const onFailure=vi.fn();
  const result=await inspectCodexSse(stream(wire),{onFailure});
  expect(result.overload).toBeNull();
  expect(await result.response.text()).toBe(wire);
  expect(onFailure).toHaveBeenCalledOnce(); expect(onFailure.mock.calls[0]?.[0]).toBe(early);
});

it('rejects conflicting identities, sequence numbers and malformed service maps',async()=>{
  const start=event('response.created',{sequence_number:1,response:{id:'fixture_one',output:[]}});
  const error={code:'server_is_overloaded'};
  const response={id:'fixture_one',error,output:[]};
  for(const terminal of [{sequence_number:1,response},{response:{...response,id:'fixture_two'}},
    {response:{...response,reasoning:{summary:'generated'}}},
    {response:{...response,tool_choice:{action:'run'}}},
    {response:{...response,error:{...error,headers:{bad:[{delta:'x'}]}}}}]){
    const wire=start+event('response.failed',terminal);
    const result=await inspectCodexSse(stream(wire));
    expect(result.overload).toBeNull();
    expect(await result.response.text()).toBe(wire);
  }
});

it('separates input accounting from generated tokens and tool execution',async()=>{
  const input={input_tokens:11000,output_tokens:0,total_tokens:11000,input_tokens_details:{cached_tokens:1000}};
  const error={code:'server_is_overloaded',headers:{}};
  for(const [usage,tool_usage,early] of [
    [input,{},true],
    [{...input,output_tokens_details:{reasoning_tokens:0}},null,true],
    [{...input,total_tokens:11001},{},false],
    [{...input,output_tokens:1},{},false],
    [{...input,output_tokens_details:{reasoning_tokens:1}},{},false],
    [{...input,input_tokens_details:{cached_tokens:1000,reasoning_tokens:1}},{},false],
    [input,{calls:1},false],
    [{input_tokens:11000,total_tokens:11000},{},false],
  ] as const){
    const wire=event('response.failed',{response:{output:[],error,usage,tool_usage}});
    const onFailure=vi.fn();
    const result=await inspectCodexSse(stream(wire),{onFailure});
    expect(result.overload).toBe(early?error.code:null);
    expect(await result.response.text()).toBe(wire);
    expect(onFailure).toHaveBeenCalledExactlyOnceWith(early,undefined);
  }
});
