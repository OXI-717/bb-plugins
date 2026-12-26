import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { checkLiveWork } from "./live-work-host.js";
import { liveWorkContract } from "./live-work-contract.js";

export default experimental_defineHostEntry({
  contract: liveWorkContract,
  handlers: {
    check: (input, context) =>
      checkLiveWork(input, { signal: AbortSignal.any([context.signal, context.lifecycle.signal]) }),
  },
});
