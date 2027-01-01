import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { threadIdSchema } from "./shared/conductors.js";
import {
  assignedThreadRoleSchema,
  type AssignedThreadRole,
  type ThreadRoleMap,
} from "./shared/thread-roles.js";

/**
 * Role addresses: `<project>:<domain>` names one role thread, so scripts and
 * people do not have to know its id. The registry is one KV value next to the
 * role lists and never changes them.
 *
 * An unset address stays as a record without a thread: its revision keeps
 * growing, so a revision someone saved earlier can never match a later one.
 */
export const ROLE_ADDRESSES_KV_KEY = "role-addresses:v1";
export const ROLE_ADDRESS_HISTORY_MAX = 20;
/** The host stores at most 256 KB per key; leave room for its own encoding. */
const REGISTRY_MAX_BYTES = 240 * 1024;
const THREAD_READ_TIMEOUT_MS = 8_000;

export const roleAddressSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,63}:[a-z0-9][a-z0-9._-]{0,63}$/);

/** Machine reason to exit code. Scripts rely on both; do not renumber. */
export const ROLE_ADDRESS_EXIT_CODES = {
  invalid_address: 2,
  address_not_found: 10,
  thread_archived: 11,
  thread_deleted: 12,
  role_missing: 13,
  bb_unavailable: 14,
  address_corrupt: 15,
  registry_corrupt: 16,
  address_taken: 20,
  revision_conflict: 21,
  thread_has_address: 22,
  registry_full: 23,
  dry_run_required: 24,
} as const;
export type RoleAddressErrorCode = keyof typeof ROLE_ADDRESS_EXIT_CODES;

export class RoleAddressError extends Error {
  constructor(
    readonly code: RoleAddressErrorCode,
    message: string,
    readonly hint?: string,
  ) {
    super(message);
    this.name = "RoleAddressError";
  }
}

const bindingShape = {
  threadId: threadIdSchema.nullable(),
  role: assignedThreadRoleSchema.nullable(),
  revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER - 1),
  updatedAt: z.number().int().nonnegative(),
};
const paired = (value: { threadId: string | null; role: string | null }) =>
  (value.threadId === null) === (value.role === null);
export const roleAddressBindingSchema = z.object(bindingShape).refine(paired);
/** History items stay unparsed here so that a damaged one is kept, not dropped. */
const storedAddressSchema = z
  .object({ ...bindingShape, history: z.array(z.unknown()) })
  .refine(paired);

export type RoleAddressBinding = z.infer<typeof roleAddressBindingSchema>;
type StoredAddress = z.infer<typeof storedAddressSchema>;

interface Registry {
  raw: Record<string, unknown>;
  entries: Map<string, StoredAddress>;
  invalid: string[];
}

export interface LiveThread {
  id: string;
  status: string;
  providerId: string | null;
}
export type ThreadState =
  | { state: "live"; thread: LiveThread }
  | { state: "archived"; thread: LiveThread }
  | { state: "deleted"; thread: LiveThread | null };

const threadRowSchema = z.object({
  id: z.string(),
  status: z.string().min(1),
  archivedAt: z.number().nullable(),
  deletedAt: z.number().nullable(),
  providerId: z.string().nullish(),
});
const threadNotFoundSchema = z.object({
  status: z.literal(404),
  code: z.literal("thread_not_found"),
});

export function isThreadNotFound(error: unknown): boolean {
  return threadNotFoundSchema.safeParse(error).success;
}

export function readSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(THREAD_READ_TIMEOUT_MS);
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
}

/** Ask BB for the thread now. Only BB's own "no such thread" means deleted. */
export async function readThreadState(
  bb: BbPluginApi,
  threadId: string,
  signal?: AbortSignal,
): Promise<ThreadState> {
  let row: z.infer<typeof threadRowSchema>;
  try {
    row = threadRowSchema.parse(
      await bb.sdk.threads.get({ threadId, signal: readSignal(signal) }),
    );
    if (row.id !== threadId) throw new Error("BB returned another thread");
  } catch (error) {
    if (isThreadNotFound(error)) return { state: "deleted", thread: null };
    throw new RoleAddressError(
      "bb_unavailable",
      "BB did not confirm the thread's state.",
      "Nothing is known about the thread now. Try again later.",
    );
  }
  const thread = { id: row.id, status: row.status, providerId: row.providerId ?? null };
  if (row.deletedAt !== null) return { state: "deleted", thread };
  if (row.archivedAt !== null) return { state: "archived", thread };
  return { state: "live", thread };
}

function requireLive(state: ThreadState, subject: string): LiveThread {
  if (state.state === "live") return state.thread;
  if (state.state === "archived") {
    throw new RoleAddressError("thread_archived", `${subject} is archived.`);
  }
  throw new RoleAddressError("thread_deleted", `${subject} is deleted or never existed.`);
}

const roleMissing = (subject: string) =>
  new RoleAddressError(
    "role_missing",
    `${subject} has no role.`,
    "Give it a role with `role set` first.",
  );

export interface RoleAddressListItem extends RoleAddressBinding {
  address: string;
  threadId: string;
  history: RoleAddressBinding[];
}

export interface ResolvedRoleAddress {
  address: string;
  threadId: string;
  role: AssignedThreadRole;
  revision: number;
  status: string;
}

export function createRoleAddressStore(
  bb: BbPluginApi,
  roleStore: {
    roles(): Promise<ThreadRoleMap>;
    /** The queue that role writes use. */
    serialize<T>(task: () => Promise<T>): Promise<T>;
  },
) {
  // Address by thread id, for `agents.configure`, which cannot wait for storage.
  let known = new Map<string, string>();

  /** Fill the copy that `knownAddress` reads. Later writes keep it current. */
  function load(): Promise<void> {
    return roleStore.serialize(async () => {
      const { entries } = await readRegistry();
      known = new Map();
      for (const [address, { threadId }] of entries) {
        if (threadId !== null) known.set(threadId, address);
      }
    });
  }

  function knownAddress(threadId: string): string | undefined {
    return known.get(threadId);
  }

  async function readRegistry(): Promise<Registry> {
    const value = await bb.storage.kv.get<unknown>(ROLE_ADDRESSES_KV_KEY);
    if (value === undefined) return { raw: {}, entries: new Map(), invalid: [] };
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      bb.log.warn("stored role addresses are not an object; leaving the value as it is");
      throw new RoleAddressError(
        "registry_corrupt",
        "The stored role addresses cannot be read.",
        "The value was left as it is. Restore it before changing addresses.",
      );
    }
    const raw = value as Record<string, unknown>;
    const entries = new Map<string, StoredAddress>();
    const invalid: string[] = [];
    for (const address of Object.keys(raw).sort()) {
      const parsed = storedAddressSchema.safeParse(raw[address]);
      if (roleAddressSchema.safeParse(address).success && parsed.success) {
        entries.set(address, parsed.data);
      } else {
        invalid.push(address);
      }
    }
    if (invalid.length > 0) {
      bb.log.warn(
        `${invalid.length} stored role address(es) are invalid; using the valid ones and keeping the rest`,
      );
    }
    return { raw, entries, invalid };
  }

  function requireReadable(registry: Registry, address: string): void {
    if (!registry.invalid.includes(address)) return;
    throw new RoleAddressError(
      "address_corrupt",
      `The stored record of ${address} is damaged.`,
      "`role address unset` frees the address and keeps the damaged record in its history.",
    );
  }

  async function write(
    registry: Registry,
    address: string,
    binding: Omit<RoleAddressBinding, "updatedAt">,
    history: unknown[],
  ): Promise<RoleAddressBinding> {
    const saved = { ...binding, updatedAt: Date.now() };
    // Every other record goes back exactly as it was read, damaged ones included.
    const next = {
      ...registry.raw,
      [address]: { ...saved, history: history.slice(-ROLE_ADDRESS_HISTORY_MAX) },
    };
    if (Buffer.byteLength(JSON.stringify(next)) > REGISTRY_MAX_BYTES) {
      throw new RoleAddressError("registry_full", "The role address registry is full.");
    }
    await bb.storage.kv.set(ROLE_ADDRESSES_KV_KEY, next);
    for (const [threadId, held] of known) if (held === address) known.delete(threadId);
    if (saved.threadId !== null) known.set(saved.threadId, address);
    return saved;
  }

  const asHistory = ({ history: _history, ...binding }: StoredAddress) => binding;

  /** Refusals shared by `set` and by the rebind plan. */
  function requireFreeThread(registry: Registry, address: string, threadId: string) {
    for (const [other, entry] of registry.entries) {
      if (other !== address && entry.threadId === threadId) {
        throw new RoleAddressError(
          "thread_has_address",
          `${threadId} already has the address ${other}.`,
          "A thread has at most one address. Unset the other one first.",
        );
      }
    }
  }

  async function set(
    address: string,
    threadId: string,
    expectedRevision?: number,
    signal?: AbortSignal,
  ): Promise<RoleAddressBinding & { address: string; changed: boolean }> {
    // Outside the queue: a slow BB must not hold up role changes.
    requireLive(await readThreadState(bb, threadId, signal), threadId);
    return roleStore.serialize(async () => {
      const registry = await readRegistry();
      requireReadable(registry, address);
      const role = (await roleStore.roles()).get(threadId);
      if (role === undefined) throw roleMissing(threadId);
      requireFreeThread(registry, address, threadId);
      const current = registry.entries.get(address);
      if (current?.threadId === threadId && current.role === role) {
        // Already so, whatever revision the caller remembers: a retry after a
        // lost answer must succeed.
        return { address, ...asHistory(current), changed: false };
      }
      const revision = current?.revision ?? 0;
      if (expectedRevision !== undefined && expectedRevision !== revision) {
        throw new RoleAddressError(
          "revision_conflict",
          `${address} is at revision ${revision}, not ${expectedRevision}.`,
          "Read the address again and decide whether the change still applies.",
        );
      }
      if (current && current.threadId !== null && current.threadId !== threadId &&
          expectedRevision === undefined) {
        throw new RoleAddressError(
          "address_taken",
          `${address} belongs to ${current.threadId} at revision ${revision}.`,
          `To replace it, pass --expected-revision ${revision}.`,
        );
      }
      const saved = await write(
        registry,
        address,
        { threadId, role, revision: revision + 1 },
        current ? [...current.history, asHistory(current)] : [],
      );
      return { address, ...saved, changed: true };
    });
  }

  function unset(address: string): Promise<{ address: string; changed: boolean; revision: number }> {
    return roleStore.serialize(async () => {
      const registry = await readRegistry();
      const free = { threadId: null, role: null };
      if (registry.invalid.includes(address)) {
        const damaged = registry.raw[address];
        const known = z.object({ revision: bindingShape.revision }).safeParse(damaged);
        const revision = (known.success ? known.data.revision : 0) + 1;
        await write(registry, address, { ...free, revision }, [damaged]);
        return { address, changed: true, revision };
      }
      const current = registry.entries.get(address);
      if (!current || current.threadId === null) {
        return { address, changed: false, revision: current?.revision ?? 0 };
      }
      const revision = current.revision + 1;
      await write(registry, address, { ...free, revision }, [...current.history, asHistory(current)]);
      return { address, changed: true, revision };
    });
  }

  /** Assigned addresses with each thread's role as it is now, null when removed. */
  async function list(project?: string): Promise<{ addresses: RoleAddressListItem[]; invalid: string[] }> {
    const [registry, roles] = [await readRegistry(), await roleStore.roles()];
    const inProject = (address: string) =>
      project === undefined || address.startsWith(`${project}:`);
    const addresses: RoleAddressListItem[] = [];
    for (const [address, entry] of registry.entries) {
      if (entry.threadId === null || !inProject(address)) continue;
      addresses.push({
        address,
        ...asHistory(entry),
        threadId: entry.threadId,
        role: roles.get(entry.threadId) ?? null,
        history: entry.history.flatMap((item) => {
          const parsed = roleAddressBindingSchema.safeParse(item);
          return parsed.success ? [parsed.data] : [];
        }),
      });
    }
    return { addresses, invalid: registry.invalid.filter(inProject) };
  }

  async function lookup(address: string) {
    const registry = await readRegistry();
    requireReadable(registry, address);
    const entry = registry.entries.get(address);
    if (!entry || entry.threadId === null) {
      throw new RoleAddressError(
        "address_not_found",
        `No thread is assigned to ${address}.`,
        "See `role address list`.",
      );
    }
    return { registry, revision: entry.revision, threadId: entry.threadId };
  }

  /** The live thread behind an address. A failed thread is an answer, not a refusal. */
  async function resolve(address: string, signal?: AbortSignal): Promise<ResolvedRoleAddress> {
    const { threadId, revision } = await lookup(address);
    const subject = `The thread of ${address}`;
    const thread = requireLive(await readThreadState(bb, threadId, signal), subject);
    const role = (await roleStore.roles()).get(threadId);
    if (role === undefined) throw roleMissing(subject);
    return { address, threadId, role, revision, status: thread.status };
  }

  /** Both ends of a planned rebind. The old thread may be gone; the new one must qualify. */
  async function rebindEnds(address: string, newThreadId: string, signal?: AbortSignal) {
    const { registry, threadId, revision } = await lookup(address);
    const to = requireLive(await readThreadState(bb, newThreadId, signal), newThreadId);
    const from = await readThreadState(bb, threadId, signal);
    const roles = await roleStore.roles();
    const role = roles.get(newThreadId);
    if (role === undefined) throw roleMissing(newThreadId);
    requireFreeThread(registry, address, newThreadId);
    return {
      revision,
      from: {
        threadId,
        role: roles.get(threadId) ?? null,
        status: from.state === "live" ? from.thread.status : from.state,
        providerId: from.thread?.providerId ?? null,
      },
      to: { threadId: newThreadId, role, status: to.status, providerId: to.providerId },
    };
  }

  return { set, unset, list, resolve, rebindEnds, load, knownAddress };
}

export type RoleAddressStore = ReturnType<typeof createRoleAddressStore>;
export type RebindEnds = Awaited<ReturnType<RoleAddressStore["rebindEnds"]>>;
