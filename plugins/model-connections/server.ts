import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createHash } from "node:crypto";
import { z } from "zod";
import { classifyConnections, pooledRoutes, type Connection } from "./catalog";
import { contract, catalogInput, favoriteSchema } from "./contract";
import { copy } from "./copy";
import { spawnRejection } from "./spawn-rejection";

const poolOutput = z.object({
  remoteCodex: z.object({
    pin: z.object({ hostId: z.string(), projectId: z.string() }).nullable(),
    configured: z.boolean(),
  }).optional(),
  // Any string: a state added by a newer pool must close Codex, not hide the whole pool.
  remoteSubscription: z.object({ state: z.string() }).optional(),
  routing: z.object({
    codex: z.boolean(),
    claude: z.boolean(),
    kimi: z.boolean(),
    zai: z.boolean(),
    cursor: z.boolean(),
    devin: z.boolean(),
    "opencode-go": z.boolean(),
    // A pool released before one of these does not send it. That must not hide the other routes.
    neuraldeep: z.boolean().default(false),
    agy: z.boolean().default(false),
  }),
  accounts: z
    .array(z.object({ provider: z.string(), enabled: z.boolean() }))
    .max(4096),
});
// A loaded machine needs several seconds to report its engines.
const CATALOG_TIMEOUT_MS = 20_000;
// Each pool request has its own shorter limit: a slow pool closes its routes, not the list.
const POOL_TIMEOUT_MS = 8_000;
const POOL_ATTEMPTS = 2;
// The same for the models of a provider that runs in the BB server.
const SERVER_MODELS_TIMEOUT_MS = 8_000;
// Older BB versions do not send this field, and the types of the oldest supported SDK do not have it.
const isOnServer = (provider: object) =>
  "placement" in provider && provider.placement === "server";
// Asks once more when the pool did not answer in time, but not when it refused.
async function askPool<T>(
  signal: AbortSignal,
  ask: (signal: AbortSignal) => Promise<T>,
): Promise<T | "failed" | "timeout"> {
  for (let attempt = 1; ; attempt++) {
    const limited = AbortSignal.any([
      signal,
      AbortSignal.timeout(POOL_TIMEOUT_MS),
    ]);
    try {
      return await ask(limited);
    } catch {
      if (!limited.aborted) return "failed";
      if (signal.aborted || attempt === POOL_ATTEMPTS) return "timeout";
    }
  }
}
function requireUsable(row: Connection | undefined, group: Connection["group"]) {
  if (row?.detailCode === "poolTimeout")
    throw Error(copy.ru.server.poolTimeout);
  if (!row?.selectable || row.group !== group)
    throw Error(copy.ru.server.connectionChanged);
}
const hiddenSchema = z.array(z.string().min(1).max(160)).max(512);
const favoritesSchema = z.array(favoriteSchema).max(200);
const groupsSchema = z.record(z.string(), z.enum(["local", "pool"]));
// The list beside the composer waits for this answer, so it does not wait long.
const PICKER_TIMEOUT_MS = 5_000;
export default function plugin(bb: BbPluginApi) {
  const creations = z
    .array(
      z.object({
        id: z.string().uuid(),
        hash: z.string(),
        threadId: z.string().nullable(),
      }),
    )
    .max(64);
  let journalTail: Promise<void> = Promise.resolve();
  function journal<T>(action: () => Promise<T>): Promise<T> {
    const result = journalTail.then(action);
    journalTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  async function catalog(input: z.infer<typeof catalogInput>) {
    const signal = AbortSignal.timeout(CATALOG_TIMEOUT_MS);
    try {
      return await readCatalog(input, signal);
    } catch (error) {
      if (signal.aborted)
        throw Error(copy.ru.server.bbTimeout, { cause: error });
      throw error;
    }
  }
  async function readCatalog(
    input: z.infer<typeof catalogInput>,
    signal: AbortSignal,
  ) {
    const thread = input.threadId
      ? await bb.sdk.threads.get({ threadId: input.threadId, signal })
      : null;
    const environment = thread?.environmentId
      ? await bb.sdk.environments.get({
          environmentId: thread.environmentId,
          signal,
        })
      : null;
    // A thread of a provider that runs in the BB server never has an environment.
    // Any other thread without one is not ready or has lost its machine.
    if (
      thread &&
      !environment &&
      !(await bb.sdk.providers.list({ signal })).some(
        (p) => p.id === thread.providerId && isOnServer(p),
      )
    )
      throw Error(copy.ru.server.environmentUnavailable);
    if (thread && (thread.deletedAt !== null || thread.archivedAt !== null))
      throw Error(copy.ru.server.threadUnavailable);
    const hosts = await bb.sdk.hosts.list({ signal });
    const hostId =
      environment?.hostId ??
      input.hostId ??
      (await bb.sdk.system.config({ signal })).primaryHostId;
    if (!hostId || !hosts.some((h) => h.id === hostId))
      throw Error(copy.ru.server.chooseAvailableMachine);
    if (thread && input.hostId && input.hostId !== hostId)
      throw Error(copy.ru.server.threadMachineChanged);
    const routing = thread?.environmentId
      ? { environmentId: thread.environmentId }
      : { hostId };
    const listed = bb.sdk.providers.list({ ...routing, signal });
    // Starts with the list of providers and is awaited last, so that a slow pool and a
    // slow list of models take no time from each other. It never rejects: a failed list
    // of providers is reported below.
    const modelCounts = listed.then(
      (providers) =>
        Promise.all(
          providers.filter(isOnServer).map(async (p) => {
            const count = await bb.sdk.providers
              .models({
                ...routing,
                providerId: p.id,
                signal: AbortSignal.any([
                  signal,
                  AbortSignal.timeout(SERVER_MODELS_TIMEOUT_MS),
                ]),
              })
              .then(
                (answer) =>
                  answer.modelLoadError ? null : answer.models.length,
                () => null,
              );
            return [p.id, count] as const;
          }),
        ),
      () => [],
    );
    const [providers, states, poolAnswer, hiddenRaw, groupsRaw] = await Promise.all([
      listed,
      bb.sdk.system.providerStates({ ...routing, signal }),
      askPool(signal, (limited) =>
        bb.sdk.plugins.callRpc({
          pluginId: "account-pool-balanced",
          method: "status.get",
          input: null,
          outputSchema: poolOutput,
          signal: limited,
        }),
      ),
      bb.storage.kv.get(`hidden:${hostId}`),
      bb.storage.kv.get(`groups:${hostId}`),
    ]);
    const poolResult = typeof poolAnswer === "string" ? null : poolAnswer;
    const poolTimedOut = poolAnswer === "timeout";
    let bypassedProvider: string | null = null;
    let threadRouteUnknown = false;
    if (thread && poolResult) {
      const status = await askPool(signal, (limited) =>
        bb.sdk.plugins.callRpc({
          pluginId: "account-pool-balanced",
          method: "thread.account",
          input: { threadId: thread.id },
          outputSchema: z.object({
            state: z.enum([
              "observed",
              "unobserved",
              "bypassed",
              "unsupported",
            ]),
          }),
          signal: limited,
        }),
      );
      if (typeof status !== "string") {
        if (status.state === "bypassed") bypassedProvider = thread.providerId;
      } else if (pooledRoutes[thread.providerId] !== undefined)
        threadRouteUnknown = true;
    }
    const serverModels = new Map(await modelCounts);
    const hidden = hiddenSchema.safeParse(hiddenRaw);
    const connections = classifyConnections(
      providers.map((p) => ({
        id: p.id,
        name: p.displayName,
        available: p.available,
        logoUrl: p.logoUrl,
        icon: p.icon?.glyph ?? "Bot",
        ...(isOnServer(p)
          ? { placement: "server" as const, modelCount: serverModels.get(p.id) ?? null }
          : {}),
      })),
      new Map(states.providers.map((p) => [p.providerId, p.status])),
      poolResult,
      hidden.success ? hidden.data : [],
      bypassedProvider,
      poolTimedOut,
    );
    // The remote client does not use any of the local pool's accounts or bypasses.
    const remote = poolResult?.remoteCodex;
    const subscription = poolResult?.remoteSubscription?.state ?? "none";
    const codex = connections.find(row => row.id === "codex");
    if (codex && (remote || !["none", "conflict"].includes(subscription))) {
      const projectId = thread?.projectId ?? input.projectId;
      codex.group = "pool";
      codex.selectable = codex.available &&
        (remote ? remote.configured && remote.pin?.hostId === hostId && (!projectId || remote.pin.projectId === projectId)
          : subscription === "active") &&
        states.providers.some(state => state.providerId === "codex" && state.status === "ready");
      codex.detailCode = codex.selectable
        ? "externalCodexPool"
        : "externalCodexPoolUnavailable";
      codex.detail = copy.ru.details[codex.detailCode];
    }
    if (threadRouteUnknown)
      for (const row of connections)
        if (row.id === thread?.providerId) {
          row.selectable = false;
          row.detailCode = "threadRouteUnconfirmed";
          row.detail = copy.ru.details[row.detailCode];
        }
    // A thread that bypasses the pool says nothing about the other threads of the machine.
    // The list beside the composer starts from the groups that the pool confirmed last.
    if (poolResult && bypassedProvider === null) {
      const groups = Object.fromEntries(connections.map((row) => [row.id, row.group]));
      const kept = groupsSchema.safeParse(groupsRaw).data;
      if (JSON.stringify(groups) !== JSON.stringify(kept))
        await bb.storage.kv
          .set(`groups:${hostId}`, groups)
          .catch((error: unknown) =>
            bb.log.warn(`The groups were not saved: ${String(error)}`),
          );
    }
    return {
      hostId,
      hosts: hosts.map((h) => ({ id: h.id, name: h.name })),
      environmentId: thread?.environmentId ?? null,
      projectId: thread?.projectId ?? null,
      currentProviderId: thread?.providerId ?? null,
      poolAvailable: poolResult !== null,
      ...(poolTimedOut ? { poolTimedOut } : {}),
      connections,
    };
  }
  async function apply(input: z.infer<typeof contract.apply.input>) {
    const current = await catalog({ threadId: input.threadId });
    if (current.currentProviderId !== input.providerId)
      throw Error(copy.ru.server.otherEngineNewThread);
    const row = current.connections.find((r) => r.id === input.providerId);
    requireUsable(row, input.expectedGroup);
    await bb.sdk.threads.update({
      threadId: input.threadId,
      model: input.model,
      reasoningLevel: input.reasoningLevel,
    });
    return { ok: true as const };
  }
  bb.rpc.register(contract, {
    catalog: input => catalog(input),
    apply,
    picker: async ({ threadId, environmentId: chosen, hostId: requested }) => {
      const signal = AbortSignal.timeout(PICKER_TIMEOUT_MS);
      const thread = threadId
        ? await bb.sdk.threads.get({ threadId, signal })
        : null;
      const environmentId = thread ? thread.environmentId : (chosen ?? null);
      const hostId = environmentId
        ? (await bb.sdk.environments.get({ environmentId, signal })).hostId
        : (requested ?? (await bb.sdk.system.config({ signal })).primaryHostId);
      if (!hostId) throw Error(copy.ru.server.chooseAvailableMachine);
      const [hidden, favorites, groups] = await Promise.all([
        bb.storage.kv.get(`hidden:${hostId}`),
        bb.storage.kv.get("favorites"),
        bb.storage.kv.get(`groups:${hostId}`),
      ]);
      return {
        hostId,
        environmentId,
        projectId: thread?.projectId ?? null,
        currentProviderId: thread?.providerId ?? null,
        hidden: hiddenSchema.safeParse(hidden).data ?? [],
        favorites: favoritesSchema.safeParse(favorites).data ?? [],
        groups: groupsSchema.safeParse(groups).data ?? null,
      };
    },
    favorite: async ({ favorite, starred }) => {
      await journal(async () => {
        const stored = await bb.storage.kv.get("favorites");
        const list = (
          stored === null || stored === undefined
            ? []
            : favoritesSchema.parse(stored)
        ).filter(
          (item) =>
            item.providerId !== favorite.providerId ||
            item.model !== favorite.model,
        );
        if (starred) list.push(favorite);
        await bb.storage.kv.set("favorites", favoritesSchema.parse(list));
      });
      return { ok: true as const };
    },
    visibility: async ({ hostId, providerId, hidden }) => {
      const [hosts, providers] = await Promise.all([
        bb.sdk.hosts.list(),
        bb.sdk.providers.list({ hostId }),
      ]);
      if (!hosts.some((host) => host.id === hostId))
        throw Error(copy.ru.server.chooseAvailableMachine);
      if (!providers.some((provider) => provider.id === providerId))
        throw Error(copy.ru.server.connectionNotFound);
      await journal(async () => {
        const stored = await bb.storage.kv.get(`hidden:${hostId}`);
        const ids = (
          stored === null || stored === undefined
            ? []
            : hiddenSchema.parse(stored)
        ).filter((value) => value !== providerId);
        if (hidden) ids.push(providerId);
        await bb.storage.kv.set(`hidden:${hostId}`, hiddenSchema.parse(ids));
      });
      return { ok: true as const };
    },
    create: async ({
      request,
      requestId,
      expectedProviderId,
      expectedGroup,
      sourceThreadId,
    }) => {
      const hash = createHash("sha256")
        .update(
          JSON.stringify({
            request,
            expectedProviderId,
            expectedGroup,
            sourceThreadId,
          }),
        )
        .digest("hex");
      const prior = await journal(async () => {
        const stored = await bb.storage.kv.get("creation-claims");
        const rows =
          stored === null || stored === undefined
            ? []
            : creations.parse(stored);
        return (
          rows.find((row) => row.id === requestId) ??
          rows.find((row) => row.hash === hash && row.threadId === null) ??
          null
        );
      });
      if (prior) {
        if (prior.hash !== hash)
          throw Error(copy.ru.server.requestChanged);
        if (prior.threadId) return { threadId: prior.threadId };
        throw Error(copy.ru.server.launchAlreadyRequested);
      }
      if (request.providerId !== expectedProviderId)
        throw Error(copy.ru.server.differentConnectionSelected);
      let hostId: string | undefined;
      if (request.environment.type === "reuse")
        hostId = (
          await bb.sdk.environments.get({
            environmentId: request.environment.environmentId,
          })
        ).hostId;
      else if (
        request.environment.type === "provider" &&
        request.environment.machine?.type === "existing"
      )
        hostId = request.environment.machine.hostId;
      else if (request.environment && "hostId" in request.environment)
        hostId = request.environment.hostId;
      // BB gives a provider in its own server no environment: the choice is only a hint for the agent.
      if (!hostId && !(await bb.sdk.providers.list()).some((p) => p.id === expectedProviderId && isOnServer(p)))
        throw Error(copy.ru.server.chooseMachineEnvironment);
      const snapshot = await catalog({
        ...(hostId ? { hostId } : {}),
        projectId: request.projectId,
      });
      const row = snapshot.connections.find((r) => r.id === expectedProviderId);
      requireUsable(row, expectedGroup);
      if (sourceThreadId) {
        const source = await bb.sdk.threads.get({ threadId: sourceThreadId });
        if (
          source.projectId !== request.projectId ||
          source.deletedAt !== null ||
          source.archivedAt !== null
        )
          throw Error(copy.ru.server.sourceThreadUnavailable);
      }
      for (const key of ["providerId", "model", "reasoningLevel"] as const)
        if (!request.executionInputSources[key])
          throw Error(copy.ru.server.confirmModelChoice);
      await journal(async () => {
        const stored = await bb.storage.kv.get("creation-claims");
        let rows =
          stored === null || stored === undefined
            ? []
            : creations.parse(stored);
        if (
          rows.some(
            (row) =>
              row.id === requestId ||
              (row.hash === hash && row.threadId === null),
          )
        )
          throw Error(copy.ru.server.requestAlreadySending);
        const pending = rows.filter((row) => row.threadId === null);
        if (pending.length >= 64)
          throw Error(copy.ru.server.unconfirmedLaunches);
        const capacity = Math.min(47, 63 - pending.length);
        rows = [
          ...pending,
          ...(capacity > 0
            ? rows.filter((row) => row.threadId !== null).slice(-capacity)
            : []),
        ];
        rows.push({ id: requestId, hash, threadId: null });
        await bb.storage.kv.set("creation-claims", rows);
      });
      const created = await bb.sdk.threads
        .spawn({
          ...request,
          ...(sourceThreadId ? { parentThreadId: sourceThreadId } : {}),
        })
        .catch(async (error) => {
          const rejection = spawnRejection(error);
          if (rejection)
            await journal(async () => {
              const rows = creations.parse(
                await bb.storage.kv.get("creation-claims"),
              );
              await bb.storage.kv.set(
                "creation-claims",
                rows.filter(
                  (row) =>
                    !(
                      row.id === requestId &&
                      row.hash === hash &&
                      row.threadId === null
                    ),
                ),
              );
            });
          if (rejection === "threadTreeTooDeep")
            throw Error(copy.ru.server.threadTreeTooDeep, { cause: error });
          throw error;
        });
      await journal(async () => {
        const rows = creations.parse(
          await bb.storage.kv.get("creation-claims"),
        );
        await bb.storage.kv.set(
          "creation-claims",
          rows.map((row) =>
            row.id === requestId ? { ...row, threadId: created.id } : row,
          ),
        );
      });
      return { threadId: created.id };
    },
  });
  bb.cli.register({
    name: "model-connections",
    summary: "Inspect grouped model connections",
    commands: [
      {
        name: "list",
        summary: "List connections on one machine or thread",
        usage: "bb model-connections list [--host ID | --thread ID] [--json]",
      },
    ],
    run: async (argv) => {
      const args = argv.filter((x) => x !== "--json");
      if (
        args[0] !== "list" ||
        ![1, 3].includes(args.length) ||
        (args.length === 3 && !["--host", "--thread"].includes(args[1]))
      )
        return {
          exitCode: 1,
          stderr:
            "bb model-connections list [--host ID | --thread ID] [--json]",
        };
      return {
        exitCode: 0,
        stdout: JSON.stringify(
          await catalog(
            args[1] === "--thread"
              ? { threadId: args[2] }
              : args[1] === "--host"
                ? { hostId: args[2] }
                : {},
          ),
        ),
      };
    },
  });
}
