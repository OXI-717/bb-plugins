import {defineRpcContract} from '@get-bb/plugin-sdk';
import {z} from 'zod';
export const notesConnection = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  kind: z.literal('tasknotes'),
  hostId: z.string().min(1),
  vaultPath: z.string().min(1),
  executable: z.string().startsWith('/'),
  projectName: z
    .string()
    .regex(/^[^/\\]+$/)
    .refine((s) => !s.includes('..')),
  folders: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
});
function flag(value: unknown) {
  if (typeof value !== 'string') return value;
  switch (value.trim().toLowerCase()) {
    case 'true':
    case 'yes':
    case '1':
      return true;
    case 'false':
    case 'no':
    case '0':
    case '':
      return false;
    default:
      return value;
  }
}
const text = z.string().nullish().catch(undefined);
const strings = z.array(z.string());
export const note = z.object({
  path: z.string().min(1),
  title: z.string(),
  status: z.string(),
  priority: z.string().nullable().optional(),
  tags: z.array(z.string()).default([]),
  archived: z.preprocess(
    flag,
    z
      .boolean()
      .nullish()
      .transform((value) => value ?? false),
  ),
  source_meeting: text,
  source_meetings: strings.nullish().catch(undefined),
  direction: text,
  attribution_confident: z.preprocess(flag, z.boolean().nullish().catch(null)),
  team_action: z.preprocess(flag, z.union([z.boolean(), z.string(), strings]).nullish().catch(undefined)),
  scheduled: text,
  due: text,
  meeting_link: text,
  verified_ticket: text,
  conductor_role: text,
  related_thread: text,
  details: z.string().default(''),
  dateModified: z.string().default(''),
});
export type Note = z.infer<typeof note>;
const rows = z.array(note);
const listing = z.union([rows, z.object({tasks: rows, skipped: z.number().int().nonnegative()})]);
export const notesHostContract = defineRpcContract({
  list: {input: notesConnection, output: listing},
  read: {input: z.object({connection: notesConnection, path: z.string().min(1)}), output: note},
});
export const notesContract = defineRpcContract({
  notesList: {input: z.object({projectId: z.string(), connectionId: z.string()}), output: listing},
  notesRead: {
    input: z.object({projectId: z.string(), connectionId: z.string(), path: z.string().min(1)}),
    output: note,
  },
});
