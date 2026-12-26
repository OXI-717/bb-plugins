import { z } from 'zod';
const PAUSE_MS = 1_800_000;
const DRAIN_MS = 3_600_000;
export const leaseSchema = z.object({owner:z.uuid(),createdAt:z.number().int().nonnegative(),expiresAt:z.number().int().positive()}).strict().refine(x=>x.expiresAt>x.createdAt&&x.expiresAt-x.createdAt<=DRAIN_MS);
export type Lease = z.infer<typeof leaseSchema>;
const id = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
/** Who set the pause, as the calling client reports it. BB does not verify this for a command. */
export const setterSchema = z.union([z.object({kind:z.literal('thread'),threadId:id,projectId:id.optional()}).strict(),z.object({kind:z.literal('cli')}).strict()]);
export type Setter = z.infer<typeof setterSchema>;
/** Stored next to the lease, not in it: an earlier version refuses a lease with a field it does not know. */
export const setterRecordSchema = z.object({owner:z.uuid(),createdAt:z.number(),setBy:setterSchema});
export function setterOf(context:{threadId?:string;projectId?:string}):Setter {
  const thread=id.safeParse(context.threadId),project=id.safeParse(context.projectId);
  return thread.success?{kind:'thread',threadId:thread.data,...(project.success?{projectId:project.data}:{})}:{kind:'cli'};
}
export class MaintenanceLease {
  private lease: Lease|null=null;
  private writer: Promise<unknown>=Promise.resolve();
  private setter: Setter|null=null;
  constructor(private persist:(value:Lease|null,setBy:Setter|null)=>Promise<void>,private now:()=>number=Date.now){}
  async initialize(raw:unknown,rawSetter?:unknown){
    if(raw===undefined||raw===null)return;
    const value=leaseSchema.parse(raw);
    if(value.expiresAt<=this.now()||value.createdAt>this.now()){await this.persist(null,null);return;}
    this.lease=value;
    const record=setterRecordSchema.safeParse(rawSetter);
    if(record.success&&record.data.owner===value.owner&&record.data.createdAt===value.createdAt)this.setter=record.data.setBy;
  }
  private serialize<T>(fn:()=>Promise<T>):Promise<T>{const next=this.writer.then(fn);this.writer=next.catch(()=>{});return next;}
  status():Lease|null {return this.lease&&this.lease.expiresAt>this.now()?{...this.lease}:null;}
  /** Null for a pause that an earlier version has set. */
  setBy():Setter|null {return this.status()?this.setter:null;}
  owns(owner:string):boolean {return this.status()?.owner===owner;}
  acquire(owner:string, drain = false, setBy:Setter|null = null){return this.serialize(async()=>{
    z.uuid().parse(owner);
    const current=this.status();
    if(current){if(current.owner!==owner)throw Error('Another maintenance operation owns the pause');return current;}
    const now=this.now();
    const value={owner,createdAt:now,expiresAt:now+(drain ? DRAIN_MS : PAUSE_MS)};
    await this.persist(value,setBy);this.lease=value;this.setter=setBy;return {...value};
  });}
  release(owner:string){return this.serialize(async()=>{
    z.uuid().parse(owner);
    const current=this.status();
    if(current&&current.owner!==owner)throw Error('Cannot release another operation pause');
    if(this.lease&&this.lease.owner!==owner)return false;
    await this.persist(null,null);this.lease=null;this.setter=null;return true;
  });}
}
