import fs from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp } from "node:fs/promises";
import Database from "better-sqlite3";
import type { PluginKvStorage } from "@get-bb/plugin-sdk";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import type { Account } from "./contracts.js";
import { AccountStore, PoolAffinityStore, QUOTA_MIGRATIONS, QuotaStore } from "./store.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function delayedAccountReads(kv: PluginKvStorage): PluginKvStorage {
  return {
    async get<T>(key: string): Promise<T | undefined> {
      const value = await kv.get<T>(key);
      if (key === "accounts:v1") {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return value;
    },
    set: (key, value) => kv.set(key, value),
    delete: (key) => kv.delete(key),
    list: (prefix) => kv.list(prefix),
  };
}

/** The same storage as a restarted plugin gets it: nothing of it is in memory yet. */
function restarted(kv: PluginKvStorage): PluginKvStorage {
  return { get: key => kv.get(key), set: (key, value) => kv.set(key, value), delete: key => kv.delete(key), list: prefix => kv.list(prefix) };
}

describe("AccountStore", () => {
  it('creates metadata-only disabled drafts, preserves settings and checks identity on authorization',async()=>{
    const dir=await mkdtemp(path.join(tmpdir(),'pool-draft-'));
    const host=createFakePluginHost({pluginId:'account-pool',dataDir:dir});
    cleanups.push(async()=>{await host.harness.lifecycle.dispose();await fs.rm(dir,{recursive:true,force:true});});
    const store=new AccountStore(host.bb.storage.kv,path.join(dir,'secrets'));
    const a=await store.addDraft({provider:'claude',label:'Team subscription',email:'fixture@example.com',priority:8});
    expect(a).toMatchObject({enabled:false,draft:true,provider:'claude',kind:'oauth'});
    await expect(fs.stat(path.join(dir,'secrets'))).rejects.toThrow();
    await expect(store.setEnabled(a.id,true)).rejects.toThrow('вход');
    await expect(store.addDraft({provider:'claude',label:'duplicate',email:'FIXTURE@example.com',priority:9})).rejects.toThrow('уже');
    const identity={email:'wrong@example.com',accountUuid:'00000000-0000-4000-8000-000000000001',subscriptionType:null,rateLimitTier:null};
    const secret={kind:'oauth' as const,accessToken:'synthetic-access',refreshToken:'synthetic-refresh',expiresAt:null};
    await expect(store.replaceClaudeAuthorization(a.id,identity,secret)).rejects.toThrow('другой');
    const result=await store.replaceClaudeAuthorization(a.id,{...identity,email:a.email},secret);
    expect(result).toMatchObject({id:a.id,label:a.label,priority:8,enabled:false});
    expect(result.draft).toBeUndefined();expect(await store.readSecret(a.id)).toEqual(secret);
    expect((await store.setEnabled(a.id,true))?.enabled).toBe(true);
  });

  it('creates Codex drafts per provider and authorizes them only for the expected, unclaimed identity',async()=>{
    const dir=await mkdtemp(path.join(tmpdir(),'pool-codex-draft-'));
    const host=createFakePluginHost({pluginId:'account-pool',dataDir:dir});
    cleanups.push(async()=>{await host.harness.lifecycle.dispose();await fs.rm(dir,{recursive:true,force:true});});
    const store=new AccountStore(host.bb.storage.kv,path.join(dir,'secrets'));
    const claude=await store.addDraft({provider:'claude',label:'Claude mailbox',email:'shared@example.test',priority:5});
    const draft=await store.addDraft({provider:'codex',label:'Prepared Codex',email:'Shared@example.test',priority:7});
    expect(draft).toMatchObject({provider:'codex',kind:'oauth',draft:true,enabled:false,email:'Shared@example.test'});
    expect(draft.codexAccountId).toBeUndefined();
    await expect(store.addDraft({provider:'codex',label:'again',email:'shared@EXAMPLE.test',priority:1})).rejects.toThrow('Codex уже');
    await expect(store.setEnabled(draft.id,true)).rejects.toThrow('вход');
    await expect(fs.stat(path.join(dir,'secrets'))).rejects.toThrow();
    const secret={kind:'oauth' as const,accessToken:'synthetic-access',refreshToken:'synthetic-refresh',idToken:'synthetic-id',expiresAt:null};
    await expect(store.replaceCodexAuthorization(claude.id,'workspace-1',secret,{email:'shared@example.test'})).rejects.toThrow('Codex OAuth account no longer exists');
    await expect(store.replaceCodexAuthorization(draft.id,'workspace-1',secret,{email:'other@example.test'})).rejects.toThrow('другой');
    await expect(store.replaceCodexAuthorization(draft.id,'workspace-1',secret,{email:null})).rejects.toThrow('другой');
    await expect(store.replaceCodexAuthorization(draft.id,'workspace-1',secret)).rejects.toThrow('другой');
    await expect(store.readSecret(draft.id)).rejects.toThrow();
    const existing=await store.add({provider:'codex',kind:'oauth',label:'Existing',email:'shared@example.test',accountUuid:null,codexAccountId:'workspace-taken',subscriptionType:null,rateLimitTier:null,enabled:true,priority:1},{...secret,accessToken:'existing-access'});
    await expect(store.replaceCodexAuthorization(draft.id,'workspace-taken',secret,{email:'shared@example.test'})).rejects.toThrow('уже добавлен');
    expect(await store.get(draft.id)).toMatchObject({draft:true,enabled:false});
    const authorized=await store.replaceCodexAuthorization(draft.id,'workspace-1',secret,{email:'shared@example.test'});
    expect(authorized).toMatchObject({id:draft.id,provider:'codex',label:'Prepared Codex',priority:7,enabled:false,email:'shared@example.test',codexAccountId:'workspace-1'});
    expect(authorized.draft).toBeUndefined();
    expect(await store.readSecret(draft.id)).toEqual(secret);
    expect(await store.readSecret(existing.id)).toMatchObject({accessToken:'existing-access'});
    expect(await store.get(claude.id)).toMatchObject({provider:'claude',draft:true,enabled:false});
    await expect(store.replaceCodexAuthorization(draft.id,'workspace-2',secret,{email:'shared@example.test'})).rejects.toThrow('different ChatGPT account');
    expect((await store.setEnabled(draft.id,true))?.enabled).toBe(true);
  });

  it('never reports a persisted draft as enabled',async()=>{
    const dir=await mkdtemp(path.join(tmpdir(),'pool-draft-invariant-'));
    const host=createFakePluginHost({pluginId:'account-pool',dataDir:dir});
    cleanups.push(async()=>{await host.harness.lifecycle.dispose();await fs.rm(dir,{recursive:true,force:true});});
    const store=new AccountStore(host.bb.storage.kv,path.join(dir,'secrets'));
    const draft=await store.addDraft({provider:'codex',label:'Prepared',email:'prepared@example.test',priority:1});
    const stored=await host.bb.storage.kv.get('accounts:v1') as Array<Record<string,unknown>>;
    await host.bb.storage.kv.set('accounts:v1',stored.map(item=>({...item,enabled:true})));
    const reopened=new AccountStore(restarted(host.bb.storage.kv),path.join(dir,'secrets'));
    expect(await reopened.get(draft.id)).toMatchObject({draft:true,enabled:false});
    expect((await reopened.list()).filter(item=>item.enabled)).toEqual([]);
  });

  it("restores previous authorization when reauthorization metadata cannot be persisted", async () => {
    const dataDir=await mkdtemp(path.join(tmpdir(),'bb-account-store-'));
    const host=createFakePluginHost({pluginId:'account-pool',dataDir});
    cleanups.push(async()=>{await host.harness.lifecycle.dispose();await fs.rm(dataDir,{recursive:true,force:true});});
    const kv=host.bb.storage.kv;let rejectWrite=false;
    const store=new AccountStore({
      get:key=>kv.get(key),delete:key=>kv.delete(key),list:prefix=>kv.list(prefix),
      set:async(key,value)=>{if(rejectWrite&&key==='accounts:v1')throw new Error('metadata storage failed');await kv.set(key,value);},
    },path.join(dataDir,'secrets'));
    const identity={email:'fixture@example.com',accountUuid:'00000000-0000-4000-8000-000000000001',subscriptionType:null,rateLimitTier:null};
    const previous={kind:'oauth' as const,accessToken:'old-access',refreshToken:'old-refresh',expiresAt:null};
    const account=await store.add({...identity,provider:'claude',kind:'oauth',label:'existing',enabled:false,priority:7},previous);
    rejectWrite=true;
    await expect(store.replaceClaudeAuthorization(account.id,{...identity,subscriptionType:'new-plan'},
      {...previous,accessToken:'new-access',refreshToken:'new-refresh'})).rejects.toThrow('metadata storage failed');
    expect(await store.readSecret(account.id)).toEqual(previous);
    expect(await store.get(account.id)).toEqual(account);
  });
  it("leaves a Codex draft without a secret when its first authorization metadata cannot be persisted", async () => {
    const dataDir=await mkdtemp(path.join(tmpdir(),'bb-account-store-'));
    const host=createFakePluginHost({pluginId:'account-pool',dataDir});
    cleanups.push(async()=>{await host.harness.lifecycle.dispose();await fs.rm(dataDir,{recursive:true,force:true});});
    const kv=host.bb.storage.kv;let rejectWrite=false;
    const store=new AccountStore({
      get:key=>kv.get(key),delete:key=>kv.delete(key),list:prefix=>kv.list(prefix),
      set:async(key,value)=>{if(rejectWrite&&key==='accounts:v1')throw new Error('metadata storage failed');await kv.set(key,value);},
    },path.join(dataDir,'secrets'));
    const draft=await store.addDraft({provider:'codex',label:'Prepared',email:'prepared@example.test',priority:3});
    rejectWrite=true;
    await expect(store.replaceCodexAuthorization(draft.id,'workspace-1',
      {kind:'oauth',accessToken:'new-access',refreshToken:'new-refresh',idToken:'new-id',expiresAt:null},{email:'prepared@example.test'}))
      .rejects.toThrow('metadata storage failed');
    await expect(store.readSecret(draft.id)).rejects.toThrow();
    expect(await store.get(draft.id)).toEqual(draft);
    rejectWrite=false;
    await expect(store.replaceCodexAuthorization(draft.id,'workspace-1',
      {kind:'oauth',accessToken:'new-access',refreshToken:'new-refresh',idToken:'new-id',expiresAt:null},{email:'prepared@example.test'}))
      .resolves.toMatchObject({id:draft.id,enabled:false,codexAccountId:'workspace-1'});
  });
  it("loads account metadata written before account UUIDs were stored", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "bb-account-store-"));
    const host = createFakePluginHost({ pluginId: "account-pool", dataDir });
    const store = new AccountStore(
      host.bb.storage.kv,
      path.join(dataDir, "secrets"),
    );
    await host.bb.storage.kv.set("accounts:v1", [
      {
        id: "11111111-1111-4111-8111-111111111111",
        provider: "claude",
        kind: "oauth",
        label: "existing",
        email: null,
        subscriptionType: null,
        rateLimitTier: null,
        enabled: true,
        priority: 100,
        createdAt: 1,
      },
    ]);
    cleanups.push(async () => {
      await host.harness.lifecycle.dispose();
      await fs.rm(dataDir, { recursive: true, force: true });
    });

    expect(await store.list()).toEqual([
      expect.objectContaining({ accountUuid: null }),
    ]);
    const legacy = (await store.list())[0]!;
    expect(legacy.drainOnce ?? false).toBe(false);
    expect(legacy.autopilotAllowed).toBe(false);
    expect((await host.bb.storage.kv.get<Array<Record<string,unknown>>>("accounts:v1"))![0]).not.toHaveProperty("autopilotAllowed");
    await store.setAutopilotAllowed(legacy.id,true,false);
    await expect(store.setAutopilotAllowed(legacy.id,false,false)).rejects.toThrow('permission changed');
    expect((await store.get(legacy.id))?.autopilotAllowed).toBe(true);
    const first = (await store.setDrainOnce(legacy.id, true))!;
    const reloaded = new AccountStore(host.bb.storage.kv, path.join(dataDir, "secrets"));
    expect((await reloaded.get(legacy.id))?.drainOnce).toBe(true);
    const rearmed = (await store.setDrainOnce(legacy.id, true))!;
    await store.finishDrain(first);
    expect((await reloaded.get(legacy.id))?.drainGeneration).toBe(rearmed.drainGeneration);
    await store.finishDrain(rearmed);
    expect((await reloaded.get(legacy.id))?.drainOnce).toBe(false);
  });

  it("keeps the all-projects admission outside the strict account list and drops both flags in one write", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "bb-account-drain-all-"));
    const host = createFakePluginHost({ pluginId: "account-pool", dataDir });
    cleanups.push(async () => {
      await host.harness.lifecycle.dispose();
      await fs.rm(dataDir, { recursive: true, force: true });
    });
    const open = () => new AccountStore(restarted(host.bb.storage.kv), path.join(dataDir, "secrets"));
    const raw = async () => (await host.bb.storage.kv.get<Array<Record<string, unknown>>>("accounts:v1"))!;
    const store = open();
    const added = await store.add({
      provider: "claude", kind: "api-key", label: "fixture", email: null, accountUuid: null,
      subscriptionType: null, rateLimitTier: null, enabled: true, priority: 1,
    }, { kind: "api-key", apiKey: "synthetic-key" });
    const admitted = async () => (await open().get(added.id))!.drainAllProjects === true;

    const armed = (await store.setDrainOnce(added.id, true, true))!;
    expect(armed).toMatchObject({ drainOnce: true, drainAllProjects: true });
    expect(await admitted()).toBe(true);
    // Older builds parse the account list strictly; a new key there would hide every account.
    expect((await raw())[0]).not.toHaveProperty("drainAllProjects");
    // Unrelated writes keep it.
    await store.setPriority(added.id, 2);
    await store.recordUsed(added.id, Date.now(), "host-one");
    expect((await store.setRole(added.id, "reserve"))!.drainAllProjects).toBe(true);

    // Exhaustion clears both, and the state survives a restart.
    await store.finishDrain(armed);
    expect(await open().get(added.id)).toMatchObject({ drainOnce: false, drainGeneration: null });
    expect(await admitted()).toBe(false);

    // Manual disable clears both; enabling plain drain again does not bring the admission back.
    await store.setDrainOnce(added.id, true, true);
    expect((await store.setDrainOnce(added.id, false))!.drainAllProjects).toBeUndefined();
    expect(await admitted()).toBe(false);
    expect((await store.setDrainOnce(added.id, true))!.drainAllProjects).toBeUndefined();
    expect(await admitted()).toBe(false);

    // Switching the admission off keeps plain drain armed.
    await store.setDrainOnce(added.id, true, true);
    expect(await store.setDrainOnce(added.id, true, false)).toMatchObject({ drainOnce: true });
    expect(await admitted()).toBe(false);

    // Without drain there is nothing to admit, whatever the caller passes.
    expect((await store.setDrainOnce(added.id, false, true))!.drainAllProjects).toBeUndefined();
    expect(await admitted()).toBe(false);

    // A build that does not know the record re-arms drain: the admission stays off.
    await store.setDrainOnce(added.id, true, true);
    const [current] = await raw();
    await host.bb.storage.kv.set("accounts:v1", [{ ...current, drainGeneration: "33333333-3333-4333-8333-333333333333" }]);
    expect(await open().get(added.id)).toMatchObject({ drainOnce: true });
    expect(await admitted()).toBe(false);

    // A record that matches while drain is off admits nothing.
    const stored = (await raw())[0]!;
    await host.bb.storage.kv.set("drain-all-projects:v1", { [added.id]: stored.drainGeneration });
    expect(await admitted()).toBe(true);
    await host.bb.storage.kv.set("accounts:v1", [{ ...stored, drainOnce: false }]);
    expect(await admitted()).toBe(false);

    // An unreadable record admits nobody and hides no account.
    await host.bb.storage.kv.set("drain-all-projects:v1", "damaged");
    expect(await open().list()).toHaveLength(1);
    expect(await admitted()).toBe(false);
    await open().setDrainOnce(added.id, true, true);
    expect(await admitted()).toBe(true);

    await open().remove(added.id);
    expect(await host.bb.storage.kv.get("drain-all-projects:v1")).toEqual({});
  });

  it("preserves both accounts added concurrently", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "bb-account-store-"));
    const host = createFakePluginHost({ pluginId: "account-pool", dataDir });
    const secretsDir = path.join(dataDir, "secrets");
    const store = new AccountStore(
      delayedAccountReads(host.bb.storage.kv),
      secretsDir,
    );
    await store.initialize();
    cleanups.push(async () => {
      await host.harness.lifecycle.dispose();
      await fs.rm(dataDir, { recursive: true, force: true });
    });
    const account = (
      label: string,
    ): Omit<
      Account,
      "id" | "createdAt" | "lastUsedAt" | "lastUsedHostId" | "role" | "cap"
    > => ({
      provider: "claude",
      kind: "api-key",
      label,
      email: null,
      accountUuid: null,
      subscriptionType: null,
      rateLimitTier: null,
      enabled: true, autopilotAllowed: false,
      priority: 100,
    });

    const [first, second] = await Promise.all([
      store.add(account("first"), { kind: "api-key", apiKey: "sk-first" }),
      store.add(account("second"), { kind: "api-key", apiKey: "sk-second" }),
    ]);

    expect((await store.list()).map((entry) => entry.id).sort()).toEqual(
      [first.id, second.id].sort(),
    );
  });
});

describe("QuotaStore", () => {
  it("keeps the longest live upstream hold across late headers, usage writes and reopen", () => {
    const database=new Database(":memory:");let now=1000;
    try {
      for(const migration of QUOTA_MIGRATIONS)database.exec(migration);
      const store=new QuotaStore(database,()=>now),id="11111111-1111-4111-8111-111111111111";
      const stale=store.get(id);
      store.put({...stale,heldUntil:9000});
      store.put({...stale,observedAt:2000,heldUntil:null});
      expect(store.get(id)).toMatchObject({observedAt:2000,heldUntil:9000});
      store.put({...stale,heldUntil:5000});expect(store.get(id).heldUntil).toBe(9000);
      store.put({...stale,heldUntil:12000});expect(store.get(id).heldUntil).toBe(12000);
      const reopened=new QuotaStore(database,()=>now);expect(reopened.get(id).heldUntil).toBe(12000);
      now=12000;reopened.put({...stale,heldUntil:null});expect(store.get(id).heldUntil).toBeNull();
    } finally { database.close(); }
  });

  it("counts successful pooled requests and removes counts with the account", () => {
    const database = new Database(":memory:");
    try {
      for (const migration of QUOTA_MIGRATIONS) database.exec(migration);
      const quotas = new QuotaStore(database);
      const first = "11111111-1111-4111-8111-111111111111";
      const second = "22222222-2222-4222-8222-222222222222";
      expect(quotas.successfulRequests(first)).toBe(0);
      quotas.recordSuccessfulRequest(first);
      quotas.recordSuccessfulRequest(first);
      quotas.recordSuccessfulRequest(second);
      expect(quotas.successfulRequests(first)).toBe(2);
      expect(quotas.successfulRequests(second)).toBe(1);
      quotas.remove(first);
      expect(quotas.successfulRequests(first)).toBe(0);
      expect(quotas.successfulRequests(second)).toBe(1);
    } finally {
      database.close();
    }
  });

  it("migrates an existing quota table to family observations", () => {
    const database = new Database(":memory:");
    const initial = QUOTA_MIGRATIONS[0];
    const familyMigration = QUOTA_MIGRATIONS[1];
    const windowMigration = QUOTA_MIGRATIONS[2];
    if (
      initial === undefined ||
      familyMigration === undefined ||
      windowMigration === undefined
    ) {
      throw new Error("Expected quota migrations.");
    }
    database.exec(initial);
    database
      .prepare(
        `INSERT INTO account_quota (
          account_id, seven_day_utilization, bucket_exhaustion_json
        ) VALUES (?, ?, ?)`,
      )
      .run(
        "11111111-1111-4111-8111-111111111111",
        0.5,
        '{"7d_oi":4102452000000}',
      );
    database.exec(familyMigration);
    database.exec(windowMigration);
    for (const sql of QUOTA_MIGRATIONS.slice(3)) database.exec(sql);
    const quotas = new QuotaStore(database);

    const migrated = quotas.get("11111111-1111-4111-8111-111111111111");
    expect(migrated.sevenDayUtilization).toBe(0.5);
    expect(migrated.limitWindows).toEqual([]);
    expect(migrated.familyWeekly).toEqual({
      fable: null,
      sonnet: null,
      opus: null,
      haiku: null,
      other: null,
    });
    quotas.put({
      ...migrated,
      familyWeekly: {
        ...migrated.familyWeekly,
        fable: {
          utilization: 1,
          resetAt: 4_102_452_000_000,
          status: "rejected",
          observedAt: 10,
          source: "usage",
        },
      },
    });
    expect(
      quotas.get("11111111-1111-4111-8111-111111111111").familyWeekly.fable,
    ).toMatchObject({ utilization: 1, source: "usage" });
    quotas.put({
      ...migrated,
      limitWindows: [
        {
          slot: "primary",
          windowMinutes: 10_080,
          utilization: 0.48,
          resetAt: 4_102_452_000_000,
          status: "allowed",
          observedAt: 10,
          source: "usage",
        },
      ],
    });
    expect(
      quotas.get("11111111-1111-4111-8111-111111111111").limitWindows,
    ).toEqual([
      {
        slot: "primary",
        windowMinutes: 10_080,
        utilization: 0.48,
        resetAt: 4_102_452_000_000,
        status: "allowed",
        observedAt: 10,
        source: "usage",
      },
    ]);
    database.close();
  });
});


describe("session observations", () => {
  it("keeps confirmed routing after affinity expires and isolates hosts", () => {
    const db = new Database(":memory:");
    try {
      for (const migration of QUOTA_MIGRATIONS) db.exec(migration);
      const store = new PoolAffinityStore(db);
      const key = JSON.stringify(["codex", "host-1", "session:abc"]);
      const accountId = "11111111-1111-4111-8111-111111111111";
      store.recordObservation(key, accountId, 100);
      store.loadBindings(1000, 4096);
      expect(new PoolAffinityStore(db).observation(key)).toEqual({ accountId, lastUsedAt: 100 });
      expect(store.observation(JSON.stringify(["codex", "host-2", "session:abc"]))).toBeNull();
      store.recordObservation(key, "22222222-2222-4222-8222-222222222222", 200);
      expect(store.observation(key)?.accountId).toBe("22222222-2222-4222-8222-222222222222");
    } finally { db.close(); }
  });

  const first = "11111111-1111-4111-8111-111111111111", second = "22222222-2222-4222-8222-222222222222";
  const observed = () => {
    const db = new Database(":memory:");
    for (const migration of QUOTA_MIGRATIONS) db.exec(migration);
    return { db, store: new PoolAffinityStore(db) };
  };

  it("writes a change of the account at once and repeats an unchanged one once a minute", () => {
    const { db, store } = observed();
    try {
      store.recordObservation("one", first, 1_000);
      store.recordObservation("one", first, 60_999);
      expect(store.observation("one")).toEqual({ accountId: first, lastUsedAt: 1_000 });
      store.recordObservation("one", second, 60_999);
      expect(store.observation("one")).toEqual({ accountId: second, lastUsedAt: 60_999 });
      store.recordObservation("one", first, 61_000);
      expect(store.observation("one")).toEqual({ accountId: first, lastUsedAt: 61_000 });
      store.recordObservation("one", first, 121_000);
      expect(store.observation("one")).toEqual({ accountId: first, lastUsedAt: 121_000 });
      // The clock was moved back: the old date must not hold the record for hours.
      store.recordObservation("one", first, 5_000);
      expect(store.observation("one")).toEqual({ accountId: first, lastUsedAt: 5_000 });
    } finally { db.close(); }
  });

  it("records a conversation again right after other code removed it", () => {
    const { db, store } = observed();
    try {
      store.recordObservation("one", first, 1_000);
      db.prepare("DELETE FROM pool_observation WHERE affinity_key = 'one'").run();
      store.recordObservation("one", first, 1_001);
      expect(store.observation("one")).toEqual({ accountId: first, lastUsedAt: 1_001 });
    } finally { db.close(); }
  });

  it("never holds more than the latest 4096 conversations", () => {
    const { db, store } = observed(), count = () => (db.prepare("SELECT COUNT(*) AS n FROM pool_observation").get() as { n: number }).n;
    try {
      const add = db.prepare("INSERT INTO pool_observation VALUES (?, ?, ?)");
      db.transaction(() => { for (let i = 0; i < 4_096; i++) add.run(`old-${i}`, first, 1_000 + i); })();
      store.recordObservation("new-0", first, 100_000);
      store.recordObservation("new-1", first, 100_001);
      expect(count()).toBe(4_096);
      expect([store.observation("old-0"), store.observation("old-1")]).toEqual([null, null]);
      expect(store.observation("old-2")).not.toBeNull();
      expect(store.observation("new-0")).not.toBeNull();
    } finally { db.close(); }
  });
});
