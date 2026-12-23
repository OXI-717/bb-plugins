import { expect, it, vi } from 'vitest';
import { inspectCodexSse } from './codex-sse-prefix.js';

const response = {id:'resp_fixture',object:'response',status:'in_progress',output:[],error:null};
const created = {type:'response.created',sequence_number:0,response};
const data = (payload:unknown) => 'data: '+JSON.stringify(payload)+'\n\n';
const start = data(created);
const missing = {maxWaitMs:0, inferEventStream:true};
const wire = (...parts:Uint8Array[]) => new Response(new ReadableStream<Uint8Array>({
  start(c){for(const part of parts)c.enqueue(part);c.close();},
}));

it.each([
  ['created', start, true],
  ['in progress', data({...created,type:'response.in_progress'}), true],
  ['queued', data({...created,type:'response.queued',response:{...response,status:'queued'}}), true],
  ['multiline', ': ping\r\n\r\nevent: response.created\r\n'+start.replace(',"response"',',\ndata: "response"'), true],
  ['data only',data({}),true],
  ['extended',data({...created,extra:{revision:2,tags:['one','two']}}),true],
  ['new schema',data({version:3,headers:{extension:42},id:'x'.repeat(2048)}),true],
  ['many fields',data(Object.fromEntries(Array.from({length:600},(_,n)=>[n,n]))),true],
  ['new event','event: vendor.future\ndata: {"v":2}\n\n',true],
  ['joined JSON','event: next\ndata: {\ndata: "value":1\ndata: }\n\n',true],
  ['event without data','event: next\n\n',false],
  ['invalid multiline','data: {}\ndata: {}\n\n',false],
  ['null',data(null),false],
  ['array',data([{}]),false],
  ['string',data('ok'),false],
  ['number',data(42),false],
  ['binary','data: {}\0\n\n',false],
  ['empty', '', false],
  ...[24,32,40].map(n=>['opaque '+n,'data: '+'a'.repeat(n)+'\n\n',false] as const),
  ['vendor event',data({...created,type:'vendor.response.created'}),true],
  ['camel case',data({...created,type:'responseCreated'}),true],
  ['mixed envelope',data({...created,delta:'x'}),true],
  ['conflicting delta',data({...created,response:{...response,delta:'x'}}),true],
  ['arbitrary data', 'data: anything\n\n', false],
  ['JSON',JSON.stringify(created),false],
  ['HTML','<html>\n\n'+start,false],
  ['malformed first','data: {bad}\n\n'+start,false],
  ['duplicate type',start.replace('{"type"', '{"type":"other","type"'),false],
  ['unknown',data({...created,type:'response.unknown'}),true],
  ['case',data({...created,type:'Response.Created'}),true],
  ['delta without identity',data({type:'response.output_text.delta',delta:'text'}),true],
  ['mismatch','event: response.in_progress\n'+start,true],
  ['duplicate event','event: response.created\nevent: response.created\n'+start,false],
  ['bare CR',': x\rdata: ignored\n'+start,false],
  ['missing boundary',start.slice(0,-1),false],
  ['missing response',data({type:'response.created',sequence_number:0}),true],
  ['missing sequence',data({...created,sequence_number:undefined}),true],
  ['negative sequence',data({...created,sequence_number:-1}),true],
  ['wrong object',data({...created,response:{...response,object:'chat.completion'}}),true],
  ['blank id',data({...created,response:{...response,id:' '}}),true],
  ['wrong output',data({...created,response:{...response,output:{}}}),true],
  ['conflicting output',data({...created,response:{...response,output:[{}]}}),true],
  ['wrong status',data({...created,response:{...response,status:'failed'}}),true],
  ['error',data({...created,response:{...response,error:{code:'bad'}}}),true],
  ['terminal failure',data({type:'response.failed',response:{error:{code:'server_is_overloaded'}}}),true],
  ['done','data: [DONE]\n\n',false],
  ['comment only',': keepalive\n\n',false],
] as const)('checks the first Responses event: %s',async(_name,text,expected)=>{
  const result=await inspectCodexSse(wire(Buffer.from(text)),missing);
  expect(result.eventStream===true).toBe(expected);
  expect(result.overload).toBeNull();
  expect(await result.response.text()).toBe(text);
});

it('checks split UTF-8 bytes, rejects malformed bytes and preserves the exact wire',async()=>{
  for(const marker of [Buffer.from('é'),Buffer.of(0xff)]){
    const bytes=Buffer.concat([Buffer.from(': '),marker,Buffer.from('\r\n\r\n'+start)]);
    const result=await inspectCodexSse(wire(...Array.from(bytes,b=>Uint8Array.of(b))),missing);
    expect(result.eventStream===true).toBe(marker.length===2);
    expect(Buffer.from(await result.response.arrayBuffer())).toEqual(bytes);
  }
});

it('bounds MIME inspection independently of a large transport chunk',async()=>{
  for(const extra of [0,1]){
    const prefix=':'+'x'.repeat(1024*1024-3-start.length+extra)+'\n\n'+start;
    const bytes=Buffer.from(prefix+'y'.repeat(65536));
    const result=await inspectCodexSse(wire(bytes),missing);
    expect(result.eventStream===true).toBe(extra===0);
    expect(Buffer.from(await result.response.arrayBuffer()).equals(bytes)).toBe(true);
  }
});

it('hands off the pending read without inferring a late event',async()=>{
  vi.useFakeTimers({toFake:['performance','setTimeout','clearTimeout']});
  try {
    let source!:ReadableStreamDefaultController<Uint8Array>;
    const promise=inspectCodexSse(new Response(new ReadableStream<Uint8Array>({
      start(c){source=c;c.enqueue(Buffer.from(start.slice(0,-1)));},
    })),missing);
    await vi.advanceTimersByTimeAsync(4001);
    const result=await promise;
    expect(result.eventStream).not.toBe(true);
    source.enqueue(Buffer.from('\n'));source.close();
    expect(await result.response.text()).toBe(start);
  } finally {vi.useRealTimers();}
});

it('does not open a replay window for MIME inference',async()=>{
  const text=start+data({type:'response.failed',response:{...response,status:'failed',error:{code:'server_is_overloaded'}}});
  for(const maxWaitMs of [0,300]){
    const result=await inspectCodexSse(wire(Buffer.from(text)),{...missing,maxWaitMs});
    expect(result.eventStream).toBe(true);
    expect(result.overload).toBe(maxWaitMs?'server_is_overloaded':null);
    expect(await result.response.text()).toBe(text);
  }
});

it('hands off an abort and cancels the pending upstream read once',async()=>{
  const abort=new AbortController(),cancel=vi.fn();
  const promise=inspectCodexSse(new Response(new ReadableStream({cancel})),{...missing,signal:abort.signal});
  abort.abort();
  const result=await promise;
  expect(result.eventStream).not.toBe(true);
  await result.response.body!.cancel();
  expect(cancel).toHaveBeenCalledOnce();
});

it('retains the partial prefix and propagates transport errors',async()=>{
  let source!:ReadableStreamDefaultController<Uint8Array>;
  const failure=Error('fixture disconnect');
  const promise=inspectCodexSse(new Response(new ReadableStream<Uint8Array>({
    start(c){source=c;c.enqueue(Buffer.from('data: '));},
  })),missing);
  await new Promise(resolve=>setImmediate(resolve));
  source.error(failure);
  const result=await promise;
  expect(result.eventStream).not.toBe(true);
  const reader=result.response.body!.getReader();
  expect((await reader.read()).value).toEqual(new Uint8Array(Buffer.from('data: ')));
  await expect(reader.read()).rejects.toThrow(failure);
});

it('keeps the existing replay deadline independent of the MIME deadline',async()=>{
  vi.useFakeTimers({toFake:['performance','setTimeout','clearTimeout']});
  try {
    let source!:ReadableStreamDefaultController<Uint8Array>;
    const promise=inspectCodexSse(new Response(new ReadableStream<Uint8Array>({
      start(c){source=c;},
    })),{...missing,maxWaitMs:12000});
    await vi.advanceTimersByTimeAsync(4001);
    source.enqueue(Buffer.from(start));source.close();
    const result=await promise;
    expect(result.eventStream).not.toBe(true);
    expect(await result.response.text()).toBe(start);
  } finally {vi.useRealTimers();}
});

it('hands off the first complete frame without parsing the coalesced tail',async()=>{
  const tail=data({type:'response.output_text.delta',delta:'more'});
  const onEvent=vi.fn();
  const result=await inspectCodexSse(wire(Buffer.from(start+tail)),{...missing,onEvent});
  expect(result.eventStream).toBe(true);
  expect(onEvent).not.toHaveBeenCalled();
  expect(await result.response.text()).toBe(start+tail);
  expect(onEvent).toHaveBeenCalledExactlyOnceWith('output');
});

it('finishes a delayed opener past a short replay deadline without accepting a retry',async()=>{
  vi.useFakeTimers({toFake:['performance','setTimeout','clearTimeout']});
  try {
    let source!:ReadableStreamDefaultController<Uint8Array>;
    const promise=inspectCodexSse(new Response(new ReadableStream<Uint8Array>({
      start(c){source=c;c.enqueue(Buffer.from(start.slice(0,20)));},
    })),{...missing,maxWaitMs:100});
    await vi.advanceTimersByTimeAsync(580);
    const failed=data({type:'response.failed',response:{...response,status:'failed',error:{code:'server_is_overloaded'}}});
    source.enqueue(Buffer.from(start.slice(20)+failed));source.close();
    const result=await promise;
    expect(result.eventStream).toBe(true);
    expect(result.overload).toBeNull();
    expect(result.reason).toBe('deadline');
    expect(await result.response.text()).toBe(start+failed);
  } finally {vi.useRealTimers();}
});

it('does not stall on an open HTML response without a type',async()=>{
  vi.useFakeTimers({toFake:['performance','setTimeout','clearTimeout']});
  try {
    const promise=inspectCodexSse(new Response(new ReadableStream<Uint8Array>({
      start(c){c.enqueue(Buffer.from('<html>'));},
    })),missing);
    const delivered=vi.fn();
    void promise.then(delivered);
    await vi.advanceTimersByTimeAsync(1);
    expect(delivered).toHaveBeenCalledOnce();
    const result=await promise;
    expect(result.eventStream).toBe(false);
    await result.response.body!.cancel();
  } finally {vi.useRealTimers();}
});

it.each([
  ['new event','event: future.v2\n',data({version:2})],
  ['mismatch','event: response.in_progress\n',start],
  ['output','event: response.output_text.delta\n',data({type:'response.output_text.delta',delta:'text'})],
  ['different schema','',data({headers:{extension:42}})],
  ['nested effect','',data({...created,extra:{action:'run'}})],
  ['missing fields','',data({type:'response.created'})],
  ['multiline','event: changed\r\n','data: {\r\ndata: "type":"other"\r\ndata: }\r\n\r\n'],
])('recognizes split transport without granting replay: %s',async(_name,event,payload)=>{
  const failed=data({type:'response.failed',response:{...response,status:'failed',error:{code:'server_is_overloaded'}}});
  const text=event+payload+failed;
  const bytes=Buffer.from(text);
  const out=await inspectCodexSse(wire(...Array.from(bytes,b=>Uint8Array.of(b))),{...missing,maxWaitMs:12000});
  expect(out.eventStream).toBe(true);
  expect(out.overload).toBeNull();
  expect(await out.response.text()).toBe(text);
});
