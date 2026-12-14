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

export class ConductorLimitError extends Error {
  constructor() {
    super(`At most ${CONDUCTORS_MAX_COUNT} conductor threads can be marked`);
    this.name = "ConductorLimitError";
  }
}

/**
 * Conductor thread ids live in one KV key, so the sidebar reads them with one
 * call and every change broadcasts the whole list. Writes run one at a time:
 * each is a read-modify-write of the same key.
 */
export function createConductorStore(bb: BbPluginApi) {
  let queue: Promise<unknown> = Promise.resolve();

  function serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.then(task, task);
    queue = run.catch(() => undefined);
    return run;
  }

  async function list(): Promise<string[]> {
    const stored = await bb.storage.kv.get<unknown>(CONDUCTORS_KV_KEY);
    const parsed = parseStoredConductors(stored);
    if (!parsed.valid) {
      bb.log.warn(
        `stored conductor threads are invalid (${parsed.message}); keeping the valid ids`,
      );
    }
    return parsed.threadIds;
  }

  function set(
    threadId: string,
    conductor: boolean,
    origin: string | null,
  ): Promise<string[]> {
    const id = threadIdSchema.parse(threadId);
    return serialize(async () => {
      const current = await list();
      const has = current.includes(id);
      if (!has && conductor && current.length >= CONDUCTORS_MAX_COUNT) {
        throw new ConductorLimitError();
      }
      const next =
        has === conductor
          ? current
          : conductor
            ? normalizeConductorIds([...current, id])
            : current.filter((candidate) => candidate !== id);
      if (next !== current) await bb.storage.kv.set(CONDUCTORS_KV_KEY, next);
      // Publish idempotent writes too: each request's signal, in order, lets
      // windows tell their own write from newer ones.
      bb.realtime.publish(CONDUCTORS_CHANGED_CHANNEL, {
        threadIds: next,
        origin,
      });
      return next;
    });
  }

  return { list, set };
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

export default async function threadListPlugin(bb: BbPluginApi) {
  await importNativePreferences(bb);
  const store = createPreferenceStore(bb);
  const conductors = createConductorStore(bb);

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
      return { threadIds: await conductors.list() };
    },
    async setConductor({ threadId, conductor, origin }) {
      const threadIds = await conductors.set(threadId, conductor, origin ?? null);
      return { threadId, conductor, threadIds };
    },
  });

  function conductorCommand(conductor: boolean) {
    return cliCommand({
      summary: conductor
        ? "Mark a thread as a conductor thread"
        : "Remove a thread's conductor mark",
      description: conductor
        ? "Idempotent. The sidebar and thread header update in every open window."
        : "Idempotent. Unmarking a thread that is not a conductor succeeds.",
      positionals: [
        { name: "threadId", description: "Thread id", required: true },
      ],
      options: { json: JSON_OPTION },
      async run(input) {
        const threadId = requireCliThreadId(input.positionals.threadId);
        let threadIds: string[];
        try {
          threadIds = await conductors.set(threadId, conductor, null);
        } catch (error) {
          if (error instanceof ConductorLimitError) {
            throw new PluginCliError(error.message, {
              code: "conductor_limit",
              hint: "Unset conductor threads you no longer need.",
            });
          }
          throw error;
        }
        return {
          exitCode: 0,
          stdout: input.options.json
            ? JSON.stringify({ threadId, conductor, threadIds })
            : `${threadId} is ${conductor ? "a" : "not a"} conductor thread.`,
        };
      },
    });
  }

  bb.cli.register(
    defineCli({
      name: bb.pluginId,
      summary:
        "Inspect and change the sidebar thread list's layout preferences and conductor threads",
      description:
        "Organization mode, sort, section order, hidden groups, and collapsed groups for bb's sidebar thread list. Values are JSON; a bare word is read as a string. Conductor threads are marked in the thread header and highlighted in the list.",
      commands: {
        "conductor list": cliCommand({
          summary: "List conductor thread ids",
          description: 'Read-only. --json prints {"threadIds": [...]}.',
          options: { json: JSON_OPTION },
          async run(input) {
            const threadIds = await conductors.list();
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
