import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { ACCOUNT_POOL_ACCOUNTS_CHANGED } from "../src/realtime.js";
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
} else {
  const app = await loadPluginApp(() => import("../app"));
  const data = __PREVIEW_RESPONSES__[scenario];
  let reads = 0;
  let subscription = data["status.get"].remoteSubscription;
  let reservedSlots: number | undefined;
  const slot = renderSlot(app.settingsSections[0]!, {}, {
    rpc: {
      "status.get": () => {
        if (++reads > 1 && scenario === "status-fail") throw new Error("Ошибка обновления статуса");
        return {...data["status.get"], ...(subscription ? {remoteSubscription: subscription} : {})};
      },
      "remoteSubscription.set": () => subscription = data["remoteSubscription.set"],
      "remoteSubscription.refresh": () => { throw new Error("Внешний пул не принял токен."); },
      "config.get": () => data["config.get"],
      "config.set": input => ({ ...data["config.get"],
        pinnedFailover: typeof input === "object" && input !== null && "pinnedFailover" in input && input.pinnedFailover === true }),
      // The server reports the reserve in force, so a saved one shows on the next read.
      "native.accounts": () => reservedSlots === undefined ? data["native.accounts"] : {...data["native.accounts"],
        accounts: data["native.accounts"].accounts.map(account => ({...account, reservedSlots}))},
      "projects.list": () => data["projects.list"],
      "native.addAccount": () => data["native.addAccount"],
      "native.egress": () => data["native.egress"],
      "native.setEgress": () => data["native.setEgress"],
      "egress.status": () => data["egress.status"],
      "native.priorityReserve": () => data["native.priorityReserve"],
      "native.priorityThreads": () => data["native.priorityThreads"],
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
