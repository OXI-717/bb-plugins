// The real sessions and quota classes of the server on synthetic accounts, in memory.
// What the page shows here is what the server decides, not a hand-written reply.
import { randomUUID } from "node:crypto";
import type { NativeAccounts, NativeAccountUpdate } from "../src/native-accounts.js";
import { NativeQuota } from "../src/native-quota.js";
import { nativeHttp, NativeSessions } from "../src/native-sessions.js";

const HOUR = 3_600_000, HOST = "host_example1", PROJECT = "project-one";
type Used = { fiveHour: number; weekly: number };
/** Each account ends in the state it is named after. */
const ACCOUNTS: Array<{ name: string; used: Used | null; change?: Omit<NativeAccountUpdate, "accountId" | "expectedRevision">; sessions?: number }> = [
  { name: "main", used: { fiveHour: 21, weekly: 63 }, change: { cap: { early: 0.9, late: 1 }, maxConcurrentSessions: 8 }, sessions: 2 },
  { name: "limited", used: { fiveHour: 40, weekly: 97 }, change: { cap: { early: 0.8, late: 0.98 } } },
  { name: "used-up", used: { fiveHour: 100, weekly: 70 } },
  { name: "unmeasured", used: null },
  { name: "busy", used: { fiveHour: 35, weekly: 48 }, change: { maxConcurrentSessions: 1 }, sessions: 1 },
  { name: "personal", used: { fiveHour: 5, weekly: 12 }, change: { role: "reserve", cap: { early: 0, late: 0 } } },
];

export async function googleServer(clock: () => number, names = ACCOUNTS.map(({ name }) => name)) {
  const began = clock();
  const records = new Map<string, unknown>();
  const sessions = new NativeSessions({
    get: async <T>(key: string) => structuredClone(records.get(key)) as T,
    set: async (key: string, value: unknown) => { records.set(key, structuredClone(value)); },
  }, clock);
  await sessions.initialize();
  const chosen = ACCOUNTS.filter(({ name }) => names.includes(name));
  const used = new Map(chosen.map(({ name, used }) => [`account-${name}`, used]));
  const targets = chosen.map(({ name }) => ({ accountId: `account-${name}`, executorId: `launch-${name}`, hostId: HOST }));
  const quota = new NativeQuota(async () => targets, async target => {
    const share = used.get(target.accountId);
    if (!share) throw new Error("the machine did not answer");
    return { ...target, schema: "oxi/native-account-quota/1", observedAt: clock() - 60_000, rows: [
      { group: "Example models", window: "fiveHour", remainingPercent: 100 - share.fiveHour, resetAt: began + HOUR },
      { group: "Example models", window: "weekly", remainingPercent: 100 - share.weekly, resetAt: began + 24 * HOUR },
    ] };
  }, clock);
  sessions.setQuotaSource(accountId => quota.latest(accountId));

  const update = async (change: Omit<NativeAccountUpdate, "expectedRevision">) =>
    sessions.updateAccount({ ...change, expectedRevision: (await sessions.accounts()).selectionRevision! });
  for (const [priority, { name, change }] of chosen.entries()) {
    await sessions.configure({ id: `launch-${name}`, accountId: `account-${name}`, hostId: HOST, callerIds: [HOST],
      projectIds: [PROJECT], enabled: true, autopilotAllowed: false });
    await update({ accountId: `account-${name}`, label: `${name}@example.com`, priority, ...change });
  }
  await sessions.setManaged(true);
  await quota.refreshAll();
  const start = async (name: string, threadId: string) => (await nativeHttp(new Request("https://pool.example/native/agy", {
    method: "POST", headers: { authorization: "Bearer synthetic" },
    body: JSON.stringify({ action: "acquire", executorId: `launch-${name}`, sessionId: randomUUID() }),
  }), sessions, async () => ({ hostId: HOST, projectId: PROJECT, threadId }), () => {})).status;
  for (const { name, sessions: count = 0 } of chosen)
    for (let index = 0; index < count; index++) {
      const status = await start(name, `thread-${name}-${index}`);
      if (status !== 200) throw new Error(`The synthetic session on ${name} was refused: ${status}`);
    }

  return {
    sessions, start,
    setUsed: async (name: string, share: Used | null) => { used.set(`account-${name}`, share); await quota.refreshAll(); },
    /** The same join as in server.ts. */
    accounts: async (): Promise<NativeAccounts> => {
      const reply = await sessions.accounts(true);
      return { ...reply, accounts: reply.accounts.map(account => {
        const { quota: view, status } = quota.statusAccount(targets.filter(target => target.accountId === account.accountId));
        return { ...account, ...(view ? { quota: view } : {}), quotaStatus: status };
      }) };
    },
  };
}
