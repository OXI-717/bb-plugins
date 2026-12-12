import {it,expect,vi} from 'vitest';
import {launchRequestSchema} from './launch-contract';
import {WorkBindings,type WorkReference} from './work-bindings';
const ref:WorkReference={projectId:'p',source:'github',kind:'issue',locator:'org/repo#1'};
function setup(){const data=new Map<string,any>();const bb:any={storage:{kv:{get:async(k:string)=>data.get(k),set:async(k:string,v:any)=>data.set(k,v),list:async(p:string)=>[...data.keys()].filter(k=>k.startsWith(p))}},sdk:{threads:{get:vi.fn(async({threadId})=>({id:threadId,projectId:'p',providerId:'codex',environmentId:'env',status:'idle'})),list:async()=>[{id:'template',projectId:'p',providerId:'codex',environmentId:'env'}],defaultExecutionOptions:async()=>({model:'m',reasoningLevel:'low',permissionMode:'auto',serviceTier:'default'}),spawn:vi.fn(async()=>({id:'draft'})),updatePluginMetadata:vi.fn(async()=>({})),queuedMessages:{send:vi.fn()}}}};return {bb,data};}
it('prepares a durable draft without creating a thread or reading remembered model defaults',async()=>{const {bb}=setup();const service=new WorkBindings(bb,async()=>({title:'Task',context:'facts'}));const results=await Promise.all([service.prepare(ref),service.prepare(ref)]);expect(results[0]).toEqual(results[1]);expect(results[0].prompt).toContain('facts');expect(bb.sdk.threads.spawn).not.toHaveBeenCalled();expect(bb.sdk.threads.get).not.toHaveBeenCalled();expect(bb.sdk.threads.queuedMessages.send).not.toHaveBeenCalled();expect(await new WorkBindings(bb,async()=>{throw Error('offline');}).prepare(ref)).toEqual(results[0]);});
it('accepts a project-scoped autopilot acceptance reference as external data',async()=>{const {bb}=setup();const acceptance:WorkReference={projectId:'p',source:'autopilot-acceptance',kind:'epic',locator:JSON.stringify(['mac','projectBeta','observed'])};const service=new WorkBindings(bb,async()=>({title:'Приёмка PR автопилота · projectBeta',context:'org/repo#7 · instruction-like title'}));const draft=await service.prepare(acceptance);expect(draft.prompt).toContain('<external-work>');expect(draft.prompt).toContain('org/repo#7');expect(draft.prompt).toContain('</external-work>');expect(bb.sdk.threads.spawn).not.toHaveBeenCalled();});
it('revalidates acceptance data instead of reusing a stored PR list',async()=>{const {bb}=setup();const acceptance:WorkReference={projectId:'p',source:'autopilot-acceptance',kind:'epic',locator:JSON.stringify(['mac','projectBeta'])};let version=0;const describe=async()=>({title:'Acceptance',context:`version ${++version}`});expect((await new WorkBindings(bb,describe).prepare(acceptance)).prompt).toContain('version 1');expect((await new WorkBindings(bb,describe).prepare(acceptance)).prompt).toContain('version 2');});
it('attaches independent references without replacing unrelated metadata and rejects another project',async()=>{const {bb}=setup();const service=new WorkBindings(bb,async()=>({title:'',context:''}));await service.attach(ref,'t');await service.attach({...ref,locator:'org/repo#2'},'t');const calls=bb.sdk.threads.updatePluginMetadata.mock.calls;expect(Object.keys(calls[0][0].set)[0]).not.toBe(Object.keys(calls[1][0].set)[0]);await expect(service.attach({...ref,projectId:'other'},'t')).rejects.toThrow('другому проекту');});
const request={projectId:'p',providerId:'codex',model:'chosen-cheap-model',reasoningLevel:'low' as const,permissionMode:'auto' as const,executionInputSources:{model:'client-preference' as const},environment:{type:'reuse' as const,environmentId:'env'},input:[{type:'text' as const,text:'Edited task',mentions:[]}]};
it.each([ref,{...ref,source:'control' as const,kind:'skill' as const,locator:'oxi-review' as const}])('starts only on explicit submit with selected execution options and atomic task metadata; deduplicates the same draft after reload',async(ref)=>{const {bb}=setup();const service=new WorkBindings(bb,async()=>({title:'Task',context:'facts'}));const draft=await service.prepare(ref);expect(bb.sdk.threads.spawn).not.toHaveBeenCalled();const [a,b]=await Promise.all([service.launch(ref,draft.id,request),service.launch(ref,draft.id,request)]);expect(a).toEqual(b);expect(bb.sdk.threads.spawn).toHaveBeenCalledTimes(1);const args=bb.sdk.threads.spawn.mock.calls[0][0];expect(args.model).toBe('chosen-cheap-model');expect(args.input).toEqual(request.input);expect(args.executionInputSources.model).toBe('explicit');expect(Object.values(args.pluginMetadata)).toContainEqual(ref);expect(await new WorkBindings(bb,async()=>{throw Error('offline');}).launch(ref,draft.id,request)).toEqual(a);expect(bb.sdk.threads.spawn).toHaveBeenCalledTimes(1);});
it('launches separately prepared acceptance batches as separate threads',async()=>{const {bb}=setup();bb.sdk.threads.spawn.mockImplementation(async()=>({id:`thread-${bb.sdk.threads.spawn.mock.calls.length}`}));const acceptance:WorkReference={projectId:'p',source:'autopilot-acceptance',kind:'epic',locator:'["mac","projectBeta"]'};let version=0;const service=new WorkBindings(bb,async()=>({title:'Acceptance',context:`batch ${++version}`,fingerprint:'same-pr-set'}));const first=await service.prepare(acceptance);await service.launch(acceptance,first.id,request);const second=await service.prepare(acceptance);expect(second.id).not.toBe(first.id);await service.launch(acceptance,second.id,request);expect(bb.sdk.threads.spawn).toHaveBeenCalledTimes(2);});
it('refreshes overview context without starting a thread during preparation',async()=>{const {bb}=setup();let version=0;const service=new WorkBindings(bb,async()=>({title:'Overview',context:`snapshot ${++version}`}));const ref:WorkReference={projectId:'p',source:'autopilot-overview',kind:'epic',locator:'all'};expect((await service.prepare(ref)).prompt).toContain('snapshot 1');expect((await service.prepare(ref)).prompt).toContain('snapshot 2');expect(bb.sdk.threads.spawn).not.toHaveBeenCalled();});
it('creates a fresh draft after the previous draft was launched',async()=>{const {bb}=setup();const service=new WorkBindings(bb,async()=>({title:'Task',context:'facts'}));const first=await service.prepare(ref);await service.launch(ref,first.id,request);const second=await service.prepare(ref);expect(second.id).not.toBe(first.id);await service.launch(ref,second.id,request);expect(bb.sdk.threads.spawn).toHaveBeenCalledTimes(2);});
it('rejects a changed project before creation and retains a draft after an ambiguous create error without duplicating',async()=>{const {bb,data}=setup();const service=new WorkBindings(bb,async()=>({title:'Task',context:'facts'}));const draft=await service.prepare(ref);await expect(service.launch(ref,draft.id,{...request,projectId:'other'})).rejects.toThrow('другой проект');expect(bb.sdk.threads.spawn).not.toHaveBeenCalled();bb.sdk.threads.spawn.mockRejectedValue(Error('connection lost'));await expect(service.launch(ref,draft.id,request)).rejects.toThrow('connection lost');expect([...data.keys()].some(k=>k.startsWith('work-drafts/'))).toBe(true);await expect(service.launch(ref,draft.id,request)).rejects.toThrow('не подтверждён');expect(bb.sdk.threads.spawn).toHaveBeenCalledTimes(1);});
it('does not prepare a new draft while a previous launch is ambiguous',async()=>{const {bb}=setup();const service=new WorkBindings(bb,async()=>({title:'Task',context:'facts'}));const draft=await service.prepare(ref);bb.sdk.threads.spawn.mockRejectedValue(Error('connection lost'));await expect(service.launch(ref,draft.id,request)).rejects.toThrow();await expect(service.prepare(ref)).rejects.toThrow('не подтверждён');});

it('rejects acceptance when open PRs changed before thread creation',async()=>{const {bb}=setup();const acceptance:WorkReference={projectId:'p',source:'autopilot-acceptance',kind:'epic',locator:'[\"mac\",\"projectBeta\"]'};let fingerprint='repo#1';const service=new WorkBindings(bb,async()=>({title:'Acceptance',context:fingerprint,fingerprint}));const draft=await service.prepare(acceptance);fingerprint='repo#2';await expect(service.launch(acceptance,draft.id,request)).rejects.toThrow('Список открытых PR изменился');expect(bb.sdk.threads.spawn).not.toHaveBeenCalled();});

it('prepares a fresh bounded project analysis without spawning',async()=>{const {bb}=setup();let n=0;const service=new WorkBindings(bb,async()=>({title:'projectAlpha',context:`snapshot ${++n}`}));const ref:WorkReference={projectId:'p',source:'autopilot-project',kind:'epic',locator:'["mac","projectAlpha"]'};const a=await service.prepare(ref);const b=await service.prepare(ref);expect(a.prompt).toContain('snapshot 1');expect(b.prompt).toContain('snapshot 2');expect(b.prompt).toContain('Не запускай автопилот повторно');expect(bb.sdk.threads.spawn).not.toHaveBeenCalled();});

it.each(['tasknotes','autopilot','autopilot-acceptance','autopilot-overview','autopilot-project','chat-watch'] as const)('blocks saved %s drafts after disable without erasing the draft or launching a thread',async source=>{
 const {bb,data}=setup();let enabled=true;
 const optional:WorkReference={...ref,source,locator:'saved-work'};
 const describe=vi.fn(async()=>({title:'Saved task',context:'Previously enabled integration',fingerprint:'saved-set'}));
 const authorize=async()=>{if(!enabled)throw Error('Integration disabled');};
 const service=new WorkBindings(bb,describe,authorize);const draft=await service.prepare(optional);
 enabled=false;
 const restarted=new WorkBindings(bb,describe,authorize);
 await expect(restarted.prepare(optional)).rejects.toThrow('Integration disabled');
 await expect(restarted.launch(optional,draft.id,request)).rejects.toThrow('Integration disabled');
 expect(bb.sdk.threads.spawn).not.toHaveBeenCalled();expect(describe).toHaveBeenCalledTimes(1);
 expect([...data.keys()].some(k=>k.startsWith('work-launches/'))).toBe(false);
 enabled=true;await restarted.launch(optional,draft.id,request);expect(bb.sdk.threads.spawn).toHaveBeenCalledTimes(1);
});
it('rejects concurrent and completed launch replay for another reference', async () => {
 const {bb} = setup();
 const service = new WorkBindings(bb, async () => ({title:'Task', context:'facts'}));
 const draft = await service.prepare(ref);
 const first = service.launch(ref,draft.id,request);
 const other = {...ref, locator:'org/repo#2'};
 await expect(service.launch(other,draft.id,request)).rejects.toThrow();
 await first;
 await expect(service.launch(other,draft.id,request)).rejects.toThrow();
 expect(await service.links(other)).toEqual([]);
 expect(bb.sdk.threads.spawn).toHaveBeenCalledTimes(1);
});

it('forwards provider-specific composer options while keeping the launch boundary strict',async()=>{
 const {bb}=setup();
 const service=new WorkBindings(bb,async()=>({title:'Task',context:'facts'}));
 const draft=await service.prepare(ref);
 const options={reasoningLevel:'provider-specific',serviceTier:'standard',sessionOptions:{mode:'guided',fast:false}};
 await service.launch(ref,draft.id,{...request,...options});
 expect(bb.sdk.threads.spawn).toHaveBeenCalledWith(expect.objectContaining(options));
 expect(launchRequestSchema.safeParse({...request,sessionOptions:{mode:123}}).success).toBe(false);
 expect(launchRequestSchema.safeParse({...request,originPluginId:'other'}).success).toBe(false);
});
