// A stand-in for a BrowserOS server that offers only `run`. It really executes the scripts of
// the plugin, against fake tabs, and records every operation that reaches a tab.
import { access, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { runInNewContext } from 'node:vm';
import type { AddressInfo } from 'node:net';

type FakeTab={tabId:number;taskId:string|null;address:string;name:string;profile:string;closed:boolean;values:Record<string,string>;history:string[];at:number};
export type RunCall={session:string;code:string;timeout:number;args:Record<string,unknown>};
class NeoError extends Error {
  code:string; delivery:string;
  constructor(code:string,message:string,delivery='not_sent'){super(message);this.code=code;this.delivery=delivery;}
}
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==','base64');

export class FakeBrowser {
  readonly runs:RunCall[]=[];
  /** Operations on tabs and groups, such as `click e1` or `closeTabGroup g1`. */
  readonly touched:string[]=[];
  readonly methods:string[]=[];
  readonly profiles=new Map([['Example','id-example'],['Default','id-default']]);
  readonly tabs:FakeTab[]=[];
  readonly tasks=new Set<string>();
  /** Task → its work session. BrowserOS starts a new session after a pause. */
  readonly families=new Map<string,string>();
  /** The task that a session's next run starts in: the last one its previous run named. */
  private readonly current=new Map<string,string>();
  /** Ends every `pursue` with a hand-back. */
  handBack=false;
  private works=0; private opened=0; private readonly handed=new Set<string>();
  readonly groups=new Map<string,{groupId:string;windowId:number;title:string;color:string;collapsed:boolean;tabIds:number[]}>();
  readonly windows=new Map<number,number[]>([[1,[]]]);
  /** Session → name of the selected profile. A session without one works in Default. */
  readonly sessions=new Map<string,string|null>();
  tools=['run']; version='0.0.116';
  pdf=Buffer.from('%PDF-1.4 small');
  /** The next download. `saves: false` is a browser that cannot write the copy. */
  download={name:'file.txt',data:Buffer.from('downloaded'),saves:true};
  /** The largest request, as in BrowserOS, and the size of the last one. */
  requestLimit=4*1024*1024; requestSize=0;
  /** What the last file input holds. */
  selected:{name:string;data:string}[]=[];
  readonly outputs=new Map<string,{session:string;data:Buffer}>();
  history:Record<string,object[]>={};
  /** Confirms a selection without applying it. */
  ignoreSelection=false;
  /** Replaces the answer to the next `run` whose script contains the text. */
  intercept:{contains:string;reply?:unknown;drop?:boolean}|null=null;
  clickEffect:((tab:FakeTab,ref:string,page:Record<string,unknown>)=>Promise<void>|void)|null=null;
  /** Five minutes without calls: the transport session stays, the work session behind it changes. */
  idle():void {this.works+=1;this.handed.clear();this.current.clear();}
  private server:Server|null=null; private next=1000; private made=0;

  addTab(address:string,taskId:string|null=null,profile='Example',windowId=1):FakeTab {
    const tab={tabId:this.next++,taskId,address,name:'Title of '+address,profile,closed:false,values:{},history:[address],at:0};
    this.tabs.push(tab); this.windows.get(windowId)!.push(tab.tabId); return tab;
  }
  addGroup(tabIds:number[],title='Group',windowId=1):string {
    const groupId='g'+(++this.made); this.groups.set(groupId,{groupId,windowId,title,color:'grey',collapsed:false,tabIds:[...tabIds]}); return groupId;
  }
  close(tab:FakeTab):void {
    tab.closed=true;
    for(const [id,group] of this.groups){group.tabIds=group.tabIds.filter(item=>item!==tab.tabId);if(!group.tabIds.length)this.groups.delete(id);}
    for(const [id,ids] of this.windows)this.windows.set(id,ids.filter(item=>item!==tab.tabId));
  }

  private page(tab:FakeTab):Record<string,unknown> {
    const touch=(what:string)=>{if(tab.closed)throw new NeoError('page_closed','Target page has been closed');this.touched.push(`${what} @${tab.tabId}`);};
    const dialogs:((dialog:unknown)=>void)[]=[], popups:((page:unknown)=>void)[]=[];
    const go=(address:string)=>{tab.address=address;tab.name='Title of '+address;return address.includes('missing') ? {status:()=>404} : {status:()=>200};};
    const locator=(selector:string)=>({
      first:()=>locator(selector),
      count:async()=>selector==='css=h1' ? 1 : selector.includes('[') ? Promise.reject(new Error('bad selector')) : 0,
      innerText:async()=>{touch('innerText '+selector);return 'Visible text of '+tab.address;},
    });
    const element=(ref:string)=>{
      const known=()=>{if(!/^e[1-9]$/.test(ref))throw new NeoError('element_detached',`locator: ${ref} is not on the page any more; take a new snapshot\nCall log:\n  - waiting for locator('aria-ref=${ref}')\n`);};
      const act=(name:string)=>async()=>{known();touch(`${name} ${ref}`);};
      return {ref,click:async(options:Record<string,unknown>)=>{known();touch(`click ${ref} ${options.button ?? 'left'} ${options.clickCount ?? 1}`);await this.clickEffect?.(tab,ref,page);},
        fill:async(value:string)=>{known();touch(`fill ${ref}`);if(value.includes('reject'))throw new NeoError('fill_failed',`Cannot fill "${value}"`,'unknown');tab.values[ref]=value;},
        inputValue:async()=>tab.values[ref] ?? '',innerText:async()=>tab.values[ref] ?? '',
        hover:act('hover'),focus:act('focus'),check:act('check'),uncheck:act('uncheck'),
        selectOption:async(value:string)=>{known();touch(`select ${ref}`);tab.values[ref]=value;},
        dragTo:async(target:{ref:string})=>{known();touch(`drag ${ref} to ${target.ref}`);},
        setInputFiles:async(files:({name:string;buffer:Buffer}|string)[])=>{
          known();
          // Paths are limited to a folder of the browser; contents are not.
          if(files.some(file=>typeof file==='string'))throw new NeoError('invalid_input','locator.setInputFiles: file path is outside files.readDirs');
          touch(`files ${ref} ${files.length}`);this.selected=(files as {name:string;buffer:Buffer}[]).map(file=>({name:file.name,data:file.buffer.toString()}));
        },
      };
    };
    const move=(step:number)=>async()=>{touch('history');const at=tab.at+step;if(at<0||at>=tab.history.length)return null;tab.at=at;return go(tab.history[at]!);};
    const page:Record<string,unknown>={
      tabId:tab.tabId,taskId:tab.taskId,url:()=>tab.address,isClosed:()=>tab.closed,
      title:async()=>{touch('title');return tab.name;},
      on:(event:string,listener:(value:unknown)=>void)=>{(event==='popup' ? popups : dialogs).push(listener);},
      openPopup:(address:string)=>{const popup=this.page(this.addTab(address,tab.taskId,tab.profile));for(const listener of popups)listener(popup);},
      openDialog:async(type:string,message:string)=>{let result='';for(const listener of dialogs)await listener({type:()=>type,message:()=>message,accept:async(text?:string)=>{result='accepted '+(text ?? '');},dismiss:async()=>{result='dismissed';}});return result;},
      goto:async(address:string)=>{touch('goto '+address);if(address.includes('.invalid'))throw new NeoError('navigation_failed','net::ERR_NAME_NOT_RESOLVED');if(address.endsWith('.zip'))throw new Error('page.goto: Download is starting');tab.history=[...tab.history.slice(0,tab.at+1),address];tab.at=tab.history.length-1;return go(address);},
      goBack:move(-1),goForward:move(1),reload:move(0),
      ariaSnapshot:async(options:Record<string,unknown>={})=>{touch('snapshot '+JSON.stringify(options));return options.delta ? '# changes since your last snapshot of this tab: 1 added, 1 removed\n@@\n+- text: one\n-- text: two' : `- heading "Page" [ref=e1]:\n  - button "Go" [ref=e2]:\n    - text: ${tab.address}`;},
      getByRef:element,locator,
      mouse:{click:async(x:number,y:number)=>touch(`mouse click ${x},${y}`),move:async(x:number,y:number)=>touch(`mouse move ${x},${y}`),down:async()=>touch('mouse down'),up:async()=>touch('mouse up'),wheel:async(x:number,y:number)=>touch(`wheel ${x},${y}`)},
      keyboard:{type:async(text:string)=>{touch('type');if(text.includes('reject'))throw new NeoError('type_failed',`Cannot type "${text}"`,'unknown');},press:async(key:string)=>touch('press '+key)},
      waitForLoadState:async()=>{},screenshot:async()=>{touch('screenshot');return png;},
      pdf:async(options:object)=>{touch('pdf '+JSON.stringify(options));return this.pdf;},
      waitForEvent:async()=>({path:async()=>'/downloads/'+this.download.name,suggestedFilename:()=>this.download.name,
        saveAs:async(path:string)=>{if(!this.download.saves)throw new NeoError('invalid_input','cannot save the download');await access(path.slice(0,path.lastIndexOf('/')));await writeFile(path,this.download.data);}}),
      // The page has its own world: only what a page has, and no `neo`.
      evaluate:async(source:string)=>{touch('evaluate');return await runInNewContext(source,{document:{title:tab.name},setTimeout});},
      close:async()=>{touch('close');this.close(tab);},
    };
    return page;
  }

  private neo(session:string,current:{task:string|null},made:{id:string;kind:string}[]):Record<string,unknown> {
    const profile=this.sessions.get(session) ?? null;
    const pageOf=(id:number)=>this.page(this.tabs.find(tab=>tab.tabId===id)!);
    // As in BrowserOS, a run sees the tabs it opened itself and those that existed before it.
    const known=new Set(this.tabs.map(tab=>tab.tabId));
    const task=(id:string)=>({id,
      pages:()=>this.tabs.filter(tab=>tab.taskId===id && !tab.closed && known.has(tab.tabId)).map(tab=>this.page(tab)),
      newPage:async()=>{const tab=this.addTab('about:blank',id,profile ?? 'Default');known.add(tab.tabId);return pageOf(tab.tabId);},
      close:async()=>{touch(id,'closed');for(const tab of this.tabs)if(tab.taskId===id && !tab.closed)this.close(tab);this.tasks.delete(id);}});
    const family=`${session}/${this.works}`;
    // A new task joins the work session of the task that this run started in, even if that one is over.
    const joins=this.families.get(this.current.get(session) ?? '') ?? family;
    const touch=(id:string,kind:string)=>{const note=made.find(item=>item.id===id);if(!note)made.push({id,kind});else if(kind==='closed')note.kind=kind;};
    // Methods of BrowserOS itself take only tabs of the current work session; page operations take any.
    const check=(ids:number[])=>{for(const id of ids)if(this.families.get(this.tabs.find(tab=>tab.tabId===id)?.taskId ?? '')!==family)throw new NeoError('page_not_in_task',"this tab is not one of your task's tabs");};
    const group=(id:string)=>this.groups.get(id) ?? (()=>{throw new NeoError('group_not_found','No such tab group');})();
    return {
      getProfile:async()=>profile===null ? {bound:false,default:{directory:'Default'}}
        : {bound:true,binding:{browserProfileId:this.profiles.get(profile),name:profile,directory:profile,revision:1},status:{profile:{browserProfileId:this.profiles.get(profile),name:profile},windows:[],placementWindowId:null,error:null}},
      selectProfile:async({name}:{name:string})=>{
        if(!this.profiles.has(name))throw new NeoError('profile_not_found',`No profile is named "${name}"`);
        if(!this.ignoreSelection)this.sessions.set(session,name);return {bound:true,binding:{browserProfileId:this.profiles.get(name),name}};
      },
      createTask:async(name:string)=>{const id=`${name}-${++this.made}`;this.tasks.add(id);this.families.set(id,joins);this.handed.delete(session);current.task=id;touch(id,'created');return task(id);},
      task:async(id:string)=>{if(!this.tasks.has(id))throw new NeoError('task_not_found','No such task');current.task=id;touch(id,'fetched');return task(id);},
      listTabGroups:async()=>({groups:[...this.groups.values()].map(item=>({...item,tabIds:[...item.tabIds]}))}),
      createTabGroup:async({pages,title}:{pages:{tabId:number}[];title:string})=>{const ids=pages.map(page=>page.tabId);check(ids);return {group:this.groups.get(this.addGroup(ids,title))};},
      updateTabGroup:async(id:string,changes:object)=>{check(group(id).tabIds);this.touched.push('updateTabGroup '+id);Object.assign(group(id),changes);},
      addToTabGroup:async(id:string,pages:{tabId:number}[])=>{check(pages.map(page=>page.tabId));this.touched.push('addToTabGroup '+id);group(id).tabIds.push(...pages.map(page=>page.tabId));},
      removeFromTabGroup:async(pages:{tabId:number}[])=>{check(pages.map(page=>page.tabId));for(const item of this.groups.values())item.tabIds=item.tabIds.filter(id=>!pages.some(page=>page.tabId===id));},
      closeTabGroup:async(id:string)=>{check(group(id).tabIds);this.touched.push('closeTabGroup '+id);for(const tabId of [...group(id).tabIds])this.close(this.tabs.find(tab=>tab.tabId===tabId)!);},
      listWindows:async()=>({windows:[...this.windows].map(([windowId,ids])=>({windowId,windowType:'normal',tabCount:ids.length,activeTabId:ids.at(-1),browserProfileId:this.profiles.get(this.tabs.find(tab=>tab.tabId===ids.at(-1))?.profile ?? 'Example')}))}),
      openWindow:async()=>{const windowId=this.windows.size+1;this.windows.set(windowId,[]);const tab=this.addTab('about:blank',current.task,profile ?? 'Default',windowId);this.addGroup([tab.tabId],'New',windowId);return {window:{windowId,windowType:'normal',tabCount:1,activeTabId:tab.tabId}};},
      closeWindow:async(id:number)=>{check(this.windows.get(id)!);this.touched.push('closeWindow '+id);for(const tabId of this.windows.get(id)!)this.close(this.tabs.find(tab=>tab.tabId===tabId)!);this.windows.delete(id);},
      activeTab:async()=>({tab:this.tabs[0] ? {tabId:this.tabs[0].tabId,url:this.tabs[0].address,title:this.tabs[0].name} : null}),
      readMarkdown:async(options:{page:{tabId:number};limit:number})=>{check([options.page.tabId]);const text='# Title\n[More](https://example.com/a_(b)) ![pic](x.png) [More](https://example.com/a_(b))';return {markdown:text.slice(0,options.limit),truncated:text.length>options.limit};},
      recentHistory:async({maxResults}:{maxResults:number})=>{this.touched.push('recentHistory');return {entries:(this.history[profile ?? 'Default'] ?? []).slice(0,maxResults)};},
      readOutput:async({outputId,part,offset,limit}:{outputId:string;part:string;offset:number;limit:number})=>{
        const saved=this.outputs.get(outputId); if(!saved || saved.session!==session || part!=='bytes.pdf')throw new Error('Unknown output part');
        const data=saved.data.subarray(offset,offset+Math.min(limit,65_536)), end=offset+data.length;
        return {data:data.toString('base64'),bytes:data.length,nextOffset:end<saved.data.length ? end : null};
      },
      consoleHistory:async({page}:{page:{tabId:number}})=>{check([page.tabId]);return ['error: boom'];},
      annotatedScreenshot:async({page}:{page:{tabId:number}})=>{check([page.tabId]);return {image:png,labels:[{n:1,role:'button',name:'Go',x:10,y:20,width:30,height:40}]};},
      pursue:async({page,...request}:Record<string,unknown>)=>{
        check([(page as {tabId:number}).tabId]);
        if(this.handed.has(session))return {outcome:'handed_back',status:'already_handed_back',said:'neo already handed this task back'};
        this.touched.push('pursue');
        if(this.handBack){this.handed.add(session);return {outcome:'handed_back',status:'proof_required',said:String(request.goal)};}
        return {outcome:'completed',status:'done',said:String(request.goal)};},
    };
  }

  async execute(session:string,code:string):Promise<{content:{type:string;text?:string}[];isError:boolean;_meta:object}> {
    const made:{id:string;kind:string}[]=[], before=this.touched.length;
    const forbidden=new Proxy({},{get:()=>{throw new Error('the built-in page was touched');}});
    const context={pages:()=>{this.touched.push('context.pages');const profile=this.sessions.get(session) ?? 'Default';return this.tabs.filter(tab=>!tab.closed && tab.profile===profile).map(tab=>this.page(tab));}};
    const Script=Object.getPrototypeOf(async()=>{}).constructor;
    const meta=(more:object)=>({'com.browseros.neo/run':{id:'run',status:'ok',effects:'done',unknown:[],tasks:made,...more}});
    try {
      const value=await new Script('page','context','browser','neo',code)(forbidden,context,{},this.neo(session,{task:null},made));
      const images:{type:string;data:string;mimeType:string}[]=[];
      const shown=JSON.stringify(value,(_key,item)=>{
        if(item?.type!=='Buffer')return item;
        const data=Buffer.from(item.data);
        // Pictures are shown; any other file is kept for the session and named in the value.
        if(data.subarray(0,5).toString()==='%PDF-'){const outputId='o'+(++this.made);this.outputs.set(outputId,{session,data});return {outputId,part:'bytes.pdf',bytes:data.length,mimeType:'application/pdf'};}
        images.push({type:'image',data:Buffer.from(item.data).toString('base64'),mimeType:'image/png'}); return `[image at content[${images.length}] (image/png)]`;
      }) ?? 'null';
      if(Buffer.byteLength(shown)>256*1024)throw new NeoError('result_too_large','The result is too large');
      return {content:[{type:'text',text:shown},...images,{type:'text',text:'Tip: a vendor hint'}],isError:false,_meta:meta({})};
    } catch(e) {
      const error=e as NeoError, shape={owner:'script',code:error.code ?? 'script_error',message:error.message,delivery:error.delivery ?? null};
      return {content:[{type:'text',text:`${shape.owner} / ${shape.code}: ${shape.message}`}],isError:true,_meta:meta({status:'error',effects:this.touched.slice(before).some(item=>/^(update|addTo|close)/.test(item)) ? 'done' : 'none',error:shape})};
    } finally {
      for(const {id,kind} of made)if(kind!=='closed')this.current.set(session,id);else if(this.current.get(session)===id)this.current.delete(session);
    }
  }

  async start():Promise<string> {
    this.server=createServer(async(request,response)=>{
      const parts:Buffer[]=[];for await(const part of request)parts.push(part);
      const text=Buffer.concat(parts).toString(); this.requestSize=Buffer.byteLength(text);
      if(this.requestSize>this.requestLimit){response.writeHead(413);return response.end();}
      const body=JSON.parse(text) as {id?:number;method:string;params?:{name?:string;arguments?:{code:string;timeout:number}}};
      const session=request.headers['mcp-session-id'] as string|undefined;
      this.methods.push(body.method);
      const send=(result:unknown,extra:Record<string,string>={})=>{response.writeHead(200,{'content-type':'application/json',...extra});response.end(JSON.stringify({jsonrpc:'2.0',id:body.id,...result as object}));};
      if(body.method==='initialize') {
        const id='session-'+(++this.opened); this.sessions.set(id,null);
        return send({result:{protocolVersion:'2025-03-26',serverInfo:{name:'browseros-neo',version:this.version}}},{'mcp-session-id':id});
      }
      if(!session || !this.sessions.has(session)){response.writeHead(404);return response.end();}
      if(body.id===undefined){response.writeHead(202);return response.end();}
      if(body.method==='tools/list')return send({result:{tools:this.tools.map(name=>({name}))}});
      if(body.params?.name!=='run' || !this.tools.includes('run'))return send({error:{code:-32602,message:`Unknown tool ${body.params?.name}`}});
      const {code,timeout}=body.params.arguments!, literal=/const A = JSON\.parse\((".*")\);\n/.exec(code);
      this.runs.push({session,code,timeout,args:literal ? JSON.parse(JSON.parse(literal[1]!)) : {}});
      const special=this.intercept;
      if(special && code.includes(special.contains)) {
        this.intercept=null;
        if(special.drop)return request.socket.destroy();
        return send({result:special.reply});
      }
      send({result:await this.execute(session,code)});
    });
    await new Promise<void>(done=>this.server!.listen(0,'127.0.0.1',done));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/mcp`;
  }
  async stop():Promise<void> {this.server?.closeAllConnections();await new Promise(done=>this.server?.close(done));}
}
