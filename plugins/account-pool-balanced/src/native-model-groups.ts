import {z} from 'zod';

/** Google counts the models of an Antigravity account in two groups, each with five hours and a week of its own.
 * Which model belongs to which group is written down here and nowhere else. */
export const nativeModelGroupSchema=z.enum(['gemini','claude']);
export type NativeModelGroup=z.infer<typeof nativeModelGroupSchema>;
export const NATIVE_MODEL_GROUPS=nativeModelGroupSchema.options;
export const otherModelGroup=(group:NativeModelGroup):NativeModelGroup=>group==='gemini'?'claude':'gemini';

/** The group a model of the acp-agy catalog spends. Null: not known, then both groups count as they did before. */
export function modelGroupOf(model:string|null|undefined):NativeModelGroup|null{
  return !model?null:/^(?:claude|gpt)-/i.test(model)?'claude':/^gemini(?:-|$)/i.test(model)?'gemini':null;
}
/** The names under which the official client reports the groups. */
export const REPORTED_NAMES:Readonly<Record<NativeModelGroup,string>>={gemini:'Gemini Models',claude:'Claude and GPT models'};
export const reportedGroupOf=(name:string):NativeModelGroup|null=>NATIVE_MODEL_GROUPS.find(id=>REPORTED_NAMES[id].toLowerCase()===name.toLowerCase())??null;
/** The client leaves out a group nobody has used. That can be told only while it names no group that is unknown here. */
export const groupsRecognized=(rows:readonly {group:string}[])=>rows.length>0&&rows.every(row=>reportedGroupOf(row.group)!==null);
/** The model a client without a BB chat may name; anything else counts as not named. */
export const declaredModel=(value:string|null)=>value!==null&&/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(value)?value:undefined;
