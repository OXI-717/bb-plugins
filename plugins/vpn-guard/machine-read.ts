import {errorCategory,invalidRpcOutput,judgeEvidence,type HostState} from './remote-evidence.js';
import {sharedFlight} from './shared-flight.js';

/** A read of a machine that is silent this long gets one fresh read next to it. */
export const SECOND_READ_AFTER_MS=3_000;
const MAX_READS=2;
export interface MachineReadFacts {readMs:number;reads:number}
type Running={reads:number;stop:()=>void};

/** Only this may let work run. The callers judge the evidence once more when they get it. */
const permits=(value:HostState)=>{
  const {state,evidence}=judgeEvidence(value);
  return state==='connected'&&(evidence?.assurance==='verified_ipv4'||evidence?.assurance==='system_ipv4');
};
/** The machine is gone, or it said something nobody can read. Other failed calls only brought no answer. */
const answers=(error:unknown)=>errorCategory(error)==='host_unavailable'||invalidRpcOutput(error);

/**
 * One shared read per machine and policy. A call can hang although the machine would answer the
 * next one, and every check would wait for it. So a silent read gets a second one: the first
 * permission wins, a refusal of either wins over a permission, and the end of one ends both.
 * A machine never has more than two reads, however many checks wait and however often the policy changes.
 */
export function machineReads(call:(hostId:string,signal:AbortSignal)=>Promise<HostState>,lifetime:AbortSignal,policy:()=>number) {
  const latest=new Map<string,{startedAt:number;reads:number}>();
  /** Oldest first. All but the last belong to an earlier policy. */
  const running=new Map<string,Running[]>();
  const count=(hostId:string)=>(running.get(hostId)??[]).reduce((sum,one)=>sum+one.reads,0);
  const flight=sharedFlight<string,HostState>((hostId,signal,_timeoutMs,generation)=>new Promise((resolve,reject)=>{
    // Room for this read: the policy that asked for the oldest one is gone.
    while(count(hostId)>=MAX_READS)running.get(hostId)![0]!.stop();
    const ended=new AbortController(),facts={startedAt:performance.now(),reads:1};
    let done=false,turn:ReturnType<typeof setImmediate>|undefined,permission:ReturnType<typeof setImmediate>|undefined;
    const finish=(settle:()=>void)=>{
      if(done)return;done=true;
      clearTimeout(silent);clearImmediate(turn);clearImmediate(permission);
      signal.removeEventListener('abort',abandon);
      const rest=running.get(hostId)!.filter(one=>one!==self);
      if(rest.length)running.set(hostId,rest);else running.delete(hostId);
      settle();ended.abort();
    };
    const abandon=()=>finish(()=>reject(signal.reason));
    const self:Running={get reads(){return facts.reads;},stop:()=>finish(()=>reject(new DOMException('Policy changed','AbortError')))};
    const read=(second:boolean)=>{
      const readAt=Date.now();
      Promise.resolve().then(()=>call(hostId,ended.signal)).then(value=>{
        const settle=()=>finish(()=>resolve({...value,readAt}));
        if(facts.reads===1||!permits(value))settle();
        // The other answer may already be here. A refusal in it counts.
        else permission??=setImmediate(settle);
      },error=>{
        // The second read never costs the first one its chance.
        if((second||permission)&&!answers(error))return;
        finish(()=>reject(error));
      });
    };
    const silent=setTimeout(()=>{
      // After a stall of this process the answer may wait behind this timer.
      turn=setImmediate(()=>{
        if(generation!==policy()||count(hostId)>=MAX_READS)return;
        facts.reads=2;read(true);
      });
    },SECOND_READ_AFTER_MS);
    latest.set(hostId,facts);
    running.set(hostId,[...running.get(hostId)??[],self]);
    signal.addEventListener('abort',abandon,{once:true});
    read(false);
  }),{lifetime,extendDeadline:true,joinWindowMs:Infinity});
  return {
    run:flight.run,
    /** Two reads of the earlier policy end at once. A single one still answers those who wait, but gets no second. */
    policyChanged() {for(const all of [...running.values()])for(const one of all)if(one.reads===MAX_READS)one.stop();},
    /** The last read of a machine, for the log only. */
    facts(hostId:string):MachineReadFacts|null {
      const last=latest.get(hostId);
      return last?{readMs:Math.round(performance.now()-last.startedAt),reads:last.reads}:null;
    },
    forget(hostIds:readonly string[]){for(const id of latest.keys())if(!hostIds.includes(id))latest.delete(id);},
  };
}
