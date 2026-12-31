import {
  cliCommand,
  defineCli,
  defineRpcContract,
  PluginCliError,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  defaultPreferences,
  describePreference,
  getPreferenceDefault,
  isPreferenceKey,
  parsePreferenceValue,
  parseStoredPreferenceValue,
  PREFERENCE_KEYS,
  PREFERENCES_CHANGED_CHANNEL,
  preferenceDefinitions,
  type PreferenceKey,
  type PreferenceValue,
  type PreferenceValues,
} from "./shared/preferences.js";
import {
  CONDUCTORS_CHANGED_CHANNEL,
  CONDUCTORS_KV_KEY,
  CONDUCTORS_MAX_COUNT,
  normalizeConductorIds,
  parseStoredConductors,
  threadIdSchema,
} from "./shared/conductors.js";
import {
  assignedThreadRoleSchema,
  isThreadRole,
  ORCHESTRATORS_KV_KEY,
  roleMapFromLists,
  rolesRecord,
  THREAD_ROLE_MAX_COUNT,
  THREAD_ROLES,
  THREAD_ROLES_CHANGED_CHANNEL,
  threadIdsWithRole,
  threadRoleSchema,
  type AssignedThreadRole,
  type ThreadRole,
  type ThreadRoleMap,
} from "./shared/thread-roles.js";
import { roleAddressCommands } from "./role-address-cli.js";
import {
  createRoleAddressStore,
  roleAddressBindingSchema,
  RoleAddressError,
  roleAddressSchema,
} from "./role-addresses.js";
import {
  ROLE_NOTE_PROVIDER_ID,
  ROLE_NOTE_SETTING_MAX_CHARS,
  roleNote,
} from "./role-note.js";

const PREFERENCE_KV_PREFIX = "preference:";
const MIGRATION_KV_KEY = "migration:ui-preferences:v1";

const preferenceKeySchema = z.enum(
  PREFERENCE_KEYS as [PreferenceKey, ...PreferenceKey[]],
);

const preferenceValuesSchema = z.object(
  Object.fromEntries(
    PREFERENCE_KEYS.map((key) => [key, preferenceDefinitions[key].schema]),
  ) as {
    [Key in PreferenceKey]: (typeof preferenceDefinitions)[Key]["schema"];
  },
);

export const threadListRpcContract = defineRpcContract({
  listPreferences: {
    input: z.null(),
    output: z.object({ preferences: preferenceValuesSchema }).strict(),
  },
  setPreference: {
    input: z
      .object({
        key: preferenceKeySchema,
        value: z.unknown(),
        origin: z.string().min(1).optional(),
      })
      .strict(),
    output: z.object({ key: preferenceKeySchema, value: z.unknown() }).strict(),
  },
  resetPreference: {
    input: z.object({ key: preferenceKeySchema }).strict(),
    output: z.object({ key: preferenceKeySchema, value: z.unknown() }).strict(),
  },
  listConductors: {
    input: z.null(),
    output: z.object({ threadIds: z.array(z.string()) }).strict(),
  },
  setConductor: {
    input: z
      .object({
        threadId: threadIdSchema,
        conductor: z.boolean(),
        origin: z.string().min(1).optional(),
      })
      .strict(),
    output: z
      .object({
        threadId: z.string(),
        conductor: z.boolean(),
        threadIds: z.array(z.string()),
      })
      .strict(),
  },
  listRoles: {
    input: z
      .object({ role: assignedThreadRoleSchema.optional() })
      .strict()
      .nullable(),
    output: z
      .object({
        roles: z.record(z.string(), assignedThreadRoleSchema),
        threadIds: z.array(z.string()),
      })
      .strict(),
  },
  setRole: {
    input: z
      .object({
        threadId: threadIdSchema,
        role: threadRoleSchema,
        origin: z.string().min(1).optional(),
      })
      .strict(),
    output: z
      .object({
        threadId: z.string(),
        role: threadRoleSchema,
        roles: z.record(z.string(), assignedThreadRoleSchema),
      })
      .strict(),
  },
  listRoleAddresses: {
    input: z.object({ project: z.string().min(1).optional() }).strict().nullable(),
    output: z
      .object({
        addresses: z.array(
          z.object({
            address: z.string(),
            threadId: z.string(),
            role: assignedThreadRoleSchema.nullable(),
            revision: z.number(),
            updatedAt: z.number(),
            history: z.array(roleAddressBindingSchema),
          }).strict(),
        ),
        invalid: z.array(z.string()),
      })
      .strict(),
  },
  resolveRoleAddress: {
    input: z.object({ address: roleAddressSchema }).strict(),
    output: z.discriminatedUnion("ok", [
      z.object({
        ok: z.literal(true),
        address: z.string(),
        threadId: z.string(),
        role: assignedThreadRoleSchema,
        revision: z.number(),
        status: z.string(),
      }).strict(),
      z.object({ ok: z.literal(false), code: z.string(), message: z.string() }).strict(),
    ]),
  },
});

function kvKey(key: PreferenceKey): string {
  return `${PREFERENCE_KV_PREFIX}${key}`;
}

export function createPreferenceStore(bb: BbPluginApi) {
  async function read<Key extends PreferenceKey>(
    key: Key,
  ): Promise<PreferenceValue<Key>> {
    const stored = await bb.storage.kv.get<unknown>(kvKey(key));
    if (stored === undefined) return getPreferenceDefault(key);
    const parsed = parseStoredPreferenceValue(key, stored);
    if (parsed.success) return parsed.value;
    bb.log.warn(
      `stored preference ${key} is invalid (${parsed.message}); using the default`,
    );
    return getPreferenceDefault(key);
  }

  async function readAll(): Promise<PreferenceValues> {
    const values = defaultPreferences();
    await Promise.all(
      PREFERENCE_KEYS.map(async (key) => {
        (values as Record<PreferenceKey, unknown>)[key] = await read(key);
      }),
    );
    return values;
  }

  async function write<Key extends PreferenceKey>(
    key: Key,
    value: unknown,
    origin: string | null,
  ): Promise<PreferenceValue<Key>> {
    const parsed = parsePreferenceValue(key, value);
    if (!parsed.success) {
      throw new PreferenceValidationError(key, parsed.message);
    }
    await bb.storage.kv.set(kvKey(key), parsed.value);
    bb.realtime.publish(PREFERENCES_CHANGED_CHANNEL, {
      key,
      value: parsed.value,
      origin,
    });
    return parsed.value;
  }

  async function reset<Key extends PreferenceKey>(
    key: Key,
  ): Promise<PreferenceValue<Key>> {
    await bb.storage.kv.delete(kvKey(key));
    const value = getPreferenceDefault(key);
    bb.realtime.publish(PREFERENCES_CHANGED_CHANNEL, {
      key,
      value,
      origin: null,
    });
    return value;
  }

  return { read, readAll, write, reset };
}

export class ThreadRoleLimitError extends Error {
  constructor(readonly role: AssignedThreadRole) {
    super(`At most ${THREAD_ROLE_MAX_COUNT} ${role} threads can be marked`);
    this.name = "ThreadRoleLimitError";
  }
}

/** Kept for callers of 0.1.5; the conductor variant of the role limit. */
export class ConductorLimitError extends ThreadRoleLimitError {
  constructor() {
    super("conductor");
    this.name = "ConductorLimitError";
  }
}

interface StoredRoleLists {
  conductors: string[];
  orchestrators: string[];
}

/**
 * Thread roles live in one KV key per role (see shared/thread-roles.ts), so
 * the sidebar reads them with one call and every change broadcasts the whole
 * map. Writes run one at a time: each is a read-modify-write of those keys.
 */
export function createThreadRoleStore(bb: BbPluginApi) {
  let queue: Promise<unknown> = Promise.resolve();
  // `agents.configure` is synchronous, so it reads this copy, not the storage.
  let known: ThreadRoleMap = new Map();

  function serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.then(task, task);
    queue = run.catch(() => undefined);
    return run;
  }

  async function readList(key: string, role: AssignedThreadRole): Promise<string[]> {
    const parsed = parseStoredConductors(await bb.storage.kv.get<unknown>(key));
    if (!parsed.valid) {
      bb.log.warn(
        `stored ${role} threads are invalid (${parsed.message}); keeping the valid ids`,
      );
    }
    return parsed.threadIds;
  }

  async function readLists(): Promise<StoredRoleLists> {
    const [conductors, orchestrators] = await Promise.all([
      readList(CONDUCTORS_KV_KEY, "conductor"),
      readList(ORCHESTRATORS_KV_KEY, "orchestrator"),
    ]);
    return { conductors, orchestrators };
  }

  async function roles(): Promise<ThreadRoleMap> {
    const lists = await readLists();
    return roleMapFromLists(lists.conductors, lists.orchestrators);
  }

  /** Fill the copy that `knownRole` reads. Later writes keep it current. */
  function load(): Promise<void> {
    return serialize(async () => {
      known = await roles();
    });
  }

  function knownRole(threadId: string): AssignedThreadRole | undefined {
    return known.get(threadId);
  }

  async function writeList(
    key: string,
    current: string[],
    next: string[],
  ): Promise<void> {
    if (
      current.length !== next.length ||
      current.some((threadId, index) => threadId !== next[index])
    ) {
      await bb.storage.kv.set(key, next);
    }
  }

  /**
   * Change one thread's role. `decide` sees the current role inside the write
   * queue, so a conditional change (the legacy conductor unset) cannot race.
   */
  function update(
    threadId: string,
    decide: (current: ThreadRole) => ThreadRole,
    origin: string | null,
  ): Promise<ThreadRoleMap> {
    const id = threadIdSchema.parse(threadId);
    return serialize(async () => {
      const lists = await readLists();
      const current =
        roleMapFromLists(lists.conductors, lists.orchestrators).get(id) ?? "none";
      const role = decide(current);
      const without = (ids: string[]) => ids.filter((candidate) => candidate !== id);
      const next: StoredRoleLists = {
        conductors: without(lists.conductors),
        orchestrators: without(lists.orchestrators),
      };
      if (role !== "none") {
        const target = role === "conductor" ? next.conductors : next.orchestrators;
        const before = role === "conductor" ? lists.conductors : lists.orchestrators;
        if (!before.includes(id) && before.length >= THREAD_ROLE_MAX_COUNT) {
          throw role === "conductor"
            ? new ConductorLimitError()
            : new ThreadRoleLimitError(role);
        }
        const added = normalizeConductorIds([...target, id]);
        if (role === "conductor") next.conductors = added;
        else next.orchestrators = added;
      }
      // Add before removing: an interrupted move leaves the id in both lists,
      // which reads as a conductor, never as a lost mark.
      const writes: [string, string[], string[]][] = [
        [CONDUCTORS_KV_KEY, lists.conductors, next.conductors],
        [ORCHESTRATORS_KV_KEY, lists.orchestrators, next.orchestrators],
      ];
      if (role === "orchestrator") writes.reverse();
      for (const [key, before, after] of writes) await writeList(key, before, after);

      const roles = roleMapFromLists(next.conductors, next.orchestrators);
      known = roles;
      // Publish idempotent writes too: each request's signal, in order, lets
      // windows tell their own write from newer ones.
      bb.realtime.publish(THREAD_ROLES_CHANGED_CHANNEL, {
        roles: rolesRecord(roles),
        origin,
      });
      bb.realtime.publish(CONDUCTORS_CHANGED_CHANNEL, {
        threadIds: next.conductors,
        origin,
      });
      return roles;
    });
  }

  function setRole(
    threadId: string,
    role: ThreadRole,
    origin: string | null,
  ): Promise<ThreadRoleMap> {
    return update(threadId, () => role, origin);
  }

  /**
   * The 0.1.5 conductor switch: marking makes the thread a conductor;
   * unmarking clears only a conductor role and leaves an orchestrator as is.
   */
  async function setConductor(
    threadId: string,
    conductor: boolean,
    origin: string | null,
  ): Promise<string[]> {
    const roles = await update(
      threadId,
      (current) =>
        conductor ? "conductor" : current === "conductor" ? "none" : current,
      origin,
    );
    return threadIdsWithRole(roles, "conductor");
  }

  async function listConductors(): Promise<string[]> {
    return readList(CONDUCTORS_KV_KEY, "conductor");
  }

  return { roles, setRole, setConductor, listConductors, serialize, load, knownRole };
}

export class PreferenceValidationError extends Error {
  constructor(
    readonly key: PreferenceKey,
    readonly detail: string,
  ) {
    super(`Invalid value for ${key}: ${detail}`);
    this.name = "PreferenceValidationError";
  }
}

/** Import the bundled provider's preferences once, without changing its storage. */
export async function importNativePreferences(bb: BbPluginApi): Promise<void> {
  const marker = "migration:native-thread-list:v1";
  if (await bb.storage.kv.get(marker) === true) return;
  const response = await bb.sdk.plugins.callRpc({
    pluginId: "thread-list", method: "listPreferences", input: null,
    outputSchema: z.object({ preferences: z.record(z.string(), z.unknown()) }),
    signal: AbortSignal.timeout(8_000),
  });
  const entries: [PreferenceKey, unknown][] = [];
  for (const key of PREFERENCE_KEYS) {
    if (["projectMachineGrouping", "projectMachineOverrides", "collapsedProjectMachines"].includes(key)) continue;
    if (!Object.hasOwn(response.preferences, key)) throw new Error(`Native preference missing: ${key}`);
    const parsed = parseStoredPreferenceValue(key, response.preferences[key]);
    if (!parsed.success) throw new Error(`Cannot import native preference: ${key}`);
    entries.push([key, parsed.value]);
  }
  // Validate the whole response before the first write. A failed read/validation keeps the native list usable.
  for (const [key, value] of entries) {
    if (await bb.storage.kv.get(kvKey(key)) === undefined &&
        JSON.stringify(value) !== JSON.stringify(getPreferenceDefault(key))) {
      await bb.storage.kv.set(kvKey(key), value);
    }
  }
  await bb.storage.kv.set(marker, true);
}

export async function migrateFromUiPreferences(
  bb: BbPluginApi,
): Promise<{ migrated: PreferenceKey[] }> {
  const done = await bb.storage.kv.get<boolean>(MIGRATION_KV_KEY);
  if (done === true) return { migrated: [] };
  const migrated: PreferenceKey[] = [];
  let entries: Record<string, { value: unknown } | undefined>;
  try {
    const response = await bb.sdk.system.uiPreferences.list();
    entries = response.preferences as Record<
      string,
      { value: unknown } | undefined
    >;
  } catch (error) {
    bb.log.warn(
      `could not read bb's sidebar preferences to migrate them: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return { migrated };
  }
  for (const key of PREFERENCE_KEYS) {
    const existing = await bb.storage.kv.get<unknown>(kvKey(key));
    if (existing !== undefined) continue;
    const legacyKey = preferenceDefinitions[key].legacyKey;
    if (legacyKey === null) continue;
    const legacy = entries[legacyKey];
    if (legacy === undefined) continue;
    const parsed = parsePreferenceValue(key, legacy.value);
    if (!parsed.success) continue;
    if (
      JSON.stringify(parsed.value) === JSON.stringify(getPreferenceDefault(key))
    ) {
      continue;
    }
    await bb.storage.kv.set(kvKey(key), parsed.value);
    migrated.push(key);
  }
  await bb.storage.kv.set(MIGRATION_KV_KEY, true);
  return { migrated };
}

function parseCliValue(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

function requireCliPreferenceKey(raw: string): PreferenceKey {
  if (isPreferenceKey(raw)) return raw;
  throw new PluginCliError(`Unknown preference: ${raw}`, {
    code: "unknown_preference",
    hint: `Known preferences: ${PREFERENCE_KEYS.join(", ")}.`,
  });
}

function requireCliRole(raw: string): ThreadRole {
  if (isThreadRole(raw)) return raw;
  throw new PluginCliError(`Unknown role: ${JSON.stringify(raw)}`, {
    code: "invalid_role",
    hint: `Roles: ${THREAD_ROLES.join(", ")}.`,
  });
}

function describeRole(threadId: string, role: ThreadRole): string {
  if (role === "none") return `${threadId} has no role.`;
  return `${threadId} is ${role === "orchestrator" ? "an" : "a"} ${role} thread.`;
}

function rethrowRoleLimit(error: unknown, code: string): never {
  if (error instanceof ThreadRoleLimitError) {
    throw new PluginCliError(error.message, {
      code,
      hint: `Unset ${error.role} threads you no longer need.`,
    });
  }
  throw error;
}

function requireCliThreadId(raw: string): string {
  const parsed = threadIdSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  throw new PluginCliError(`Invalid thread id: ${JSON.stringify(raw)}`, {
    code: "invalid_thread_id",
    hint: "Pass a thread id such as the one shown by `bb thread list`.",
  });
}

const JSON_OPTION = {
  type: "boolean",
  description: "Emit machine-readable JSON",
} as const;

/** Every skill of this plugin. `configure` hides the ones it does not name. */
export const PLUGIN_SKILLS = ["session-tree"];

async function registerRoleNote(
  bb: BbPluginApi,
  roleStore: ReturnType<typeof createThreadRoleStore>,
  addressStore: ReturnType<typeof createRoleAddressStore>,
) {
  const settings = bb.settings.define({
    roleRecoveryNote: {
      type: "string",
      label: "Where a role thread finds its rules and track",
      description: `Added to the role reminder that ${ROLE_NOTE_PROVIDER_ID} threads with a role get with every message, because a summary of the chat drops the rules of the role. Name the commands or files to reread and the machine to use. Keep it the same for all threads and put no task content here.`,
      experimental_multiline: true,
      experimental_schema: z
        .string()
        .max(
          ROLE_NOTE_SETTING_MAX_CHARS,
          `At most ${ROLE_NOTE_SETTING_MAX_CHARS} characters`,
        ),
      default: "",
    },
  });
  let recovery = (await settings.get()).roleRecoveryNote;
  settings.onChange((next) => {
    recovery = next.roleRecoveryNote;
  });
  for (const store of [roleStore, addressStore]) {
    await store.load().catch(() => {
      bb.log.warn("role data could not be read; role reminders wait for the next change");
    });
  }
  bb.agents.configure(({ provider, thread }) => {
    const selection = { tools: [], skills: PLUGIN_SKILLS };
    if (provider.id !== ROLE_NOTE_PROVIDER_ID) return selection;
    const role = roleStore.knownRole(thread.id);
    if (role === undefined) return selection;
    return {
      ...selection,
      instructions: roleNote(role, addressStore.knownAddress(thread.id), recovery),
    };
  });
}

export default async function threadListPlugin(bb: BbPluginApi) {
  await importNativePreferences(bb);
  const store = createPreferenceStore(bb);
  const roleStore = createThreadRoleStore(bb);
  const addressStore = createRoleAddressStore(bb, roleStore);
  await registerRoleNote(bb, roleStore, addressStore);

  bb.rpc.register(threadListRpcContract, {
    async listPreferences() {
      return { preferences: await store.readAll() };
    },
    async setPreference({ key, value, origin }) {
      return { key, value: await store.write(key, value, origin ?? null) };
    },
    async resetPreference({ key }) {
      return { key, value: await store.reset(key) };
    },
    async listConductors() {
      return { threadIds: await roleStore.listConductors() };
    },
    async setConductor({ threadId, conductor, origin }) {
      const threadIds = await roleStore.setConductor(
        threadId,
        conductor,
        origin ?? null,
      );
      return { threadId, conductor, threadIds };
    },
    async listRoles(input) {
      const role = input?.role;
      const roles = await roleStore.roles();
      return {
        roles: rolesRecord(roles, role),
        threadIds: threadIdsWithRole(roles, role),
      };
    },
    async setRole({ threadId, role, origin }) {
      const roles = await roleStore.setRole(threadId, role, origin ?? null);
      return { threadId, role, roles: rolesRecord(roles) };
    },
    async listRoleAddresses(input) {
      return addressStore.list(input?.project);
    },
    async resolveRoleAddress({ address }) {
      try {
        return { ok: true as const, ...(await addressStore.resolve(address)) };
      } catch (error) {
        if (!(error instanceof RoleAddressError)) throw error;
        return { ok: false as const, code: error.code, message: error.message };
      }
    },
  });

  function conductorCommand(conductor: boolean) {
    return cliCommand({
      summary: conductor
        ? "Mark a thread as a conductor thread"
        : "Remove a thread's conductor mark",
      description: conductor
        ? "Idempotent. The sidebar and thread header update in every open window."
        : "Idempotent. Unmarking a thread that is not a conductor succeeds; an orchestrator keeps its role.",
      positionals: [
        { name: "threadId", description: "Thread id", required: true },
      ],
      options: { json: JSON_OPTION },
      async run(input) {
        const threadId = requireCliThreadId(input.positionals.threadId);
        const threadIds = await roleStore
          .setConductor(threadId, conductor, null)
          .catch((error: unknown) => rethrowRoleLimit(error, "conductor_limit"));
        return {
          exitCode: 0,
          stdout: input.options.json
            ? JSON.stringify({ threadId, conductor, threadIds })
            : `${threadId} is ${conductor ? "a" : "not a"} conductor thread.`,
        };
      },
    });
  }

  function roleSetCommand(fixedRole: "none" | null) {
    return cliCommand({
      summary:
        fixedRole === null
          ? "Give a thread a role: conductor, orchestrator or none"
          : "Remove a thread's role",
      description:
        fixedRole === null
          ? 'Idempotent. A thread has one role; setting another replaces it. --json prints {"threadId", "role", "roles"}.'
          : 'Same as `role set <threadId> none`. --json prints {"threadId", "role", "roles"}.',
      positionals:
        fixedRole === null
          ? [
              { name: "threadId", description: "Thread id", required: true },
              {
                name: "role",
                description: "conductor, orchestrator or none",
                required: true,
              },
            ]
          : [{ name: "threadId", description: "Thread id", required: true }],
      options: { json: JSON_OPTION },
      async run(input) {
        const positionals = input.positionals as Record<string, string>;
        const threadId = requireCliThreadId(positionals.threadId!);
        const role = fixedRole ?? requireCliRole(positionals.role!);
        const roles = await roleStore
          .setRole(threadId, role, null)
          .catch((error: unknown) => rethrowRoleLimit(error, "role_limit"));
        return {
          exitCode: 0,
          stdout: input.options.json
            ? JSON.stringify({ threadId, role, roles: rolesRecord(roles) })
            : describeRole(threadId, role),
        };
      },
    });
  }

  bb.cli.register(
    defineCli({
      name: bb.pluginId,
      summary:
        "Inspect and change the sidebar thread list's layout, thread roles and role addresses",
      description:
        "Organization mode, sort, section order, hidden groups, and collapsed groups for bb's sidebar thread list. Values are JSON; a bare word is read as a string. Thread roles (conductor, orchestrator) are chosen in the thread header and highlighted in the list.",
      commands: {
        "conductor list": cliCommand({
          summary: "List conductor thread ids",
          description: 'Read-only. --json prints {"threadIds": [...]}.',
          options: { json: JSON_OPTION },
          async run(input) {
            const threadIds = await roleStore.listConductors();
            if (input.options.json) {
              return { exitCode: 0, stdout: JSON.stringify({ threadIds }) };
            }
            return {
              exitCode: 0,
              stdout:
                threadIds.length === 0
                  ? "No conductor threads are marked."
                  : threadIds.join("\n"),
            };
          },
        }),
        "conductor set": conductorCommand(true),
        "conductor unset": conductorCommand(false),
        "role list": cliCommand({
          summary: "List threads with a role",
          description:
            'Read-only. --json prints {"roles": {"<threadId>": "conductor" | "orchestrator"}, "threadIds": [...]}, sorted by thread id.',
          options: {
            json: JSON_OPTION,
            role: {
              type: "enum",
              values: ["conductor", "orchestrator"],
              description: "Only threads with this role",
            },
          },
          async run(input) {
            const filter = input.options.role as AssignedThreadRole | undefined;
            const roles = await roleStore.roles();
            const threadIds = threadIdsWithRole(roles, filter);
            if (input.options.json) {
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  roles: rolesRecord(roles, filter),
                  threadIds,
                }),
              };
            }
            return {
              exitCode: 0,
              stdout:
                threadIds.length === 0
                  ? filter === undefined
                    ? "No threads have a role."
                    : `No ${filter} threads are marked.`
                  : threadIds
                      .map((threadId) => `${threadId}\t${roles.get(threadId)}`)
                      .join("\n"),
            };
          },
        }),
        "role set": roleSetCommand(null),
        "role unset": roleSetCommand("none"),
        ...roleAddressCommands(bb, addressStore, requireCliThreadId),
        "prefs list": cliCommand({
          summary: "List every preference and its current value",
          options: { json: JSON_OPTION },
          async run(input) {
            const values = await store.readAll();
            if (input.options.json) {
              return { exitCode: 0, stdout: JSON.stringify(values) };
            }
            return {
              exitCode: 0,
              stdout: PREFERENCE_KEYS.map(
                (key) =>
                  `${key}\t${JSON.stringify(values[key])}\t${describePreference(key)}`,
              ).join("\n"),
            };
          },
        }),
        "prefs get": cliCommand({
          summary: "Print one preference",
          positionals: [
            { name: "key", description: "Preference name", required: true },
          ],
          options: { json: JSON_OPTION },
          async run(input) {
            const key = requireCliPreferenceKey(input.positionals.key);
            const value = await store.read(key);
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify({ key, value })
                : JSON.stringify(value),
            };
          },
        }),
        "prefs set": cliCommand({
          summary: "Set one preference",
          positionals: [
            { name: "key", description: "Preference name", required: true },
            {
              name: "value",
              description:
                'JSON value, e.g. \'"machine"\' or \'["pinned","threads"]\'',
              required: true,
            },
          ],
          options: { json: JSON_OPTION },
          async run(input) {
            const key = requireCliPreferenceKey(input.positionals.key);
            try {
              const value = await store.write(
                key,
                parseCliValue(input.positionals.value),
                null,
              );
              return {
                exitCode: 0,
                stdout: input.options.json
                  ? JSON.stringify({ key, value })
                  : `${key} = ${JSON.stringify(value)}`,
              };
            } catch (error) {
              if (error instanceof PreferenceValidationError) {
                throw new PluginCliError(error.message, {
                  code: "invalid_preference_value",
                  hint: describePreference(key),
                });
              }
              throw error;
            }
          },
        }),
        "prefs reset": cliCommand({
          summary: "Restore one preference to its default",
          positionals: [
            { name: "key", description: "Preference name", required: true },
          ],
          options: { json: JSON_OPTION },
          async run(input) {
            const key = requireCliPreferenceKey(input.positionals.key);
            const value = await store.reset(key);
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify({ key, value })
                : `${key} = ${JSON.stringify(value)}`,
            };
          },
        }),
      },
    }),
  );

}
