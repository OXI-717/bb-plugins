import type {PluginCliContext} from '@get-bb/plugin-sdk';
import {PoolManagementLocked} from './management-access.js';
import type {OperationalSnapshot,scopedReadiness} from './operational-status.js';

export interface Telemetry {
  threadProject:(threadId:string,signal?:AbortSignal)=>Promise<string|null>;
  snapshot:(projectId:string|null)=>Promise<OperationalSnapshot>;
  readiness:(projectId:string|null)=>Promise<ReturnType<typeof scopedReadiness>>;
}

export function telemetryCommand(argv:string[]) {
  return (argv[0]==='status'||argv[0]==='readiness')&&argv.includes('--read-only');
}

export async function telemetryCli(argv:string[],ctx:PluginCliContext,api:Telemetry,operator:boolean){
  const leases=argv[0]==='native'&&argv[1]==='leases'&&argv[2]==='--json'&&argv.length===3;
  const flags=new Set<string>();
  let requested:string|undefined;
  for(let i=leases?2:1;i<argv.length;i++){
    const flag=argv[i]!;
    if(flags.has(flag)||!['--project','--json','--read-only','--all-projects','--monitor'].includes(flag))
      throw new PoolManagementLocked();
    flags.add(flag);
    if(flag==='--project'){
      requested=argv[++i];
      if(!requested||!/^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,199}$/.test(requested))throw new PoolManagementLocked();
    }
  }
  const monitor=flags.has('--monitor'),all=flags.has('--all-projects');
  if(monitor&&(!operator||all||requested||argv[0]!=='status'||!flags.has('--json')))throw new PoolManagementLocked();
  if(all&&(!operator||requested))throw new PoolManagementLocked();
  let projectId:string|null=null;
  if(!monitor&&!all){
    if(operator&&requested)projectId=requested;
    else {
      // The argument is an assertion, never a source of authority. The plugin
      // process environment is shared by all clients and must not supply it.
      if(!ctx.threadId||!ctx.projectId)throw new PoolManagementLocked();
      projectId=await api.threadProject(ctx.threadId,ctx.signal);
      if(!projectId||ctx.projectId!==projectId||requested&&requested!==projectId)
        throw new PoolManagementLocked();
    }
  }
  const binding={scope:projectId===null?'all':'project',projectId};
  if(argv[0]==='readiness')return {...binding,entries:await api.readiness(projectId)};
  const snapshot=await api.snapshot(projectId);
  if(leases)return {...binding,managed:snapshot.native.managed,accounts:snapshot.native.accounts.map(
    ({accountId,active,queued,uncertain,leases,taskCapacity})=>({accountId,active,queued,uncertain,leases,taskCapacity}),
  )};
  return monitor?snapshot:{...binding,...snapshot};
}
