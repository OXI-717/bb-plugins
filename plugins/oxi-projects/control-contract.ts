import {defineRpcContract} from '@get-bb/plugin-sdk';
import {z} from 'zod';

export const controlSkills = z.enum(['oxi-ctx-migrate-rules','oxi-ctx-promote-rule','oxi-memory-review','oxi-review']);
const target = z.object({projectId:z.string().min(1), action:z.enum(['rules','memory'])}).strict();
export type Target = z.infer<typeof target>;
const reading = z.object({
  state:z.enum(['ok','attention']), summary:z.string().max(250), revision:z.string().max(200)
});
export type Reading = z.infer<typeof reading>;
const snapshot = z.object({
  unavailable:z.boolean(), last:z.object({at:z.number(), reading}).nullable()
});
export type Snapshot = z.infer<typeof snapshot>;
export const controlContract = defineRpcContract({
  controlStatus:{input:target,output:snapshot},
  controlCheck:{input:target,output:snapshot}
});
export const rulesHostAction = {input:z.object({path:z.string().min(1)}).strict(),output:reading};
