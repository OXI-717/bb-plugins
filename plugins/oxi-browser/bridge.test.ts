import {browserTools} from './tool-contract.ts';
import manifest from './package.json' with { type: 'json' };
import lock from './package-lock.json' with { type: 'json' };
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { allowedTools, browserBinding, cleanArguments, cleanToolReply, parseReply, projectBinding } from './policy.ts';
import { BrowserTransport } from './transport.ts';
import { createServer } from 'node:http';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** The earlier server names every tool; `browser_target` tells it apart. */
const earlierTools={tools:[...allowedTools,'browser_target','run'].map(name=>({name}))};

test('bindings are explicit and fail closed', () => {
  assert.equal(projectBinding('{"p":"Example"}', 'p'), 'Example');
  assert.equal(projectBinding('{"p":"Example"}', 'other'), null);
  assert.throws(() => projectBinding('{"p":42}', 'p'));
  assert.throws(() => projectBinding('broken', 'p'));
});
test('thread profiles are limited to the named thread and its current project', () => {
  const threads='{"channel-thread":{"projectId":"personal-project","profile":"Channel"}}';
  assert.equal(browserBinding('{}',threads,'personal-project','channel-thread'),'Channel');
  assert.equal(browserBinding('{}',threads,'personal-project','other-thread'),null);
  assert.equal(browserBinding('{"moved-project":"Unrelated"}',threads,'moved-project','channel-thread'),null);
  assert.equal(browserBinding('{"work-project":"Work"}',threads,'work-project','work-thread'),'Work');
  assert.equal(browserBinding('{"personal-project":"Old"}',threads,'personal-project','channel-thread'),'Channel');
  for(const invalid of ['[]','null','{"t":"Channel"}','{"t":{"projectId":"p","profile":""}}']) {
    assert.throws(()=>browserBinding('{}',invalid,'p','t'));
  }
});
test('persistent per-thread sessions, pinning before actions, and no ambiguous retry', async (t) => {
  const calls:Array<{method:string;params?:{name?:string;arguments?:Record<string,unknown>};session?:string}>=[];
  let sessions=0; let expire=false; let pinError: string | null = null;
  const currentProfileId='example-profile-current';
  const pinResult=(browserProfileId=currentProfileId)=>({
    isError:false,
    content:[{type:'text',text:'set: selected profile '+browserProfileId}],
    structuredContent:{action:'set',binding:{browserProfileId,name:'Example',directory:'Profile 1',revision:1}},
  });
  const pinReplies:unknown[]=[];
  const tab=(page:number,ownership:string,browserProfileId?:string)=>({
    page,ownership,browserProfileId,url:'https://example.com',title:'Example',groupId:'example-group',
    ownerAgentId:ownership==='user'?null:'example-owner',ownerLabel:null,
  });
  const server=createServer(async(req,res)=>{
    let body=''; for await(const chunk of req)body+=chunk;
    const msg=JSON.parse(body); calls.push({...msg,session:req.headers['mcp-session-id']});
    if(msg.method==='notifications/initialized'){res.writeHead(202).end();return;}
    if(msg.method==='tools/list'){res.end(JSON.stringify({id:msg.id,result:earlierTools}));return;}
    if(expire && msg.params?.name==='act'){res.writeHead(404).end();return;}
    if(pinError && msg.params?.name==='browser_target') {
      res.end(JSON.stringify({id:msg.id,result:{isError:true,content:[{type:'text',text:pinError}],structuredContent:{private:'synthetic-private'}}}));
      return;
    }
    if(msg.params?.name==='browser_target') {
      const result=pinReplies.length?pinReplies.shift():pinResult();
      res.end(JSON.stringify({id:msg.id,result}));
      return;
    }
    if(msg.params?.name==='tabs') {
      res.end(JSON.stringify({id:msg.id,result:{isError:false,content:[{type:'text',text:'Your tabs:\n[1] https://example.com'}],
        structuredContent:{pages:[
          tab(1,'mine',currentProfileId),tab(2,'other-agent',currentProfileId),tab(3,'user',currentProfileId),
          {page:4,browserProfileId:currentProfileId},tab(6,'mine','example-profile-other'),tab(7,'mine'),
        ]}}}));
      return;
    }
    if(msg.method==='initialize')assert.equal(msg.params.clientInfo.version,manifest.version);
    if(msg.method==='initialize')res.setHeader('mcp-session-id','s'+(++sessions));
    res.setHeader('content-type','application/json');res.end(JSON.stringify({id:msg.id,result:msg.method==='initialize'?{protocolVersion:'2025-03-26',serverInfo:{name:'browseros-neo'}}:{content:[{type:'text',text:'ok'}]}}));
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const dir=await mkdtemp(join(tmpdir(),'bb-browser-test-'));
  const endpoint=`http://127.0.0.1:${(server.address() as {port:number}).port}/mcp`;
  const input={threadId:'example-thread',projectId:'example-project',profile:'Example',tool:'tabs',args:{action:'list',session:'foreign'}};
  try {
    await new BrowserTransport(endpoint).call(input,dir,AbortSignal.timeout(5000));
    await new BrowserTransport(endpoint).call(input,dir,AbortSignal.timeout(5000));
    assert.equal(sessions,1);
    const tabCalls=calls.filter(c=>c.params?.name==='tabs');
    assert.equal(tabCalls.length,2);assert.equal(tabCalls[0]!.session,'s1');
    assert.equal(tabCalls[0]!.params!.arguments!.session,undefined);
    for(let i=0;i<calls.length;i++)if(calls[i]!.params?.name==='tabs')assert.equal(calls[i-1]!.params?.name,'browser_target');
    await assert.rejects(new BrowserTransport(endpoint).call({...input,profile:'Other'},dir,AbortSignal.timeout(5000)),/Binding changed/);
    for (const [threadId, raw, reason] of [
      ['fresh-thread', 'plan_feature_unavailable: synthetic-private', 'plan_feature_unavailable'],
      ['example-thread', 'browser_target failed: plan_feature_unavailable: synthetic-private', 'plan_feature_unavailable'],
      ['example-thread', 'upstream text references plan_feature_unavailable: synthetic-private', 'profile_selection_failed'],
    ]) {
      pinError=raw!;
      const since=calls.length;
      await assert.rejects(new BrowserTransport(endpoint).call({...input,threadId:threadId!},dir,AbortSignal.timeout(5000)),
        {message:'Project profile could not be selected ('+reason+'): BrowserOS: '+raw});
      assert.equal(calls.slice(since).filter(c=>c.method==='tools/call').length,1);
      assert.equal(calls.filter(c=>c.method==='tools/call').at(-1)?.params?.name,'browser_target');
    }
    pinError=null;
    expire=true;
    await assert.rejects(new BrowserTransport(endpoint).call({...input,tool:'act',args:{page:1,kind:'click'}},dir,AbortSignal.timeout(5000)),/No action retried/);
    assert.equal(calls.filter(c=>c.params?.name==='act').length,1);
    expire=false;
    await new BrowserTransport(endpoint).call({...input,threadId:'another-thread'},dir,AbortSignal.timeout(5000));
    assert.equal(sessions,3);
    assert.equal(calls.filter(c=>c.params?.name==='tabs').at(-1)!.session,'s3');
    const pursue={...input,tool:'pursue',args:{page:1,goal:'Open results'}};
    const from=calls.length;
    const transport=new BrowserTransport(endpoint);
    await transport.call(pursue,dir,AbortSignal.timeout(5000));
    assert.deepEqual(calls.slice(from).map(c=>[c.params?.name,c.session,c.params?.arguments]),[
      [undefined,undefined,undefined],
      [undefined,'s4',undefined],
      [undefined,'s4',undefined],
      ['browser_target','s4',{action:'set',name:'Example'}],
      ['browser_target','s4',{action:'set',name:'Example'}],
      ['tabs','s4',{action:'list'}],
      ['pursue','s4',pursue.args],
    ]);
    for (const page of [2,3,4,5]) {
      await assert.rejects(transport.call({...pursue,args:{...pursue.args,page}},dir,AbortSignal.timeout(5000)),/owned tab/);
    }
    assert.equal(calls.filter(c=>c.params?.name==='pursue').length,1);
    const before=calls.length;
    await assert.rejects(new BrowserTransport(endpoint).call(input,dir,AbortSignal.abort()));
    assert.equal(calls.length,before);
    await t.test('an unconfirmed initial pin blocks tools and leaves no session file',async(ctx)=>{
      ctx.after(()=>{pinReplies.length=0;});
      const invalidReplies=[
        {content:[{type:'text',text:'ok'}]},
        {structuredContent:{...pinResult().structuredContent,action:'get'}},
        {structuredContent:{action:'set',binding:{intent:pinResult().structuredContent.binding}}},
        {structuredContent:{action:'set',binding:{...pinResult().structuredContent.binding,browserProfileId:42}}},
        {structuredContent:{action:'set',binding:{...pinResult().structuredContent.binding,browserProfileId:' '}}},
        {structuredContent:{action:'set',binding:{...pinResult().structuredContent.binding,name:'example'}}},
        {...pinResult(),isError:true},
      ];
      const sessionDir=join(dir,'sessions');
      const beforeFiles=(await readdir(sessionDir)).sort();
      for(const reply of invalidReplies as {isError?:boolean}[]) {
        pinReplies.push(reply);
        const since=calls.length;
        await assert.rejects(transport.call({...pursue,threadId:'unconfirmed'},dir,AbortSignal.timeout(5000)),
          {message:'Project profile could not be selected (profile_selection_failed)'+(reply.isError ? ': BrowserOS: set: selected profile '+currentProfileId : '')});
        assert.deepEqual(calls.slice(since).filter(c=>c.method==='tools/call').map(c=>c.params?.name),['browser_target']);
        assert.deepEqual((await readdir(sessionDir)).sort(),beforeFiles);
      }
    });

    await t.test('an unconfirmed re-pin blocks tabs and pursue',async(ctx)=>{
      ctx.after(()=>{pinReplies.length=0;});
      pinReplies.push({content:[{type:'text',text:'ok'}]});
      const since=calls.length;
      await assert.rejects(transport.call(pursue,dir,AbortSignal.timeout(5000)),
        {message:'Project profile could not be selected (profile_selection_failed)'});
      assert.deepEqual(calls.slice(since).map(c=>c.params?.name ?? c.method),['browser_target','tools/list']);
    });

    await t.test('pursue uses only an owned tab matching the latest confirmed profile',async(ctx)=>{
      ctx.after(()=>{pinReplies.length=0;});
      pinReplies.push(pinResult('example-profile-old'),pinResult());
      await transport.call({...pursue,threadId:'latest-pin'},dir,AbortSignal.timeout(5000));
      for(const page of [6,7]) {
        const since=calls.length;
        await assert.rejects(transport.call({...pursue,args:{...pursue.args,page}},dir,AbortSignal.timeout(5000)),/owned tab/);
        assert.deepEqual(calls.slice(since).map(c=>c.params?.name),['browser_target','tabs']);
      }
    });
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(dir,{recursive:true});}
});
/** Answers like BrowserOS: it knows a session until it drops it, then sends HTTP 404. */
async function browserOs(t:TestContext) {
  const known=new Set<string>(); const sent:string[]=[]; let count=0;
  const upstream={known,sent,dropBefore:'',pinned:'Example',found:true};
  const server=createServer(async(req,res)=>{
    let body=''; for await(const chunk of req)body+=chunk;
    const {id,method,params}=JSON.parse(body); const name=params?.name ?? method;
    let session=req.headers['mcp-session-id'] as string|undefined;
    sent.push([session ?? '-',name,name==='browser_target' && params.arguments.name].filter(Boolean).join(' '));
    if(name===upstream.dropBefore)known.clear();
    if(method==='initialize' && upstream.found){known.add(session='s'+(++count));res.setHeader('mcp-session-id',session);}
    if(!session || !known.has(session)){res.writeHead(404).end();return;}
    if(id===undefined){res.writeHead(202).end();return;}
    const result=method==='initialize'?{protocolVersion:'2025-03-26',serverInfo:{name:'browseros-neo'}}
      :name==='tools/list'?earlierTools
      :name==='browser_target'?{structuredContent:{action:'set',binding:{browserProfileId:'example-profile',name:upstream.pinned}}}
      :{content:[{type:'text',text:'reply in '+session}],structuredContent:{pages:[]}};
    res.end(JSON.stringify({id,result}));
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const dir=await mkdtemp(join(tmpdir(),'bb-browser-test-'));
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(dir,{recursive:true});});
  const transport=new BrowserTransport(`http://127.0.0.1:${(server.address() as {port:number}).port}/mcp`);
  return {upstream,
    call:(tool:string,args:Record<string,unknown>)=>transport.call(
      {threadId:'example-thread',projectId:'example-project',profile:'Example',tool,args},dir,AbortSignal.timeout(5000)) as Promise<any>,
    sessionFiles:()=>readdir(join(dir,'sessions'))};
}
const expired={message:'Browser session expired. No action retried. List tabs next and reclaim only your groupId.'};
const opened=(session:string)=>['- initialize',session+' notifications/initialized',
  session+' tools/list',session+' browser_target Example',session+' browser_target Example'];

test('listing tabs continues in a new session with the same profile', async (t) => {
  const {upstream,call,sessionFiles}=await browserOs(t);
  assert.deepEqual((await call('tabs',{action:'list'})).content,[{type:'text',text:'reply in s1'}]);
  let session=1;
  for(const args of [{action:'list'},{},{action:null},{action:'list',groupId:null,toolSummary:'Listing tabs'}]) {
    upstream.known.clear(); upstream.sent.length=0;
    const old='s'+session; const renewed='s'+(++session);
    const reply=await call('tabs',args);
    assert.deepEqual(upstream.sent,[old+' browser_target Example',...opened(renewed),renewed+' tabs']);
    assert.match(reply.content[0].text,/^Browser session expired and was renewed\. .*reclaim only your groupId/);
    assert.deepEqual({...reply,content:reply.content.slice(1)},{content:[{type:'text',text:'reply in '+renewed}],structuredContent:{pages:[]}});
    // The new session stays, and its later replies are passed on as they are.
    assert.deepEqual((await call('tabs',args)).content,[{type:'text',text:'reply in '+renewed}]);
    assert.equal((await sessionFiles()).length,1);
  }
});

test('listing tabs is repeated only once', async (t) => {
  const {upstream,call,sessionFiles}=await browserOs(t);
  await call('history',{});
  upstream.sent.length=0; upstream.dropBefore='tabs';
  await assert.rejects(call('tabs',{}),expired);
  assert.deepEqual(upstream.sent,['s1 browser_target Example','s1 tabs',...opened('s2'),'s2 tabs']);
  assert.deepEqual(await sessionFiles(),[]);
});

test('no other call continues after its session expired', async (t) => {
  const {upstream,call,sessionFiles}=await browserOs(t);
  const calls:Array<[string,Record<string,unknown>]>=[
    ['tabs',{action:'new',url:'https://example.com'}],['tabs',{action:'new',groupId:'example-group'}],
    ['tabs',{action:'list',groupId:'example-group'}],['tabs',{action:'active'}],['tabs',{action:'close',page:1}],
    ['tab_groups',{action:'list'}],['windows',{action:'list'}],['read',{page:1}],['act',{page:1,kind:'click'}],
    ['pursue',{page:1,goal:'Open results'}],
  ];
  for(const [tool,args] of calls) {
    await call('tabs',{});
    upstream.known.clear(); upstream.sent.length=0;
    await assert.rejects(call(tool,args),expired);
    assert.equal(upstream.sent.length,1,JSON.stringify([tool,args]));
    assert.match(upstream.sent[0]!,/^s\d+ browser_target Example$/);
    assert.deepEqual(await sessionFiles(),[]);
  }
});

test('a new session that does not confirm the profile lists nothing', async (t) => {
  const {upstream,call,sessionFiles}=await browserOs(t);
  await call('history',{});
  upstream.known.clear(); upstream.pinned='Default';
  // The agent also learns here that its earlier tabs are gone: no later reply will say so.
  await assert.rejects(call('tabs',{}),
    {message:'Browser session expired, and listing tabs in a new one failed: Project profile could not be selected (profile_selection_failed)'});
  assert.ok(!upstream.sent.some(call=>call.endsWith(' tabs')));
  assert.deepEqual(await sessionFiles(),[]);
});

test('HTTP 404 before any session exists is not an expired session', async (t) => {
  const {upstream,call}=await browserOs(t);
  upstream.found=false;
  await assert.rejects(call('tabs',{}),{message:'BrowserOS HTTP 404'});
  assert.deepEqual(upstream.sent,['- initialize']);
});

test('agents cannot select sessions or profiles or access stored secrets', async () => {
  const transport = new BrowserTransport('http://127.0.0.1:1/mcp');
  assert.deepEqual(cleanArguments('tabs', { action: 'list', session: 'foreign' }), {action:'list'});
  for (const name of ['credentials','payment_cards','browser_target','browser_profiles','name_session','save_skill','run','run_skill','solve_captcha','read_output']) {
    assert.equal(allowedTools.has(name), false);
    assert.ok(!browserTools.some(tool=>tool.name===name));
    assert.throws(() => cleanArguments(name, {}),/not exposed/);
    await assert.rejects(transport.call({threadId:'synthetic',projectId:'example',profile:'Example',tool:name,args:{}},
      '/unused',AbortSignal.timeout(1000)),/not exposed/);
  }
});
test('SSE and JSON responses are correlated; upstream errors never become success', () => {
  assert.deepEqual(parseReply('data: \n\ndata: {"jsonrpc":"2.0","id":3,"result":{"ok":true}}\n\n', 3), {ok:true});
  assert.deepEqual(parseReply('{"id":3,"result":{"ok":true}}', 3), {ok:true});
  assert.throws(() => parseReply('{"id":2,"result":{}}', 3));
  assert.throws(() => parseReply('{"id":3,"error":{"code":-1}}', 3));
});
test('only the standalone unavailable session-renaming tip is removed', () => {
  const tip={type:'text',text:'Tip: this session is "bb-oxi-browser/swift-alpaca" — rename it with name_session name="<2-3 word task label>"'};
  const retained=[{type:'text',text:'Your tabs: [1] example.com'},
    {type:'image',mimeType:'image/png',data:'synthetic'},
    {type:'text',text:'Tip: When you finish this task, close your task’s tab group.'},
    {type:'text',text:'Page says: name_session is unavailable'},
    {type:'text',text:tip.text+'\nActual page content follows'}];
  const original={content:[...retained,tip],isError:true,structuredContent:{keep:true},_meta:{keep:'original'}};
  assert.deepEqual(cleanToolReply(original),{...original,content:retained});
  assert.equal(original.content.length,6);
  for(const value of [null,42,{isError:true},{content:'invalid'}])assert.deepEqual(cleanToolReply(value),value);
});

test('release metadata preserves the plugin identity and lock version', () => {
  assert.equal(manifest.name, 'bb-plugin-oxi-browser');
  assert.equal(manifest.bb.name, 'OXI Browser');
  assert.equal(manifest.bb.description, 'Use BrowserOS tools in explicitly assigned project and thread profiles through BB.');
  assert.match(manifest.version, /^0\.1\.[1-9]\d*$/);
  assert.equal(lock.version, manifest.version);
  assert.equal(lock.packages[''].version, manifest.version);
  assert.equal(lock.packages[''].name, manifest.name);
  assert.equal(manifest.scripts.build, 'bb plugin build .');
});

test('run and indirect runtime capabilities are denied before any upstream traffic', async () => {
  const transport = new BrowserTransport('http://127.0.0.1:1/mcp');
  for (const code of ['return await browser.credentials({action:"list"})', 'return await browser.paymentCards({action:"list"})', 'return await browser.cdp("Passwords.list")', 'return 1']) {
    assert.throws(() => cleanArguments('run', {code}), /not exposed/);
    await assert.rejects(transport.call({threadId:'synthetic',projectId:'example',profile:'Example',tool:'run',args:{code}}, '/unused', AbortSignal.timeout(1000)), /not exposed/);
  }
  assert.deepEqual(new Set(browserTools.map(t=>t.name)), allowedTools);
  for (const name of ['tabs','snapshot','act','navigate','read','evaluate_in_page']) {
    assert.doesNotThrow(()=>cleanArguments(name,{page:1}));
  }
  assert.ok(browserTools.filter(t=>t.name!=='pursue').every(t=>t.inputSchema.additionalProperties));
});

test('registration and CLI preserve tool allowlist, binding settings, and deadlines', async ({mock}) => {
  const {default: plugin} = await import('./server.ts');
  const settings = {browserHost:'synthetic-host',projectProfiles:'{"example":"Example"}',threadProfiles:'{}',closedLocalPorts:'38886, 4001'};
  const before = JSON.stringify(settings);
  const registered: string[] = [];
  let cli: any;
  const hostCalls: any[] = [];
  let configure: any;
  let pursue: any;
  const bb = {
    settings:{define:()=>({get:async()=>settings,onChange:()=>{}})},
    hosts:{experimental_client:()=>({call:async(...args: unknown[])=>{hostCalls.push(args);return {};}})},
    sdk:{threads:{get:async()=>({projectId:'example'})}},
    agents:{registerTool:(tool:any)=>{
      registered.push(tool.name);
      if(tool.name==='project_browser_pursue')pursue=tool;
    },configure:(callback:any)=>{configure=callback;} },
    cli:{register:(handler:any)=>{cli=handler;}},
  };
  await plugin(bb as unknown as Parameters<typeof plugin>[0]);
  assert.deepEqual(new Set(registered),new Set([...allowedTools].map(n=>'project_browser_'+n)));
  const result=await cli.run(['call','run','{"code":"return 1"}'],{threadId:'synthetic',projectId:'example'});
  assert.equal(result.exitCode,1);
  assert.match(result.stderr,/not exposed/);
  const ctx={threadId:'synthetic',projectId:'example',signal:AbortSignal.abort()};
  const bound=configure({thread:{id:'synthetic'},project:{id:'example'}});
  assert.ok(bound.tools.includes('project_browser_pursue'));
  assert.match(bound.instructions,/After completed or handed_back, verify/);
  assert.deepEqual(pursue.parameters,browserTools.find(t=>t.name==='pursue')!.inputSchema);
  assert.deepEqual(configure({thread:{id:'other'},project:{id:'neighbor'}}).tools,[]);
  const args={page:1,goal:'Open results'};
  await assert.rejects(pursue.execute(args,{...ctx,projectId:'neighbor'}),/Thread\/project mismatch/);
  await assert.rejects(pursue.execute({...args,session:'foreign'},ctx),/Invalid pursue arguments/);
  assert.equal(hostCalls.length,0);
  await pursue.execute(args,ctx);
  assert.deepEqual(hostCalls[0],['call',{threadId:'synthetic',projectId:'example',profile:'Example',tool:'pursue',args,closedPorts:[38886,4001]},
    {hostId:'synthetic-host',signal:ctx.signal,timeoutMs:140_000}]);
  const timeout=mock.method(AbortSignal,'timeout');
  try {
    assert.equal((await cli.run(['call','pursue',JSON.stringify(args)],ctx)).exitCode,0);
    assert.equal((await cli.run(['call','tabs','{}'],ctx)).exitCode,0);
    assert.deepEqual(timeout.mock.calls.map(call=>call.arguments),[[140_000],[100_000]]);
    assert.deepEqual(hostCalls.slice(1).map(call=>call[2].timeoutMs),[140_000,100_000]);
  } finally {
    timeout.mock.restore();
  }
  assert.equal(JSON.stringify(settings),before);
  const made=hostCalls.length;
  settings.closedLocalPorts='38886, bb';
  await assert.rejects(pursue.execute(args,ctx),/Invalid closed local ports setting/);
  assert.equal(hostCalls.length,made,'an unreadable list stops the call');
});

test('granular declarations retain per-tool inputs, required fields and operation enums', () => {
  const schema = (name:string): any => browserTools.find(t=>t.name===name)!.inputSchema;
  const properties = (name:string): any => schema(name).properties;
  assert.deepEqual(properties('tabs').action.enum,['list','active','new','close']);
  assert.deepEqual(properties('navigate').action.enum,['url','back','forward','reload']);
  assert.deepEqual(schema('act').required,['page','kind']);
  assert.ok(properties('act').kind.enum.includes('fill'));
  assert.ok(properties('act').kind.enum.includes('dialog_accept'));
  assert.deepEqual(properties('act').fields.items.required,['ref','value']);
  assert.equal(properties('act').fields.items.properties.ref.type,'string');
  assert.equal(properties('act').fields.items.properties.value.type,'string');
  assert.deepEqual(properties('tab_groups').pages.items.type,'integer');
  assert.deepEqual(properties('tab_groups').title.type,['string','null']);
  assert.deepEqual(schema('download').required,['page','ref']);
  assert.deepEqual(schema('upload').required,['page']);
  assert.deepEqual(properties('upload').files.items.type,'string');
  assert.deepEqual(properties('upload').file.type,['string','null']);
  assert.deepEqual(properties('wait').for.enum,['text','selector','time']);
  assert.deepEqual(properties('wait').value.anyOf,[{type:'string'},{type:'number'},{type:'null'}]);
  assert.ok(!('selector' in properties('wait')));
  assert.deepEqual(properties('evaluate_in_page').func.type,['string','null']);
  assert.deepEqual(properties('evaluate_in_page').code.type,['string','null']);
  assert.deepEqual(properties('evaluate_in_page').maxChars.type,['integer','null']);
  assert.deepEqual(properties('read').format.enum,['markdown','text','links','console']);
  for (const name of ['includeImages','includeLinks','viewportOnly']) assert.deepEqual(properties('read')[name].type,['boolean','null']);
  assert.ok(!('kind' in properties('read')));
  assert.equal(properties('screenshot').size.properties.width.maximum,4096);
  assert.deepEqual(properties('grep').over.enum,['ax','content']);
  assert.ok(!browserTools.some(t=>t.name==='run'));
});

test('pursue advertises the five wire fields and validates all entry paths', async () => {
  const schema=browserTools.find(t=>t.name==='pursue')!.inputSchema as Record<string,any>;
  assert.deepEqual(Object.keys(schema.properties),['page','goal','values','destinations','maxSteps']);
  assert.deepEqual(schema.required,['page','goal']);
  assert.equal(schema.additionalProperties,false);
  assert.equal(schema.properties.page.type,'integer');
  assert.equal(schema.properties.goal.type,'string');
  assert.deepEqual(schema.properties.values.additionalProperties,{type:'string'});
  assert.deepEqual(schema.properties.destinations.items.required,['label','url']);
  assert.equal(schema.properties.maxSteps.maximum,40);
  assert.equal(schema.properties.maxSteps.default,12);
  const valid={page:1,goal:'Open results',values:{query:'example'},destinations:[{label:'Results',url:'https://example.com'}],maxSteps:40};
  assert.deepEqual(cleanArguments('pursue',valid),valid);
  assert.deepEqual(cleanArguments('pursue',{page:1,goal:'Open results'}),{page:1,goal:'Open results'});
  // Only the whole label "OTP" is reserved: "Hot plate" contains the same letters.
  assert.deepEqual(cleanArguments('pursue',{...valid,values:{'Hot plate':'example'}}).values,{'Hot plate':'example'});
  const transport=new BrowserTransport('http://127.0.0.1:1/mcp');
  // Reasons name our own fields and rules. Values, labels and unknown names stay out: they may be private.
  const page='page must be the ID of an owned page (integer, 0 or more)';
  const goal='goal must be text and not empty';
  const values='values must be an object with text values';
  const destinations='destinations must be a list of {label, url}, both text, without other fields';
  const maxSteps='maxSteps must be an integer from 1 to 40';
  const unknown='only page, goal, values, destinations and maxSteps are accepted';
  const reserved=(word:string)=>`a label in values contains "${word}"; pursue accepts no passwords, tokens or card details, and other text needs a different label`;
  const invalid:Array<[Record<string,unknown>,string]>=[
    [{page:undefined},page], [{page:1.5},page], [{page:'1'},page], [{goal:'   '},goal], [{goal:null},goal],
    [{values:{query:3}},values], [{values:null},values], [{destinations:[{url:3,label:'Results'}]},destinations],
    [{destinations:[{label:'Results'}]},destinations], [{destinations:[{label:'Results',url:'https://example.com',newTab:true}]},destinations],
    [{maxSteps:41},maxSteps], [{maxSteps:0},maxSteps], [{maxSteps:2.5},maxSteps], [{maxSteps:null},maxSteps],
    [{session:'foreign'},unknown], [{taskName:'foreign'},unknown], [{profile:'foreign'},unknown],
    [{maxSteps:0,'synthetic-private':1,goal:'',values:{first:1,second:2}},[goal,values,maxSteps,unknown].join('; ')],
    [{values:{api_token:'synthetic-private'}},reserved('token')],
    [{values:{query:'example','Card number synthetic-private':'example'}},reserved('cardnumber')],
    [{values:{OTP:'synthetic-private'}},reserved('otp')],
  ];
  for (const [override,reason] of invalid) {
    const args={...valid,...override};
    const error={message:'Invalid pursue arguments: '+reason};
    assert.throws(()=>cleanArguments('pursue',args),error);
    await assert.rejects(transport.call({threadId:'synthetic',projectId:'example',profile:'Example',tool:'pursue',args},
      '/unused',AbortSignal.timeout(1000)),error);
  }
});

test('host handler keeps the longer deadline through to transport', async ({mock}) => {
  const {experimental_createHostEntryHarness}=await import('@get-bb/plugin-sdk/testing/host');
  const {default:entry}=await import('./host.ts');
  const harness=experimental_createHostEntryHarness(entry);
  const timeout=mock.method(AbortSignal,'timeout');
  const transport=mock.method(BrowserTransport.prototype,'call',async()=>({}));
  try {
    const input={threadId:'example-thread',projectId:'example-project',profile:'Example',tool:'pursue',args:{page:1,goal:'Open results'}};
    await harness.experimental_call('call',input);
    await harness.experimental_call('call',{...input,tool:'tabs',args:{}});
    assert.deepEqual(timeout.mock.calls.map(call=>call.arguments),[[130_000],[90_000]]);
    assert.equal(transport.mock.calls.length,2);
  } finally {
    timeout.mock.restore();
    transport.mock.restore();
    await harness.experimental_dispose();
  }
});
