import {z} from 'zod';

export const permission = z.enum(['list', 'read', 'send', 'spawn', 'stop', 'archive']);
export type Permission = z.infer<typeof permission>;
export const serverIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
export const projectIdSchema = z.string().max(80).regex(/^proj_[a-z0-9]+$/).refine(id => id !== 'proj_personal');
export const threadIdSchema = z.string().max(80).regex(/^thr_[a-z0-9]+$/);

export const serverSchema = z.object({
  serverId: serverIdSchema,
  label: z.string().min(1).max(80),
  projectId: projectIdSchema,
  bridgeHostId: z.string().regex(/^host_[a-z0-9]+$/),
  sshTarget: z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.@-]{0,160}$/),
  remotePort: z.number().int().min(1).max(65535).default(38886),
  permissions: z.array(permission).max(6).refine(items => items.length === new Set(items).size).default(['list', 'read']),
  requireApproval: z.boolean().default(false),
  relayThreadId: threadIdSchema.optional(),
  // Accepted for migration only. It never grants any operation.
  allowWrites: z.boolean().optional(),
  allowAgentReads: z.boolean().default(false),
  enabled: z.boolean().default(true),
}).strict().transform(({allowWrites: _discarded, ...scope}) => scope);

const policySchema = z.boolean().default(false);
export type RemoteConfig = z.infer<typeof serverSchema>;
type LegacySettings = {
  label: string;
  projectId: string;
  bridgeHostId: string;
  sshTarget: string;
  remotePort: number;
  allowAgentReads?: boolean;
  requireApproval?: boolean;
};

export function parseServers(raw: string, legacy: LegacySettings): RemoteConfig[] {
  const requireApproval = policySchema.parse(legacy.requireApproval);
  const input: unknown = raw.trim() ? JSON.parse(raw) : legacy.projectId ? [{
    serverId: 'default',
    label: legacy.label,
    projectId: legacy.projectId,
    bridgeHostId: legacy.bridgeHostId,
    sshTarget: legacy.sshTarget,
    remotePort: legacy.remotePort,
    allowAgentReads: legacy.allowAgentReads,
  }] : [];
  const rows = z.array(serverSchema).max(8).parse(input);
  const ids = new Set<string>();
  const projects = new Set<string>();
  for (const row of rows) {
    if (ids.has(row.serverId) || projects.has(row.projectId)) throw Error('Duplicate server or project ID');
    ids.add(row.serverId);
    projects.add(row.projectId);
    row.requireApproval ||= requireApproval;
  }
  return rows.filter(row => row.enabled);
}

export const publicServer = (c: RemoteConfig) => ({
  serverId: c.serverId,
  label: c.label,
  projectId: c.projectId,
  permissions: c.permissions.filter(p => p === 'list' || p === 'read'),
});

export const allowsAgentRead = (c: RemoteConfig, action: 'list' | 'read') =>
  c.enabled && c.allowAgentReads && c.permissions.includes(action);
