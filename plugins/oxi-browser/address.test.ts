import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { hostname, networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeBrowser } from './fake-browser.ts';
import { allowedTools } from './policy.ts';
import { BrowserTransport } from './transport.ts';

type Answer={content:{type:string;text:string}[];isError?:boolean;structuredContent?:any};
const text=(answer:Answer)=>answer.content.map(item=>item.text ?? '').join('\n');
const closedPorts=[38886,4001];

/** One transport per kind of server; `sent` counts what reached the server. */
async function servers(t:TestContext) {
  const browser=new FakeBrowser(), forwarded:{name:string;arguments:any}[]=[];
  let requests=0;
  const separate=createServer(async(req,res)=>{
    requests++;
    let body=''; for await(const chunk of req)body+=chunk;
    const {id,method,params}=JSON.parse(body);
    if(method==='initialize')res.setHeader('mcp-session-id','s1');
    if(id===undefined){res.writeHead(202).end();return;}
    if(method==='tools/call' && !['browser_target'].includes(params.name))forwarded.push(params);
    res.end(JSON.stringify({id,result:method==='initialize' ? {protocolVersion:'2025-03-26',serverInfo:{name:'browseros-neo'}}
      : method==='tools/list' ? {tools:[...allowedTools,'browser_target'].map(name=>({name}))}
      : params.name==='browser_target' ? {structuredContent:{action:'set',binding:{browserProfileId:'id',name:'Example'}}}
      : {content:[{type:'text',text:'ok'}],structuredContent:{pages:[{page:1000,ownership:'mine',browserProfileId:'id'}]}}}));
  });
  await new Promise<void>(resolve=>separate.listen(0,'127.0.0.1',resolve));
  const endpoints={run:await browser.start(),tools:`http://127.0.0.1:${(separate.address() as {port:number}).port}/mcp`};
  const dir=await mkdtemp(join(tmpdir(),'bb-browser-address-'));
  t.after(async()=>{await browser.stop();separate.closeAllConnections();await new Promise<void>(resolve=>separate.close(()=>resolve()));await rm(dir,{recursive:true});});
  return (['run','tools'] as const).map(mode=>{
    const transport=new BrowserTransport(endpoints[mode]);
    return {mode,port:new URL(endpoints[mode]).port,forwarded,
      sent:()=>mode==='run' ? browser.methods.length : requests,
      call:(tool:string,args:Record<string,unknown>)=>transport.call({threadId:mode,projectId:'example',profile:'Example',tool,args,closedPorts},join(dir,mode),AbortSignal.timeout(8000)) as Promise<Answer>};
  });
}
const entries=(url:string)=>[
  ['navigate',{page:1000,url}],['navigate',{page:1000,action:'url',url}],['tabs',{action:'new',url}],
  ['pursue',{page:1000,goal:'x',destinations:[{label:'ok',url:'https://example.com/'},{label:'a',url}]}],
] as [string,Record<string,unknown>][];
async function refused(t:TestContext,urls:(port:string)=>string[],reason:RegExp) {
  for(const server of await servers(t)) {
    for(const url of urls(server.port))for(const [tool,args] of entries(url)) {
      const answer=await server.call(tool,args);
      assert.equal(answer.isError,true,`${server.mode} ${tool} ${url}`);
      assert.match(text(answer),reason,`${server.mode} ${tool} ${url}`);
    }
    assert.equal(server.sent(),0,'refused before any request');
  }
}

test('link-local and metadata addresses are closed in every notation, on every port', t=>refused(t,()=>[
  'http://169.254.169.254/','https://169.254.0.1:8443/x','http://169.254.169.254./','http://2852039166/','http://0xa9fea9fe/','http://0251.0376.0251.0376/',
  'http://169.254.43518/','http://0xa9.0xfe.169.254:3000/','http://%31%36%39.254.169.254/','http://１６９.254.169.254/','http://user:x@169.254.169.254/',
  'http://[::ffff:169.254.169.254]/','http://[::ffff:a9fe:a9fe]/','http://[::a9fe:1]/','http://[64:ff9b::a9fe:a9fe]/','http://[2002:a9fe:a9fe::1]/',
  'http://[fe80::1]/','http://[febf::1]:3000/','http://[fd00:ec2::254]/','http://[fd20:ce:0::254]/',
  'http://100.100.100.200/','http://1684301000/','http://[::ffff:100.100.100.200]/','http://168.63.129.16:8080/','http://168.63.129.16./',
  'http://metadata.google.internal/','http://METADATA.google.internal./','http://metadata/','http://metadata.goog/','http://instance-data/',
],/refuses link-local and cloud metadata addresses/));

test('ports of BB and BrowserOS are closed at every address of the browser host', t=>{
  const own=Object.values(networkInterfaces()).flatMap(list=>list ?? []).filter(item=>item.family==='IPv4').map(item=>`http://${item.address}:4001/`);
  assert(own.length>0);
  return refused(t,port=>[
    'http://127.0.0.1:38886/','http://localhost:4001/','http://localhost.:4001/','http://app.localhost:4001/','https://127.9.9.9:4001/','http://127.1:38886/','http://2130706433:38886/',
    'http://0x7f000001:38886/','http://0.0.0.0:38886/','http://0:38886/','http://[::1]:38886/','http://[::]:38886/','http://[::ffff:127.0.0.1]:38886/',`http://${hostname()}:4001/`,...own,
    `http://127.0.0.1:${port}/mcp`,`http://localhost:${port}/mcp`,
  ],/refuses this port of the browser host/);
});

test('other schemes are closed for both kinds of servers', t=>refused(t,()=>['file:///etc/hosts','chrome://settings','javascript:1','data:1','tel:1'],/only http\(s\) is allowed$/));

test('an address without a scheme gets a hint', t=>refused(t,()=>['localhost:3000','LOCALHOST:3000/a','app.example.com:8080/a?b'],/only http\(s\) is allowed\. Write http:\/\/ in front/));

test('own sites, private networks and the web stay open', async t=>{
  const open=['http://localhost:3000/','http://127.0.0.1:5173/a?b=1','http://[::1]:8080/','http://app.localhost:3000/','http://localhost/','https://localhost/',`http://${hostname().toLowerCase()}:3000/`,
    'http://192.0.2.7:38886/','http://100.100.100.201/','http://168.63.129.17/','http://10.0.0.5/','http://169.253.1.1/','http://[fd00::1]/','http://[fec0::1]/','https://example.com:4001/','https://metadata.example.com/','https://169.254.169.254.example.com/'];
  for(const server of await servers(t)) {
    const made=await server.call('tabs',{action:'new',url:'about:blank'});
    assert.notEqual(made.isError,true);
    for(const url of open) {
      const answer=await server.call('navigate',{page:1000,url});
      assert.doesNotMatch(text(answer),/refuses/,`${server.mode} ${url}`);
      if(server.mode==='tools')assert.deepEqual(server.forwarded.at(-1),{name:'navigate',arguments:{page:1000,url}});
    }
    for(const [tool,args] of [['navigate',{page:1000,action:'reload'}],['tabs',{action:'new'}],['tabs',{action:'list',url:null}],['pursue',{page:1000,goal:'x'}]] as const)
      assert.doesNotMatch(text(await server.call(tool,args)),/refuses|must be text/);
  }
});

test('the address is sent as it was checked, and only text is an address', async t=>{
  const tools=(await servers(t))[1]!;
  await tools.call('navigate',{page:1000,url:' HTTP://Example.COM/a b '});
  assert.equal(tools.forwarded.at(-1)!.arguments.url,'http://example.com/a%20b');
  const before=tools.sent();
  for(const url of [['http://169.254.169.254/'],{href:'http://169.254.169.254/'},7])
    assert.match(text(await tools.call('navigate',{page:1000,url})),/url must be text/);
  assert.match(text(await tools.call('windows',{action:'create',url:'http://169.254.169.254/'})),/refuses link-local/);
  assert.equal(tools.sent(),before);
});
