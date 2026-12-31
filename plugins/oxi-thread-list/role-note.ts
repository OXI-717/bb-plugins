import type { AssignedThreadRole } from "./shared/thread-roles.js";

/**
 * A short reminder of a thread's role for agents that run inside the BB server.
 *
 * Such an agent summarizes its own chat. The summary keeps the task but drops
 * the text of a role skill read earlier, so the agent goes on without the rules
 * of its role. BB sends plugin instructions again after a summary, so the
 * reminder survives. It carries only pointers, never the content of a track.
 */
export const ROLE_NOTE_PROVIDER_ID = "bb-harness";
export const ROLE_NOTE_MAX_CHARS = 600;
/** Leaves room for the plugin's own sentences with the longest possible address. */
export const ROLE_NOTE_SETTING_MAX_CHARS = 320;

const ROLE_LABELS: Record<AssignedThreadRole, string> = {
  conductor: "Conductor",
  orchestrator: "Orchestrator",
};

/**
 * The same thread always gets the same text: a changed instruction is sent to
 * the model again with every change.
 */
export function roleNote(
  role: AssignedThreadRole,
  address: string | undefined,
  recovery: string,
): string {
  const owner = `${ROLE_LABELS[role]}${address === undefined ? "" : ` (${address})`}`;
  const base = `Your role in this thread: ${owner}. A summary of this chat drops the role's rules. After one, reread the rules and your track before you act.`;
  const extra = recovery.trim();
  return extra === "" ? base : `${base}\n${extra}`;
}
