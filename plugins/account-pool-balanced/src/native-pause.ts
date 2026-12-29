import {z} from 'zod';

/** One pause of a machine never lasts longer, however often it is asked for. */
export const NATIVE_PAUSE_MAX_MS=30*60_000;
/** After its end a pause still orders the chats it has held, and a turn it refused may still be repeated. */
const REMEMBERED_MS=24*3_600_000;
const REFUSED=256,MACHINES=32,KEY='native-agy-pauses-v1';
const id=z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),time=z.number().int().nonnegative();
const pauseSchema=z.object({startedAt:time,until:time});
const recordSchema=z.object({
  pauses:z.record(id,pauseSchema).refine(value=>Object.keys(value).length<=MACHINES),
  /** Chats whose start a pause has refused, and when. */
  refused:z.record(id,time).refine(value=>Object.keys(value).length<=REFUSED),
});
export type NativePause=z.infer<typeof pauseSchema>;
interface Storage {get<T>(key:string):Promise<T|null|undefined>;set(key:string,value:unknown):Promise<void>}

/** Short pauses of the Antigravity accounts of one machine. The accounts themselves stay as they are.
 * A pause ends by the clock alone, so nothing has to be running at that moment. */
export class NativePauses {
  private pauses=new Map<string,NativePause>();
  private refused=new Map<string,number>();
  private timer:ReturnType<typeof setTimeout>|undefined;
  private tail:Promise<unknown>=Promise.resolve();
  private closed=false;
  /** Ends that have been reported. */
  private reported=new Set<string>();
  /** The pauses of these machines are over. */
  onEnded:(hostIds:string[])=>void=()=>{};
  onUnreadable:()=>void=()=>{};
  constructor(private storage:Storage,private now:()=>number){}
  async open(){
    const stored=await this.storage.get(KEY),record=recordSchema.safeParse(stored);
    if(record.success){
      this.pauses=new Map(Object.entries(record.data.pauses));
      this.refused=new Map(Object.entries(record.data.refused));
      // Whoever starts this version looks at every chat anyway.
      for(const [hostId,{until}] of this.pauses)if(until<=this.now())this.reported.add(hostId);
    }else if(stored!=null)try{this.onUnreadable();}catch{/* Diagnostics cannot stop admission. */}
    this.watch();
  }
  close(){this.closed=true;clearTimeout(this.timer);}
  /** The pause of this machine that goes on now. A clock set back before its start ends it too. */
  active(hostId:string):NativePause|null{
    const pause=this.pauses.get(hostId),now=this.now();
    return pause&&pause.startedAt<=now&&now<pause.until?pause:null;
  }
  /** The last pause of this machine, if it has ended lately. */
  ended(hostId:string):NativePause|null{
    const pause=this.pauses.get(hostId),now=this.now();
    return pause&&pause.until<=now&&now<pause.until+REMEMBERED_MS?pause:null;
  }
  current(){return [...this.pauses.keys()].flatMap(hostId=>{const pause=this.active(hostId);return pause?[{hostId,...pause}]:[];});}
  /** Stored before it is confirmed. Asked again, a pause can only become longer, up to 30 minutes from its start. */
  async start(hostId:string,ms:number):Promise<NativePause>{
    const now=this.now(),going=this.active(hostId),startedAt=going?.startedAt??now;
    const pause={startedAt,until:Math.max(going?.until??0,Math.min(now+ms,startedAt+NATIVE_PAUSE_MAX_MS))};
    await this.change(hostId,pause);
    return pause;
  }
  /** False when no pause goes on. */
  async end(hostId:string):Promise<boolean>{
    const going=this.active(hostId);
    if(!going)return false;
    await this.change(hostId,{...going,until:this.now()});
    this.report();
    return true;
  }
  refusedAt(threadId:string):number|undefined{
    const at=this.refused.get(threadId);
    return at!==undefined&&at+REMEMBERED_MS>this.now()?at:undefined;
  }
  /** Kept over a restart. Without the store it is still known as long as the plugin runs. */
  async refuse(threadId:string){
    this.refused.delete(threadId);this.refused.set(threadId,this.now());
    await this.save().catch(()=>{});
  }
  /** The chat has started since. */
  forget(threadId:string){if(this.refused.delete(threadId))void this.save().catch(()=>{});}
  private async change(hostId:string,pause:NativePause){
    const before=this.pauses.get(hostId);
    this.pauses.delete(hostId);this.pauses.set(hostId,pause);
    try{await this.save();}
    catch(error){if(before)this.pauses.set(hostId,before);else this.pauses.delete(hostId);throw error;}
    this.reported.delete(hostId);
    this.watch();
  }
  private save(){
    const now=this.now();
    for(const [hostId,{until}] of this.pauses)if(until+REMEMBERED_MS<=now)this.pauses.delete(hostId);
    for(const [threadId,at] of this.refused)if(at+REMEMBERED_MS<=now)this.refused.delete(threadId);
    const last=<T>(entries:Map<string,T>,count:number)=>Object.fromEntries([...entries].slice(-count));
    const record={pauses:last(this.pauses,MACHINES),refused:last(this.refused,REFUSED)};
    const saved=this.tail.then(()=>this.storage.set(KEY,record));
    this.tail=saved.catch(()=>{});
    return saved;
  }
  private watch(){
    clearTimeout(this.timer);
    if(this.closed)return;
    const next=Math.min(...[...this.pauses].filter(([hostId])=>!this.reported.has(hostId)).map(([,{until}])=>until));
    if(next===Infinity)return;
    this.timer=setTimeout(()=>this.report(),Math.max(50,next-this.now()));
    this.timer.unref?.();
  }
  private report(){
    const over=[...this.pauses].filter(([hostId,{until}])=>!this.reported.has(hostId)&&until<=this.now()).map(([hostId])=>hostId);
    for(const hostId of over)this.reported.add(hostId);
    if(over.length&&!this.closed)try{this.onEnded(over);}catch{/* Every held message has a time of its own. */}
    this.watch();
  }
}
