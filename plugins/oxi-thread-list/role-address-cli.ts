import { cliCommand, PluginCliError, type BbPluginApi } from "@get-bb/plugin-sdk";
import {
  ROLE_ADDRESS_EXIT_CODES,
  roleAddressSchema,
  RoleAddressError,
  type RoleAddressStore,
} from "./role-addresses.js";
import { planRebindCopies } from "./role-rebind-plan.js";

const JSON_OPTION = { type: "boolean", description: "Emit machine-readable JSON" } as const;
const ADDRESS = {
  name: "address",
  description: "<project>:<domain>, e.g. demo:memory",
  required: true,
} as const;

function requireAddress(raw: string): string {
  if (roleAddressSchema.safeParse(raw).success) return raw;
  throw new RoleAddressError(
    "invalid_address",
    `Invalid role address: ${JSON.stringify(raw)}`,
    "Use <project>:<domain> in lowercase letters, digits, dots, dashes and underscores.",
  );
}

/** Turn a registry refusal into the documented exit code and JSON error. */
async function refusing<T>(task: () => Promise<T>): Promise<T> {
  try {
    return await task();
  } catch (error) {
    if (!(error instanceof RoleAddressError)) throw error;
    throw new PluginCliError(error.message, {
      code: error.code,
      exitCode: ROLE_ADDRESS_EXIT_CODES[error.code],
      ...(error.hint === undefined ? {} : { hint: error.hint }),
    });
  }
}

export function roleAddressCommands(
  bb: BbPluginApi,
  store: RoleAddressStore,
  requireThreadId: (raw: string) => string,
) {
  return {
    "role address set": cliCommand({
      summary: "Give a role thread its logical address",
      description:
        "Only a live thread with a role, one address per thread. Repeating the same assignment succeeds without a change. Replacing another thread needs --expected-revision with the current revision.",
      positionals: [ADDRESS, { name: "threadId", description: "Thread id", required: true }],
      options: {
        json: JSON_OPTION,
        "expected-revision": {
          type: "integer",
          min: 0,
          max: Number.MAX_SAFE_INTEGER,
          description: "Change only if the address is at this revision; 0 means never assigned",
        },
      },
      run: (input, ctx) => refusing(async () => {
        const address = requireAddress(input.positionals.address);
        const threadId = requireThreadId(input.positionals.threadId);
        const saved = await store.set(address, threadId, input.options["expected-revision"], ctx?.signal);
        return {
          exitCode: 0,
          stdout: input.options.json
            ? JSON.stringify(saved)
            : `${address} is ${threadId} (revision ${saved.revision}).`,
        };
      }),
    }),
    "role address unset": cliCommand({
      summary: "Free a role address",
      description: "Idempotent. The thread keeps its role; the address keeps its history and revision.",
      positionals: [ADDRESS],
      options: { json: JSON_OPTION },
      run: (input) => refusing(async () => {
        const freed = await store.unset(requireAddress(input.positionals.address));
        return {
          exitCode: 0,
          stdout: input.options.json
            ? JSON.stringify(freed)
            : `${freed.address} ${freed.changed ? "is free now" : "was not assigned"}.`,
        };
      }),
    }),
    "role address list": cliCommand({
      summary: "List role addresses",
      description:
        'Read-only and from storage: it does not check the threads. --json prints {"addresses": [...], "invalid": [...]}; role is null when the thread has lost it.',
      options: {
        json: JSON_OPTION,
        project: { type: "string", description: "Only addresses of this project, the part before the colon" },
      },
      run: (input) => refusing(async () => {
        const result = await store.list(input.options.project);
        const lines = result.addresses.map(
          ({ address, threadId, role, revision }) => `${address}\t${threadId}\t${role ?? "no role"}\t${revision}`,
        );
        return {
          exitCode: 0,
          stdout: input.options.json
            ? JSON.stringify(result)
            : lines.length === 0 ? "No role addresses are assigned." : lines.join("\n"),
          ...(result.invalid.length === 0
            ? {}
            : { stderr: `${result.invalid.length} stored record(s) are damaged and were left as they are.` }),
        };
      }),
    }),
    "role resolve": cliCommand({
      summary: "Find the live thread behind a role address",
      description:
        'Read-only. --json prints {"address", "threadId", "role", "revision", "status"}. Exit codes: 10 unknown address, 11 archived, 12 deleted, 13 no role, 14 BB unavailable, 15-16 damaged storage. A failed thread is returned with status "error".',
      positionals: [ADDRESS],
      options: { json: JSON_OPTION },
      run: (input, ctx) => refusing(async () => {
        const resolved = await store.resolve(requireAddress(input.positionals.address), ctx?.signal);
        return {
          exitCode: 0,
          stdout: input.options.json
            ? JSON.stringify(resolved)
            : `${resolved.threadId}\t${resolved.role}\t${resolved.status}`,
        };
      }),
    }),
    "role rebind": cliCommand({
      summary: "Show what moving an address to another thread would change",
      description:
        "Requires --dry-run and changes nothing: applying a rebind is not available yet. Lists the copies of the old thread id in BB automations and Auto Archive, and names what could not be checked.",
      positionals: [ADDRESS, { name: "newThreadId", description: "Thread that would take over", required: true }],
      options: { json: JSON_OPTION, "dry-run": { type: "boolean", description: "Print the plan only" } },
      run: (input, ctx) => refusing(async () => {
        if (!input.options["dry-run"]) {
          throw new RoleAddressError(
            "dry_run_required",
            "role rebind only prints a plan for now.",
            "Add --dry-run. Nothing was changed.",
          );
        }
        const address = requireAddress(input.positionals.address);
        const newThreadId = requireThreadId(input.positionals.newThreadId);
        const ends = await store.rebindEnds(address, newThreadId, ctx?.signal);
        const changed = ends.from.threadId !== newThreadId;
        const plan = changed
          ? await planRebindCopies(bb, ends, ctx?.signal)
          : { copies: [], warnings: [], notChecked: [] };
        const result = {
          address,
          dryRun: true,
          changed,
          from: ends.from,
          to: ends.to,
          revision: ends.revision,
          nextRevision: changed ? ends.revision + 1 : ends.revision,
          ...plan,
        };
        if (input.options.json) return { exitCode: 0, stdout: JSON.stringify(result) };
        const lines = [
          `${address}: ${ends.from.threadId} (${ends.from.status}) -> ${newThreadId} (${ends.to.status}), revision ${ends.revision} -> ${result.nextRevision}`,
          ...plan.copies.map((copy) =>
            [
              copy.kind,
              copy.automation ? `${copy.automation.id}${copy.automation.enabled ? "" : " (disabled)"}` : "-",
              copy.field,
              `${copy.current} -> ${copy.next}`,
              copy.stateCheck,
            ].join("\t")),
          ...plan.warnings.map((warning) => `Warning, ${warning.automationId}: ${warning.message}`),
          ...plan.notChecked.map((item) =>
            `Not checked, ${item.what}: ${item.reason}${item.automationIds ? ` (${item.automationIds.join(", ")})` : ""}`),
          "Nothing was changed.",
        ];
        return { exitCode: 0, stdout: lines.join("\n") };
      }),
    }),
  };
}
