import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs, { appendFile, link, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, truncate, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { hostContract } from './contract.ts';
import { FakeBrowser } from './fake-browser.ts';
import { FileStore, folderName, hostSpace, keepDays, plainName, readThreadFiles, threadSpace, uploadCount, uploadLimit } from './files.ts';
import { allowedTools } from './policy.ts';
import { browserTools } from './tool-contract.ts';
import { BrowserTransport } from './transport.ts';

type Answer={content:{type:string;text:string}[];isError?:boolean;structuredContent?:any};
const all=(answer:Answer)=>answer.content.map(item=>item.text ?? '').join('\n');
async function folder(t:TestContext):Promise<string> {
  const dir=await fs.realpath(await mkdtemp(join(tmpdir(),'bb-browser-files-'))); t.after(()=>rm(dir,{recursive:true})); return dir;
}
const keyOf=(threadId:string)=>createHash('sha256').update(threadId).digest('hex');
const kept=async(dir:string)=>(await readdir(join(dir,'files'),{recursive:true,withFileTypes:true}).catch(()=>[])).filter(item=>item.isFile() && item.name!=='.upload').map(item=>item.name).sort();

/** A server with the separate tools. It saves downloads and pages itself and takes paths for uploads. */
async function separateTools(t:TestContext,dir:string) {
  const browser={download:{name:'file.txt',data:Buffer.from('downloaded'),saves:true},selected:[] as {name:string;data:string}[],calls:[] as {name:string;arguments:any}[],
    fail:(_args:any)=>null as object|null,saved:0,
    /** How the next `upload` ends without an answer. */
    lost:null as 'expired'|'unclear'|null};
  const known=new Set<string>();
  const server=createServer(async(request,response)=>{
    let text='';for await(const part of request)text+=part;
    const {id,method,params}=JSON.parse(text), name=params?.name ?? method; let session=request.headers['mcp-session-id'] as string|undefined;
    if(method==='initialize'){known.add(session='s'+(known.size+1));response.setHeader('mcp-session-id',session);}
    if(!session || !known.has(session))return response.writeHead(404).end();
    if(id===undefined)return response.writeHead(202).end();
    if(name==='upload' && browser.lost){const how=browser.lost;browser.lost=null;if(how==='expired')return response.writeHead(404).end();return request.socket.destroy();}
    const save=async(file:string,data:Buffer)=>{const place=join(dir,'browser',String(++browser.saved));await mkdir(place,{recursive:true});await writeFile(join(place,file),data);return join(place,file);};
    let result:object={content:[{type:'text',text:'ok'}]};
    if(method==='tools/call' && name!=='browser_target')browser.calls.push(params);
    if(method==='initialize')result={protocolVersion:'2025-03-26',serverInfo:{name:'browseros-neo'}};
    else if(name==='tools/list')result={tools:[...allowedTools,'browser_target'].map(tool=>({name:tool}))};
    else if(name==='browser_target')result={structuredContent:{action:'set',binding:{browserProfileId:'id-example',name:'Example'}}};
    else if(name==='download') {
      const path=await save(browser.download.name,browser.download.data); if(!browser.download.saves)await rm(path);
      result={content:[{type:'text',text:'Downloaded to '+path}],structuredContent:{page:1,ref:'e1',path,filename:browser.download.name}};
    } else if(name==='pdf'){const path=await save('output.pdf',Buffer.from('%PDF-1.4 small'));result={content:[{type:'text',text:'Saved to '+path}],structuredContent:{page:1,path,bytes:14}};}
    else if(name==='upload') {
      const failed=browser.fail(params.arguments);
      if(failed)result=failed; else browser.selected=await Promise.all(params.arguments.files.map(async(path:string)=>({name:basename(path),data:await readFile(path,'utf8')})));
    }
    response.end(JSON.stringify({id,result}));
  });
  await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));
  t.after(async()=>{server.closeAllConnections();await new Promise(done=>server.close(done));});
  return {browser,endpoint:`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`};
}
/** The whole way of a call: the server entry of the plugin, both methods of its host entry and a browser. */
async function setup(t:TestContext,kind:'run'|'tools') {
  const dir=await folder(t), storage=(threadId:string)=>join(dir,'storage',threadId);
  const fake=new FakeBrowser(), other=kind==='tools' ? await separateTools(t,dir) : null;
  const endpoint=other?.endpoint ?? await fake.start(); if(!other)t.after(()=>fake.stop());
  const transport=new BrowserTransport(endpoint), data=join(dir,'data');
  const state={location:(threadId:string):any=>({hostId:'thread-host',storageRootPath:storage(threadId)}),read:async(input:any):Promise<any>=>readThreadFiles(input.storageRoot,input.names)};
  const calls:{method:string;input:any;hostId:string}[]=[], tools=new Map<string,any>(); let configure=(_:any):any=>null;
  const {default:plugin}=await import('./server.ts');
  await plugin({
    settings:{define:()=>({get:async()=>({browserHost:'browser-host',projectProfiles:'{"p":"Example"}',threadProfiles:'{}',closedLocalPorts:''}),onChange:()=>{}})},
    hosts:{experimental_client:()=>({call:async(method:string,input:any,{hostId,signal}:any)=>{
      // Everything crosses machines as JSON and in the form of the contract.
      const form=hostContract[method as 'read'|'call'], sent=form.input.parse(JSON.parse(JSON.stringify(input))) as any; calls.push({method,input:sent,hostId});
      return form.output.parse(JSON.parse(JSON.stringify(method==='read' ? await state.read(sent) : await transport.call(sent,data,signal))));
    }})},
    sdk:{threads:{get:async()=>({projectId:'p'}),storageLocation:async({threadId}:any)=>state.location(threadId)}},
    agents:{registerTool:(tool:any)=>tools.set(tool.name,tool),configure:(given:any)=>{configure=given;}},cli:{register:()=>{}},
  } as any);
  const instructions=(environment:object|null)=>configure({thread:{id:'one'},project:{id:'p'},environment,host:environment && {id:'thread-host'}}).instructions as string;
  const call=(tool:string,args:object={},threadId='one')=>tools.get('project_browser_'+tool).execute(args,{threadId,projectId:'p',signal:AbortSignal.timeout(8000)}) as Promise<Answer>;
  const page=async(threadId='one')=>other ? 1 : (await call('tabs',{action:'new',url:'https://example.com/'},threadId)).structuredContent.page as number;
  const put=async(name:string,content:string|Buffer='text',threadId='one')=>{const path=join(storage(threadId),'browser-files',name);await mkdir(dirname(path),{recursive:true});await writeFile(path,content);return path;};
  return {dir,data,state,calls,call,page,put,instructions,storage,transport,browser:other?.browser ?? fake,fake,older:other?.browser ?? null,
    reached:()=>other ? other.browser.calls.length : fake.runs.length};
}

for(const kind of ['run','tools'] as const) {
  test(`${kind}: a file of the thread is selected with its own name and content`, async (t) => {
    const s=await setup(t,kind), page=await s.page();
    const path=await s.put('Отчёт за май.txt','first'); await s.put('second.csv','a,b');
    const answer=await s.call('upload',{page,ref:'e1',files:['Отчёт за май.txt','./browser-files/second.csv',path]});
    assert.equal(answer.isError,undefined,all(answer));
    assert.deepEqual(s.browser.selected,[{name:'Отчёт за май.txt',data:'first'},{name:'second.csv',data:'a,b'},{name:'Отчёт за май.txt',data:'first'}]);
    assert.deepEqual(answer.structuredContent,{page,ref:'e1',files:['Отчёт за май.txt','second.csv','Отчёт за май.txt'],uploaded:3});
    // The file is read on the machine of the thread, and no path travels to the browser host.
    assert.deepEqual(s.calls.filter(item=>item.method==='read').map(item=>[item.hostId,item.input.names]),[['thread-host',['Отчёт за май.txt','second.csv','Отчёт за май.txt']]]);
    assert.deepEqual(s.calls.at(-1)!.input.args,{page,ref:'e1'}); assert.equal(s.calls.at(-1)!.hostId,'browser-host');
    assert.ok(!JSON.stringify([answer,s.calls.at(-1)]).includes(s.dir));
    // Contents need no copy; paths need one until the website has read the file.
    assert.equal((await kept(s.data)).length,kind==='run' ? 0 : 3);
    await s.call('upload',{page,ref:'e1',file:'second.csv'}); assert.deepEqual(s.browser.selected,[{name:'second.csv',data:'a,b'}]);
    await s.call('upload',{page,ref:'e1',files:[]}); assert.deepEqual(s.browser.selected,[]);
  });

  test(`${kind}: download and pdf give files that upload accepts in the same thread only`, async (t) => {
    const s=await setup(t,kind), page=await s.page(), foreign=await s.page('two');
    const saved=await s.call('download',{page,ref:'e1'}), printed=await s.call('pdf',{page});
    for(const [answer,name] of [[saved,'file.txt'],[printed,`page-${page}.pdf`]] as const) {
      const {path}=answer.structuredContent; assert.equal(basename(path),name); assert.ok(path.startsWith(join(s.data,'files')));
      assert.equal((await stat(path)).mode & 0o777,0o600); assert.equal((await stat(dirname(path))).mode & 0o777,0o700);
      assert.match(all(answer),/pass this path to upload in the same thread/);
    }
    // The browser may lose its own file right after the download.
    await rm(join(s.dir,'browser'),{recursive:true,force:true});
    const files=[saved.structuredContent.path,printed.structuredContent.path];
    assert.equal((await s.call('upload',{page,ref:'e1',files})).isError,undefined);
    assert.deepEqual(s.browser.selected,[{name:'file.txt',data:'downloaded'},{name:`page-${page}.pdf`,data:'%PDF-1.4 small'}]);
    // Another thread gets the same answer for a file that exists and for one that does not.
    const before=s.reached(), refused=await s.call('upload',{page:foreign,ref:'e1',file:files[0]},'two');
    const missing=await s.call('upload',{page:foreign,ref:'e1',file:join(dirname(dirname(files[0])),randomUUID(),'none.txt')},'two');
    assert.equal(refused.isError,true); assert.deepEqual(refused,missing); assert.match(all(refused),/outside the files of this thread/);
    assert.doesNotMatch(all(refused),/file\.txt|data/); assert.equal(s.reached(),before);
    // The same holds for the folder of another thread.
    const own=await s.put('mine.txt'); assert.deepEqual(await s.call('upload',{page:foreign,ref:'e1',file:own},'two'),refused);
    assert.match(all(await s.call('upload',{page:foreign,ref:'e1',file:'mine.txt'},'two')),/there is no such file/);
    // A removed copy is named as such only to its own thread.
    await rm(dirname(files[0]),{recursive:true});
    assert.match(all(await s.call('upload',{page,ref:'e1',file:files[0]})),/no longer has this copy/);
  });

  test(`${kind}: one refused file stops the whole call before the browser`, async (t) => {
    const s=await setup(t,kind), page=await s.page(); await s.put('good.txt');
    const secret=join(s.dir,'outside.txt'); await writeFile(secret,'secret');
    const base=join(s.storage('one'),'browser-files'); await s.put('.hidden','x'); await s.put('.dir/file.txt','x'); await mkdir(join(base,'plain-dir')); await s.put('sub/inner.txt');
    await symlink(secret,join(base,'link.txt')); await symlink(s.dir,join(base,'linked')); await link(secret,join(base,'second-name.txt'));
    execFileSync('mkfifo',[join(base,'pipe')]);
    await s.put('large.bin',Buffer.alloc(uploadLimit)); await s.put('larger.bin',Buffer.alloc(uploadLimit+1));
    const before=s.reached();
    for(const [file,reason] of [[secret,/outside the files/],['/etc/hosts',/outside the files/],['C:\\file.txt',/outside the files/],['../../outside.txt',/hidden files, hidden folders and "\.\."/],
      [base+'/../../../outside.txt',/hidden files/],['.hidden',/hidden files/],['.dir/file.txt',/hidden files/],['link.txt',/links are not accepted/],['linked/outside.txt',/directly into browser-files/],['sub/inner.txt',/directly into browser-files/],['sub',/not an ordinary file/],['second-name.txt',/links are not accepted/],
      ['plain-dir',/not an ordinary file/],['pipe',/not an ordinary file/],['none.txt',/no such file/],['good.txt/x',/directly into/],['~/x',/directly into/],['larger.bin',/up to 3 MB/],['large.bin',/up to 3 MB/]] as const) {
      const answer=await s.call('upload',{page,ref:'e1',files:['good.txt',file]});
      assert.equal(answer.isError,true,file); assert.match(all(answer),reason,file); assert.match(all(answer),/^upload: file 2 of 2 .*Nothing was selected\.$/);
      assert.ok(!all(answer).includes(file) && !all(answer).includes(s.dir),file);
    }
    for(const args of [{},{file:1},{files:'good.txt'},{files:['good.txt',null]},{files:['']},{files:Array(uploadCount+1).fill('good.txt')}])assert.equal((await s.call('upload',{page,ref:'e1',...args})).isError,true);
    assert.equal(s.reached(),before); assert.deepEqual(await kept(s.data),[]);
    // The limit counts the files of both places together, in either order.
    const saved=(await s.call('download',{page,ref:'e1'})).structuredContent.path;
    for(const files of [[saved,'large.bin'],['large.bin',saved]])assert.match(all(await s.call('upload',{page,ref:'e1',files})),/file 2 of 2 .*up to 3 MB/);
    // The limit itself is still accepted.
    assert.equal((await s.call('upload',{page,ref:'e1',file:'large.bin'})).isError,undefined);
  });

  test(`${kind}: without storage or an answer of the machine only upload of own files stops`, async (t) => {
    const s=await setup(t,kind), page=await s.page(); await s.put('good.txt');
    const {path}=(await s.call('download',{page,ref:'e1'})).structuredContent;
    s.state.location=()=>{throw new Error('no environment at /private/place');};
    assert.match(all(await s.call('upload',{page,ref:'e1',file:'good.txt'})),/no storage folder/);
    assert.equal((await s.call('upload',{page,ref:'e1',file:path})).isError,undefined);
    s.state.location=threadId=>({hostId:'thread-host',storageRootPath:s.storage(threadId)}); s.state.read=async()=>{throw new Error('unknown method at /private/place');};
    const answer=await s.call('upload',{page,ref:'e1',file:'good.txt'});
    assert.match(all(answer),/did not return the files\. Nothing was selected/); assert.doesNotMatch(all(answer),/private/);
    assert.equal((await s.call('tabs',{})).isError,undefined);
  });

  test(`${kind}: a thread without storage is never sent to a folder it does not have`, async (t) => {
    const s=await setup(t,kind), page=await s.page();
    const refused=async(args:object)=>{const answer=await s.call('upload',{page,ref:'e1',...args}); assert.equal(answer.isError,true); assert.doesNotMatch(all(answer),/BB_THREAD_STORAGE|browser-files/); return all(answer);};
    const {path}=(await s.call('download',{page,ref:'e1'})).structuredContent, foreign=await s.put('mine.txt');
    // With storage the advice stays.
    assert.match(all(await s.call('upload',{page,ref:'e1',file:'/etc/hosts'})),/outside the files of this thread.*\$BB_THREAD_STORAGE\/browser-files/);
    s.state.location=()=>{throw new Error('Thread environment is unavailable');};
    // A name, a path of any place and a path of another thread get one answer.
    const named=await refused({file:'good.txt'}); assert.match(named,/no storage folder/);
    for(const file of ['/etc/hosts','C:\\x\\a.txt',foreign,join(s.data,'files','a'.repeat(64),randomUUID(),'none.txt')])assert.equal(await refused({file}),named);
    assert.match(await refused({files:[path,'/etc/hosts']}),/file 2 of 2 .*no storage folder/);
    assert.equal((await s.call('upload',{page,ref:'e1',file:path})).isError,undefined); assert.deepEqual(s.browser.selected.map(file=>file.name),['file.txt']);
    await rm(dirname(path),{recursive:true});
    assert.match(await refused({file:path}),/no longer has this copy\. Download or print it again\. Nothing was selected/);
  });

  test(`${kind}: a download that cannot be kept says so`, async (t) => {
    const s=await setup(t,kind), page=await s.page();
    s.browser.download.saves=false;
    const answer=await s.call('download',{page,ref:'e1'});
    assert.equal(answer.isError,undefined); assert.match(all(answer),/upload does not accept this path/); assert.deepEqual(await readdir(join(s.data,'files')).catch(()=>[]),[]);
    s.browser.download={name:'../..\\.pro\u202efile',data:Buffer.from('x'),saves:true};
    if(kind==='run')assert.equal(basename((await s.call('download',{page,ref:'e1'})).structuredContent.path),'_pro_file');
  });
}

test('run: contents and paths stay out of the journal and of errors', async (t) => {
  const s=await setup(t,'run'), page=await s.page(); await s.put('salary.txt','private words');
  s.fake.runs.length=0;
  assert.match(all(await s.call('upload',{page,ref:'e99',file:'salary.txt'})),/element_detached: .*take a new snapshot/);
  await s.call('download',{page,ref:'e1'});
  // BrowserOS does not record a script that starts with this comment.
  for(const {code} of s.fake.runs)assert.match(code,/^\/\* credential/);
  s.fake.intercept={contains:'setInputFiles',reply:{isError:true,content:[{type:'text',text:'x'}],_meta:{'com.browseros.neo/run':{status:'error',effects:'none',error:{code:'bad',message:'cannot take salary.txt',delivery:'not_sent'}}}}};
  const answer=await s.call('upload',{page,ref:'e1',file:'salary.txt'}); assert.equal(answer.isError,true); assert.doesNotMatch(all(answer),/salary/);
  // An unclear end is reported once and not repeated.
  s.fake.runs.length=0; s.fake.intercept={contains:'setInputFiles',drop:true};
  await assert.rejects(s.call('upload',{page,ref:'e1',file:'salary.txt'}),(e:Error)=>/may have been performed/.test(e.message) && !/salary|private/.test(e.message));
  assert.equal(s.fake.runs.length,1);
});

test('run: the largest call fits into one request of BrowserOS', async (t) => {
  const s=await setup(t,'run'), page=await s.page(), folder=join(s.storage('one'),'browser-files'), size=uploadLimit/uploadCount;
  // Quotes, backslashes and control characters take the most room in a request.
  for(const letter of ['"','\\','\u0001','\u2028','ж']) {
    const names=Array.from({length:uploadCount},(_,i)=>{const start=String(i).padStart(2,'0');return start+letter.repeat(Math.floor((255-2)/Buffer.byteLength(letter)));});
    for(const name of names)await s.put(name,Buffer.alloc(size,'x'));
    const answer=await s.call('upload',{page,ref:'e1',files:names});
    assert.equal(answer.isError,undefined,all(answer).slice(0,300)); assert.deepEqual(s.fake.selected.map(file=>file.name),names);
    assert.ok(s.fake.requestSize>uploadLimit*4/3 && s.fake.requestSize<s.fake.requestLimit*0.98,String(s.fake.requestSize));
    await rm(folder,{recursive:true});
  }
});

test('run: a request that the browser finds too large is a clear refusal', async (t) => {
  const s=await setup(t,'run'), page=await s.page(); await s.put('a.bin',Buffer.alloc(20_000));
  s.fake.runs.length=0; s.fake.requestLimit=20_000;
  const answer=await s.call('upload',{page,ref:'e1',file:'a.bin'});
  assert.equal(answer.isError,true); assert.match(all(answer),/did not accept the request.*Nothing was selected/); assert.doesNotMatch(all(answer),/may have been performed/);
  assert.equal(s.fake.runs.length,0); assert.deepEqual(s.fake.selected,[]);
  assert.equal((await s.call('act',{page,kind:'type',text:'x'.repeat(30_000)})).isError,true);
});

test('run: the request limit of BrowserOS is met to the byte', async (t) => {
  const s=await setup(t,'run'), page=await s.page(), data=Buffer.alloc(uploadLimit,'x').toString('base64');
  assert.equal(s.fake.requestLimit,4*1024*1024);
  const send=(length:number)=>s.transport.call({threadId:'one',projectId:'p',profile:'Example',tool:'upload',args:{page,ref:'e1'},files:[{name:'n'.repeat(length),data}]},s.data,AbortSignal.timeout(8000)) as Promise<Answer>;
  // Request numbers of two digits keep the length of the rest the same.
  while((s.transport as unknown as {nextId:number}).nextId<10)await s.call('tabs',{});
  await send(1); const free=s.fake.requestLimit-s.fake.requestSize; assert.ok(free>0);
  const fits=await send(1+free); assert.equal(fits.isError,undefined,all(fits).slice(0,300)); assert.equal(s.fake.requestSize,s.fake.requestLimit);
  const chosen=s.fake.selected; s.fake.runs.length=0;
  const above=await send(2+free); assert.equal(s.fake.requestSize,s.fake.requestLimit+1);
  assert.equal(above.isError,true); assert.match(all(above),/did not accept the request.*Nothing was selected/); assert.equal(s.fake.runs.length,0); assert.equal(s.fake.selected,chosen);
});

test('run: a download names a step that was not confirmed', async (t) => {
  const s=await setup(t,'run'), page=await s.page();
  s.fake.intercept={contains:'saveAs',reply:{content:[{type:'text',text:'{}'}],structuredContent:{value:{path:'/d/f.txt',filename:'f.txt',saved:false}},_meta:{'com.browseros.neo/run':{status:'ok',effects:'unknown',unknown:[{}]}}}};
  assert.match(all(await s.call('download',{page,ref:'e1'})),/could not confirm one of the steps/);
  assert.doesNotMatch(all(await s.call('download',{page,ref:'e1'})),/could not confirm/);
});

test('tools: copies go when nothing was selected and stay after an unclear end', async (t) => {
  const s=await setup(t,'tools'); await s.put('a.txt'); await s.call('tabs',{});
  s.older!.lost='expired'; await assert.rejects(s.call('upload',{page:1,ref:'e1',file:'a.txt'}),/session expired/); assert.deepEqual(await kept(s.data),[]);
  s.older!.lost='unclear'; await assert.rejects(s.call('upload',{page:1,ref:'e1',file:'a.txt'})); assert.deepEqual(await kept(s.data),['a.txt']);
});

test('tools: a selected file stays until the website can read it', async (t) => {
  const s=await setup(t,'tools'); await s.put('cv.txt','my cv'); let chosen:string[]=[]; s.older!.fail=args=>{chosen=args.files;return null;};
  assert.equal((await s.call('upload',{page:1,ref:'e1',file:'cv.txt'})).isError,undefined);
  const first=chosen[0]!, big={name:'big.bin',data:Buffer.alloc(threadSpace-1),saves:true}; s.older!.download=big;
  // The download would need the space of the selected file, so it is the one that is not kept.
  assert.match(all(await s.call('download',{page:1,ref:'e2'})),/could not keep a copy/); assert.equal(await readFile(first,'utf8'),'my cv');
  const hour=new Date(Date.now()-61*60_000); await utimes(dirname(first),hour,hour);
  assert.ok((await s.call('download',{page:1,ref:'e2'})).structuredContent.bytes); await assert.rejects(readFile(first),/ENOENT/);
  // Without space, the call ends before the browser.
  await rm(join(s.data,'files'),{recursive:true});
  const full=await new FileStore(s.data).add(keyOf('one'),'x.bin',Buffer.from('x'),true); await truncate(full,threadSpace);
  const before=s.reached(), answer=await s.call('upload',{page:1,ref:'e1',file:'cv.txt'});
  assert.equal(answer.isError,true); assert.match(all(answer),/no space for more files now.*Nothing was selected/); assert.equal(s.reached(),before); assert.deepEqual(await kept(s.data),['x.bin']);
});

test('tools: a PDF that cannot be kept says so', async (t) => {
  const s=await setup(t,'tools'), note=/could not keep a copy, so upload does not accept this path/;
  assert.doesNotMatch(all(await s.call('pdf',{page:1})),note);
  await rm(join(s.data,'files'),{recursive:true});
  const full=await new FileStore(s.data).add(keyOf('one'),'x.bin',Buffer.from('x'),true); await truncate(full,threadSpace);
  const answer=await s.call('pdf',{page:1}), {path}=answer.structuredContent;
  assert.equal(answer.isError,undefined); assert.ok(path.startsWith(join(s.dir,'browser'))); assert.deepEqual(answer.structuredContent,{page:1,path,bytes:14});
  assert.match(all(answer),/^Saved to /); assert.match(all(answer),note);
  const refused=await s.call('upload',{page:1,ref:'e1',file:path}); assert.equal(refused.isError,true); assert.match(all(refused),/outside the files of this thread/);
});

test('copies for uploads are the last to go', async (t) => {
  const dir=await folder(t), store=new FileStore(dir), key=keyOf('a'), exists=(path:string)=>stat(path).then(()=>true,()=>false);
  const add=async(minutes:number,upload:boolean)=>{const path=await store.add(key,'x.bin',Buffer.from('x'),upload), at=new Date(Date.now()-minutes*60_000);await truncate(path,threadSpace/4);await utimes(dirname(path),at,at);return path;};
  const paths=[await add(180,true),await add(120,true),await add(50,true),await add(10,false)];
  const left=async(size:number)=>{await store.add(key,'new.bin',Buffer.alloc(size));return Promise.all(paths.map(exists));};
  assert.deepEqual(await left(1),[true,true,true,false]);
  assert.deepEqual(await left(threadSpace/4+1),[false,true,true,false]);
  // What cannot fit removes nothing.
  await assert.rejects(store.add(key,'new.bin',Buffer.alloc(threadSpace*3/4+1))); assert.deepEqual(await Promise.all(paths.map(exists)),[false,true,true,false]);
});

test('files that are saved at the same time do not remove each other', async (t) => {
  const dir=await folder(t), store=new FileStore(dir), exists=(path:string)=>stat(path).then(()=>true,()=>false);
  for(let i=0;i<hostSpace/threadSpace;i++)await truncate(await store.add(keyOf('t'+i),'x.bin',Buffer.from('x'),true),threadSpace-(i ? 0 : 1000));
  // There is room for one of the two.
  const both=await Promise.allSettled(['a','b'].map(name=>store.add(keyOf(name),'new.bin',Buffer.alloc(1000),true)));
  assert.deepEqual(both.map(item=>item.status).sort(),['fulfilled','rejected']);
  for(const item of both)if(item.status==='fulfilled')assert.ok(await exists(item.value));
  // A file that is still being written stays, whatever else is saved.
  const slot=await store.slot(keyOf('c')); await writeFile(join(slot,'incoming'),'x'); await utimes(slot,new Date(1),new Date(1));
  await assert.rejects(store.add(keyOf('d'),'new.bin',Buffer.alloc(1000))); assert.ok(await exists(join(slot,'incoming')));
});

test('the number of copies is limited too', async (t) => {
  const dir=await folder(t), store=new FileStore(dir,{thread:3,host:7}), ids=['a','b','c','d'].map(keyOf);
  const add=async(key:string,minutes:number,upload=false)=>{const path=await store.add(key,'empty',Buffer.alloc(0),upload), at=new Date(Date.now()-minutes*60_000);await utimes(dirname(path),at,at);return path;};
  const count=()=>Promise.all(ids.map(async key=>(await readdir(join(dir,'files',key)).catch(()=>[])).length));
  const oldest=await add(ids[0]!,50); await add(ids[0]!,40); await add(ids[0]!,30); assert.deepEqual(await count(),[3,0,0,0]);
  await add(ids[0]!,20); assert.deepEqual(await count(),[3,0,0,0]); await assert.rejects(stat(oldest),/ENOENT/);
  for(const minutes of [19,18,17])await add(ids[1]!,minutes,true);
  // Selected files are kept, so the fourth one is refused.
  await assert.rejects(store.add(ids[1]!,'empty',Buffer.alloc(0),true)); assert.deepEqual(await count(),[3,3,0,0]);
  await add(ids[2]!,10); await add(ids[3]!,5); assert.deepEqual(await count(),[2,3,1,1]);
});

test('tools: a refused selection removes its copies and does not show their paths', async (t) => {
  const s=await setup(t,'tools'); await s.put('a.txt');
  s.older!.fail=args=>({isError:true,content:[{type:'text',text:`Cannot upload ${args.files[0]}: gone`}]});
  const answer=await s.call('upload',{page:1,ref:'e1',file:'a.txt'});
  assert.equal(answer.isError,true); assert.ok(!all(answer).includes(s.dir)); assert.deepEqual(await kept(s.data),[]);
  s.older!.fail=()=>({isError:true,content:[{type:'text',text:'upload: this file input accepts only one file'}]});
  assert.match(all(await s.call('upload',{page:1,ref:'e1',file:'a.txt'})),/accepts only one file/);
  s.older!.fail=()=>null;
  // An open file chooser is finished without a reference, as before.
  assert.equal((await s.call('upload',{page:1,file:'a.txt'})).isError,undefined);
  assert.deepEqual(Object.keys(s.older!.calls.at(-1)!.arguments).sort(),['files','page']);
});

test('a direct call with paths in its arguments selects nothing', async (t) => {
  const s=await setup(t,'run'), page=await s.page(), before=s.reached();
  const answer=await s.transport.call({threadId:'one',projectId:'p',profile:'Example',tool:'upload',args:{page,ref:'e1',files:['/etc/hosts']}},s.data,AbortSignal.timeout(5000)) as Answer;
  assert.equal(answer.isError,true); assert.equal(s.reached(),before);
  const both=await s.transport.call({threadId:'one',projectId:'p',profile:'Example',tool:'upload',args:{page,ref:'e1',files:['/etc/hosts']},files:[]},s.data,AbortSignal.timeout(5000)) as Answer;
  assert.equal(both.structuredContent!.uploaded,0); assert.deepEqual(s.fake.selected,[]);
});

test('a file or folder that is replaced before or during the reading is refused', async (t) => {
  const dir=await folder(t), base=join(dir,'browser-files'), outside=join(dir,'outside'), path=join(base,'a.txt');
  await mkdir(base); await mkdir(outside); await writeFile(join(outside,'a.txt'),'secret');
  const real=fs.open, read=()=>readThreadFiles(dir,['a.txt']);
  const during=async(before:()=>Promise<unknown>,after:()=>Promise<unknown>=async()=>{})=>{
    await rm(base,{recursive:true,force:true}); await mkdir(base); await writeFile(path,'plain');
    fs.open=(async(...args:Parameters<typeof real>)=>{await before();const file=await real(...args);await after();return file;}) as typeof real; syncBuiltinESMExports();
    try{return await read();}finally{fs.open=real;syncBuiltinESMExports();}
  };
  const reason=(value:Awaited<ReturnType<typeof read>>)=>'refused' in value ? value.refused.reason : 'accepted';
  const away=()=>rename(base,join(dir,'was-'+randomUUID()));
  assert.equal(reason(await during(async()=>{})),'accepted');
  assert.equal(reason(await during(async()=>{await rm(path);await symlink(join(outside,'a.txt'),path);})),'link');
  assert.equal(reason(await during(async()=>{await away();await symlink(outside,base);})),'changed');
  // The folder is back in place before the second look, but the opened file is another one.
  assert.equal(reason(await during(async()=>{await away();await symlink(outside,base);},
    async()=>{await rm(base);await mkdir(base);await writeFile(path,'plain');})),'changed');
  assert.equal(reason(await during(async()=>{await rm(path);execFileSync('mkfifo',[path]);})),'kind');
  assert.equal(reason(await during(()=>truncate(path,uploadLimit+1))),'size');
  // The same file in another folder of the same name.
  assert.equal(reason(await during(async()=>{const other=join(dir,'other');await mkdir(other);await rename(path,join(other,'a.txt'));await away();await rename(other,base);})),'changed');
  // The folder leaves while the file is read.
  await during(async()=>{});
  {
    const probe=await real(path,constants.O_RDONLY), proto=Object.getPrototypeOf(probe), readFrom=proto.read; await probe.close(); let gone=false;
    proto.read=async function(...args:unknown[]){const result=await readFrom.apply(this,args);if(!gone){gone=true;await away();await symlink(outside,base);}return result;};
    try{assert.equal(reason(await read()),'changed');}finally{proto.read=readFrom;}
    await rm(base); await mkdir(base);
  }
  // A file that grows while it is read.
  await writeFile(path,'plain'); const probe=await real(path,constants.O_RDONLY), proto=Object.getPrototypeOf(probe), readFrom=proto.read; await probe.close();
  proto.read=async function(...args:unknown[]){const result=await readFrom.apply(this,args);await appendFile(path,'more');return result;};
  try{assert.equal(reason(await read()),'changed');}finally{proto.read=readFrom;}
  // The folder itself must not be a link either.
  await rename(base,join(dir,'moved')); await symlink(join(dir,'moved'),base); assert.equal(reason(await read()),'link');
});

for(const target of ['folder','file'] as const)for(const looks of ['one','every'] as const) {
  // `one` checks the comparison of the folder and the file, `every` the place that Linux confirms.
  test(`a ${target} that is replaced while the file is opened is refused: ${looks==='every' ? 'place of the opened file' : 'comparison'}`, {skip:looks==='every' && process.platform!=='linux'}, async (t) => {
    const dir=await folder(t), base=join(dir,'browser-files'), path=join(base,'a.txt'), outside=join(dir,'outside'), was=join(dir,'was');
    const real={open:fs.open,lstat:fs.lstat}, platform=process.platform; let opened=false, looked=0;
    await mkdir(base); await mkdir(outside); await writeFile(path,'plain'); await writeFile(join(outside,'a.txt'),'secret');
    const away=async()=>{if(target==='folder'){await rename(base,was);await symlink(outside,base);}else{await rename(path,was);await rename(join(outside,'a.txt'),path);}};
    const back=async()=>{if(target==='folder'){await rm(base);await rename(was,base);}else{await rename(path,join(outside,'a.txt'));await rename(was,path);}};
    const swapped=async(job:()=>Promise<any>)=>{await away();try{return await job();}finally{await back();}};
    fs.open=((...args:any[])=>swapped(async()=>{opened=true;return await (real.open as any)(...args);})) as any;
    fs.lstat=((...args:any[])=>(looks==='every' ? args[0]===path : opened && args[0]===path && !looked++) ? swapped(()=>(real.lstat as any)(...args)) : (real.lstat as any)(...args)) as any;
    syncBuiltinESMExports();
    try {
      for(const system of looks==='every' ? ['linux'] : [platform,'darwin']) {
        Object.defineProperty(process,'platform',{value:system}); opened=false; looked=0;
        assert.deepEqual(await readThreadFiles(dir,['a.txt']),{refused:{reason:'changed',index:0}},system); assert.ok(opened);
      }
    } finally {Object.defineProperty(process,'platform',{value:platform});Object.assign(fs,real);syncBuiltinESMExports();}
  });
}

test('copies stay within their space, and only copies are removed', async (t) => {
  const dir=await folder(t), store=new FileStore(dir), [a,b]=[keyOf('a'),keyOf('b')], old=new Date(Date.now()-(keepDays*24+1)*3_600_000);
  const age=(path:string,minutes:number)=>utimes(dirname(path),new Date(Date.now()-minutes*60_000),new Date(Date.now()-minutes*60_000));
  const exists=(path:string)=>stat(path).then(()=>true,()=>false);
  // Sparse files take no room on the disk.
  const add=async(key:string,size:number,minutes:number)=>{const path=await store.add(key,'x.bin',Buffer.from('x'));await truncate(path,size);await age(path,minutes);return path;};
  const expired=await add(a,1,0), notes=join(dir,'files','notes.txt'), strange=join(dir,'files',a,'not-a-copy'), earlier=join(dir,'pdf');
  await utimes(dirname(expired),old,old); await writeFile(notes,''); await mkdir(strange); await mkdir(earlier);
  const pdf=join(earlier,`page-1-${randomUUID()}.pdf`), fresh=join(earlier,`page-2-${randomUUID()}.pdf`), other=join(earlier,'notes.txt');
  for(const file of [pdf,fresh,other])await writeFile(file,''); for(const file of [pdf,other,notes,strange])await utimes(file,old,old);
  const first=await add(a,threadSpace/2,30), second=await add(a,threadSpace/2-10,20);
  assert.deepEqual(await Promise.all([expired,notes,strange,pdf,fresh,other,first,second].map(exists)),[false,true,true,false,true,true,true,true]);
  const third=await store.add(a,'x.bin',Buffer.alloc(11));
  assert.deepEqual(await Promise.all([first,second,third].map(exists)),[false,true,true]);
  // Other threads together stay within the space of the host; the oldest copy goes first.
  const many:string[]=[]; for(let i=0;i<hostSpace/threadSpace-1;i++)many.push(await add(keyOf('t'+i),threadSpace,60-i));
  const last=await store.add(b,'y.bin',Buffer.alloc(1024));
  assert.deepEqual(await Promise.all([many[0]!,many[1]!,second,last].map(exists)),[true,true,true,true]);
  await truncate(last,threadSpace/2); await store.add(b,'z.bin',Buffer.alloc(1024));
  assert.deepEqual(await Promise.all([many[0]!,many[1]!,last].map(exists)),[false,true,true]);
  // A file above the space of a thread is not kept and costs no other copy.
  const huge=join(dir,'huge'); await writeFile(huge,''); await truncate(huge,threadSpace+1);
  assert.equal(await store.copy(b,'huge',huge),null); assert.ok(await exists(last));
  const slot=await store.slot(b); await writeFile(join(slot,'incoming'),''); await truncate(join(slot,'incoming'),threadSpace+1);
  assert.equal(await store.settle(slot,'huge'),null); assert.equal(await exists(slot),false);
  // The new copy is counted once and is never the one to go.
  const half=await store.slot(b); await writeFile(join(half,'incoming'),''); await truncate(join(half,'incoming'),threadSpace*3/4); await utimes(half,new Date(1),new Date(1));
  assert.ok(await exists((await store.settle(half,'half'))!.path));
  const linked=await store.slot(b); await symlink(huge,join(linked,'incoming')); assert.equal(await store.settle(linked,'x'),null); assert.ok(await exists(huge));
});

test('run: the hints name the storage folder only to a thread on a machine', async (t) => {
  const s=await setup(t,'run'), page=await s.page(), machine=s.instructions({id:'e'}), server=s.instructions(null);
  assert.match(machine,/copy it into \$BB_THREAD_STORAGE\/browser-files/);
  assert.doesNotMatch(server,/BB_THREAD_STORAGE|browser-files/); assert.match(server,/no storage folder, so upload accepts only paths that download and pdf returned/);
  for(const text of [machine,server])assert.match(text,/^BrowserOS project profile: Example\..*3 MB per call.*Do not retry an ambiguous action\./);
  assert.match(browserTools.find(tool=>tool.name==='upload')!.description,/if this thread has a machine, copy each file directly into \$BB_THREAD_STORAGE/);
  const answer=await s.call('upload',{page,ref:'e1',file:5}); assert.equal(answer.isError,true); assert.match(all(answer),/provide file or files as text/); assert.doesNotMatch(all(answer),/BB_THREAD_STORAGE/);
});

test('names are plain, and the tools explain the folder', () => {
  assert.equal(plainName('../../etc/a.txt','f'),'a.txt'); assert.equal(plainName('C:\\x\\b.txt','f'),'b.txt'); assert.equal(plainName('..','f'),'_'); assert.equal(plainName('','f'),'f'); assert.equal(plainName(undefined,'f'),'f');
  assert.equal(plainName('a\nb\u202e.txt','f'),'a_b_.txt');
  const started=performance.now(), endless=plainName('a'.repeat(20_000)+'.pdf','f'); assert.ok(performance.now()-started<500); assert.equal(endless,'a'.repeat(236)+'.pdf');
  assert.match(plainName('a'+'😀'.repeat(300)+'.pdf','f'),/^a(😀)+\.pdf$/u);
  const long=plainName('ж'.repeat(300)+'.pdf','f'); assert.ok(Buffer.byteLength(long)<=240 && long.endsWith('ж.pdf'));
  assert.equal(folderName('/s/browser-files/a','/s/'),'a'); assert.equal(folderName('/s/browser-files-2/a','/s'),null); assert.equal(folderName('/s/other/a','/s'),null); assert.equal(folderName('/x',null),null);
  assert.equal(folderName('C:\\s\\browser-files\\a','C:\\s'),'a');
  const text=(name:string)=>browserTools.find(tool=>tool.name===name)!.description;
  assert.match(text('upload'),/\$BB_THREAD_STORAGE\/browser-files.*Other paths are refused.*3 MB/); assert.match(text('download'),/upload accepts it/); assert.match(text('pdf'),/upload accepts/);
});
