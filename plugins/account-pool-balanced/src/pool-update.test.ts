import {chmod,rename,symlink} from 'node:fs/promises';
import {ManagementAccess} from './management-access.js';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createFakePluginHost} from '@get-bb/plugin-sdk/testing';
import {cp,mkdtemp,mkdir,writeFile,rm,readFile,stat} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {afterEach,it,expect,vi} from 'vitest';
import {PoolUpdate} from './pool-update.js';

const cleanup:Array<()=>Promise<void>>=[];
afterEach(async()=>{for(const fn of cleanup.splice(0))await fn();});
async function fixture({packaged = false} = {}) {
  const root=await mkdtemp(path.join(tmpdir(),'pool-update-'));
  cleanup.push(()=>rm(root,{recursive:true,force:true}));
  const checkout=path.join(root,'checkout'), dataDir=path.join(root,'state');
  const pluginRoot=path.join(checkout,'plugins','pool');
  const scripts=path.join(pluginRoot,'scripts');
  await mkdir(pluginRoot,{recursive:true});
  if (packaged) {
    await cp(new URL('../scripts',import.meta.url),scripts,{recursive:true});
  } else {
    await mkdir(scripts);
    for(const name of ['upgrade-pool.sh','upgrade_pool.py','pool_session_pause.py','upgrade_pool_sandbox.py'])
      await writeFile(path.join(scripts,name),'# synthetic updater; never executed\n');
    await writeFile(path.join(scripts,'upgrade-pool.sh'),'# synthetic updater\nexec python3 "$(dirname "$0")/upgrade_pool.py" "$@"\n');
    await writeFile(path.join(scripts,'upgrade_pool.py'),'# synthetic updater\nfrom pool_session_pause import result\nprint(result)\n');
    await writeFile(path.join(scripts,'pool_session_pause.py'),'# synthetic updater\nresult = "MODULES_OK"\n');
  }
  let terminal={id:'terminal-one',status:'running',exitCode:null as number|null};
  const create=vi.fn(async(_input:unknown)=>terminal);
  const output=vi.fn(async()=>({chunks:[] as Array<{dataBase64:string;seq:number}>,nextSeq:0,truncated:false}));
  const host=createFakePluginHost({pluginId:'account-pool',dataDir,sdk:{
    system:{config:async()=>({primaryHostId:'host-one'})},
    plugins:{list:async()=>({plugins:[{id:'account-pool',enabled:true,rootDir:pluginRoot},{id:'pool-maintenance',enabled:true}]})},
    terminals:{create,get:async()=>terminal,list:async()=>({sessions:[]}),output},
  }});
  cleanup.push(()=>host.harness.lifecycle.dispose());
  return {host,create,output,pluginRoot,scripts,checkout,dataDir,controller:new PoolUpdate(host.bb),exit:(exitCode:number)=>{terminal={...terminal,status:'exited',exitCode};}};
}
it('starts exactly one BB-owned machine terminal and follows it across plugin reload',async()=>{
  const f=await fixture();
  const [first,second]=await Promise.all([f.controller.start(),f.controller.start()]);
  expect(first).toEqual(second);expect(f.create).toHaveBeenCalledTimes(1);
  expect(f.create.mock.calls[0]?.[0]).toMatchObject({scope:{kind:'host_path',hostId:'host-one',cwd:path.join(f.dataDir,'plugins','account-pool','updates','operationId' in first ? first.operationId : '')},start:{mode:'command',command:expect.stringContaining('--drain-sessions --drain-timeout 2400 --operator-key-file')}});
  expect((f.create.mock.calls[0]?.[0] as {start:{command:string}}).start.command).not.toContain('--pause-sessions');
  const reloaded=new PoolUpdate(f.host.bb);
  expect(await reloaded.start()).toEqual(first);expect(f.create).toHaveBeenCalledTimes(1);
  f.exit(0);expect(await reloaded.status()).toMatchObject({state:'succeeded',terminalId:'terminal-one'});
});
it('retains an ambiguous creation receipt and never dispatches another updater',async()=>{
  const f=await fixture();
  f.create.mockRejectedValueOnce(Error('lost reply'));
  expect(await f.controller.start()).toMatchObject({state:'unknown',terminalId:null});
  expect(await new PoolUpdate(f.host.bb).start()).toMatchObject({state:'unknown',terminalId:null});
  expect(f.create).toHaveBeenCalledTimes(1);
});
it('does not report a failed updater as success',async()=>{
  const f=await fixture();await f.controller.start();f.exit(1);
  expect(await f.controller.status()).toMatchObject({state:'failed'});
  expect(f.output).not.toHaveBeenCalled();
});

it('reports and retains an already-current result even when the updater line spans chunks', async () => {
  const f = await fixture();
  f.output.mockImplementationOnce(async () => ({
    chunks: ['Installed 0.4.96\r\nAlready up', ' to date.\r\n'].map((part, seq) => ({
      dataBase64: Buffer.from(part).toString('base64'), seq,
    })),
    nextSeq: 2,
    truncated: false,
  }));
  await f.controller.start();
  f.exit(0);
  expect(await f.controller.status()).toMatchObject({state: 'succeeded', alreadyCurrent: true});
  expect(await new PoolUpdate(f.host.bb).status()).toMatchObject({state: 'succeeded', alreadyCurrent: true});
  expect(f.output).toHaveBeenCalledTimes(1);
});

it('retains executable inputs and a usable cwd after BB removes the old source checkout',async()=>{
  const f=await fixture();const operation=await f.controller.start();
  const cwd=path.join(f.dataDir,'plugins','account-pool','updates','operationId' in operation ? operation.operationId : '');
  const input=f.create.mock.calls[0]![0] as {scope:{cwd:string};start:{command:string}};
  await rm(f.checkout,{recursive:true,force:true});
  const result=await promisify(execFile)('/bin/bash',[path.join(input.scope.cwd,'upgrade-pool.sh'),'--drain-sessions'],{cwd:input.scope.cwd,timeout:5000});
  expect(result.stdout.trim()).toBe('MODULES_OK');
  expect(input.scope.cwd).toBe(cwd);expect(input.start.command).toContain(path.join(cwd,'upgrade-pool.sh'));
  expect(input.start.command).not.toContain(f.checkout);
  for(const name of ['upgrade-pool.sh','upgrade_pool.py','pool_session_pause.py','upgrade_pool_sandbox.py']){
    expect(await readFile(path.join(cwd,name),'utf8')).toContain('synthetic updater');
    expect((await stat(path.join(cwd,name))).mode&0o777).toBe(0o600);
  }
});

it('runs the UI-emitted natural drain command with a fixed private operator file and no credential bytes in argv',async()=>{
  const f=await fixture();
  const keyFile=path.join(f.dataDir,'plugins','account-pool','secrets','accounts','management','operator.env');
  await mkdir(path.dirname(keyFile),{recursive:true});
  const fixtureValue='synthetic-private-value';
  await writeFile(keyFile,fixtureValue,{mode:0o600});
  await writeFile(path.join(f.scripts,'upgrade_pool.py'),`import argparse\nfrom pathlib import Path\np=argparse.ArgumentParser()\np.add_argument('--drain-sessions',action='store_true')\np.add_argument('--drain-timeout',type=int)\np.add_argument('--operator-key-file',required=True)\na=p.parse_args()\nassert a.drain_sessions and a.drain_timeout==2400\nassert Path(a.operator_key_file).read_text()=='synthetic-private-value'\nprint('MANAGED_UPDATE_OK')\n`);
  let stdout='';
  f.create.mockImplementationOnce(async(raw)=>{
    const input=raw as {scope:{cwd:string};start:{command:string}};
    expect(input.start.command).toContain(keyFile);
    expect(input.start.command).not.toContain(fixtureValue);
    stdout=(await promisify(execFile)('/bin/bash',['-c',input.start.command],{cwd:input.scope.cwd,timeout:5000})).stdout;
    return {id:'terminal-one',status:'running',exitCode:null};
  });
  await f.controller.start();
  expect(stdout.trim()).toBe('MANAGED_UPDATE_OK');
  f.exit(0);
  expect(await f.controller.status()).toMatchObject({state:'succeeded'});
});

it('runs the packaged updater sandbox from a sparse checkout even after its source disappears',async()=>{
  const f=await fixture({packaged:true});
  await expect(stat(path.join(f.checkout,'scripts'))).rejects.toMatchObject({code:'ENOENT'});
  const operation=await f.controller.start();
  expect(operation).toMatchObject({state:'running'});
  const input=f.create.mock.calls[0]![0] as {scope:{cwd:string};start:{command:string}};
  await rm(f.checkout,{recursive:true,force:true});
  const result=await promisify(execFile)('/bin/bash',[path.join(input.scope.cwd,'upgrade-pool.sh'),'--sandbox'],{cwd:input.scope.cwd,timeout:10000});
  expect(result.stdout).toContain('SANDBOX PASS');
});

it('reports an incomplete package without creating a launch receipt or a terminal',async()=>{
  const f=await fixture();
  await rm(path.join(f.scripts,'pool_session_pause.py'));
  expect(await f.controller.start()).toEqual({error:'updater-unavailable'});
  expect(await f.controller.status()).toBeNull();
  expect(f.create).not.toHaveBeenCalled();
});

it('freezes pause with only the fixed operator key and refuses cancellation',async()=>{
  const f=await fixture({packaged:true});
  const result=await f.controller.start({mode:'pause'});
  if ('error' in result) throw Error(result.error);
  const input=f.create.mock.calls[0]![0] as {scope:{cwd:string};start:{command:string}};
  expect(input.start.command).toContain('--pause-sessions --operator-key-file');
  expect(input.start.command).not.toContain('--drain-sessions');
  expect(input.start.command).toContain(path.join(f.dataDir,'plugins',f.host.bb.pluginId,'secrets','accounts','management','operator.env'));
  expect(result.mode).toBe('pause');
  expect(await f.controller.start(null)).toEqual(result);
  expect(await f.controller.start({mode:'pause'})).toEqual(result);
  expect(f.create).toHaveBeenCalledOnce();
  expect(await f.controller.cancel(result.operationId)).toEqual({requested:false});
});

it('binds wait cancellation to a private per-operation file across reloads, never to log text',async()=>{
  const f=await fixture();
  const result=await f.controller.start(null);
  if ('error' in result) throw Error(result.error);
  const root=(f.create.mock.calls[0]![0] as {scope:{cwd:string}}).scope.cwd;
  const progress={phase:'sessions',activeBB:2,warmAGY:1,backgroundAGY:1,transportBusy:true,uncertainAGY:0,modelRequests:3,seconds:9};
  const save=(name:string,text:string)=>writeFile(path.join(root,name),text,{mode:0o600});
  await save('update.log','private');
  await save('progress.json',JSON.stringify({...progress,detail:'private'}));
  await save('waiting','');
  expect(await f.controller.cancel(result.operationId)).toEqual({requested:false});
  await save('progress.json',JSON.stringify(progress));
  const file=path.join(root,'progress.json');
  await chmod(file,0o644);
  expect(await f.controller.cancel(result.operationId)).toEqual({requested:false});
  await chmod(file,0o600);
  await rename(file,path.join(root,'sample'));
  await symlink('sample',file);
  expect(await f.controller.cancel(result.operationId)).toEqual({requested:false});
  await rename(path.join(root,'sample'),file);
  const other=new PoolUpdate(f.host.bb);
  expect(await other.status()).toMatchObject({progress,cancellable:true});
  expect(await other.cancel('11111111-1111-4111-8111-111111111111')).toEqual({requested:false});
  const requests=await Promise.all([f.controller.cancel(result.operationId),other.cancel(result.operationId)]);
  expect(requests.filter(r=>r.requested)).toHaveLength(1);
  expect(await other.status()).toMatchObject({state:'running',cancellable:false,cancelRequested:true});
  f.exit(1);
  expect(await other.status()).toMatchObject({state:'failed'});
});

it.each(['cancel','seal'] as const)('uses the frozen Python control protocol and management file for %s',async winner=>{
  const f=await fixture({packaged:true});
  const data=path.join(f.dataDir,'plugins',f.host.bb.pluginId);
  const management=path.join(data,'secrets','accounts','management');
  const access=new ManagementAccess(management);
  await access.initialize();
  cleanup.push(async()=>access.close());
  const result=await f.controller.start({mode:'drain'});
  if ('error' in result) throw Error(result.error);
  const input=f.create.mock.calls[0]![0] as {scope:{cwd:string};start:{command:string}};
  const root=input.scope.cwd;
  expect(input.start.command).toContain('BB_POOL_UPDATE_ID='+result.operationId);
  expect(input.start.command).toContain(path.join(management,'operator.env'));
  await rename(f.checkout,f.checkout+'-moved');
  const python=(code:string)=>promisify(execFile)('python3',['-c',code],{
    cwd:root,env:{...process.env,BB_POOL_UPDATE_ID:result.operationId},timeout:5000,
  });
  await python(`
from pathlib import Path
import upgrade_pool as u
data=Path.cwd().parents[1]
def rpc(method, payload):
    assert method=='management.unlock' and payload['scope']=='manage'
    return {'token':'fixture'}
u.management_rpc=rpc
assert u.issue_grant(data/'secrets'/'accounts'/'management'/'operator.env')=='fixture'
gate=u.UpdateWait(u.frozen_root(data),lambda _:None)
gate.report('models',[],[{'kind':'catalog','state':'active'}],1,2)
if '${winner}'=='seal': gate.seal()
`);
  expect((await stat(path.join(root,'progress.json'))).mode&0o777).toBe(0o600);
  expect(await f.controller.status()).toMatchObject({progress:{backgroundAGY:1,modelRequests:1,transportBusy:true}});
  expect(await f.controller.cancel(result.operationId)).toEqual({requested:winner==='cancel'});
  if(winner==='cancel'){
    await python(`
import upgrade_pool as u
from pathlib import Path
gate=u.UpdateWait(Path.cwd(),print)
gate.opened=True
try: gate.seal()
except u.WaitCancelled: pass
else: raise AssertionError()
`);
    await rename(path.join(root,'progress.json'),path.join(root,'unavailable'));
    f.exit(20);
    expect(await f.controller.status()).toMatchObject({state:'cancelled'});
    expect(f.output).not.toHaveBeenCalled();
  }
});
