import {z} from 'zod';
import type {configurationSchema} from './contract.js';

const id=z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
/** Only a plugin is named by BB itself. A thread and a command are what the client says about itself, and the page
 * cannot be told from any other client. */
export const authorSchema=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('plugin'),pluginId:z.string().min(1).max(160)}).strict(),
  z.object({kind:z.literal('thread'),threadId:id}).strict(),
  z.object({kind:z.literal('cli')}).strict(),
  z.object({kind:z.literal('client')}).strict(),
  z.object({kind:z.literal('guard')}).strict(),
]);
export type Author=z.infer<typeof authorSchema>;
export const GUARD:Author={kind:'guard'};
/** Every kind releases or weakens protection. */
export const changeSchema=z.object({
  at:z.number().int().nonnegative().max(8_640_000_000_000_000),
  kind:z.enum(['manual_block_released','mode_observe','host_unprotected','host_direct','native_suspension_off','native_restored',
    'ambiguous_acknowledged','automation_disconnected','automation_controller','automation_released','automation_resumed','state_reset']),
  by:authorSchema,
  hostId:z.string().max(160).optional(),pluginId:z.string().max(160).optional(),
}).strict();
export type ProtectionChange=z.infer<typeof changeSchema>;
export type Weakening=Pick<ProtectionChange,'kind'|'hostId'|'pluginId'>;

export function rpcAuthor(context:{experimental_caller?:{kind:string;pluginId?:string}}|undefined):Author {
  const caller=context?.experimental_caller;
  return caller?.kind==='plugin'?{kind:'plugin',pluginId:String(caller.pluginId||'unknown').slice(0,160)}:{kind:'client'};
}
export function cliAuthor(context:{threadId?:string}|undefined):Author {
  const thread=id.safeParse(context?.threadId);
  return thread.success?{kind:'thread',threadId:thread.data}:{kind:'cli'};
}
type Configuration=z.infer<typeof configurationSchema>;
/** What the next configuration protects less than the previous one. */
export function weakenings(previous:Configuration,next:Configuration):Weakening[] {
  const result:Weakening[]=[];
  if(previous.manualBlock&&!next.manualBlock)result.push({kind:'manual_block_released'});
  for(const hostId of previous.manualBlockHostIds)if(!next.manualBlockHostIds.includes(hostId))result.push({kind:'manual_block_released',hostId});
  if(previous.mode==='enforce'&&next.mode==='observe')result.push({kind:'mode_observe'});
  for(const hostId of previous.hostIds)if(!next.hostIds.includes(hostId))result.push({kind:'host_unprotected',hostId});
  for(const hostId of next.directHostIds)if(!previous.directHostIds.includes(hostId))result.push({kind:'host_direct',hostId});
  if(previous.suspendNativePluginsGlobally&&!next.suspendNativePluginsGlobally)result.push({kind:'native_suspension_off'});
  if(previous.coordinateAutomations) {
    if(!next.coordinateAutomations)result.push({kind:'automation_disconnected'});
    else if(previous.automationHostId!==next.automationHostId||previous.automationControllerPath!==next.automationControllerPath)result.push({kind:'automation_controller'});
  }
  return result;
}
/** Up to 100 entries. An unstable VPN makes Guard release its own holds again and again, so its entries go first
 * while they take more than half of the log. */
export function trimChanges(entries:ProtectionChange[]):ProtectionChange[] {
  if(entries.length<=100)return entries;
  const own=entries.filter(entry=>entry.by.kind==='guard').length>50?entries.findIndex(entry=>entry.by.kind==='guard'):0;
  return trimChanges(entries.filter((_,index)=>index!==own));
}
/** Entries of another version are left out one by one, not the whole log. */
export function readChanges(raw:unknown):ProtectionChange[] {
  return Array.isArray(raw)?raw.flatMap(value=>{const parsed=changeSchema.safeParse(value);return parsed.success?[parsed.data]:[];}).slice(-100):[];
}
