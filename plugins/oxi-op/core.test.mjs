import {OpError} from './dist/test/errors.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {provisionProjectVault,storeCredential,serviceEnvironment,runProcess,readOperationBindings,executeOperationBindings,issueServiceAccounts,probeServiceScope,listVaultKeys,execWithKeys,keyReader,runCommand,withTemplateFile,concealOutput,overviewVaults,runOwnedProcess,execResolved,runTidy,brokerRunner,commandPath,programAvailable,parseEnv,importFiles,replaceWithReferences,archiveTarget,moveNoClobber,prepareMigrationVault,readMigrationFile,importMigrationPayload,hashMigrationTarget,applyMigrationReference} from './dist/test/core.js';
import {resolveRoute,MIGRATION_ENV_MAX_BYTES,MIGRATION_DOCUMENT_MAX_BYTES} from './dist/test/contract.js';
import {readFileSync} from 'node:fs';
import {mkdtemp, realpath, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {experimental_createHostEntryHarness} from '@get-bb/plugin-sdk/testing/host';
import hostEntry from './dist/test/host.js';
// Both platforms pass a private template file.
const templateOf=(args,input)=>{const path=args[args.indexOf('--template')+1];return JSON.parse(path==='/dev/stdin'?input:readFileSync(path,'utf8'));};
const route={projectId:'example-project',hostId:'example-host',vaultId:'example-vault',tokenEnvironment:'EXAMPLE_TOKEN'};
test('unknown and duplicate projects fail closed',()=>{
 assert.throws(()=>resolveRoute([route],'other'));
 assert.throws(()=>resolveRoute([route,route],route.projectId));
 assert.throws(()=>resolveRoute([{...route,authentication:'desktop'}],route.projectId));
 assert.equal(resolveRoute([route],route.projectId).requireApproval,true);
});
test('missing profile explains same-project configuration without leaking other routes',()=>{
 const routes=[{...route,profile:'admin'},{...route,projectId:'other-project',profile:'other-private-profile'}];
 assert.throws(()=>resolveRoute(routes,route.projectId),e=>e.message.includes('"admin"') && !e.message.includes('other-private-profile') && e.message.includes('Do not use macOS Keychain'));
 assert.throws(()=>resolveRoute(routes,'unknown'),e=>e.message.includes('Configured profiles for this project: []') && !e.message.includes('"admin"'));
});
test('password stays out of argv and separate get verifies it',async()=>{
 let stored;const calls=[];
 const runner=async(bin,args,env,input)=>{calls.push({args,input});if(args[1]==='list')return '[]';if(args[1]==='template')return JSON.stringify({category:'LOGIN',fields:[{id:'username',label:'username',type:'STRING',purpose:'USERNAME'},{id:'password',label:'password',type:'CONCEALED',purpose:'PASSWORD'}]});if(args[1]==='create'){stored=templateOf(args,input);assert.equal(stored.fields[1].purpose,'PASSWORD');return JSON.stringify({id:'example-item'});}return JSON.stringify({...stored,id:'example-item',vault:{id:'example-vault'}});};
 assert.equal((await storeCredential(runner,{},'example-vault','Example','user','synthetic-value')).verified,true);
 assert.equal(calls.length,4);assert(!JSON.stringify(calls.map(x=>x.args)).includes('synthetic-value'));assert(calls[3].args.includes('--reveal'));
});
test('retry recovers matching item without duplicate write',async()=>{
 const runner=async(_b,args)=>args[1]==='list'?JSON.stringify([{id:'example-item',title:'Example'}]):JSON.stringify({id:'example-item',vault:{id:'vault'},title:'Example',category:'LOGIN',fields:[{id:'username',value:'user'},{id:'password',value:'synthetic'}]});
 assert.equal((await storeCredential(runner,{},'vault','Example','user','synthetic')).itemId,'example-item');
 await assert.rejects(storeCredential(runner,{},'vault','Example','user','different'),/differs/);
});
test('CLI errors cannot disclose sensitive output',async()=>{
 await assert.rejects(storeCredential(async()=>{throw Error('synthetic-sensitive-output');},{},'v','t','u','p'),e=>!e.message.includes('synthetic-sensitive-output'));
});
test('host store transports known failure stages as safe data and verifies successful read-back',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'example-store-'));
 t.after(()=>rm(directory,{recursive:true,force:true}));
 const binary=join(directory,'example-op');
 await writeFile(binary,'#!'+process.execPath+'\n'+`
 (async()=>{
 const args=process.argv.slice(2), title=args[args.indexOf('--vault')+1];
 let input='';for await(const chunk of process.stdin)input+=chunk;
 if(args[1]==='list') console.log('[]');
 else if(args[1]==='template') console.log(JSON.stringify({category:'LOGIN',fields:[{id:'username',label:'username'},{id:'password',label:'password'}]}));
 else if(args[1]==='create') {
   if(title==='fail-create'){console.error('synthetic-sensitive-output');process.exit(1);}
   console.log(JSON.stringify({id:'example-item'}));
 } else console.log(JSON.stringify({id:'example-item',vault:{id:title},title:'Example',category:'LOGIN',fields:[{id:'username',value:'example'},{id:'password',value:title==='wrong-value'?'different':'synthetic-value'}]}));
 })().catch(()=>process.exit(2));
 `,{mode:0o700});
 const h=experimental_createHostEntryHarness(hostEntry);t.after(()=>h.experimental_dispose());
 for(const vaultId of ['fail-create','wrong-value','success']) {
  const result=await h.experimental_call('store',{route:{...route,vaultId,opBinary:binary,tokenEnvironment:undefined,tokenSetting:'projectServiceAccounts'},serviceAccountToken:'synthetic-service-token',title:'Example',username:'example',password:'synthetic-value'});
  assert.deepEqual(result,vaultId==='success'?{itemId:'example-item',verified:true,upstreamCalls:4}:{failed:true,...(vaultId==='fail-create'?{reason:'exit'}:{}),code:vaultId==='fail-create'?'op-item-create':'item-differs',upstreamCalls:vaultId==='fail-create'?3:4});
  assert(!JSON.stringify(result).includes('synthetic-sensitive-output'));
  assert(!JSON.stringify(result).includes('synthetic-value'));
 }
});
test('missing token cannot fall back to personal account',()=>{
 assert.throws(()=>serviceEnvironment(''));assert.equal(serviceEnvironment('synthetic').OP_BIOMETRIC_UNLOCK_ENABLED,'false');
});
test('cancelled process never starts',async()=>{
 const controller=new AbortController();controller.abort();await assert.rejects(runProcess('/not-a-command',[],{},undefined,controller.signal),/cancelled/);
});
const desktopRoute = {...route, authentication:'desktop', accountId:'example-account', tokenEnvironment:undefined, requireApproval:true, operations:[{name:'example',argv:['example-command'],references:{EXAMPLE_PASSWORD:'op://example-vault/example-item/password'}}]};
test('remote resolution preserves exact secret bytes and passes only references in arguments',async()=>{
 const calls=[];
 const value=' synthetic-sensitive-value\n';
 const bindings=await readOperationBindings(async(binary,args)=>{calls.push(args);return value;},{},desktopRoute,'example');
 assert.deepEqual(bindings,{EXAMPLE_PASSWORD:value});
 assert.deepEqual(calls,[['read','--no-newline','op://example-vault/example-item/password']]);
 assert(!JSON.stringify(calls).includes(value));
 let execution;
 await executeOperationBindings(async(binary,args,env)=>{execution={binary,args,env};return 'synthetic-child-output';},{OP_SERVICE_ACCOUNT_TOKEN:'synthetic-other-token'},desktopRoute,'example',bindings);
 assert.equal(execution.binary,'example-command');
 assert.equal(execution.env.EXAMPLE_PASSWORD,value);
 assert(!('OP_SERVICE_ACCOUNT_TOKEN' in execution.env));
 assert(!JSON.stringify(execution.args).includes(value));
});
test('remote transfer rejects outside-vault references and missing or extra bindings before running a child',async()=>{
 let calls=0;const runner=async()=>{calls++;return '';};
 await assert.rejects(readOperationBindings(runner,{}, {...desktopRoute,operations:[{...desktopRoute.operations[0],references:{EXAMPLE_PASSWORD:'op://other-vault/example-item/password'}}]},'example'));
 await assert.rejects(executeOperationBindings(runner,{},desktopRoute,'example',{}));
 await assert.rejects(executeOperationBindings(runner,{},desktopRoute,'example',{EXAMPLE_PASSWORD:'synthetic',EXTRA:'synthetic'}));
 assert.equal(calls,0);
 assert.throws(()=>resolveRoute([{...route,credentialHostId:'other-host'}],route.projectId));
 assert.throws(()=>resolveRoute([{...desktopRoute,credentialHostId:'other-host',requireApproval:false}],route.projectId));
});

test('project vault provisioning verifies identity and safely recovers an uncertain create', async () => {
 const vault={id:'example-project-vault',name:'Example project',description:'Managed by Oxi Op for BB project target-project'};
 let exists=false,creates=0;
 const run=async (_binary,args)=>{
  if(args[1]==='list')return JSON.stringify(exists?[vault]:[]);
  if(args[1]==='create'){creates++;exists=true;throw new Error('uncertain response');}
  if(args[1]==='get')return JSON.stringify(vault);
  throw new Error('Unexpected operation');
 };
 await assert.rejects(provisionProjectVault(run,{},'target-project',vault.name));
 assert.deepEqual(await provisionProjectVault(run,{},'target-project',vault.name),{vaultId:vault.id,name:vault.name});
 assert.equal(creates,1);
 await assert.rejects(provisionProjectVault(run,{},'different-project',vault.name));
 assert.equal(creates,1);
});
test('a new project vault is independently read before returning its identity',async()=>{
 const calls=[];
 const run=async(_binary,args)=>{calls.push(args);return JSON.stringify(args[1]==='list'?[]:{id:'example-vault',name:'Example project',description:'Managed by Oxi Op for BB project target'});};
 assert.deepEqual(await provisionProjectVault(run,{},'target','Example project'),{vaultId:'example-vault',name:'Example project'});
 assert.deepEqual(calls.map(x=>x[1]),['list','create','get']);
 await assert.rejects(provisionProjectVault(async()=>JSON.stringify([{name:'Example project'},{name:'Example project'}]),{},'target','Example project'));
});

test('explicit existing project vault IDs are verified without creation or item reads',async()=>{
 const calls=[];
 const run=async(_binary,args)=>{calls.push(args);return JSON.stringify({id:'existing-vault',name:'Example Project'});};
 assert.deepEqual(await provisionProjectVault(run,{},'target','Example-Project',undefined,'existing-vault'),{vaultId:'existing-vault',name:'Example Project'});
 assert.deepEqual(calls,[['vault','get','existing-vault','--format=json']]);
 await assert.rejects(provisionProjectVault(run,{},'target','Other project',undefined,'existing-vault'));
 await assert.rejects(provisionProjectVault(run,{},'target','Example Project',undefined,'different-vault'));
});

// Real inherited pipes and a non-detached descendant exercise the credential
// operation tree; a mocked runner cannot expose an orphan or missing close.
for (const mode of ['abort', 'deadline']) test('ordinary operation collects descendants on '+mode, async t => {
 if (!['linux','darwin'].includes(process.platform)) return t.skip('POSIX host operations only');
 const {mkdtemp,readFile,rm}=await import('node:fs/promises');
 const {tmpdir}=await import('node:os'); const {join}=await import('node:path');
 const realTimer=globalThis.setTimeout;
 const delay=ms=>new Promise(resolve=>realTimer(resolve,ms));
 const directory=await mkdtemp(join(tmpdir(),'oxi-op-lifetime-')),file=join(directory,'descendant.pid');
 const controller=new AbortController();let pid;
 const running=async()=>{
  try{process.kill(pid,0);}catch{return false;}
  if(process.platform==='linux'){
   try{if((await readFile('/proc/'+pid+'/stat','utf8')).split(' ')[2]==='Z')return false;}catch{return false;}
  }
  return true;
 };
 try{
  if(mode==='deadline')t.mock.timers.enable({apis:['setTimeout']});
  const source=`const {spawn}=require('node:child_process');const fs=require('node:fs');const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'});fs.writeFileSync(${JSON.stringify(file)},String(child.pid));setInterval(()=>{},1000);`;
  const pending=runProcess(process.execPath,['-e',source],{},undefined,controller.signal).then(()=> 'fulfilled',()=> 'rejected');
  for(let i=0;i<200;i++){try{const raw=await readFile(file,'utf8');if(/^[1-9][0-9]*$/.test(raw)){pid=Number(raw);break;}}catch{}await delay(5);}
  assert(pid,'operation descendant startup');
  if(mode==='abort')controller.abort();else t.mock.timers.tick(90_000);
  assert.equal(await Promise.race([pending,delay(1500).then(()=> 'hung')]),'rejected','credential operation must settle after termination');
  for(let i=0;i<100&&await running();i++)await delay(5);
  assert.equal(await running(),false,'credential descendant must not keep running');
 }finally{
  if(pid){try{process.kill(pid,'SIGKILL');}catch{}}
  controller.abort();if(mode==='deadline')t.mock.timers.reset();
  await rm(directory,{recursive:true,force:true});
 }
});

function fakeAccount(options={}){
 const items=new Map(options.items??[]);const calls=[];let next=0;
 const vault={id:'automation-vault',name:'Example — Automation',description:'Managed by Oxi Op for BB project target'};
 const run=async(_b,args,_env,input)=>{
  calls.push({args,input});
  const [group,action]=args;
  if(group==='vault')return JSON.stringify(action==='list'?[]:vault);
  if(group==='service-account'){if(options.failCreate)throw new Error('synthetic provider failure');return 'synthetic-token-'+(++next)+'\n';}
  if(action==='list')return JSON.stringify([...items].map(([id,x])=>({id,title:x.title})));
  if(action==='template')return JSON.stringify({category:'LOGIN',fields:[{id:'username',label:'username'},{id:'password',label:'password'}]});
  if(action==='create'){if(options.failBackup)throw new Error('synthetic backup failure');const t=templateOf(args,input);const id='item-'+items.size;items.set(id,{...t,id,vault:{id:'backup-vault'},created_at:options.createdAt??new Date().toISOString(),fields:t.fields});return JSON.stringify({id});}
  if(action==='edit'){const it=items.get(args[2]);it.title=args[args.indexOf('--title')+1];return '{}';}
  if(action==='get')return JSON.stringify(items.get(args[2]));
  throw new Error('unexpected');
 };
 return {run,calls,items};
}
const accounts=[{profile:'routine',name:'Example pipeline reader',permissions:['read_items']},{profile:'intake',name:'Example secret intake',permissions:['read_items','write_items']}];
test('service accounts are issued once, scoped to one vault, backed up privately before use',async()=>{
 const f=fakeAccount();
 const result=await issueServiceAccounts(f.run,{},{projectId:'target',vaultName:'Example — Automation',backupVaultId:'backup-vault',expiresIn:'90d',accounts});
 assert.equal(result.vaultId,'automation-vault');
 assert.deepEqual(result.accounts.map(a=>[a.profile,a.token,a.recovered]),[['routine','synthetic-token-1',false],['intake','synthetic-token-2',false]]);
 const creates=f.calls.filter(c=>c.args[0]==='service-account').map(c=>c.args);
 assert.deepEqual(creates,[
  ['service-account','create','Example pipeline reader','--vault','automation-vault:read_items','--expires-in','90d','--raw'],
  ['service-account','create','Example secret intake','--vault','automation-vault:read_items,write_items','--expires-in','90d','--raw'],
 ]);
 assert(!creates.flat().some(a=>a.includes('can-create-vaults')||a.includes('share_items')));
 assert(!JSON.stringify(f.calls.map(c=>c.args)).includes('synthetic-token'));
 assert(f.calls.filter(c=>c.args[1]==='create'&&c.args[0]==='item').every(c=>c.args.includes('backup-vault')));
 assert.equal(f.items.size,2);
});
test('a retried issue recovers backed-up tokens instead of creating another service account',async()=>{
 const f=fakeAccount();
 await issueServiceAccounts(f.run,{},{projectId:'target',vaultName:'Example — Automation',backupVaultId:'backup-vault',expiresIn:'90d',accounts});
 const before=f.calls.filter(c=>c.args[0]==='service-account').length;
 const again=await issueServiceAccounts(f.run,{},{projectId:'target',vaultName:'Example — Automation',backupVaultId:'backup-vault',expiresIn:'90d',accounts});
 assert.equal(f.calls.filter(c=>c.args[0]==='service-account').length,before);
 assert.deepEqual(again.accounts.map(a=>[a.token,a.recovered]),[['synthetic-token-1',true],['synthetic-token-2',true]]);
});
test('issue failures never disclose provider output or tokens',async()=>{
 await assert.rejects(issueServiceAccounts(fakeAccount({failCreate:true}).run,{},{projectId:'target',vaultName:'Example — Automation',backupVaultId:'backup-vault',expiresIn:'90d',accounts}),e=>!e.message.includes('synthetic'));
 await assert.rejects(issueServiceAccounts(fakeAccount({failBackup:true}).run,{},{projectId:'target',vaultName:'Example — Automation',backupVaultId:'backup-vault',expiresIn:'90d',accounts}),e=>!e.message.includes('synthetic')&&e.message.includes('owner review'));
});
test('scope probe requires exactly one visible vault and reports a refused write',async()=>{
 const calls=[];
 const reader=async(_b,args)=>{calls.push(args);if(args[0]==='vault')return JSON.stringify([{id:'automation-vault'}]);if(args[1]==='list')return '[]';if(args[1]==='template')return JSON.stringify({category:'LOGIN',fields:[{id:'username',label:'username'},{id:'password',label:'password'}]});throw new OpError('write-denied',1);};
 assert.deepEqual(await probeServiceScope(reader,{},'automation-vault'),{vaultIds:['automation-vault'],writable:false,writeFailure:'permission-denied'});
 await assert.rejects(probeServiceScope(async()=>JSON.stringify([{id:'automation-vault'},{id:'other-vault'}]),{},'automation-vault'),/scope/);
 await assert.rejects(probeServiceScope(async(_b,args)=>{if(args[0]==='vault')return JSON.stringify([{id:'automation-vault'}]);throw new Error('offline');},{},'automation-vault'),/read/);
 const items=new Map();
 const writer=async(_b,args,_e,input)=>{if(args[0]==='vault')return JSON.stringify([{id:'automation-vault'}]);if(args[1]==='list')return JSON.stringify([...items].map(([id,x])=>({id,title:x.title})));if(args[1]==='template')return JSON.stringify({category:'LOGIN',fields:[{id:'username',label:'username'},{id:'password',label:'password'}]});if(args[1]==='create'){const t=templateOf(args,input);items.set('probe',{...t,id:'probe',vault:{id:'automation-vault'}});return JSON.stringify({id:'probe'});}if(args[1]==='get')return JSON.stringify(items.get('probe'));if(args[1]==='delete'){items.delete(args[2]);return '';}throw new Error('unexpected');};
 assert.deepEqual(await probeServiceScope(writer,{},'automation-vault'),{vaultIds:['automation-vault'],writable:true});
 assert.equal(items.size,0);
});

test('keys are read from the item itself, so titles op read rejects (Cyrillic) still work',async()=>{
 const calls=[];
 const item={fields:[{id:'username',label:'username',value:'root'},{id:'password',label:'password',value:'synthetic-root'},{id:'x1',label:'Пароль',value:'synthetic-ru'},{id:'d1',label:'dup',value:'a'},{id:'d2',label:'dup',value:'b'},{id:'e1',label:'empty',value:''}]};
 const run=async(binary,args)=>{calls.push([binary,...args]);return JSON.stringify(item);};
 const read=keyReader(run,'/bin/op',{},'vault-1');
 const title='Пароль root сервера Пример 192.0.2.1';
 assert.equal(await read({item:title,field:'password'}),'synthetic-root');
 assert.equal(await read({item:title,field:'Пароль'}),'synthetic-ru');
 assert.equal(await read({item:title,field:'x1'}),'synthetic-ru','a field ID works too');
 assert.deepEqual(calls,[['/bin/op','item','get',title,'--vault','vault-1','--reveal','--format=json']],'one fetch per item and call; no op read reference');
 await assert.rejects(read({item:title,field:'dup'}),e=>e.message.includes('[key-field]'));
 await assert.rejects(read({item:title,field:'empty'}),e=>e.message.includes('[key-field]'));
 await assert.rejects(read({item:title,field:'missing'}),e=>e.message.includes('[key-field]'));
});
test('agent commands get only requested keys, never the service token, and output is concealed',async()=>{
 const reads=[];
 const run=async(_b,args,env)=>{reads.push(args);assert.equal(env.OP_SERVICE_ACCOUNT_TOKEN,'synthetic-token');return JSON.stringify({fields:[{id:'f1',label:'credential',value:'synthetic-key-value'}]});};
 let childEnv,childArgs;
 const command=async(bin,args,env,cwd,timeout)=>{childEnv=env;childArgs=[bin,...args,cwd,timeout];return {exitCode:0,output:'start synthetic-key-value end',truncated:false};};
 const result=await execWithKeys(run,command,{OP_SERVICE_ACCOUNT_TOKEN:'synthetic-token'},'automation-vault',['deploy','--check'],{API_KEY:{item:'Example API',field:'credential'}},'/work/project',5000);
 assert.deepEqual(reads,[['item','get','Example API','--vault','automation-vault','--reveal','--format=json']]);
 assert.equal(childEnv.API_KEY,'synthetic-key-value');
 assert(!Object.keys(childEnv).some(k=>k.startsWith('OP_')));
 assert.deepEqual(childArgs,['deploy','--check','/work/project',5000]);
 assert.equal(result.output,'start <concealed> end');
 await assert.rejects(execWithKeys(run,command,{},'v',['x'],{OP_SERVICE_ACCOUNT_TOKEN:{item:'a',field:'b'}},undefined,1000));
 await assert.rejects(execWithKeys(run,command,{},'v',['x'],{K:{item:'../other',field:'b'}},undefined,1000));
 await assert.rejects(execWithKeys(async()=>{throw new Error('synthetic-provider-detail');},command,{},'v',['x'],{K:{item:'a',field:'b'}},undefined,1000),e=>!e.message.includes('synthetic-provider-detail'));
});
test('a real child process receives the key and the returned output conceals it',async()=>{
 const result=await execWithKeys(async()=>JSON.stringify({fields:[{label:'b',value:'synthetic-live-value'}]}),runCommand,{OP_SERVICE_ACCOUNT_TOKEN:'synthetic-token'},'v',[process.execPath,'-e','console.log(process.env.K, typeof process.env.OP_SERVICE_ACCOUNT_TOKEN); process.exit(3)'],{K:{item:'a',field:'b'}},undefined,10000);
 assert.equal(result.exitCode,3);
 assert.equal(result.output.trim(),'<concealed> undefined');
});
test('key listing returns titles and field labels only',async()=>{
 const run=async(_b,args)=>args[1]==='list'?JSON.stringify([{id:'i1',title:'Example API'}]):JSON.stringify({fields:[{label:'credential',value:'synthetic-hidden'},{label:'notesPlain',value:''}]});
 const result=await listVaultKeys(run,{},'automation-vault');
 assert.deepEqual(result,{items:[{item:'Example API',fields:['credential','notesPlain']}]});
 assert(!JSON.stringify(result).includes('synthetic-hidden'));
});
// A simulated Linux host needs a physical runtime directory even when the
// test runner's temporary path goes through a macOS system alias.
async function linuxTemplateRuntime(t){
 const previous=process.env.XDG_RUNTIME_DIR;
 const directory=await mkdtemp(join(await realpath(tmpdir()),'example-linux-'));
 t.after(async()=>{
  if(previous===undefined)delete process.env.XDG_RUNTIME_DIR;
  else process.env.XDG_RUNTIME_DIR=previous;
  await rm(directory,{recursive:true,force:true});
 });
 process.env.XDG_RUNTIME_DIR=directory;
}
test('on Linux the item template goes through a private file that is removed afterwards',async t=>{
 await linuxTemplateRuntime(t);
 const {statSync,existsSync,readFileSync}=await import('node:fs');
 let seen;
 const result=await withTemplateFile('{"title":"synthetic"}','linux',async(path,input)=>{
  assert.equal(input,undefined);assert.notEqual(path,'/dev/stdin');
  assert.equal(statSync(path).mode&0o777,0o600);assert.equal(statSync(path.replace(/\/item\.json$/,'')).mode&0o777,0o700);
  assert.equal(readFileSync(path,'utf8'),'{"title":"synthetic"}');seen=path;return 'created';
 });
 assert.equal(result,'created');assert(!existsSync(seen));
 await assert.rejects(withTemplateFile('{}','linux',async path=>{seen=path;throw new Error('synthetic failure');}));
 assert(!existsSync(seen));
});
test('Darwin templates use a private file without stdin',async()=>{
 const {statSync}=await import('node:fs');
 await withTemplateFile('{}','darwin',async(path,input)=>{assert.equal(input,undefined);assert.equal(statSync(path).mode&0o777,0o600);});
});
test('a Linux store never passes the password in arguments',async t=>{
 await linuxTemplateRuntime(t);
 const calls=[];let stored;
 const runner=async(_b,args,_e,input)=>{calls.push(args);if(args[1]==='list')return '[]';if(args[1]==='template')return JSON.stringify({category:'LOGIN',fields:[{id:'username',label:'username'},{id:'password',label:'password'}]});if(args[1]==='create'){assert.equal(input,undefined);const {readFileSync}=await import('node:fs');stored=JSON.parse(readFileSync(args[args.indexOf('--template')+1],'utf8'));return JSON.stringify({id:'item'});}return JSON.stringify({...stored,id:'item',vault:{id:'vault'}});};
 assert.equal((await storeCredential(runner,{},'vault','Example','user','synthetic-linux-value',undefined,'linux')).verified,true);
 assert(!JSON.stringify(calls).includes('synthetic-linux-value'));
});
test('an agent command timeout ends descendants that hold keys',async t=>{
 if(!['linux','darwin'].includes(process.platform))return t.skip('POSIX only');
 const {mkdtemp,readFile,rm}=await import('node:fs/promises');const {tmpdir}=await import('node:os');const {join}=await import('node:path');
 const directory=await mkdtemp(join(tmpdir(),'oxi-op-agent-'));const file=join(directory,'pid');
 const source=`const {spawn}=require('node:child_process');const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});require('node:fs').writeFileSync(${JSON.stringify(file)},String(c.pid));setInterval(()=>{},1000);`;
 let pid;
 try{
  const result=await execWithKeys(async()=>JSON.stringify({fields:[{label:'b',value:'synthetic-key'}]}),runCommand,{},'v',[process.execPath,'-e',source],{K:{item:'a',field:'b'}},undefined,700);
  assert.equal(result.timedOut,true);
  pid=Number(await readFile(file,'utf8'));
  const running=async()=>{try{process.kill(pid,0);}catch{return false;}if(process.platform==='linux'){try{if((await readFile('/proc/'+pid+'/stat','utf8')).split(' ')[2]==='Z')return false;}catch{return false;}}return true;};
  let alive=true;for(let i=0;i<100&&(alive=await running());i++)await new Promise(r=>setTimeout(r,10));
  assert.equal(alive,false,'descendant with the key must not survive');
 }finally{if(pid){try{process.kill(pid,'SIGKILL');}catch{}}await rm(directory,{recursive:true,force:true});}
});
test('accounts never expire by default and a reissue always sets aside existing backups',async()=>{
 const f=fakeAccount();
 await issueServiceAccounts(f.run,{},{projectId:'target',vaultName:'Example — Automation',backupVaultId:'backup-vault',accounts});
 assert(f.calls.filter(c=>c.args[0]==='service-account').every(c=>!c.args.includes('--expires-in')));
 const limited=fakeAccount();
 await issueServiceAccounts(limited.run,{},{projectId:'target',vaultName:'Example — Automation',backupVaultId:'backup-vault',expiresIn:'90d',accounts});
 assert(limited.calls.filter(c=>c.args[0]==='service-account').every(c=>c.args.join(' ').includes('--expires-in 90d')));
 assert.deepEqual((await issueServiceAccounts(f.run,{},{projectId:'target',vaultName:'Example — Automation',backupVaultId:'backup-vault',accounts})).accounts.map(a=>a.recovered),[true,true]);
 const reissue={projectId:'target',vaultName:'Example — Automation',backupVaultId:'backup-vault',replaceExisting:true,accounts};
 const before=f.calls.length;
 const replaced=await issueServiceAccounts(f.run,{},reissue,undefined,new Date('2026-11-08T12:00:00.000Z'));
 assert.deepEqual(replaced.accounts.map(a=>a.recovered),[false,false]);
 assert(!f.calls.slice(before).some(c=>c.args.includes('--reveal')&&c.args[1]==='get'&&c.args[2]!==undefined&&[...f.items.keys()].slice(0,2).includes(c.args[2])),'a reissue does not read the old tokens');
 const again=await issueServiceAccounts(f.run,{},reissue,undefined,new Date('2026-11-08T12:00:05.000Z'));
 assert.deepEqual(again.accounts.map(a=>a.recovered),[false,false],'a retried reissue never brings back an earlier token');
 assert.equal([...f.items.values()].filter(x=>/\(replaced 2026-11-08T12:00:0[05]Z\)$/.test(x.title)).length,4);
 assert.equal(f.calls.filter(c=>c.args[0]==='service-account').length,6);
});test('a leader that exits while an escaped descendant holds output does not hang the call',async t=>{
 if(!['linux','darwin'].includes(process.platform))return t.skip('POSIX only');
 const source="const {spawn}=require('node:child_process');spawn(process.execPath,['-e','setTimeout(()=>{},3000)'],{detached:true,stdio:['ignore','inherit','inherit']}).unref();";
 const started=Date.now();
 const result=await runCommand(process.execPath,['-e',source],{},undefined,20000);
 assert.deepEqual([result.exitCode,result.escapedProcess,result.timedOut],[0,true,false]);
 assert(Date.now()-started<2500);
 const begun=Date.now();
 await assert.rejects(runProcess(process.execPath,['-e',source],{}),/cleanup-unconfirmed/);
 assert(Date.now()-begun<2500);
});
test('multibyte titles survive pipe chunk boundaries',async()=>{
 const text='Oxi Op service account — Пример '.repeat(5000);
 const out=await runProcess(process.execPath,['-e',"process.stdout.write('Oxi Op service account — Пример '.repeat(5000))"],{});
 assert.equal(out,text);
});
test('a value cut at the end of stopped output is concealed',()=>{
 const value='SYNTHETICVALUE1234567890';
 const r=concealOutput('progress line\nkey='+value.slice(0,9),[value],true);
 assert(!r.output.includes(value.slice(0,9)));assert(r.output.endsWith('<concealed>'));
});
test('key listing stops reading after the first failure',async()=>{
 let gets=0;
 const items=Array.from({length:40},(_,i)=>({id:'i'+i,title:'t'+i}));
 const run=async(_b,args)=>{if(args[1]==='list')return JSON.stringify(items);const n=++gets;await new Promise(r=>setTimeout(r,2));if(n===2)throw new Error('rate limited');return JSON.stringify({fields:[]});};
 await assert.rejects(listVaultKeys(run,{},'v'));
 await new Promise(r=>setTimeout(r,50));
 assert(gets<=6,'workers kept reading: '+gets);
});
test('codes survive a wrapping transport message',async()=>{
 const {errorCode,CodedError}=await import('./dist/test/errors.js');
 assert.equal(errorCode(new Error('Host call failed: '+new CodedError('backup-list-failed','x').message)),'backup-list-failed');
 assert.equal(errorCode(new Error('plain')),undefined);
});
test('a write probe whose create succeeded but read-back failed is inconclusive, not a denial',async()=>{
 const run=async(_b,args,_e,input)=>{if(args[0]==='vault')return JSON.stringify([{id:'automation-vault'}]);if(args[1]==='list')return '[]';if(args[1]==='template')return JSON.stringify({category:'LOGIN',fields:[{id:'username',label:'username'},{id:'password',label:'password'}]});if(args[1]==='create')return JSON.stringify({id:'probe'});throw new Error('transient read failure');};
 await assert.rejects(probeServiceScope(run,{},'automation-vault'),e=>e.message.includes('[probe-inconclusive]'));
});
test('the overview never lists items of vaults that are neither routed nor marked',async()=>{
 const listed=[];
 const run=async(_b,args)=>{
  if(args[0]==='vault'&&args[1]==='list')return JSON.stringify([{id:'routed',name:'Routed'},{id:'marked',name:'Marked'},{id:'private',name:'Private'}]);
  if(args[0]==='vault'&&args[1]==='get')return JSON.stringify({id:args[2],description:args[2]==='marked'?'Managed by Oxi Op for BB project p-x':'Personal things'});
  if(args[0]==='item'&&args[1]==='list'){listed.push(args[3]);return JSON.stringify([{title:'T',category:'LOGIN',created_at:'c',updated_at:'u'}]);}
  if(args.includes('--reveal'))throw new Error('values must never be read');
  throw new Error('unexpected '+args.join(' '));
 };
 const result=await overviewVaults(run,{},new Set(['routed']));
 assert.deepEqual(listed,['routed','marked']);
 assert.deepEqual(result.vaults.map(v=>[v.name,v.service,v.marker??null,v.items?.length??null]),[['Routed',true,null,1],['Marked',true,'p-x',1],['Private',false,null,null]]);
});
test('an overview of a large vault keeps the full count and marks the cut',async()=>{
 const items=Array.from({length:501},(_,i)=>({title:'t'+i,category:'LOGIN',created_at:'c',updated_at:'u'}));
 const run=async(_b,args)=>args[1]==='list'&&args[0]==='vault'?JSON.stringify([{id:'routed',name:'Routed'}]):args[1]==='get'?JSON.stringify({id:args[2],description:''}):JSON.stringify(items);
 const result=await overviewVaults(run,{},new Set(['routed']));
 assert.deepEqual([result.vaults[0].itemTotal,result.vaults[0].itemsTruncated,result.vaults[0].items.length,result.vaultsTruncated],[501,true,500,false]);
});
test('one unreadable vault or an empty listing does not stop the overview',async()=>{
 const run=async(_b,args)=>{
  if(args[0]==='vault'&&args[1]==='list')return JSON.stringify([{id:'a',name:'A'},{id:'b',name:'B'},{id:'c',name:'C'}]);
  if(args[0]==='vault'&&args[1]==='get'){if(args[2]==='b')throw new Error('process exit 1; output suppressed');return JSON.stringify({id:args[2],description:''});}
  if(args[1]==='list')return args[3]==='a'?'':JSON.stringify([{title:'T'}]);
  throw new Error('unexpected');
 };
 const result=await overviewVaults(run,{},new Set(['a','b','c']));
 assert.deepEqual(result.vaults.map(v=>[v.name,v.error??null,v.itemTotal??null]),[['A',null,0],['B','vault-get-exit-1',null],['C',null,1]]);
});
test('desktop op calls share the host session; other processes get their own',async t=>{
 if(!['linux','darwin'].includes(process.platform))return t.skip('POSIX only');
 const probe="process.stdout.write(String(require('node:child_process').execSync('ps -o pgid= -p '+process.pid).toString().trim()===require('node:child_process').execSync('ps -o pgid= -p '+process.ppid).toString().trim()))";
 const shared=await runProcess(process.execPath,['-e',probe],{OP_BIOMETRIC_UNLOCK_ENABLED:'true',PATH:process.env.PATH});
 const own=await runProcess(process.execPath,['-e',probe],{OP_BIOMETRIC_UNLOCK_ENABLED:'false',PATH:process.env.PATH});
 const ownedDesktop=await runOwnedProcess(process.execPath,['-e',probe],{OP_BIOMETRIC_UNLOCK_ENABLED:'true',PATH:process.env.PATH});
 assert.deepEqual([shared,own,ownedDesktop],['true','false','false'],'a command run through op run keeps its own group even with desktop unlock');
});
test('cancelling a desktop op run ends the command it launched',async t=>{
 if(!['linux','darwin'].includes(process.platform))return t.skip('POSIX only');
 const {mkdtemp,readFile,rm}=await import('node:fs/promises');const {tmpdir}=await import('node:os');const {join}=await import('node:path');
 const dir=await mkdtemp(join(tmpdir(),'oxi-op-run-'));const file=join(dir,'pid');
 const source=`const {spawn}=require('node:child_process');const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});require('node:fs').writeFileSync(${JSON.stringify(file)},String(c.pid));setInterval(()=>{},1000);`;
 const controller=new AbortController();let pid;
 try{
  const pending=runOwnedProcess(process.execPath,['-e',source],{OP_BIOMETRIC_UNLOCK_ENABLED:'true',PATH:process.env.PATH},undefined,controller.signal).catch(()=>'rejected');
  for(let i=0;i<200&&!pid;i++){try{pid=Number(await readFile(file,'utf8'))||undefined;}catch{}await new Promise(r=>setTimeout(r,5));}
  assert(pid);controller.abort();assert.equal(await pending,'rejected');
  const running=async()=>{try{process.kill(pid,0);}catch{return false;}if(process.platform==='linux'){try{if((await readFile('/proc/'+pid+'/stat','utf8')).split(' ')[2]==='Z')return false;}catch{return false;}}return true;};
  let alive=true;for(let i=0;i<100&&(alive=await running());i++)await new Promise(r=>setTimeout(r,10));
  assert.equal(alive,false);
 }finally{if(pid){try{process.kill(pid,'SIGKILL');}catch{}}await rm(dir,{recursive:true,force:true});}
});
test('a resolved critical value reaches only the command and is concealed in its output',async()=>{
 const r=await execResolved(runCommand,[process.execPath,'-e','console.log(process.env.SSHPASS, typeof process.env.OP_SERVICE_ACCOUNT_TOKEN)'],{SSHPASS:'synthetic-root-value'},undefined,10000);
 assert.equal(r.output.trim(),'<concealed> undefined');
 await assert.rejects(execResolved(runCommand,['true'],{OP_X:'v'},undefined,1000));
});
test('tidy compares by hash, stops when values differ, and deletes only an empty vault',async()=>{
 const vaults={va:[{id:'i1',title:'Root A',fields:[{purpose:'USERNAME',value:'root'},{purpose:'PASSWORD',value:'synthetic-same'}]}],vb:[{id:'i2',title:'Root B',fields:[{purpose:'USERNAME',value:'root'},{purpose:'PASSWORD',value:'synthetic-same'}]}],vc:[{id:'i3',title:'Other',fields:[{purpose:'PASSWORD',value:'synthetic-other'}]}]};
 const calls=[];
 const run=async(_b,args)=>{calls.push(args);
  if(args[0]==='item'&&args[1]==='list'){const v=args[args.indexOf('--vault')+1];return JSON.stringify((vaults[v]??[]).map(x=>({id:x.id,title:x.title})));}
  if(args[0]==='item'&&args[1]==='get'){const v=args[args.indexOf('--vault')+1];return JSON.stringify(vaults[v].find(x=>x.id===args[2]));}
  if(args[0]==='item'&&args[1]==='move'){const from=args[args.indexOf('--current-vault')+1],to=args[args.indexOf('--destination-vault')+1];const it=vaults[from].find(x=>x.id===args[2]);vaults[from]=vaults[from].filter(x=>x!==it);(vaults[to]??=[]).push({...it,id:it.id+'m'});return '';}
  if(args[0]==='item'&&args[1]==='delete'){const v=args[args.indexOf('--vault')+1];vaults[v]=vaults[v].filter(x=>x.id!==args[2]);return '';}
  if(args[0]==='vault'&&args[1]==='delete'){delete vaults[args[2]];return '';}
  if(args[0]==='vault'&&args[1]==='list')return JSON.stringify(Object.keys(vaults).map(id=>({id})));
  throw new Error('unexpected');};
 const id=x=>x.padEnd(26,'a');
 for(const k of ['va','vb','vc']){vaults[id(k)]=vaults[k];delete vaults[k];}
 const differ=await runTidy(run,{},[{kind:'same',a:{vaultId:id('va'),item:'Root A'},b:{vaultId:id('vc'),item:'Other'}},{kind:'delete-vault',vaultId:id('va')}]);
 assert.deepEqual(differ.results.map(r=>[r.kind,r.ok,r.code??null]),[['same',false,'values-differ']]);
 assert(!JSON.stringify(differ).includes('synthetic'));
 const plan=[{kind:'same',a:{vaultId:id('va'),item:'Root A'},b:{vaultId:id('vb'),item:'Root B'}},{kind:'move',vaultId:id('va'),item:'Root A',toVaultId:id('vb')},{kind:'archive',vaultId:id('vb'),item:'Root A'},{kind:'delete-vault',vaultId:id('va')}];
 const done=await runTidy(run,{},plan);
 assert.deepEqual(done.results.map(r=>[r.kind,r.ok]),[['same',true],['move',true],['archive',true],['delete-vault',true]]);
 assert.equal(vaults[id('va')],undefined);assert.deepEqual(vaults[id('vb')].map(x=>x.title),['Root B']);
 vaults[id('vd')]=[{id:'z',title:'Keep'}];
 const refused=await runTidy(run,{},[{kind:'delete-vault',vaultId:id('vd')}]);
 assert.deepEqual(refused.results[0],{kind:'delete-vault',ok:false,code:'vault-not-empty'});
});
test('the broker service runs allowed op calls, refuses others and passes input',async t=>{
 if(!['linux','darwin'].includes(process.platform))return t.skip('POSIX only');
 const {mkdtemp,writeFile,readFile,chmod,rm,stat}=await import('node:fs/promises');const {join}=await import('node:path');const {spawn}=await import('node:child_process');
 const dir=await mkdtemp('/tmp/oxop-');const sock=join(dir,'s','broker.sock');const fake=join(dir,'op');
 await writeFile(fake,'#!/bin/sh\nfor a in "$@"; do [ "$a" = "fail" ] && exit 5; done\nprintf "%s|" "$@"; printf "stdin=%s" "$(cat)"; printf " bio=%s tok=%s" "$OP_BIOMETRIC_UNLOCK_ENABLED" "${OP_SERVICE_ACCOUNT_TOKEN:-none}"\n');await chmod(fake,0o755);
 const broker=spawn('python3',[new URL('./broker/op_broker.py',import.meta.url).pathname,'--op',fake,'--socket',sock],{stdio:'ignore',env:{...process.env,OP_SERVICE_ACCOUNT_TOKEN:'synthetic-leak'}});
 try{
  for(let i=0;i<100;i++){try{await stat(sock);break;}catch{await new Promise(r=>setTimeout(r,50));}}
  assert.equal((await stat(sock)).mode&0o777,0o600);assert.equal((await stat(join(dir,'s'))).mode&0o777,0o700);
  const run=brokerRunner(sock);
  const out=await run('op',['--account','A','item','get','x','--format=json'],{},'hello');
  assert.equal(out,'--account|A|item|get|x|--format=json|stdin=hello bio=true tok=none');
  // op reads a FIFO stdin as an item template, so the broker hands input over on a socket (as the
  // BB host does) and a call without input gets /dev/null.
  assert.equal(await run('op',['--account','A','item','edit','x','title=y'],{}),'--account|A|item|edit|x|title=y|stdin= bio=true tok=none');
  const original=await readFile(fake);
  await writeFile(fake,'#!/bin/sh\nif [ -c /dev/stdin ]; then echo null; elif [ -p /dev/stdin ]; then echo fifo; elif [ -S /dev/stdin ]; then echo socket; else echo other; fi\n');
  assert.equal(await run('op',['--account','A','item','edit','x'],{}),'null\n');
  assert.equal(await run('op',['--account','A','item','create','--template','/dev/stdin'],{},'{}'),'socket\n');
  await writeFile(fake,'#!'+process.execPath+'\n'+`
   const args=process.argv.slice(2);
   if(args[3]!=='create'||args[4]!=='--template'||args.some(x=>x.includes('synthetic-canary')))process.exit(2);
   const item=JSON.parse(require('node:fs').readFileSync(args[5]));
   if(item.value!=='synthetic-canary')process.exit(3);
   process.stdout.write('created');
  `);
  const result=await withTemplateFile(JSON.stringify({value:'synthetic-canary'}),'darwin',
    path=>run('op',['--account','A','item','create','--template',path],{}));
  assert.equal(result,'created');
  await writeFile(fake,original);
  await assert.rejects(run('op',['--account','A','run','--','sh'],{}),e=>e.message.includes('[broker-refused]'));
  for(const args of [['vault','delete','v'],['service-account','create','n','--vault','v:read_items','--raw'],['service-account','ratelimit']])
   await assert.rejects(run('op',['--account','A',...args],{}),e=>e.message.includes('[broker-refused]'),args.join(' '));
  assert.match(await run('op',['--account','A','vault','create','n'],{}),/vault\|create/,'the other vault calls stay');
  await assert.rejects(run('op',['item','list'],{}),e=>e.message.includes('[broker-refused]'));
  await assert.rejects(run('op',['--account','A','fail'],{}),e=>e.message.includes('[broker-refused]'));
  await assert.rejects(run('op',['--account','A','item','list','fail'],{}),e=>e.message.includes('[op-exit]')&&e.message.includes('process exit 5'));
 }finally{broker.kill('SIGTERM');await new Promise(r=>setTimeout(r,200));await rm(dir,{recursive:true,force:true});}
 await assert.rejects(brokerRunner(sock)('op',['--account','A','whoami'],{}),e=>e.message.includes('[broker-unavailable]'));
});
test('vault removal and service account issue start op directly, everything else uses the configured broker',async t=>{
 if(!['linux','darwin'].includes(process.platform))return t.skip('POSIX only');
 const {createServer}=await import('node:net');
 const dir=await mkdtemp('/tmp/oxop-'),sock=join(dir,'b.sock'),fake=join(dir,'op'),brokered=[];
 const account=fakeAccount();
 const broker=createServer(c=>c.once('data',async line=>{
  const args=JSON.parse(line).args.slice(2);brokered.push(args.slice(0,2).join(' '));
  c.end(JSON.stringify({code:0,stdout:Buffer.from(await account.run('op',args)).toString('base64')})+'\n');
 }));
 await new Promise(resolve=>broker.listen(sock,resolve));
 await writeFile(fake,'#!/bin/sh\nprintf "%s|" "$@" "bio=$OP_BIOMETRIC_UNLOCK_ENABLED" "tok=${OP_SERVICE_ACCOUNT_TOKEN:-none}" >> "$(dirname "$0")/direct"\necho >> "$(dirname "$0")/direct"\necho synthetic-issued-token\n',{mode:0o755});
 const host=experimental_createHostEntryHarness(hostEntry);
 const route={projectId:'target',profile:'setup',hostId:'m',vaultId:'backup-vault',opBinary:fake,opBroker:sock,authentication:'desktop',accountId:'A',requireApproval:true,operations:[]};
 const direct=()=>readFileSync(join(dir,'direct'),'utf8').trim().split('\n');
 try{
  const vaultId='a'.repeat(26);
  assert.deepEqual((await host.experimental_call('tidy',{route,steps:[{kind:'delete-vault',vaultId}]})).results,[{kind:'delete-vault',ok:true}]);
  assert.deepEqual(direct(),['--account|A|vault|delete|'+vaultId+'|bio=true|tok=none|']);
  assert.deepEqual(brokered,['item list','vault list']);
  const issued=await host.experimental_call('issueServiceAccounts',{route,projectId:'target',vaultName:'Example — Automation',backupVaultId:'backup-vault',accounts:accounts.slice(0,1)});
  assert.deepEqual(issued.accounts,[{profile:'routine',token:'synthetic-issued-token',recovered:false}]);
  assert.equal(direct().length,2);
  assert.match(direct()[1],/^--account\|A\|service-account\|create\|Example pipeline reader\|/);
  assert(brokered.includes('vault create')&&brokered.includes('item create')&&!brokered.some(call=>/^service-account|^vault delete/.test(call)));
 }finally{await host.experimental_dispose();await new Promise(resolve=>broker.close(resolve));await rm(dir,{recursive:true,force:true});}
});
test('a direct op call gets /dev/null without input and a socket with it, like the broker',async()=>{
 const probe=['-c','if [ -c /dev/stdin ]; then echo null; elif [ -p /dev/stdin ]; then echo fifo; elif [ -S /dev/stdin ]; then echo socket; else echo other; fi'];
 assert.equal(await runProcess('/bin/sh',probe,{}),'null\n');
 assert.equal(await runProcess('/bin/sh',probe,{},'{}'),'socket\n');
});
test('agent commands find programs like a login shell and report a missing one by code',async()=>{
 assert(commandPath('/usr/bin:/bin').split(':').includes('/opt/homebrew/bin'));
 assert.equal(commandPath('/a:/opt/homebrew/bin').split(':').filter(x=>x==='/opt/homebrew/bin').length,1);
 assert.equal(await programAvailable('sh'),true);assert.equal(await programAvailable('definitely-not-a-program-xyz'),false);
 await assert.rejects(runCommand('definitely-not-a-program-xyz',[],{PATH:'/usr/bin'},undefined,1000),e=>e.message.includes('[command-not-found]'));
});
test('cancelling a broker call stops the running op before it can finish a change',async t=>{
 if(!['linux','darwin'].includes(process.platform))return t.skip('POSIX only');
 const {mkdtemp,writeFile,chmod,rm,stat,access}=await import('node:fs/promises');const {join}=await import('node:path');const {spawn}=await import('node:child_process');
 const dir=await mkdtemp('/tmp/oxop-');const sock=join(dir,'s','b.sock');const fake=join(dir,'op');const mark=join(dir,'changed');
 await writeFile(fake,'#!/bin/sh\nsleep 1.5\ntouch '+mark+'\necho done\n');await chmod(fake,0o755);
 const broker=spawn('python3',[new URL('./broker/op_broker.py',import.meta.url).pathname,'--op',fake,'--socket',sock],{stdio:'ignore'});
 try{
  for(let i=0;i<100;i++){try{await stat(sock);break;}catch{await new Promise(r=>setTimeout(r,50));}}
  const controller=new AbortController();
  const pending=brokerRunner(sock)('op',['--account','A','item','delete','v'],{},undefined,controller.signal).catch(e=>e.message);
  await new Promise(r=>setTimeout(r,300));controller.abort();
  assert((await pending).includes('[cancelled]'));
  await new Promise(r=>setTimeout(r,2000));
  await assert.rejects(access(mark),'the cancelled command must not complete its change');
  assert.equal(await brokerRunner(sock)('op',['--account','A','whoami'],{}),'done\n','the broker keeps serving after a cancellation');
 }finally{broker.kill('SIGTERM');await new Promise(r=>setTimeout(r,200));await rm(dir,{recursive:true,force:true});}
});
test('the env reader keeps plain values, unquotes, skips comments and marks ambiguous files',()=>{
 const r=parseEnv('# c\nexport A=1\nB="two words"\nC=three # note\nEMPTY=\nD=\'q\'\n');
 assert.deepEqual(r,{entries:[{key:'A',value:'1'},{key:'B',value:'two words'},{key:'C',value:'three'},{key:'D',value:'q'}],ambiguous:false});
 assert.equal(parseEnv('KEY="-----BEGIN\nabc"').ambiguous,true);
 // dotenv reads TOKEN=abc#comment as abc, a shell as abc#comment: keep such a file whole.
 assert.equal(parseEnv('TOKEN=abc#comment\n').ambiguous,true);
 assert.deepEqual(parseEnv('TOKEN=abc #comment\n'),{entries:[{key:'TOKEN',value:'abc'}],ambiguous:false});
 assert.deepEqual(parseEnv('TOKEN="abc#x"\n'),{entries:[{key:'TOKEN',value:'abc#x'}],ambiguous:false});
 assert.equal(parseEnv('just text').ambiguous,true);
});
function fakeVault(){
 const items=new Map();let n=0;const docs=new Map();
 const run=async(_b,args,_e,input)=>{
  const [g,a]=args;
  if(g==='item'&&a==='list')return JSON.stringify([...items].map(([id,x])=>({id,title:x.title})));
  if(g==='item'&&a==='create'){const p=args[args.indexOf('--template')+1];const t=JSON.parse(p==='/dev/stdin'?input:(await import('node:fs')).readFileSync(p,'utf8'));const id='i'+(++n);items.set(id,t);return JSON.stringify({id});}
  if(g==='item'&&a==='get')return JSON.stringify(items.get(args[2]));
  if(g==='document'&&a==='create'){const id='d'+(++n);const bytes=(await import('node:fs')).readFileSync(args[2]);items.set(id,{title:args[args.indexOf('--title')+1],category:'DOCUMENT'});docs.set(id,bytes);return JSON.stringify({uuid:id});}
  if(g==='document'&&a==='get'){(await import('node:fs')).writeFileSync(args[args.indexOf('--out-file')+1],docs.get(args[2]));return '';}
  throw new Error('unexpected '+args.join(' '));
 };
 return {run,items,docs};
}
test('files are imported once, compared by value, and replaced by references only after a match',async()=>{
 const {mkdtemp,writeFile,readFile,stat,access,rm}=await import('node:fs/promises');const {tmpdir}=await import('node:os');const {join}=await import('node:path');
 const dir=await mkdtemp(join(tmpdir(),'oxi-op-import-'));
 try{
  const envFile=join(dir,'app.env');await writeFile(envFile,'# app\nAPI_KEY=synthetic-api\nURL=https://example.test\nEMPTY=\n',{mode:0o600});
  const keyFile=join(dir,'id.key');await writeFile(keyFile,'synthetic-private-key-bytes');
  const v=fakeVault();
  const plan=[{file:envFile,title:'App env',kind:'env'},{file:keyFile,title:'Backup key',kind:'document'}];
  const first=await importFiles(v.run,{},'vault-1',plan,undefined,'darwin');
  assert.deepEqual(first.results.map(r=>[r.state,r.kind,r.keys??null]),[['imported','env',['API_KEY','URL']],['imported','document',null]]);
  assert(!JSON.stringify(first).includes('synthetic'));
  const again=await importFiles(v.run,{},'vault-1',plan,undefined,'darwin');
  assert.deepEqual(again.results.map(r=>r.state),['already-imported','already-imported']);
  assert.equal(v.items.size,2,'a rerun creates nothing new');
  await writeFile(envFile,'API_KEY=changed\nURL=https://example.test\n');
  assert.equal((await importFiles(v.run,{},'vault-1',plan.slice(0,1),undefined,'darwin')).results[0].state,'differs');
  const refused=await replaceWithReferences(v.run,{},'vault-1',[{...plan[0],itemId:first.results[0].itemId}]);
  assert.deepEqual(refused.results[0],{file:envFile,state:'failed',code:'values-differ'});
  assert.equal(await readFile(envFile,'utf8'),'API_KEY=changed\nURL=https://example.test\n','nothing is rewritten when values differ');
  await writeFile(envFile,'# app\nAPI_KEY=synthetic-api\nURL=https://example.test\nEMPTY=\n',{mode:0o600});
  const kept=await replaceWithReferences(v.run,{},'vault-1',plan.slice(1).map(p=>({...p,itemId:first.results[1].itemId})));
  assert.deepEqual(kept.results.map(r=>[r.state,r.code]),[['skipped','no-archive-dir']],'without an archive folder a key file is never touched');
  await access(keyFile);
  const archive=join(dir,'archive');
  const done=await replaceWithReferences(v.run,{},'vault-1',plan.map((p,i)=>({...p,itemId:first.results[i].itemId})),undefined,archive);
  assert.deepEqual(done.results.map(r=>r.state),['referenced','moved']);
  const moved=join(archive,keyFile.replace(/^\/+/,''));
  assert.equal(done.results[1].movedTo,moved);
  assert.equal(await readFile(moved,'utf8'),'synthetic-private-key-bytes','the key file is moved intact, never deleted');
  assert.equal((await stat(archive)).mode&0o777,0o700);
  const text=await readFile(envFile,'utf8');
  assert(!text.includes('synthetic'));assert(text.includes('API_KEY=op://vault-1/'+first.results[0].itemId+'/Environment/API_KEY'));assert(text.includes('# app')&&text.includes('EMPTY='));
  assert.equal((await stat(envFile)).mode&0o777,0o600);
  await assert.rejects(access(keyFile));
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('a service note replaces its previous version, which goes to the archive',async()=>{
 const {registryInventory}=await import('./dist/test/registry.js');
 const vault='v'.repeat(26),old='a'.repeat(26),fresh='b'.repeat(26);
 const previous={id:old,vault:{id:vault},title:'Registry',version:1,category:'SECURE_NOTE',notesPlain:vault};
 const items=new Map([[old,previous]]);const archived=[];
 const run=async(_b,args)=>{
  if(args[0]==='vault')return JSON.stringify([{id:vault,name:'Example'}]);
  if(args[1]==='list')return JSON.stringify([...items.values()]);
  if(args[1]==='get')return JSON.stringify(items.get(args[2]));
  if(args[1]==='create'){items.set(fresh,{...templateOf(args),id:fresh,version:1,vault:{id:vault}});return JSON.stringify({id:fresh});}
  if(args[1]==='delete'){archived.push(args[2]);items.delete(args[2]);return '';}
  throw new Error('unexpected');};
 const inventory=await registryInventory(args=>run('op',args),vault,'Registry');
 assert.deepEqual(inventory,{expectedId:old,expectedVersion:1,vaults:[{id:vault,name:'Example'}]});
 const step={kind:'note',vaultId:vault,item:'Registry',text:'New '+vault,expectedId:old,expectedVersion:1};
 for(const change of [{expectedVersion:2},{text:'incomplete'},{text:vault+' '+'c'.repeat(26)}]){
  const refused=await runTidy(run,{},[{...step,...change}]);
  assert.equal(refused.results[0].ok,false);assert.equal(items.size,1);assert.deepEqual(archived,[]);
 }
 const r=await runTidy(run,{},[step]);
 assert.deepEqual(r.results,[{kind:'note',ok:true}]);assert.deepEqual(archived,[old]);
 assert.equal(items.get(fresh).fields[0].value,step.text);
 items.get(fresh).category='LOGIN';
 const refused=await runTidy(run,{},[step]);
 assert.deepEqual(refused.results[0],{kind:'note',ok:false,code:'not-a-note'});
});
test('the env reader refuses what a loader could read differently',()=>{
 assert.equal(parseEnv('A="x\\ny"').ambiguous,true,'escapes in double quotes');
 assert.equal(parseEnv('A="${HOST}/db"').ambiguous,true,'expansion in double quotes');
 assert.equal(parseEnv('A=$HOME/x').ambiguous,true,'expansion unquoted');
 assert.equal(parseEnv('A=1\nA=2').ambiguous,true,'duplicate keys');
 assert.deepEqual(parseEnv("A='lit $x \\n'\r\nB=2 # c\r\n"),{entries:[{key:'A',value:'lit $x \\n'},{key:'B',value:'2'}],ambiguous:false});
});
test('references keep CRLF, comments and empty values, and refuse links and planned env files kept as documents',async()=>{
 const {mkdtemp,writeFile,readFile,symlink,link,rm,access}=await import('node:fs/promises');const {tmpdir}=await import('node:os');const {join}=await import('node:path');
 const dir=await mkdtemp(join(tmpdir(),'oxi-op-ref-'));
 try{
  const v=fakeVault();
  const crlf=join(dir,'win.env');await writeFile(crlf,'KEY=synthetic-a # note\r\nEMPTY=""\r\n',{mode:0o600});
  const amb=join(dir,'pem.env');await writeFile(amb,'PEM="-----BEGIN\nsynthetic\n-----END"\n');
  const plan=[{file:crlf,title:'Win',kind:'env'},{file:amb,title:'Pem',kind:'env'}];
  const imported=await importFiles(v.run,{},'vault-1',plan,undefined,'darwin');
  assert.deepEqual(imported.results.map(r=>[r.state,r.kind]),[['imported','env'],['imported','document']]);
  const done=await replaceWithReferences(v.run,{},'vault-1',plan.map((p,i)=>({...p,itemId:imported.results[i].itemId})));
  assert.deepEqual(done.results.map(r=>[r.state,r.code??null]),[['referenced',null],['skipped','kept-as-document']]);
  assert.equal(await readFile(crlf,'utf8'),'KEY=op://vault-1/'+imported.results[0].itemId+'/Environment/KEY # note\r\nEMPTY=""\r\n');
  await access(amb);
  const target=join(dir,'real.env');await writeFile(target,'S=synthetic-s\n');
  const sl=join(dir,'link.env');await symlink(target,sl);
  const hl=join(dir,'hard.env');await link(target,hl);
  const imp2=await importFiles(v.run,{},'vault-1',[{file:target,title:'Real',kind:'env'}],undefined,'darwin');
  const id=imp2.results[0].itemId;
  const linked=await replaceWithReferences(v.run,{},'vault-1',[{file:sl,title:'Real',kind:'env',itemId:id},{file:hl,title:'Real',kind:'env',itemId:id}]);
  assert.deepEqual(linked.results.map(r=>r.code),['symlink','hard-link']);
  assert.equal(await readFile(target,'utf8'),'S=synthetic-s\n','the real file is untouched');
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('the archive keeps the path relative to home and refuses odd paths',()=>{
 const U=['','users-root','u'].join('/');
 assert.equal(archiveTarget('/arc',U+'/cc/p/.env',U),'/arc/cc/p/.env');
 assert.equal(archiveTarget('/arc','/srv/x/key.json',U),'/arc/srv/x/key.json');
 assert.throws(()=>archiveTarget('/arc',U+'/../etc/passwd',U),/archive-path/);
 assert.throws(()=>archiveTarget('/arc','/',U),/archive-path/);
});
test('a key file never leaves the archive through a link and never replaces an archived file',async()=>{
 const {mkdtemp,writeFile,readFile,rm,mkdir,symlink,access}=await import('node:fs/promises');const {tmpdir}=await import('node:os');const {join}=await import('node:path');
 const {contract}=await import('./dist/test/contract.js');
 const dir=await mkdtemp(join(tmpdir(),'oxi-op-arc-'));
 try{
  const v=fakeVault();
  const src=join(dir,'src');await mkdir(src);const outside=join(dir,'outside');await mkdir(outside);
  const a=join(src,'a.key');const b=join(src,'b.key');const c=join(src,'c.key');
  await writeFile(a,'synthetic-a');await writeFile(b,'synthetic-b');await writeFile(c,'synthetic-c');
  const plan=[{file:a,title:'A',kind:'document'},{file:b,title:'B',kind:'document'},{file:c,title:'C',kind:'document'}];
  const imported=await importFiles(v.run,{},'vault-1',plan,undefined,'darwin');
  const withIds=plan.map((p,i)=>({...p,itemId:imported.results[i].itemId}));
  // A link planted inside the archive path is refused; the key stays put and nothing lands outside.
  const archive=join(dir,'archive');const first=src.replace(/^\/+/,'').split('/')[0];
  await mkdir(archive);await symlink(outside,join(archive,first));
  const linked=await replaceWithReferences(v.run,{},'vault-1',withIds.slice(0,1),undefined,archive);
  assert.deepEqual(linked.results.map(r=>[r.state,r.code]),[['failed','archive-link']]);
  await access(a);
  // A file that appears in the archive while 1Password is consulted is never overwritten.
  const clean=join(dir,'clean');const bTarget=join(clean,b.replace(/^\/+/,''));
  const racing=async(...args)=>{const out=await v.run(...args);if(args[1][0]==='document'&&args[1][1]==='get'){await mkdir(join(bTarget,'..'),{recursive:true});await writeFile(bTarget,'already-archived');}return out;};
  const raced=await replaceWithReferences(racing,{},'vault-1',withIds.slice(1,2),undefined,clean);
  assert.deepEqual(raced.results.map(r=>[r.state,r.code]),[['failed','archive-exists']]);
  assert.equal(await readFile(bTarget,'utf8'),'already-archived');assert.equal(await readFile(b,'utf8'),'synthetic-b');
  // A successful move passes the strict RPC result schema.
  const moved=await replaceWithReferences(v.run,{},'vault-1',withIds.slice(2),undefined,clean);
  assert.equal(moved.results[0].state,'moved');
  contract.importFiles.output.parse(moved);
  await assert.rejects(access(c));assert.equal(await readFile(moved.results[0].movedTo,'utf8'),'synthetic-c');
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('across file systems a key file is copied exclusively, checked, then removed',async()=>{
 const {mkdtemp,writeFile,readFile,rm,access,stat}=await import('node:fs/promises');const {tmpdir}=await import('node:os');const {join}=await import('node:path');
 const dir=await mkdtemp(join(tmpdir(),'oxi-op-xdev-'));
 const crossDevice=async()=>{const e=new Error('cross-device link');e.code='EXDEV';throw e;};
 try{
  const src=join(dir,'k.key');const dst=join(dir,'moved.key');await writeFile(src,'synthetic-k',{mode:0o600});
  assert.equal(await moveNoClobber(src,dst,Buffer.from('synthetic-k'),0o100600,crossDevice),true);
  await assert.rejects(access(src));assert.equal(await readFile(dst,'utf8'),'synthetic-k');assert.equal((await stat(dst)).mode&0o777,0o600);
  const src2=join(dir,'k2.key');await writeFile(src2,'synthetic-k2');
  await assert.rejects(moveNoClobber(src2,dst,Buffer.from('synthetic-k2'),0o100600,crossDevice),/archive-exists/);
  assert.equal(await readFile(dst,'utf8'),'synthetic-k','an archived file is never replaced');assert.equal(await readFile(src2,'utf8'),'synthetic-k2');
  const dst3=join(dir,'differs.key');
  await assert.rejects(moveNoClobber(src2,dst3,Buffer.from('another-snapshot'),0o100600,crossDevice),/archive-copy-differs/);
  await assert.rejects(access(dst3));assert.equal(await readFile(src2,'utf8'),'synthetic-k2','a copy that does not match is removed and the original kept');
  // A source replaced during the copy is kept and the copy removed.
  const dst4=join(dir,'rotated.key');
  const rotated=async()=>{if(await readFile(src2,'utf8')!=='synthetic-k2')throw Object.assign(new Error('[changed-during-run] changed'),{});};
  await writeFile(src2,'synthetic-k2');
  const rotating=async()=>{await writeFile(src2,'synthetic-rotated');await rotated();};
  await assert.rejects(moveNoClobber(src2,dst4,Buffer.from('synthetic-k2'),0o100600,crossDevice,rotating),/changed-during-run/);
  await assert.rejects(access(dst4));assert.equal(await readFile(src2,'utf8'),'synthetic-rotated','the rotated source is never deleted');
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('a locked file is reported by code, left as it is, and leaves no rewritten copy behind',async t=>{
 if(!['linux','darwin'].includes(process.platform))return t.skip('POSIX only');
 if(process.getuid?.()===0)return t.skip('root ignores folder permissions');
 const {mkdtemp,writeFile,readFile,readdir,chmod,rm,mkdir}=await import('node:fs/promises');const {tmpdir}=await import('node:os');const {join}=await import('node:path');const {execFileSync}=await import('node:child_process');
 const dir=await mkdtemp(join(tmpdir(),'oxi-op-lock-'));const ro=join(dir,'ro');await mkdir(ro);
 const flagged=join(dir,'flagged.env');const doc=join(ro,'key.json');const env=join(ro,'app.env');
 try{
  const v=fakeVault();
  await writeFile(flagged,'A=synthetic-a\n');await writeFile(doc,'{"k":"synthetic"}');await writeFile(env,'B=synthetic-b\n');
  const plan=[{file:doc,title:'Doc',kind:'document'},{file:env,title:'Env',kind:'env'}];
  if(process.platform==='darwin')plan.push({file:flagged,title:'Flagged',kind:'env'});
  const imported=await importFiles(v.run,{},'vault-1',plan,undefined,'darwin');
  assert(imported.results.every(r=>r.state==='imported'));
  // A read-only folder refuses both the rewrite and the removal; macOS also has the immutable flag.
  await chmod(ro,0o555);
  if(process.platform==='darwin')execFileSync('chflags',['uchg',flagged]);
  const done=await replaceWithReferences(v.run,{},'vault-1',plan.map((p,i)=>({...p,itemId:imported.results[i].itemId})),undefined,join(dir,'archive'));
  assert.deepEqual(done.results.map(r=>[r.state,r.code]),plan.map(()=>['failed','file-locked']));
  assert.equal(await readFile(doc,'utf8'),'{"k":"synthetic"}');assert.equal(await readFile(env,'utf8'),'B=synthetic-b\n');
  if(process.platform==='darwin')assert.equal(await readFile(flagged,'utf8'),'A=synthetic-a\n');
  assert.deepEqual((await readdir(dir)).filter(n=>n.includes('.oxi-op-')),[],'no rewritten copy is left next to a locked file');
  assert.deepEqual((await readdir(ro)).sort(),['app.env','key.json']);
 }finally{
  if(process.platform==='darwin')try{execFileSync('chflags',['nouchg',flagged]);}catch{}
  await chmod(ro,0o755).catch(()=>{});await rm(dir,{recursive:true,force:true});
 }
});
test('an empty assignment followed by a comment stays empty and untouched',()=>{
 assert.deepEqual(parseEnv('EMPTY= # intentionally unset\nA=1'),{entries:[{key:'A',value:'1'}],ambiguous:false});
});
test('a file changed while 1Password is consulted is neither deleted nor overwritten',async()=>{
 const {mkdtemp,writeFile,readFile,rm}=await import('node:fs/promises');const {tmpdir}=await import('node:os');const {join}=await import('node:path');
 const dir=await mkdtemp(join(tmpdir(),'oxi-op-race-'));
 try{
  const v=fakeVault();
  const envFile=join(dir,'a.env');await writeFile(envFile,'K=synthetic-old\n');
  const keyFile=join(dir,'k.key');await writeFile(keyFile,'synthetic-old-key');
  const plan=[{file:envFile,title:'A',kind:'env'},{file:keyFile,title:'K',kind:'document'}];
  const imported=await importFiles(v.run,{},'vault-1',plan,undefined,'darwin');
  const racing=async(b,args,e,i)=>{if(args[0]==='item'&&args[1]==='get'){await writeFile(envFile,'K=synthetic-rotated\n');await writeFile(keyFile,'synthetic-rotated-key');}return v.run(b,args,e,i);};
  const done=await replaceWithReferences(racing,{},'vault-1',plan.map((p,i)=>({...p,itemId:imported.results[i].itemId})),undefined,join(dir,'archive'));
  assert.equal(done.results[0].code,'changed-during-run');
  assert(['changed-during-run','values-differ'].includes(done.results[1].code),'the key file changed before or during its check');
  assert(done.results.every(r=>r.state==='failed'));
  assert.equal(await readFile(envFile,'utf8'),'K=synthetic-rotated\n');assert.equal(await readFile(keyFile,'utf8'),'synthetic-rotated-key');
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('a source replaced during a same-device archive move is kept',async()=>{
 const {mkdtemp,writeFile,readFile,rm,link,unlink,access}=await import('node:fs/promises');
 const {tmpdir}=await import('node:os');const {join}=await import('node:path');
 const dir=await mkdtemp(join(tmpdir(),'oxi-op-rotate-'));
 try{
  const source=join(dir,'source.key'),target=join(dir,'archive.key');
  await writeFile(source,'synthetic-original');
  const rotatingLink=async(from,to)=>{await link(from,to);await unlink(from);await writeFile(from,'synthetic-replacement');};
  const unchanged=async()=>{if(await readFile(source,'utf8')!=='synthetic-original')throw new Error('[changed-during-run] source replaced');};
  await assert.rejects(moveNoClobber(source,target,Buffer.from('synthetic-original'),0o100600,rotatingLink,unchanged),/changed-during-run/);
  assert.equal(await readFile(source,'utf8'),'synthetic-replacement');
  await assert.rejects(access(target));
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('write proof fails closed on arbitrary create failures and malformed responses',async()=>{
 for(const failure of [Error('denied'),Error('[op-item-create] permission denied'),'not-json','{}']){
  const run=async(_b,args)=>{
   if(args[0]==='vault')return '[{"id":"v"}]';
   if(args[1]==='list')return '[]';
   if(args[1]==='template')return '{"category":"LOGIN","fields":[{"id":"username"},{"id":"password"}]}';
   if(failure instanceof Error)throw failure;
   return failure;
  };
  await assert.rejects(probeServiceScope(run,{},'v'),e=>e.code==='probe-inconclusive');
 }
});
test('an inconclusive probe and a failed vault setup name the step without provider text',async()=>{
 const {errorDetail}=await import('./dist/test/errors.js');
 const probe=(failing,error)=>probeServiceScope(async(_b,args)=>{
  if(args[0]==='vault')return '[{"id":"v"}]';
  if(args[1]===failing)throw error;
  if(args[1]==='list')return '[]';
  if(args[1]==='template')return '{"category":"LOGIN","fields":[{"id":"username"},{"id":"password"}]}';
  if(args[1]==='create')return '{"id":"item"}';
  return JSON.stringify({id:'item'});
 },{},'v');
 const named=detail=>e=>e.code==='probe-inconclusive'&&errorDetail(new Error('Host call failed: '+e.message))===detail&&!e.message.includes('synthetic-canary');
 await assert.rejects(probe('create',new OpError('exit',12)),named('item-create-exit-12'));
 await assert.rejects(probe('create',new OpError('timeout')),named('item-create-timeout'));
 await assert.rejects(probe('template',new OpError('exit',9)),named('item-template-exit-9'));
 await assert.rejects(probe('create',new Error('synthetic-canary')),named('item-create-failed'));
 await assert.rejects(provisionProjectVault(async(_b,args)=>{if(args[1]==='create')throw new OpError('exit',1);return '[]';},{},'target','Example'),
  e=>e.code==='op-exit'&&e.reason==='exit'&&errorDetail(e)==='vault-create-exit-1');
 assert.equal(errorDetail(new Error('[key-field] Key "[detail:forged]" is missing')),undefined);
});
test('op failures have safe distinct types',async()=>{
 for(const [command,args,kind] of [
  ['synthetic-missing-program',[],'spawn'],
  [process.execPath,['-e','process.kill(process.pid)'],'signal'],
  [process.execPath,['-e',"process.stdout.write('x'.repeat(1100000))"],'overflow'],
  [process.execPath,['-e',"console.error('synthetic-canary');process.exit(1)"],'exit']
 ])await assert.rejects(runProcess(command,args,{}),e=>e.kind===kind&&!e.message.includes('synthetic-canary'));
});
test('service budget bounds provider calls and preserves only known quota fields',async()=>{
 const {serviceHealth}=await import('./dist/test/core.js');
 const calls=[];
 const run=async(_b,args)=>{
  calls.push(args.slice(0,2).join(' '));
  if(args[0]==='vault')return '{"id":"v"}';
  return 'TYPE ACTION LIMIT USED REMAINING RESET\ntoken read 100 8 92 44 minutes from now\ntoken write 10 0 10 N/A\naccount read_write 100 100 0 6 hours from now';
 };
 const first=await serviceHealth(run,{},'v',1);
 assert.equal(first.limits,'unknown');assert.deepEqual(calls,['vault get']);
 const report=await serviceHealth(run,{},'v',2);
 assert.equal(report.limits[2].remaining,0);assert.equal(report.limits[2].reset,'6 hours from now');
 assert.equal(report.limits[1].reset,'unknown');
 assert.deepEqual(calls,['vault get','vault get','service-account ratelimit']);
 const invalid=await serviceHealth(async(_b,args)=>args[0]==='vault'?'{"id":"v"}':'synthetic-canary',{},'v',2);
 assert.equal(invalid.limits,'unknown');
});
test('a partial registry must never replace a note',async()=>{
 const calls=[];
 const run=async(_b,args)=>{
  calls.push(args[1]);
  if(args[1]==='list')return '[{"id":"old","category":"SECURE_NOTE","title":"Registry"}]';
  if(args[1]==='get')return JSON.stringify({id:'old',category:'SECURE_NOTE',title:'Registry',version:1,notesPlain:'a'.repeat(26)});
  return '{}';
 };
 const r=await runTidy(run,{},[{kind:'note',vaultId:'v'.repeat(26),item:'Registry',text:'partial',expectedId:'old',expectedVersion:1}]);
 assert.equal(r.results[0].ok,false);assert(!calls.includes('create'));assert(!calls.includes('delete'));
});

test('uncertain create is reconciled once and cleanup never deletes a near match',async()=>{
 for(const mode of ['lost','duplicate','changed','cleanup-error','residue']){
  let item,deleted=0,creates=0;
  const run=async(_b,args)=>{
   if(args[0]==='vault')return '[{"id":"v"}]';
   if(args[1]==='template')return '{"category":"LOGIN","fields":[{"id":"username"},{"id":"password"}]}';
   if(args[1]==='list')return JSON.stringify(!item?[]:mode==='duplicate'?[item,{...item,id:'second'}]:[item]);
   if(args[1]==='create'){
    creates++;
    item={...templateOf(args),id:'first',vault:{id:'v'}};
    if(mode==='changed')item.fields[1].value='different';
    if(['lost','duplicate','changed'].includes(mode))throw new Error('synthetic-canary');
    return '{"id":"first"}';
   }
   if(args[1]==='get')return JSON.stringify(item);
   if(args[1]==='delete'){
    deleted++;
    if(mode==='cleanup-error')throw Error('synthetic-canary');
    if(mode!=='residue')item=undefined;
    return '';
   }
  };
  await assert.rejects(probeServiceScope(run,{},'v'),e=>e.code==='probe-inconclusive'&&!e.message.includes('synthetic-canary'));
  assert.equal(creates,1);assert.equal(deleted,['duplicate','changed'].includes(mode)?0:1);
 }
});
test('op diagnostics are bounded, typed and never echoed',async t=>{
 const {opJson}=await import('./dist/test/errors.js');
 assert.throws(()=>opJson('synthetic-canary'),e=>e.kind==='invalid-json'&&!e.message.includes('synthetic-canary'));
 await assert.rejects(runProcess('unused',[],{},undefined,AbortSignal.abort()),e=>e.kind==='cancelled');
 const dir=await mkdtemp(join(tmpdir(),'example-op-'));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const file=join(dir,'example-cli');
 await writeFile(file,'#!'+process.execPath+'\nconsole.error(process.env.DIAGNOSTIC);process.exit(1)',{mode:0o700});
 const message='You do not have permission to perform this action';
 for(const [text,kind] of [[message,'write-denied'],['synthetic-canary '+message,'exit'],[message+'\nsynthetic-canary','exit']])
  await assert.rejects(runProcess(file,['item','create'],{DIAGNOSTIC:text}),e=>e.kind===kind&&!e.message.includes('synthetic-canary'));
 // Recent op versions name the refusal by its own number and exit with 12 instead of 1.
 await writeFile(file,'#!'+process.execPath+'\nconsole.error(process.env.DIAGNOSTIC);process.exit(Number(process.env.STATUS))',{mode:0o700});
 const stamp='[ERROR] 2026/01/02 03:04:05 ',numbered='(101) '+message;
 for(const [text,status,args,kind] of [
  [stamp+numbered+' ',12,['item','create'],'write-denied'],[stamp+'Permission: '+numbered,12,['item','create'],'write-denied'],
  [stamp+numbered,1,['item','create'],'write-denied'],
  [stamp+numbered,2,['item','create'],'exit'],[stamp+numbered,12,['item','list'],'exit'],
  [stamp+numbered+': synthetic-canary',12,['item','create'],'exit'],[stamp+numbered+'\nsynthetic-canary',12,['item','create'],'exit'],
  [stamp+'(102) '+message,12,['item','create'],'exit'],[stamp+'synthetic-canary',12,['item','create'],'exit'],['',12,['item','create'],'exit'],
 ])await assert.rejects(runProcess(file,args,{DIAGNOSTIC:text,STATUS:String(status)}),e=>e.kind===kind&&!e.message.includes('synthetic-canary'),text+' / '+status);
 const {createServer}=await import('node:net');
 const socket=join(dir,'s');
 let reply;
 const server=createServer(client=>client.once('data',()=>client.end(JSON.stringify(reply))));
 await new Promise(resolve=>server.listen(socket,resolve));
 t.after(()=>server.close());
 for(const [data,kind] of [[{code:124,error:'timeout'},'timeout'],[{code:2,error:'output-too-large'},'overflow'],
  [{code:127,error:'spawn-failed'},'spawn'],[{code:-9},'signal'],[null,'broker-protocol'],
  [{code:0,stdout:'synthetic-canary'},'broker-protocol'],[{code:1,error:'synthetic-canary'},'broker-protocol']]){
  reply=data;
  await assert.rejects(brokerRunner(socket)('op',[],{}),e=>e.kind===kind&&!e.message.includes('synthetic-canary'));
 }
});
test('private templates reject redirected and writable runtime directories',async t=>{
 const {symlink,chmod}=await import('node:fs/promises');
 const dir=await mkdtemp(join(tmpdir(),'example-runtime-')),original=process.env.XDG_RUNTIME_DIR;
 t.after(async()=>{if(original===undefined)delete process.env.XDG_RUNTIME_DIR;else process.env.XDG_RUNTIME_DIR=original;await rm(dir,{recursive:true,force:true});});
 await symlink(dir,join(dir,'redirect'));
 for(const path of [join(dir,'redirect'),dir,'relative']){
  if(path===dir)await chmod(dir,0o777);
  process.env.XDG_RUNTIME_DIR=path;
  await assert.rejects(withTemplateFile('{}','linux',async()=>{}),e=>e.code==='template-directory');
 }
});
test('read-back rejects duplicate IDs, wrong sections and incorrect values',async()=>{
 const {storeFields}=await import('./dist/test/core.js');
 const plan={category:'PASSWORD',fields:[{id:'password'},{id:'second',section:'custom'}]};
 const values=['synthetic-first','synthetic-second'];
 const base={id:'item',title:'Example',category:'PASSWORD',vault:{id:'v'},sections:[{id:'custom'}],fields:[{id:'password',value:values[0]},{id:'second',section:{id:'custom'},value:values[1]}]};
 for(const mutate of [x=>x.fields.push(x.fields[1]),x=>x.fields[1].section.id='other',x=>x.fields[1].value='wrong',
  x=>x.fields[0].id='other',x=>x.id='other',x=>x.vault.id='wrong',x=>x.category='LOGIN',x=>x.title='wrong']){
  const item=structuredClone(base);mutate(item);
  const run=async(_b,args)=>JSON.stringify(args[1]==='list'?[base]:item);
  await assert.rejects(storeFields(run,{},'v','Example',plan,values),e=>e.code==='item-differs');
 }
});

test('invalid or oversized provider inventories are incomplete',async()=>{
 for(const data of ['synthetic-invalid','null','[null]',JSON.stringify(Array.from({length:201},(_,i)=>({id:'id'+i,name:'Example'})))]){
  const run=async(_b,args)=>args[1]==='list'?data:JSON.stringify({id:args[2]});
  const result=await overviewVaults(run,{},new Set());
  assert.equal(result.vaultsTruncated,true);assert(result.vaults.length<=200);
 }
});
test('registry archive waits for read-back and a fresh previous revision',async()=>{
 const vault='v'.repeat(26),old='a'.repeat(26),fresh='b'.repeat(26);
 const step={kind:'note',vaultId:vault,item:'Registry',text:'New '+vault,expectedId:old,expectedVersion:1};
 for(const race of ['new','old']){
  const items=[{id:old,vault:{id:vault},title:'Registry',version:1,category:'SECURE_NOTE',notesPlain:vault}];
  let deleted=false;
  const run=async(_b,args)=>{
   if(args[0]==='vault')return JSON.stringify([{id:vault,name:'Example'}]);
   if(args[1]==='list')return JSON.stringify(items);
   if(args[1]==='get')return JSON.stringify(items.find(x=>x.id===args[2]));
   if(args[1]==='create'){
    items.push({...items[0],id:fresh,notesPlain:race==='new'?'wrong':step.text});
    if(race==='old')items[0].version++;
    return JSON.stringify({id:fresh});
   }
   if(args[1]==='delete')deleted=true;
   return '';
  };
  const report=await runTidy(run,{},[step]);
  assert.equal(items.length,2);assert.equal(report.results[0].ok,false);assert.equal(deleted,false);
 }
});

test('host service check uses the scoped token and fixed command set',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'example-health-'));
 t.after(()=>rm(directory,{recursive:true,force:true}));
 const binary=join(directory,'synthetic-cli');
 await writeFile(binary,'#!'+process.execPath+'\n'+`
 const args=process.argv.slice(2);
 if(process.env.OP_SERVICE_ACCOUNT_TOKEN!=='synthetic-canary'||process.env.OP_BIOMETRIC_UNLOCK_ENABLED!=='false')process.exit(1);
 if(args.join(' ')==='vault get example-vault --format=json --cache=false')console.log('{"id":"example-vault"}');
 else if(args.join(' ')==='service-account ratelimit --format=human-readable'){
   console.log('TYPE ACTION LIMIT USED REMAINING RESET');
   console.log('token read 20 1 19 10 minutes from now');
   console.log('token write 10 0 10 N/A');
   console.log('account read_write 100 1 99 5 hours from now');
 }else process.exit(2);
 `,{mode:0o700});
 const h=experimental_createHostEntryHarness(hostEntry);t.after(()=>h.experimental_dispose());
 const request={route:{...route,opBinary:binary,tokenEnvironment:undefined,tokenSetting:'projectServiceAccounts'},serviceAccountToken:'synthetic-canary'};
 const report=await h.experimental_call('serviceHealth',{...request,budget:2});
 assert.equal(report.available,true);assert.equal(report.limits[0].remaining,19);
 assert.equal(report.calls,2);assert(!JSON.stringify(report).includes('synthetic-canary'));
 await assert.rejects(h.experimental_call('serviceHealth',{...request,budget:3}));
});
test('Darwin accepts only standard root aliases and validates the target before template creation',async t=>{
 const fs=(await import('node:fs/promises')).default;
 const {syncBuiltinESMExports}=await import('node:module');
 const {statSync,existsSync}=await import('node:fs');
 const {dirname}=await import('node:path');
 const original=process.env.TMPDIR,local=tmpdir(),make=fs.mkdtemp;
 const directory=(uid=0,mode=0o755)=>({uid,mode,isDirectory:()=>true,isSymbolicLink:()=>false});
 const link=uid=>({uid,mode:0o777,isDirectory:()=>false,isSymbolicLink:()=>true});
 let tree,target,prefix,seen;
 t.after(()=>{
  if(original===undefined)delete process.env.TMPDIR;else process.env.TMPDIR=original;
  t.mock.restoreAll();syncBuiltinESMExports();
 });
 t.mock.method(fs,'lstat',async path=>{
  seen.push(path);
  const entry=tree.get(path);
  assert(entry,'unexpected path during validation');
  return entry;
 });
 t.mock.method(fs,'readlink',async()=>target);
 t.mock.method(fs,'realpath',async()=>join('/',target));
 // Redirect the final allocation only. Permissions, contents and cleanup use a real private directory.
 t.mock.method(fs,'mkdtemp',async requested=>{prefix=requested;return make(join(local,'example-darwin-'));});
 syncBuiltinESMExports();
 for(const alias of ['var','tmp','example']){
  const source=join('/',alias),base=join('/','private',alias);
  const root=join(base,'folders','example');
  process.env.TMPDIR=join(source,'folders','example');
  const cases=alias==='example'?['unknown-alias']:['relative','absolute','wrong-target','user-alias',
   'private-link','intermediate-link','leaf-link','regular-file','other-owner','writable'];
  for(const scenario of cases){
   seen=[];prefix=undefined;
   tree=new Map([['/',directory()],[source,link(0)],[dirname(base),directory()],[base,directory(0,alias==='tmp'?0o1777:0o755)],
    [dirname(root),directory()],[root,directory(process.getuid(),0o700)]]);
   target=scenario==='absolute'?base:base.slice(1);
   if(scenario==='user-alias')tree.set(source,link(501));
   if(scenario==='wrong-target'){
    target='other';
    for(const suffix of ['','folders','folders/example'])tree.set(join('/',target,suffix),directory());
   }
   if(scenario==='private-link')tree.set(dirname(base),link(0));
   if(scenario==='intermediate-link')tree.set(dirname(root),link(0));
   if(scenario==='leaf-link')tree.set(root,link(501));
   if(scenario==='regular-file')tree.set(dirname(root),{...directory(0,0o644),isDirectory:()=>false});
   if(scenario==='other-owner')tree.set(dirname(root),directory(process.getuid()+1));
   if(scenario==='writable')tree.set(dirname(root),directory(0,0o777));
   let file;
   const pending=withTemplateFile('{}','darwin',async path=>{
    file=path;
    assert.equal(statSync(path).mode&0o777,0o600);
    assert.equal(statSync(dirname(path)).mode&0o777,0o700);
   });
   if(['relative','absolute'].includes(scenario)){
    await pending;
    assert.equal(dirname(prefix),root);
    assert(!existsSync(dirname(file)));
    for(const path of tree.keys())assert(seen.includes(path));
   }else{
    await assert.rejects(pending,e=>e.code==='template-directory',scenario);
    assert.equal(prefix,undefined);
    if(['private-link','intermediate-link'].includes(scenario))assert(!seen.includes(root));
   }
  }
 }
});

test('prepareMigrationVault disables op cache and distinguishes vault-get, item-list and identity failures', async () => {
  const seen = [];
  const vaultId = 'a'.repeat(26);
  const okRun = async (_b, args) => {
    seen.push(args);
    if (args[0] === 'vault' && args[1] === 'list') return JSON.stringify([{id: 'b'.repeat(26), name: 'Demo Vault'}, {id: vaultId, name: 'Demo Vault'}]);
    if (args[0] === 'item' && args[1] === 'list') return JSON.stringify([{id: 'item-1', title: 'App env'}]);
    throw new Error('unexpected');
  };
  const ready = await prepareMigrationVault(okRun, {}, vaultId, 'Demo Vault');
  assert.deepEqual(ready.items, [{id: 'item-1', title: 'App env'}]);
  assert(seen[0].includes('--cache=false') && seen[1].includes('--cache=false'));

  await assert.rejects(
    prepareMigrationVault(okRun, {}, vaultId, 'Wrong Name'),
    e => e.code === 'vault-identity',
  );
  await assert.rejects(
    prepareMigrationVault(async () => {throw new OpError('exit', 1);}, {}, vaultId, 'Demo Vault'),
    e => e.code === 'vault-get-exit' && e.reason === 'exit',
  );
  await assert.rejects(
    prepareMigrationVault(async (_b, args) => {
      if (args[0] === 'vault') return JSON.stringify([{id: vaultId, name: 'Demo Vault'}]);
      throw new OpError('timeout');
    }, {}, vaultId, 'Demo Vault'),
    e => e.code === 'vault-item-list-timeout' && e.reason === 'timeout',
  );
});

test('vault preparation tells refused access from a missing vault and asks 1Password only once', async () => {
  const vaultId = 'a'.repeat(26);
  const other = {id: 'b'.repeat(26), name: 'Demo Vault'};
  const attempt = async reply => {
    const commands = [];
    const run = async (_b, args) => {commands.push(args.slice(0, 2).join(' ')); return reply();};
    const error = await prepareMigrationVault(run, {}, vaultId, 'Demo Vault').then(() => assert.fail('expected a refusal'), e => e);
    return {error, commands};
  };
  // `op` ends the same way for a dismissed prompt, a locked app and a lost connection. A second
  // command would open another prompt right after a refusal.
  for (const status of [1, 134]) {
    const {error, commands} = await attempt(() => {throw new OpError('exit', status);});
    assert.deepEqual([error.code, error.reason, commands.length], ['vault-get-exit', 'exit', 1]);
    assert(error.message.includes('(process exit ' + status + ')'), error.message);
  }
  // The list is readable, so access works and the plan names a vault this account does not have.
  for (const list of [[], [other], [null, 7, {name: 'Demo Vault'}]]) {
    const {error, commands} = await attempt(() => JSON.stringify(list));
    assert.deepEqual([error.code, commands.length], ['vault-not-found', 1]);
  }
  const renamed = await attempt(() => JSON.stringify([other, {id: vaultId, name: 'Renamed'}]));
  assert.deepEqual([renamed.error.code, renamed.commands.length], ['vault-identity', 1]);
  // An unreadable answer proves nothing about the vault.
  for (const output of ['', 'synthetic-canary', 'null', JSON.stringify({id: vaultId, name: 'Demo Vault'})]) {
    const {error, commands} = await attempt(() => output);
    assert.deepEqual([error.code, commands.length], ['vault-get-invalid-json', 1], output);
    assert(!error.message.includes('synthetic'));
  }
});

test('same-host migration opens files with the guards of the cross-host path', async t => {
  const {mkdir, readFile, symlink, truncate} = await import('node:fs/promises');
  const {closeSync, constants, openSync} = await import('node:fs');
  const {execFileSync} = await import('node:child_process');
  const dir = await mkdtemp(join(tmpdir(), 'oxi-op-guards-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const at = name => join(dir, name);
  await writeFile(at('real.env'), 'A=synthetic-a\n');
  await symlink(at('real.env'), at('link.env'));
  await mkdir(at('folder.env'));
  // Sparse files: far beyond the limit, and beyond what one plain read can return.
  for (const name of ['huge.env', 'huge.key']) {await writeFile(at(name), ''); await truncate(at(name), 3 * 1024 ** 3);}
  const refusals = {'link.env': 'symlink', 'folder.env': 'not-a-file', 'huge.env': 'file-too-large', 'huge.key': 'file-too-large'};
  const entry = name => ({file: at(name), title: name, kind: name.endsWith('.key') ? 'document' : 'env'});
  const noOp = async (_b, args) => {throw new Error('unexpected op ' + args.slice(0, 2).join(' '));};

  const imported = await importFiles(noOp, {}, 'vault-1', Object.keys(refusals).map(entry), undefined, 'linux', []);
  assert.deepEqual(imported.results.map(r => [r.title, r.state, r.code]), Object.entries(refusals).map(([name, code]) => [name, 'failed', code]));
  const referenced = await replaceWithReferences(noOp, {}, 'vault-1', Object.keys(refusals).map(name => ({...entry(name), itemId: 'item-1'})), undefined, at('archive'));
  assert.deepEqual(referenced.results.map(r => [r.state, r.code]), Object.values(refusals).map(code => ['failed', code]));
  assert.equal(await readFile(at('real.env'), 'utf8'), 'A=synthetic-a\n');

  // The limit itself is accepted; one byte more is refused before 1Password is consulted.
  const line = size => 'A=' + 'x'.repeat(size - 3) + '\n';
  await writeFile(at('limit.env'), line(MIGRATION_ENV_MAX_BYTES));
  await writeFile(at('over.env'), line(MIGRATION_ENV_MAX_BYTES + 1));
  const v = fakeVault();
  const [limit] = (await importFiles(v.run, {}, 'vault-1', [entry('limit.env')], undefined, 'linux')).results;
  assert.equal(limit.state, 'imported');
  assert.equal((await replaceWithReferences(v.run, {}, 'vault-1', [{...entry('limit.env'), itemId: limit.itemId}])).results[0].state, 'referenced');
  assert.equal((await replaceWithReferences(noOp, {}, 'vault-1', [{...entry('over.env'), itemId: limit.itemId}])).results[0].code, 'file-too-large');
  assert.equal(await readFile(at('over.env'), 'utf8'), line(MIGRATION_ENV_MAX_BYTES + 1));

  // Opening a pipe nobody writes to would block a file thread of the host process for good.
  execFileSync('mkfifo', [at('pipe.env')]);
  let released = false;
  const release = setTimeout(() => {released = true; closeSync(openSync(at('pipe.env'), constants.O_RDWR | constants.O_NONBLOCK));}, 2000);
  t.after(() => clearTimeout(release));
  const [pipe] = (await importFiles(noOp, {}, 'vault-1', [entry('pipe.env')], undefined, 'linux', [])).results;
  assert.deepEqual([pipe.code, released], ['not-a-file', false]);
  await assert.rejects(readMigrationFile(at('pipe.env'), 'env', MIGRATION_ENV_MAX_BYTES), e => e.code === 'not-a-file');
  assert.equal(released, false);
});

test('cross-host migration helpers enforce size limits, symlink/checksum guards, 0700/0600 cleanup, and zero-plaintext HMAC reference mode', async () => {
  const {mkdir, readFile, stat, symlink, link, access} = await import('node:fs/promises');
  const {randomBytes} = await import('node:crypto');
  const {existsSync, statSync} = await import('node:fs');
  const {dirname} = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'oxi-op-cross-'));
  try {
    const envFile = join(dir, 'app.env');
    await writeFile(envFile, '# comment\nAPI_KEY=synthetic-cross-secret\nEMPTY=\n', {mode: 0o600});
    const keyFile = join(dir, 'deploy.pem');
    await writeFile(keyFile, 'synthetic-private-key-material', {mode: 0o600});
    const linkFile = join(dir, 'link.env');
    await symlink(envFile, linkFile);
    const subDir = join(dir, 'sub');
    await mkdir(subDir);
    const hugeEnv = join(dir, 'huge.env');
    await writeFile(hugeEnv, 'A=' + 'x'.repeat(MIGRATION_ENV_MAX_BYTES + 10) + '\n');

    await assert.rejects(readMigrationFile(linkFile, 'env', MIGRATION_ENV_MAX_BYTES), e => e.code === 'symlink');
    await assert.rejects(readMigrationFile(subDir, 'env', MIGRATION_ENV_MAX_BYTES), e => e.code === 'not-a-file');
    await assert.rejects(readMigrationFile(join(dir, 'missing.env'), 'env', MIGRATION_ENV_MAX_BYTES), e => e.code === 'fs-enoent');
    await assert.rejects(readMigrationFile(hugeEnv, 'env', MIGRATION_ENV_MAX_BYTES), e => e.code === 'file-too-large');
    await assert.rejects(readMigrationFile(hugeEnv, 'env', MIGRATION_DOCUMENT_MAX_BYTES), e => e.code === 'file-too-large', 'host enforces per-kind cap even if caller asks for more');

    const envPayload = await readMigrationFile(envFile, 'env', MIGRATION_ENV_MAX_BYTES);
    const keyPayload = await readMigrationFile(keyFile, 'document', MIGRATION_DOCUMENT_MAX_BYTES);

    const v = fakeVault();
    const seenDocTempPaths = [];
    const seenDocFileNames = [];
    const spyingRun = async (b, args, e, input) => {
      if (args[0] === 'document' && args[1] === 'create') {
        const tempPath = args[2];
        seenDocTempPaths.push(tempPath);
        assert.equal(statSync(tempPath).mode & 0o777, 0o600);
        assert.equal(statSync(dirname(tempPath)).mode & 0o777, 0o700);
        seenDocFileNames.push(args[args.indexOf('--file-name') + 1]);
      }
      return v.run(b, args, e, input);
    };

    const badChecksum = await importMigrationPayload(spyingRun, {}, 'v'.repeat(26), {file: envFile, title: 'App env', kind: 'env'}, undefined, envPayload.bytesBase64, '0'.repeat(64));
    assert.deepEqual([badChecksum.state, badChecksum.code], ['failed', 'payload-corrupted']);

    const impEnv = await importMigrationPayload(spyingRun, {}, 'v'.repeat(26), {file: envFile, title: 'App env', kind: 'env'}, undefined, envPayload.bytesBase64, envPayload.sha256);
    assert.deepEqual([impEnv.state, impEnv.kind, impEnv.keys], ['imported', 'env', ['API_KEY']]);
    assert(!JSON.stringify(impEnv).includes('synthetic-cross-secret'));

    const impDoc = await importMigrationPayload(spyingRun, {}, 'v'.repeat(26), {file: keyFile, title: 'Deploy key', kind: 'document'}, undefined, keyPayload.bytesBase64, keyPayload.sha256);
    assert.deepEqual([impDoc.state, impDoc.kind], ['imported', 'document']);
    assert.deepEqual(seenDocFileNames, ['deploy.pem']);
    assert.equal(seenDocTempPaths.length, 1);
    assert(!existsSync(dirname(seenDocTempPaths[0])), 'document temp directory is removed in finally');

    // Failure during op document create still removes temp dir in finally.
    let failedTempPath;
    const failingDoc = await importMigrationPayload(
      async (_b, args) => {
        if (args[0] === 'document' && args[1] === 'create') {failedTempPath = args[2]; throw new OpError('exit', 1);}
        return '[]';
      },
      {},
      'v'.repeat(26),
      {file: keyFile, title: 'Failing key', kind: 'document'},
      undefined,
      keyPayload.bytesBase64,
      keyPayload.sha256,
    );
    assert.equal(failingDoc.state, 'failed');
    assert(failedTempPath && !existsSync(dirname(failedTempPath)), 'temp dir is removed even when op fails');

    // Reference mode: hashMigrationTarget returns ONLY keyed HMACs, zero plaintext values.
    const nonce = randomBytes(32).toString('hex');
    const envTarget = await hashMigrationTarget(v.run, {}, 'v'.repeat(26), impEnv.itemId, nonce);
    assert.equal(envTarget.category, 'ENV');
    assert(!JSON.stringify(envTarget).includes('synthetic-cross-secret'));

    const wrongNonce = await applyMigrationReference({file: envFile, kind: 'env'}, 'v'.repeat(26), impEnv.itemId, randomBytes(32).toString('hex'), envTarget);
    assert.deepEqual([wrongNonce.state, wrongNonce.code], ['failed', 'values-differ']);
    assert((await readFile(envFile, 'utf8')).includes('synthetic-cross-secret'));

    const hl = join(dir, 'hard.env');
    await link(envFile, hl);
    const hardRef = await applyMigrationReference({file: hl, kind: 'env'}, 'v'.repeat(26), impEnv.itemId, nonce, envTarget);
    assert.deepEqual([hardRef.state, hardRef.code], ['failed', 'hard-link']);
    await rm(hl);

    const refEnv = await applyMigrationReference({file: envFile, kind: 'env'}, 'v'.repeat(26), impEnv.itemId, nonce, envTarget);
    assert.deepEqual([refEnv.state, refEnv.keys], ['referenced', 1]);
    const rewritten = await readFile(envFile, 'utf8');
    assert(!rewritten.includes('synthetic-cross-secret'));
    assert(rewritten.includes('API_KEY=op://' + 'v'.repeat(26) + '/' + impEnv.itemId + '/Environment/API_KEY'));

    const docNonce = randomBytes(32).toString('hex');
    const docTarget = await hashMigrationTarget(v.run, {}, 'v'.repeat(26), impDoc.itemId, docNonce);
    assert.equal(docTarget.category, 'DOCUMENT');
    assert(!JSON.stringify(docTarget).includes('synthetic-private-key-material'));

    const archive = join(dir, 'archive');
    const refDoc = await applyMigrationReference({file: keyFile, kind: 'document'}, 'v'.repeat(26), impDoc.itemId, docNonce, docTarget, archive);
    assert.equal(refDoc.state, 'moved');
    assert.equal(await readFile(refDoc.movedTo, 'utf8'), 'synthetic-private-key-material');
    assert.equal((await stat(archive)).mode & 0o777, 0o700);
    await assert.rejects(access(keyFile));

    // Same-host importFiles reports fs-enoent instead of generic failed.
    const missingSameHost = await importFiles(v.run, {}, 'v'.repeat(26), [{file: join(dir, 'absent.env'), title: 'Absent', kind: 'env'}]);
    assert.deepEqual([missingSameHost.results[0].state, missingSameHost.results[0].code], ['failed', 'fs-enoent']);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('migration host handlers refuse non-desktop or unapproved routes', async t => {
  const harness = experimental_createHostEntryHarness(hostEntry);
  t.after(() => harness.experimental_dispose());
  const serviceRoute = {projectId: 'p', profile: 'routine', hostId: 'h', vaultId: 'v'.repeat(26), opBinary: '/usr/bin/op', authentication: 'service-account', tokenSetting: 'projectServiceAccounts', requireApproval: false, operations: [], allowAgentCommands: false};
  const unapprovedDesktop = {projectId: 'p', profile: 'default', hostId: 'h', vaultId: 'v'.repeat(26), opBinary: '/usr/bin/op', authentication: 'desktop', accountId: 'acct', requireApproval: false, operations: [], allowAgentCommands: false};
  const nonce = 'a'.repeat(64);
  for (const badRoute of [serviceRoute, unapprovedDesktop]) {
    await assert.rejects(harness.experimental_call('prepareMigrationVault', {route: badRoute}), /owner desktop approval/);
    await assert.rejects(harness.experimental_call('readMigrationFile', {route: badRoute, file: '/tmp/x', kind: 'env', maxBytes: 100}), /owner desktop approval/);
    await assert.rejects(harness.experimental_call('importMigrationPayload', {route: badRoute, entry: {file: '/tmp/x', title: 'T', kind: 'env'}, bytesBase64: '', sha256: nonce}), /owner desktop approval/);
    await assert.rejects(harness.experimental_call('hashMigrationTarget', {route: badRoute, itemId: 'item1', nonce}), /owner desktop approval/);
    await assert.rejects(harness.experimental_call('applyMigrationReference', {route: badRoute, file: '/tmp/x', kind: 'env', vaultId: 'v'.repeat(26), itemId: 'item1', nonce, target: {category: 'ENV', fieldHmacs: {}}}), /owner desktop approval/);
  }
});
// A stand-in for `op` that fails with the given standard error, so the exit code, pipes and
// error text are the ones of a real process.
async function failingOp(t){
 const dir=await mkdtemp(join(tmpdir(),'example-op-'));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const file=join(dir,'example-cli');
 await writeFile(file,'#!'+process.execPath+'\n'+`
 process.stdout.write(process.env.EXAMPLE_STDOUT??'');
 process.stderr.write(process.env.EXAMPLE_STDERR??'');
 process.exitCode=Number(process.env.EXAMPLE_EXIT??1);`,{mode:0o700});
 return file;
}
// Each text matches one known form, so none of them hides the loss of another.
const rateLimitMessages=[
 '[ERROR] 2026/01/02 03:04:05 (429) synthetic-canary',
 'request failed with status 429 synthetic-canary',
 '[ERROR] 2026/01/02 03:04:05 Too Many Requests: synthetic-canary',
 '[ERROR] 2026/01/02 03:04:05 could not get item "Example": rate limit reached synthetic-canary',
 'Your client has been rate-limited. synthetic-canary',
 'daily quota exceeded synthetic-canary',
 'you have exceeded your daily quota synthetic-canary',
];
test('a 1Password rate limit is recognised as a fixed category and its text is dropped',async t=>{
 const file=await failingOp(t);
 for(const text of rateLimitMessages)for(const code of [1,6])
  await assert.rejects(runProcess(file,['item','get','Example'],{EXAMPLE_STDERR:text,EXAMPLE_EXIT:String(code)}),e=>{
   assert(e instanceof OpError,text);
   assert.deepEqual([e.code,e.kind,e.status],['op-rate-limited','rate-limited',code],text);
   assert.equal(e.message,'[op-rate-limited] [op:rate-limited] process exit '+code+' output suppressed');
   assert(!JSON.stringify([e,e.stack,Object.values(e)]).includes('synthetic-canary'));
   return true;
  });
});
test('other failures, quoted titles and ordinary output are never reported as a rate limit',async t=>{
 const file=await failingOp(t);
 const title='a "rate limit" (429) key';
 const cases=[
  [['item','get','Example'],{EXAMPLE_STDERR:'[ERROR] synthetic-canary'}],
  [['item','get','Example'],{EXAMPLE_STDERR:''}],
  [['item','get','Example'],{EXAMPLE_STDERR:'You do not have permission to perform this action'}],
  [['item','create'],{EXAMPLE_STDERR:'You do not have permission to perform this action'+' '.repeat(600)+'synthetic-canary'}],
  // The CLI quotes the requested title and the vault in its errors.
  [['item','get','Rate limit API'],{EXAMPLE_STDERR:'[ERROR] 2026/01/02 03:04:05 "Rate limit API" isn\'t an item in the "Too many requests" vault.'}],
  [['item','get',title],{EXAMPLE_STDERR:'[ERROR] "'+title+'" isn\'t an item in the "Example" vault.'}],
  [['item','get','Example'],{EXAMPLE_STDERR:'[ERROR] item '+'a'.repeat(26)+' line 429 missing'}],
  [['item','get','Example'],{EXAMPLE_STDERR:'too many requests',EXAMPLE_STDOUT:'partial synthetic-canary'}],
  // Only the first 512 bytes are looked at; the rest is drained so the process can end.
  [['item','get','Example'],{EXAMPLE_STDERR:'x'.repeat(505)+' too many requests'}],
  [['item','get','Example'],{EXAMPLE_STDERR:'x'.repeat(100_000)+' too many requests'}],
 ];
 for(const [args,env] of cases)
  await assert.rejects(runProcess(file,args,env),e=>e.code==='op-exit'&&e.kind==='exit'&&!e.message.includes('synthetic-canary'),JSON.stringify([args,env]).slice(0,200));
 assert.equal(await runProcess(file,['item','get','Example'],{EXAMPLE_STDERR:'rate limit warning',EXAMPLE_STDOUT:'value',EXAMPLE_EXIT:'0'}),'value');
});
test('standard error of an operation command is not taken for a 1Password rate limit',async t=>{
 const file=await failingOp(t);
 await assert.rejects(runOwnedProcess(file,['run','--','example'],{EXAMPLE_STDERR:'too many requests'}),e=>e.code==='op-exit'&&e.kind==='exit');
 const h=experimental_createHostEntryHarness(hostEntry);t.after(()=>h.experimental_dispose());
 const script=file+'-service';
 await writeFile(script,'#!'+process.execPath+'\nconsole.error("429 Too Many Requests");process.exitCode=1;',{mode:0o700});
 const remote={...desktopRoute,credentialHostId:'credential-host',operations:[{name:'example',argv:[script],references:{EXAMPLE_PASSWORD:'op://example-vault/example-item/password'}}]};
 await assert.rejects(h.experimental_call('execute',{route:remote,operation:'example',bindings:{EXAMPLE_PASSWORD:'synthetic-canary'}}),e=>e.message.includes('[op-exit] [op:exit]')&&!e.message.includes('synthetic-canary'));
});
test('a key that cannot be read keeps the code and category of the failure',async()=>{
 const {CodedError,opReason,errorCode}=await import('./dist/test/errors.js');
 const command=async()=>assert.fail('the command must not start without its keys');
 const exec=(run,keys={K:{item:'Example',field:'credential'}})=>execWithKeys(run,command,{},'v',['x'],keys,undefined,1000);
 const text='Key Example / credential could not be read from the automation vault';
 const failing=error=>async()=>{throw error;};
 for(const [run,code,reason] of [
  [failing(new OpError('rate-limited',1,'op-rate-limited')),'op-rate-limited','rate-limited'],
  [failing(new OpError('exit',1)),'op-exit','exit'],
  [failing(new OpError('timeout')),'op-exit','timeout'],
  [failing(new OpError('cancelled',undefined,'cancelled')),'cancelled','cancelled'],
  [failing(new CodedError('cancelled','synthetic-canary')),'cancelled',undefined],
  [async()=>'synthetic-canary','op-exit','invalid-json'],
  [async()=>JSON.stringify({fields:[{label:'other',value:'synthetic-canary'}]}),'key-field',undefined],
  [failing(new Error('synthetic-canary')),'key-read-failed',undefined],
 ])await assert.rejects(exec(run),e=>{
  assert(e instanceof CodedError);
  assert.deepEqual([e.code,e.reason,errorCode(e),opReason(e)],[code,reason,code,reason]);
  assert.equal(e.message,'['+code+'] '+(reason?'[op:'+reason+'] ':'')+text);
  return true;
 });
 for(const keys of [{OP_TOKEN:{item:'a',field:'b'}},{K:{item:'../a',field:'b'}},{K:{item:'a',field:'b/c'}}])
  await assert.rejects(exec(command,keys),e=>e.code==='invalid-key-reference'&&e.message==='[invalid-key-reference] Key reference is not allowed');
});
test('a tag inside a key title is never read as the failure category',async()=>{
 const {CodedError,opReason}=await import('./dist/test/errors.js');
 assert.equal(opReason(new CodedError('key-field','Key [op:timeout] / [a] [op:exit] could not be read')),undefined);
 assert.equal(opReason(new Error('Host call failed: '+new CodedError('op-exit','x','exit').message)),'exit');
});
test('owner-approved key reading keeps the code and category of the failure',async t=>{
 const file=await failingOp(t);
 const h=experimental_createHostEntryHarness(hostEntry);t.after(()=>h.experimental_dispose());
 const names=['EXAMPLE_STDERR','EXAMPLE_STDOUT','EXAMPLE_EXIT'];
 t.after(()=>{for(const name of names)delete process.env[name];});
 const read=()=>h.experimental_call('resolveKeys',{route:{...desktopRoute,opBinary:file},keys:{K:{item:'Example',field:'password'}}});
 for(const [env,prefix] of [
  [{EXAMPLE_STDERR:rateLimitMessages[0]},'[op-rate-limited] [op:rate-limited] '],
  [{EXAMPLE_STDERR:'synthetic-canary'},'[op-exit] [op:exit] '],
  [{EXAMPLE_STDOUT:JSON.stringify({fields:[{label:'other',value:'synthetic-canary'}]}),EXAMPLE_EXIT:'0'},'[key-field] '],
  [{EXAMPLE_STDOUT:JSON.stringify({fields:[null]}),EXAMPLE_EXIT:'0'},'[key-unreadable] '],
 ]){
  Object.assign(process.env,{EXAMPLE_STDERR:'',EXAMPLE_STDOUT:'',EXAMPLE_EXIT:'1'},env);
  await assert.rejects(read(),e=>{assert(e.message.endsWith(prefix+'A requested key could not be read'),e.message);return true;});
 }
});
