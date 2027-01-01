/**
 * How a pause of a running Antigravity session ended. A launcher suspends its session while Pooler does not
 * answer, so Pooler sees only the polls before and after, and in between that there are none.
 * - `resumed`: the turn goes on. - `expired`: nobody came back in time. - `guard-refused`: Guard did not admit the machine.
 * - `launcher-gone`: the machine says that the process has ended. - `ended`: the launcher itself ended the session, for example for a person.
 */
export const PAUSE_OUTCOMES=['resumed','expired','guard-refused','launcher-gone','ended'] as const;
export type PauseOutcome=typeof PAUSE_OUTCOMES[number];
/** `outageMs` begins with the last answer before the pause; the turn ran on for part of that time.
 * `announced`: a poll has said that the session is suspended. Without one only the silence speaks for a pause. */
export type PauseEntry={hostId:string;threadId:string|null;outcome:PauseOutcome;outageMs:number;announced:boolean};
interface Place {id:string;caller:{threadId?:string};executor:{hostId:string}}
interface Pause {hostId:string;threadId:string|null;since:number;runsOutAt:number;announcedAt?:number;state:'open'|'no-pause'|'told'}
/** The launcher suspends its session shortly before the end of the term and counts from there. */
const LEAD_MS=10_000;
const MOST_KEPT=1024;

export class NativePauseOutcomes {
  private readonly pauses=new Map<string,Pause>();
  private readonly recent:{at:number;outcome:PauseOutcome}[]=[];
  constructor(private readonly now:()=>number,private readonly termMs:number,private readonly pauseMs:number,
    private readonly report:(entry:PauseEntry)=>void){}

  /** The term of a session that may be suspended ended without a poll. */
  silent(lease:Place,term:number):void {if(!this.pauses.has(lease.id))this.open(lease,term);}
  /** A poll of the running session was confirmed. `term`: the end of its term before that. */
  confirmed(lease:Place,term:number,suspended:boolean):void {
    const known=this.pauses.get(lease.id);
    if(!suspended){
      // It says so only until it goes on.
      if(known?.announcedAt!==undefined)this.tell(lease.id,'resumed',known.announcedAt);
      this.pauses.delete(lease.id);
      return;
    }
    const pause=known??this.open(lease,term);
    if(pause.state==='no-pause')pause.state='open';
    pause.announcedAt=this.now();
  }
  /** Guard refused a poll of the suspended session for good. The launcher ends the session then. */
  refused(lease:Place,term:number):void {
    const pause=this.pauses.get(lease.id)??this.open(lease,term);
    pause.announcedAt??=this.now();
    this.tell(lease.id,'guard-refused');
  }
  /** A poll came too late from a launcher that has not suspended its session: it was no pause. */
  notSuspended(leaseId:string):void {
    const pause=this.pauses.get(leaseId);
    if(pause?.state==='open'&&pause.announcedAt===undefined)pause.state='no-pause';
  }
  /** Nobody can come back any more. */
  expired(leaseId:string):void {this.tell(leaseId,'expired');}
  /** The launcher gave its place back. Only a session that goes on can complete a turn. */
  released(leaseId:string,completed:boolean):void {
    const pause=this.pauses.get(leaseId);
    if(!pause)return;
    if(completed&&pause.announcedAt!==undefined)this.tell(leaseId,'resumed',pause.announcedAt);
    else if(this.ranOut(pause))this.tell(leaseId,'expired');
    // Without a word about a pause it was an ordinary end.
    else if(pause.announcedAt!==undefined)this.tell(leaseId,'ended');
    this.pauses.delete(leaseId);
  }
  /** The place was freed without the launcher. */
  gone(leaseId:string):void {
    const pause=this.pauses.get(leaseId);
    if(!pause)return;
    this.tell(leaseId,this.ranOut(pause)?'expired':'launcher-gone');
    this.pauses.delete(leaseId);
  }
  /** Kept in memory only, so it begins with the start of Pooler. */
  counts(from:number,to:number,startedAt:number){
    const counts=Object.fromEntries(PAUSE_OUTCOMES.map(outcome=>[outcome,0])) as Record<PauseOutcome,number>;
    for(const {at,outcome} of this.recent)if(at>=from&&at<to)counts[outcome]++;
    return {countedSince:this.recent.length===MOST_KEPT?this.recent[0]!.at:startedAt,...counts};
  }

  private ranOut(pause:Pause){return this.now()>=pause.runsOutAt;}
  private open({id,caller,executor}:Place,term:number):Pause {
    const pause:Pause={hostId:executor.hostId,threadId:caller.threadId??null,since:term-this.termMs,runsOutAt:term+this.pauseMs-LEAD_MS,state:'open'};
    this.pauses.set(id,pause);
    return pause;
  }
  private tell(leaseId:string,outcome:PauseOutcome,until=this.now()):void {
    const pause=this.pauses.get(leaseId);
    if(pause?.state!=='open')return;
    pause.state='told';
    if(this.recent.length>=MOST_KEPT)this.recent.shift();
    this.recent.push({at:this.now(),outcome});
    try{this.report({hostId:pause.hostId,threadId:pause.threadId,outcome,outageMs:Math.max(0,until-pause.since),announced:pause.announcedAt!==undefined});}
    catch{/* Diagnostics cannot alter a lease. */}
  }
}
