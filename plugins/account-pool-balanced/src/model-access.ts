import { z } from "zod";
import { MODEL_ID, type PoolProvider } from "./contracts.js";
import { modelGrantSchema, modelRefusalSchema, OPEN_MODEL_PROVIDERS, openModelsInputSchema, type ModelAccessReport, type ModelGrant,
  type ModelGrantInput, type ModelPair, type ModelRefusal, type OpenModelsInput } from "./model-access-wire.js";

/** Clients can rely on this code. It depends neither on the language nor on the text of the refusal. */
export const MODEL_CLOSED_CODE = "POOL_MODEL_NOT_OPEN";
/** Clients repeat a request after 408, 409, 429 and 5xx, some also after 403. Nothing repeats a 400. */
export const MODEL_CLOSED_STATUS = 400;

const OPEN_KEY = "open-models:v1", GRANTS_KEY = "model-grants:v1", REFUSALS_KEY = "model-refusals:v1";
const REFUSALS_KEPT_MS = 7 * 24 * 3_600_000;
const MAX_REFUSALS = 50;
/** One chat or key cannot push the refusals of the others off the list. */
const MAX_REFUSALS_OF_ONE = 10;
const REFUSALS_WRITTEN_AFTER_MS = 2_000;

const savedModelsSchema = z.record(z.string(), openModelsInputSchema.shape.models);

interface Storage { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> }

const pairKey = ({ provider, model, threadId, client, projectId }: ModelPair) => JSON.stringify([provider, model, threadId, client, projectId]);
/** Whoever sends a request. `client` is the machine or the name of an issued key. */
export interface ModelCaller { threadId: string | null; client: string; projectId: string | null }

/** The id as the provider knows it. OpenCode also writes the provider in front of it. */
export function bareModel(provider: PoolProvider, model: string): string {
  return model.startsWith(`${provider}/`) ? model.slice(provider.length + 1) : model;
}

/** Which models the owner has opened: for everybody, and for one chat until a certain time. */
export class ModelAccess {
  private open = new Map<PoolProvider, readonly string[]>();
  private grants = new Map<string, ModelGrant>();
  private refusals = new Map<string, ModelRefusal>();
  private writing: Promise<unknown> = Promise.resolve();
  private refusalsTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly storage: Storage, private readonly now: () => number,
    private readonly events: { changed?: () => void; unstored?: () => void } = {}) {}

  async initialize(): Promise<void> {
    // A damaged list must not open what it has closed, so it stops the start like a damaged configuration.
    const saved = savedModelsSchema.parse(await this.storage.get(OPEN_KEY) ?? {});
    for (const provider of OPEN_MODEL_PROVIDERS) if (saved[provider]?.length) this.open.set(provider, saved[provider]);
    // Without these two records the models stay closed, and the next refusal is noted again.
    for (const grant of z.array(modelGrantSchema).safeParse(await this.storage.get(GRANTS_KEY)).data ?? []) this.grants.set(pairKey(grant), grant);
    for (const refusal of z.array(modelRefusalSchema).safeParse(await this.storage.get(REFUSALS_KEY)).data ?? []) this.refusals.set(pairKey(refusal), refusal);
  }

  limited(provider: PoolProvider): boolean { return this.open.has(provider); }

  /** Null: the request may go on. Otherwise the models that may be used instead. `model` is what the request names, if anything. */
  closed(provider: PoolProvider, model: string | null | undefined, caller: ModelCaller): readonly string[] | null {
    const open = this.open.get(provider);
    if (!open) return null;
    const bare = model == null ? null : bareModel(provider, model);
    if (bare !== null && open.includes(bare)) return null;
    // The owner has nothing to open when the request names no model.
    if (bare === null || !MODEL_ID.test(bare)) return open;
    const pair: ModelPair = { provider, model: bare, ...caller.threadId === null ? { threadId: null, client: caller.client, projectId: caller.projectId }
      : { threadId: caller.threadId, client: null, projectId: null } };
    if (this.active(this.grants.get(pairKey(pair)))) return null;
    this.note(pair);
    return open;
  }

  report(): ModelAccessReport {
    this.prune();
    return {
      providers: [...this.open].map(([provider, models]) => ({ provider, models: [...models] })),
      grants: [...this.grants.values()].sort((a, b) => a.expiresAt - b.expiresAt),
      refusals: [...this.refusals.values()].sort((a, b) => b.lastAt - a.lastAt),
    };
  }

  /** An empty list opens all models of the provider. */
  setOpen({ provider, models, expected }: OpenModelsInput): Promise<void> {
    return this.change(async () => {
      if (!OPEN_MODEL_PROVIDERS.includes(provider))
        throw Error("Pooler не видит модель в запросах этого провайдера, список для него не поддерживается / Pooler cannot read the model in requests of this provider, so a list is not supported for it.");
      if (JSON.stringify(this.open.get(provider) ?? []) !== JSON.stringify(expected))
        throw Error("Список моделей изменился, обновите страницу / The list of models changed; refresh the page.");
      const next = new Map(this.open), list = [...new Set(models.map(model => bareModel(provider, model)))];
      // `codex/` is an id by its form, but names no model. Saved, it could not be read at the next start.
      if (list.some(model => !MODEL_ID.test(model)))
        throw Error(`После ${provider}/ нужно название модели / The name of a model must follow ${provider}/.`);
      if (list.length) next.set(provider, list); else next.delete(provider);
      await this.storage.set(OPEN_KEY, Object.fromEntries(next));
      this.open = next;
    });
  }

  /** Only what has been refused can be opened, so the owner always sees what the decision is about. */
  grant({ hours, ...pair }: ModelGrantInput): Promise<void> {
    return this.change(async () => {
      const key = pairKey(pair);
      if (!this.refusals.has(key)) throw Error("Такого отказа нет в списке, обновите страницу / This refusal is not found on the list; refresh the page.");
      const grantedAt = this.now();
      const next = new Map(this.grants).set(key, { ...pair, grantedAt, expiresAt: grantedAt + hours * 3_600_000 });
      await this.storage.set(GRANTS_KEY, [...next.values()].filter(grant => this.active(grant)));
      this.grants = next;
      this.refusals.delete(key);
      this.writeRefusalsSoon();
    });
  }

  revoke(pair: ModelPair): Promise<void> {
    return this.change(async () => {
      // Closed at once, also when the record cannot be written.
      this.grants.delete(pairKey(pair));
      await this.storage.set(GRANTS_KEY, [...this.grants.values()].filter(grant => this.active(grant)));
    });
  }

  /** A revoked key leaves nothing to a later one of the same name. Written also when nothing is left in memory: an earlier write may have failed. */
  forgetClient(client: string): Promise<void> {
    return this.change(async () => {
      for (const list of [this.grants, this.refusals]) for (const [key, row] of list) if (row.client === client) list.delete(key);
      this.writeRefusalsSoon();
      await this.storage.set(GRANTS_KEY, [...this.grants.values()].filter(grant => this.active(grant)));
    });
  }

  /** Writes what is still only in memory. */
  async close(): Promise<void> {
    if (this.refusalsTimer === undefined) return;
    clearTimeout(this.refusalsTimer);
    await this.writeRefusals();
  }

  private active(grant: ModelGrant | undefined): boolean { return grant !== undefined && grant.expiresAt > this.now(); }

  private note(pair: ModelPair): void {
    const key = pairKey(pair), known = this.refusals.get(key);
    this.refusals.delete(key);
    // The map goes from the oldest refusal to the newest.
    this.refusals.set(key, { ...pair, count: (known?.count ?? 0) + 1, lastAt: this.now() });
    if (!known) {
      const own = [...this.refusals].filter(([, row]) => row.threadId === pair.threadId && row.client === pair.client && row.projectId === pair.projectId);
      if (own.length > MAX_REFUSALS_OF_ONE) this.refusals.delete(own[0]![0]);
      else if (this.refusals.size > MAX_REFUSALS) this.refusals.delete(this.refusals.keys().next().value!);
    }
    this.writeRefusalsSoon();
  }

  private prune(): void {
    for (const [key, grant] of this.grants) if (!this.active(grant)) this.grants.delete(key);
    for (const [key, { lastAt }] of this.refusals) if (lastAt <= this.now() - REFUSALS_KEPT_MS) this.refusals.delete(key);
  }

  /** A client in a loop is refused many times a second. That is one write every two seconds. */
  private writeRefusalsSoon(): void {
    this.refusalsTimer ??= setTimeout(() => void this.writeRefusals(), REFUSALS_WRITTEN_AFTER_MS);
    this.refusalsTimer.unref?.();
  }

  private async writeRefusals(): Promise<void> {
    this.refusalsTimer = undefined;
    try { await this.storage.set(REFUSALS_KEY, [...this.refusals.values()]); this.events.changed?.(); }
    catch { this.events.unstored?.(); }
  }

  /** One change after another, each on what the former one has left. */
  private change(run: () => Promise<void>): Promise<void> {
    const write = this.writing.then(run).then(() => this.events.changed?.());
    this.writing = write.catch(() => undefined);
    return write;
  }
}

/** The title of the provider on the page, where the owner opens a model. */
const sectionName = (provider: PoolProvider, upstreamName: string) => provider === "claude" ? "Claude" : provider === "codex" ? "Codex" : upstreamName;

/** The text of a refusal. `open` are the models that may be used instead. */
export function modelClosedText(upstreamName: string, provider: PoolProvider, model: string | null | undefined, open: readonly string[]): string {
  const name = sectionName(provider, upstreamName), bare = model == null ? null : bareModel(provider, model), list = open.join(", ");
  const [ru, en] = bare !== null && MODEL_ID.test(bare)
    ? [`Модель ${bare} в ${name} закрыта владельцем пула.`, `The owner of the pool has closed model ${bare} of ${name}.`]
    : [`Pooler не смог определить модель в запросе, а в ${name} открыты не все.`, `Pooler cannot tell the model of this request, and not all models of ${name} are open.`];
  return `${ru} Повтор не поможет, используйте ${list}. Открыть другую модель может только владелец: страница Account Pooler, раздел ${name}, «Модели без подтверждения»` +
    ` / ${en} Trying again does not help; use ${list}. Only the owner can open another model: Account Pooler page, section ${name}, "Models without approval".`;
}
