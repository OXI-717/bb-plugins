import {z} from 'zod';

/**
 * What the queue for places leaves behind. A session that waits for a place and goes without one leaves a record:
 * how long it waited and for what, and why the sessions that held the places could not make room. Numbers and kinds
 * only, no chat, message or credential. Nothing here takes part in admission.
 */
export const QUEUE_TRACE_KEY='native-agy-queue-trace-v1';
const HOUR_MS=3_600_000,KEEP_MS=14*24*HOUR_MS;
export const QUEUE_RECORDS=100;
const SHOWN=50,SAVE_DELAY_MS=1_000;

/** Why a session that holds a place can or cannot be asked to make room. */
export type NativeHolderKind='asked'|'can-be-asked'|'priority'|'autopilot'|'no-chat'|'running'|'queued-message'|'failed-turn'|'launcher'|'no-answer'|'stop-unconfirmed';
const name=z.string().max(64),count=z.number().int().nonnegative();
const recordSchema=z.object({
  at:z.number(),leaseId:name,accountId:z.string().max(160),hostId:z.string().max(160),
  /** `chat`, `priority`, `autopilot` or `no-chat`. */
  session:name,
  waitedMs:count,
  /** The reason in the last answer to it. */
  reason:name,
  /** `withdrawn`: its launcher gave up, because its time was over or somebody cancelled. `lapsed`: it asked no more. `refused`: Pooler refused it, see `code`. */
  outcome:name,code:name.optional(),
  /** Places as this session may count them: without the reserve for priority chats. */
  used:count,limit:count,
  /** Places of the whole account. */
  held:count,total:count,reserved:count,unconfirmed:count,
  /** Places held by chats that ran no turn, and since when the longest of them did not. */
  idle:count,longestIdleMs:count.nullable(),
  /** While it waited: how many were asked to make room, and how many did. */
  asked:count,yielded:count,
  holders:z.record(name,count),
});
export type NativeQueueRecord=z.infer<typeof recordSchema>;
const hourSchema=z.object({at:z.number(),waited:count,started:count,left:count,freed:count});
type Hour=z.infer<typeof hourSchema>;
type Counter=Exclude<keyof Hour,'at'>;
interface Storage {get<T>(key:string):Promise<T|null|undefined>;set(key:string,value:unknown):Promise<void>}
interface Wait {accountId:string;reason:string;code?:string;asked:number;yielded:number}

const readable=<T>(schema:z.ZodType<T>,rows:unknown):T[]=>
  Array.isArray(rows)?rows.flatMap(row=>{const parsed=schema.safeParse(row);return parsed.success?[parsed.data]:[];}):[];

export class NativeQueueTrace {
  private since:number|null=null;
  private hours:Hour[]=[];
  private records:NativeQueueRecord[]=[];
  private readonly waits=new Map<string,Wait>();
  /** Sessions that have been asked to make room and have not answered yet. */
  private readonly asked=new Map<string,string>();
  private readonly looks=new Set<Promise<void>>();
  private timer:ReturnType<typeof setTimeout>|undefined;
  private writing:Promise<void>=Promise.resolve();
  private dirty=false;
  private closed=false;
  private told=false;
  /** The record cannot be written. Told once until it works again. */
  onUnstored:()=>void=()=>{};
  constructor(private readonly storage:Storage,private readonly now:()=>number){}

  async open():Promise<void> {
    const stored=await this.storage.get<{since?:unknown;hours?:unknown;records?:unknown}>(QUEUE_TRACE_KEY).catch(()=>null);
    this.since=typeof stored?.since==='number'?stored.since:this.now();
    this.hours=readable(hourSchema,stored?.hours);
    this.records=readable(recordSchema,stored?.records);
    this.prune();
  }
  /** This session was told to wait. */
  waiting(leaseId:string,accountId:string,reason:string):void {
    const known=this.waits.get(leaseId);
    if(known){known.reason=reason;delete known.code;return;}
    this.waits.set(leaseId,{accountId,reason,asked:[...this.asked.values()].filter(id=>id===accountId).length,yielded:0});
    this.count('waited');
  }
  /** It waited before this start already and is counted. Its reason comes with its next question. */
  waitsOn(leaseId:string,accountId:string):void {this.waits.set(leaseId,{accountId,reason:'',asked:0,yielded:0});}
  refused(leaseId:string,code:string):void {const wait=this.waits.get(leaseId);if(wait)wait.code=code;}
  started(leaseId:string):void {if(this.waits.delete(leaseId))this.count('started');}
  /** It goes without a place. The look at the others takes a moment; the record is made after it. */
  left(leaseId:string,look:(wait:Omit<Wait,'accountId'>|undefined)=>Promise<NativeQueueRecord>):void {
    const wait=this.waits.get(leaseId);
    this.waits.delete(leaseId);
    this.count('left');
    const done=look(wait).then(record=>{
      this.records.push(record);
      this.save();
    }).catch(()=>{/* Diagnostics cannot alter a lease. */}).finally(()=>{this.looks.delete(done);});
    this.looks.add(done);
  }
  askedToYield(leaseId:string,accountId:string):void {
    if(this.asked.has(leaseId))return;
    this.asked.set(leaseId,accountId);
    for(const wait of this.waits.values())if(wait.accountId===accountId)wait.asked++;
  }
  keepsPlace(leaseId:string):void {this.asked.delete(leaseId);}
  /** A session that held a place is gone. `stopped`: its end is confirmed. */
  gone(leaseId:string,stopped:boolean):void {
    const accountId=this.asked.get(leaseId);
    if(accountId===undefined)return;
    this.asked.delete(leaseId);
    if(!stopped)return;
    for(const wait of this.waits.values())if(wait.accountId===accountId)wait.yielded++;
    this.count('freed');
  }
  report(from:number,to:number){
    this.prune();
    const total={waited:0,started:0,left:0,freed:0};
    for(const hour of this.hours)if(hour.at>=from&&hour.at<to)for(const key of Object.keys(total) as Counter[])total[key]+=hour[key];
    const records=this.records.filter(({at})=>at>=from&&at<to).reverse();
    return {countedSince:Math.max(this.since??this.now(),this.now()-KEEP_MS),...total,records:records.slice(0,SHOWN),recordsOmitted:Math.max(0,total.left-Math.min(records.length,SHOWN))};
  }
  /** Writes what is left. Nothing is written later. */
  async close():Promise<void> {
    this.stopTimer();
    while(this.looks.size)await Promise.allSettled(this.looks);
    await this.write();
  }
  /** From now on nothing is written by itself, only by `close`. */
  stopTimer():void {
    this.closed=true;
    clearTimeout(this.timer);this.timer=undefined;
  }

  private count(what:Counter):void {
    const at=Math.floor(this.now()/HOUR_MS)*HOUR_MS;
    let hour=this.hours.find(row=>row.at===at);
    if(!hour)this.hours.push(hour={at,waited:0,started:0,left:0,freed:0});
    hour[what]++;
    this.save();
  }
  private prune():void {
    const oldest=this.now()-KEEP_MS;
    this.hours=this.hours.filter(({at})=>at>oldest-HOUR_MS).slice(-(KEEP_MS/HOUR_MS+1));
    // A look at one account can take longer than one at another, so the order of arrival is not that of the events.
    this.records=this.records.filter(({at})=>at>oldest).sort((a,b)=>a.at-b.at).slice(-QUEUE_RECORDS);
  }
  private save():void {
    this.dirty=true;
    if(this.closed||this.timer!==undefined)return;
    this.timer=setTimeout(()=>{this.timer=undefined;void this.write();},SAVE_DELAY_MS);
    this.timer.unref?.();
  }
  private write():Promise<void> {
    return this.writing=this.writing.then(async()=>{
      if(!this.dirty||this.since===null)return;
      this.dirty=false;
      this.prune();
      try{
        await this.storage.set(QUEUE_TRACE_KEY,structuredClone({since:this.since,hours:this.hours,records:this.records}));
        this.told=false;
      }catch{
        // Kept in memory and written with the next change.
        this.dirty=true;
        if(!this.told){this.told=true;try{this.onUnstored();}catch{/* Diagnostics cannot alter a lease. */}}
      }
    });
  }
}
