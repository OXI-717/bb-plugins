import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import {IMAGE_MAX_BYTES, IMAGE_MAX_BASE64, IMAGE_MIMES, isImagePath} from './image-format.ts';
import {isAttachmentPath} from './attachment-format.ts';
import {threadIdSchema} from './configuration.ts';
import {sendDelivery,sendMessageInput} from './send-contract.ts';

export const imageUploadSchema = z.object({
  projectId: z.string().regex(/^proj_[a-z0-9]+$/),
  filename: z.string().min(1).max(255),
  mimeType: z.string().min(3).max(100).regex(/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i),
  // Avoid repeated capture groups: multi-megabyte input can exhaust V8's stack.
  // Canonical padding bits are checked by decode/re-encode before transmission.
  bytesBase64: z.string().min(4).max(IMAGE_MAX_BASE64).regex(/^[A-Za-z0-9+/]*={0,2}$/).refine(value => value.length % 4 === 0),
}).strict();
export const uploadedImageSchema = z.object({
  type: z.enum(['localImage', 'localFile']), path: z.string().refine(isAttachmentPath),
  sourceProjectId: z.string().regex(/^proj_[a-z0-9]+$/).optional(),
  name: z.string().min(1).max(255), mimeType: z.string().min(3).max(100),
  sizeBytes: z.number().int().min(1).max(IMAGE_MAX_BYTES),
}).strict().refine(v => v.type === 'localImage' ? IMAGE_MIMES.includes(v.mimeType as typeof IMAGE_MIMES[number]) && isImagePath(v.path) : !v.mimeType.startsWith('image/'));

const destination = {
  sshTarget: z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.@-]{0,160}$/),
  port: z.number().int().min(1).max(65535),
};
const id = z.string().uuid();
export const requestSchema = z.object({
  method: z.enum(['GET','HEAD','POST','PUT','PATCH','DELETE']),
  path: z.string().min(1).max(8192),
  body: z.string().max(3 * 1024 * 1024).nullable().default(null),
}).strict();
export const hostContract = defineRpcContract({
  reconcile:{input:z.object({keys:z.array(z.string()).max(100)}),output:z.object({ok:z.boolean()})},
  sendMessage: {
    input: sendMessageInput.extend(destination),
    output: z.object({delivery:sendDelivery}),
  },
  stop: {
    input: z.object({...destination, threadId:threadIdSchema}).strict(),
    output: z.object({acknowledged:z.boolean()}),
  },
  request: {
    input: requestSchema.extend(destination).refine(r => (r.method === 'GET' || r.method === 'HEAD') && r.body === null),
    output: z.object({status:z.number().int(), contentType:z.string(), bodyBase64:z.string()}),
  },
  connect: {input:z.object({...destination,id}),output:z.object({id})},
  send: {input:z.object({id,data:z.string().max(65536)}),output:z.object({ok:z.boolean()})},
  disconnect: {input:z.object({id}),output:z.object({ok:z.boolean()})},
});
export const hostSignals = {
  frame: {payload:z.object({id,data:z.string().max(65536)})},
  closed: {payload:z.object({id})},
};
