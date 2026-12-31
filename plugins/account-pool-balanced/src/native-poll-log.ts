import type {GuardDiagnostic} from './guard-network.js';
import type {NativeHttpRejection} from './native-sessions.js';

export const NATIVE_POLL_SUMMARY_MS=60_000;
/** Checks and polls at least this slow keep their own line. */
export const SLOW_NATIVE_GUARD_LOG_MS=1_000;
const MAX_HOSTS=64;
type Tally={polls:number;maxMs:number};

/**
 * Ordinary successful polls are counted and written once a minute. Refusals,
 * slow polls, changed Guard decisions and the first poll admitted after a Guard
 * refusal are written at once, with their request and check IDs.
 */
export class NativePollLog {
  private readonly decisions=new Map<string,string>();
  private readonly refused=new Set<string>();
  private readonly hosts=new Map<string|null,Tally>();
  private timer:ReturnType<typeof setTimeout>|undefined;
  private since=0;
  private closed=false;
  constructor(private readonly write:(level:'debug'|'warn',line:string)=>void){}

  /** One completed Guard check for the lease host, possibly shared by several polls. */
  guard(hostId:string,event:GuardDiagnostic):void {
    const allowed=event.outcome==='allowed'||event.outcome==='direct';
    const decision=event.reason??event.outcome;
    const previous=this.decisions.get(hostId);
    // A caller that left and a check settled by another one say nothing about the network.
    const silent=event.reason==='cancelled'||event.outcome==='superseded';
    if(!silent)this.remember(hostId,decision);
    const changed=!silent&&previous!==undefined&&previous!==decision;
    if(allowed&&!changed&&event.durationMs<SLOW_NATIVE_GUARD_LOG_MS)return;
    this.write('debug','Account Pooler native Guard permission '+JSON.stringify(changed?{...event,previousDecision:previous}:event));
  }

  poll(event:NativeHttpRejection):void {
    const host=event.hostId;
    if(event.status!==200){
      if(host!==null&&event.code.startsWith('native-guard-')&&(this.refused.has(host)||this.refused.size<MAX_HOSTS))this.refused.add(host);
      this.write('warn','Account Pooler native admission rejected '+JSON.stringify(event));
      return;
    }
    if(event.code!=='native-guard-check'){
      this.write('debug','Account Pooler native admission waiting '+JSON.stringify(event));
      return;
    }
    const recovered=host!==null&&this.refused.delete(host);
    if(recovered||event.durationMs===undefined||event.durationMs>=SLOW_NATIVE_GUARD_LOG_MS){
      this.write('debug','Account Pooler native poll correlation '+JSON.stringify(event));
      return;
    }
    // An answer that was still on its way when the plugin stopped.
    if(this.closed)return;
    const key=this.hosts.has(host)||this.hosts.size<MAX_HOSTS?host:null;
    const tally=this.hosts.get(key)??{polls:0,maxMs:0};
    tally.polls++;
    tally.maxMs=Math.max(tally.maxMs,event.durationMs);
    this.hosts.set(key,tally);
    if(this.timer===undefined){
      this.since=Date.now();
      this.timer=setTimeout(()=>this.flush(),NATIVE_POLL_SUMMARY_MS);
      this.timer.unref?.();
    }
  }

  /** Write the unfinished window and start no other. Safe to repeat. */
  close():void {this.closed=true;this.flush();}

  private flush():void {
    clearTimeout(this.timer);
    this.timer=undefined;
    if(!this.hosts.size)return;
    const hosts=[...this.hosts].map(([hostId,tally])=>{
      const decision=hostId===null?undefined:this.decisions.get(hostId);
      return {hostId,...tally,...(decision===undefined?{}:{decision})};
    });
    this.hosts.clear();
    this.write('debug','Account Pooler native poll summary '+JSON.stringify({
      windowMs:Math.max(0,Date.now()-this.since),
      polls:hosts.reduce((total,host)=>total+host.polls,0),
      maxMs:Math.max(...hosts.map(host=>host.maxMs)),
      hosts,
    }));
  }

  private remember(hostId:string,decision:string):void {
    // Forget the longest unseen host; its next decision only loses the comparison.
    this.decisions.delete(hostId);
    if(this.decisions.size>=MAX_HOSTS)this.decisions.delete(this.decisions.keys().next().value!);
    this.decisions.set(hostId,decision);
  }
}
