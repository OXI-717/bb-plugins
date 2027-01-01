import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { agyMachinesFixture } from "../src/agy-machines-fixture.js";
import { ACCOUNT_POOL_ACCOUNTS_CHANGED } from "../src/realtime.js";
import type { ModelAccessView, ModelGrantInput, ModelPair } from "../src/model-access-wire.js";
import type { fixture } from "./fixtures.js";

declare const __PREVIEW_RESPONSES__: Record<string, ReturnType<typeof fixture>>;
const params = new URLSearchParams(location.search);
const scenario = params.get("scenario") ?? "fresh";
document.documentElement.classList.add(params.get("theme") === "dark" ? "dark" : "light");

function Canary() {
  if (scenario === "__canary_throw") throw new Error("UI smoke canary");
  return <main className="pool-overview-root" style={{width: 2000}}>Overflow</main>;
}

if (scenario.startsWith("__canary_")) {
  renderSlot({component: Canary}, {});
} else if (scenario.startsWith("thread-")) {
  const app = await loadPluginApp(() => import("../app"));
  const data = __PREVIEW_RESPONSES__[scenario];
  let choices: typeof data["thread.accountChoices"] = data["thread.accountChoices"];
  // The thread header has no settings page around it. The runner looks for this class.
  renderSlot(app.threadHeaderActions[0]!, {threadId: "thread", projectId: "project", isCompactViewport: innerWidth < 640}, {rpc: {
    "thread.account": () => {
      const {native, ...rest} = data["thread.account"];
      if (!native || choices.available !== false || choices.native?.currentAccountId !== "second") return data["thread.account"];
      const lost = {reason: "moved" as const, at: Date.now(), pending: true};
      const {closed, ...open} = native;
      if (closed) return {...rest, native: {...open, historyLost: lost, account: {...native.account!, label: "second@example.com"}}};
      return {...rest, native: {...native, pinned: false, historyLost: {...lost, to: "second@example.com"}}};
    },
    "thread.accountChoices": () => choices,
    "native.moveThread": () => {
      if (choices.available === false) choices = {...choices, native: data["native.moveThread"]};
      return data["native.moveThread"];
    },
    "config.get": () => data["config.get"],
  }}).container.classList.add("pool-overview-root");
} else {
  const app = await loadPluginApp(() => import("../app"));
  const data = __PREVIEW_RESPONSES__[scenario];
  let reads = 0, nativeReads = 0;
  // What the page gets when something between it and BB answers instead of BB.
  const gateway = (method: string) => Object.assign(new Error(`rpc "${method}" failed (HTTP 502)`), {code: "handler_error", status: 502});
  let subscription = data["status.get"].remoteSubscription;
  const movedChats = new Set<string>();
  let switchedOff = false;
  const ultra = data["googleUltra.status"];
  const ultraMachine = () => ultra.machines[0]!.info!;
  const machines = agyMachinesFixture({machines: {"host-one": {name: "example-laptop"}, "host-two": {name: `example-server-${"long-name-".repeat(5)}`}}});
  const connections = machines.create();
  await connections.initialize();
  /** The accounts that the page makes here, as the server lists them. */
  const connected = () => Object.entries(machines.pool).map(([accountId, {label, email, hostIds, enabled}]) => {
    const account = data["native.accounts"].accounts[0]!;
    return {...account, accountId, label, executors: hostIds.map(hostId => ({id: `${accountId}-${hostId}`, hostId, enabled: enabled.includes(hostId), autopilotAllowed: false})),
      summary: {...account.summary!, id: accountId, label, email, enabled: enabled.length > 0, status: enabled.length > 0 ? "ready" as const : "disabled" as const}};
  });
  let reservedSlots: number | undefined;
  let bound: {accountId: string; ref: {id: string; version: number} | null} | undefined;
  let models: ModelAccessView = data["models.access"];
  const slot = renderSlot(app.settingsSections[0]!, {}, {
    rpc: {
      "status.get": () => {
        if (++reads > 1 && scenario === "status-fail") throw gateway("status.get");
        return {...data["status.get"], ...(subscription ? {remoteSubscription: subscription} : {})};
      },
      "remoteSubscription.set": () => subscription = data["remoteSubscription.set"],
      "remoteSubscription.refresh": () => { throw new Error("Внешний пул не принял токен."); },
      "config.get": () => data["config.get"],
      "models.access": () => models,
      // As on the server: a refusal becomes a grant, and a closed grant is gone.
      "models.grant": input => {
        const {hours, ...pair} = input as ModelGrantInput;
        return models = {...models, refusals: models.refusals.filter(row => row.model !== pair.model),
          grants: [...models.grants, {...pair, grantedAt: Date.now(), expiresAt: Date.now() + hours * 3_600_000}]};
      },
      "models.revoke": input => models = {...models, grants: models.grants.filter(row => row.model !== (input as ModelPair).model)},
      "config.set": input => ({ ...data["config.get"],
        pinnedFailover: typeof input === "object" && input !== null && "pinnedFailover" in input && input.pinnedFailover === true }),
      // The server reports the reserve in force, so a saved one shows on the next read.
      "account.disable": () => { switchedOff = true; return data["native.accounts"].accounts[0]!.summary; },
      "native.accounts": () => {
        if (scenario === "first-fail" || ++nativeReads > 1 && scenario === "status-fail") throw gateway("native.accounts");
        if (switchedOff) return {...data["native.accounts"], accounts: data["native.accounts"].accounts.map(account => ({...account,
          executors: account.executors.map(executor => ({...executor, enabled: false})), summary: {...account.summary!, enabled: false, eligible: false, status: "disabled" as const,
            // One of them runs under a launcher that cannot stop on request.
            closedChats: {open: 3, lasting: 1}}}))};
        if (scenario === "google-connect") return {...data["native.accounts"], accounts: [...data["native.accounts"].accounts, ...connected()]};
        return reservedSlots === undefined ? data["native.accounts"] : {...data["native.accounts"],
          accounts: data["native.accounts"].accounts.map(account => ({...account, reservedSlots}))};
      },
      "journal.list": () => data["journal.list"],
      "projects.list": () => data["projects.list"],
      "googleUltra.status": () => structuredClone(ultra),
      "agyAccounts.status": () => scenario === "google-connect" ? connections.status() : data["agyAccounts.status"],
      ...Object.fromEntries((["connect", "check", "repair", "loginStart", "loginProgress", "loginSubmit", "loginCancel"] as const)
        .map(method => [`agyAccounts.${method}`, (input: unknown) => connections[method](input as never)])),
      "googleUltra.loginStart": () => data["googleUltra.loginStart"],
      "googleUltra.loginProgress": () => ({state: "waiting"}),
      "googleUltra.loginCancel": () => null,
      "googleUltra.loginSubmit": input => {
        if (!(input as {pasted: string}).pasted.includes("code=")) return {state: "refused", reason: "not-address"};
        ultraMachine().login = {email: "someone@gmail.com", at: Date.now()};
        return {state: "complete"};
      },
      "googleUltra.setProject": input => {
        const {projectId, enabled} = input as {projectId: string; enabled: boolean};
        ultraMachine().projects = [...ultraMachine().projects!.filter(id => id !== projectId), ...enabled ? [projectId] : []];
        return {state: "done"};
      },
      "account.refreshUsage": () => ({account: null}),
      "account.add": () => data["native.accounts"].accounts[0]!.summary,
      "egress.bind": input => { bound = input as typeof bound; return null; },
      // The exit in force comes with the next read, as from the server.
      "egress.status": () => bound?.ref ? {...data["egress.status"], bindings: {[bound.accountId]: bound.ref}} : data["egress.status"],
      "native.egress": () => bound?.ref ? {...data["native.egress"], ref: bound.ref, port: 18460, listening: true} : data["native.egress"],
      "native.priorityReserve": () => data["native.priorityReserve"],
      "native.priorityThreads": () => data["native.priorityThreads"],
      "native.waitingChats": () => {
        const left = data["native.accountChats"].chats.filter(chat => !movedChats.has(chat.id)).length;
        return {waiting: switchedOff && left > 0 ? {example: left} : {}};
      },
      "native.accountChats": () => ({chats: data["native.accountChats"].chats.filter(chat => !movedChats.has(chat.id))
        .map(chat => ({...chat, closed: chat.closed || switchedOff}))}),
      "native.moveThread": input => { movedChats.add((input as {threadId: string}).threadId); return data["native.moveThread"]; },
      "native.updatePriorityReserve": () => {
        const result = data["native.updatePriorityReserve"];
        if (result.state === "saved") reservedSlots = result.reserve.reservedSlots;
        return result;
      },
      "codexResets.status": () => data["codexResets.status"],
    },
  });
  if (scenario === "status-fail") {
    // Defer the real subscription callback until the first snapshot has rendered.
    Object.assign(window, {refreshStatus: () => slot.emitRealtime(ACCOUNT_POOL_ACCOUNTS_CHANGED, {})});
  }
}
