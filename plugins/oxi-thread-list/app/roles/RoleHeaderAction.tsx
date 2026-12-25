import "./roles.css";
import { useState } from "react";
import { useAtomValue } from "jotai";
import { useRpc, useSdk } from "@get-bb/plugin-sdk/app";
import { CompactViewportOverrideProvider } from "@/components/ui/hooks/use-compact-viewport";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { threadListRpcContract } from "../../server.js";
import {
  THREAD_ROLES,
  type AssignedThreadRole,
  type ThreadRole,
} from "../../shared/thread-roles.js";
import { useCopy } from "../copy.js";
import {
  CONDUCTOR_GLYPH_PATH,
  NO_ROLE_GLYPH_PATH,
  ORCHESTRATOR_GLYPH_PATH,
} from "./glyphs.js";
import { useRolesSync, useThreadRole } from "./RolesSync.js";
import {
  roleSavePendingAtom,
  rolesReadyAtom,
  rolesStore,
  setThreadRole,
} from "./roles-sync.js";
import {
  isRolePromptPending,
  reportRolePromptOutcome,
  rolePromptPendingAtom,
  rolePromptStore,
  sendRolePrompt,
} from "./rolePrompt.js";

const glyphPaths: Record<ThreadRole, string> = {
  none: NO_ROLE_GLYPH_PATH,
  orchestrator: ORCHESTRATOR_GLYPH_PATH,
  conductor: CONDUCTOR_GLYPH_PATH,
};

export function RoleGlyph({ role }: { role: ThreadRole }) {
  return (
    <svg
      aria-hidden="true"
      data-role-glyph={role}
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={glyphPaths[role]} />
    </svg>
  );
}

function Chevron() {
  return (
    <svg
      aria-hidden="true"
      className="session-tree-role-chevron"
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M6 9l6 6 6-6" />
    </svg>
  );
}

/**
 * The open thread's role, in the header. Choosing a role only saves the mark;
 * a role's starting prompt goes into the thread only from its own menu item.
 * While that prompt is being sent the roles are locked.
 */
export function RoleHeaderMenu({
  threadId,
  isCompactViewport,
}: {
  threadId: string;
  isCompactViewport: boolean;
}) {
  useRolesSync();
  const t = useCopy().roles;
  const rpc = useRpc<typeof threadListRpcContract>();
  const sdk = useSdk();
  const role = useThreadRole(threadId);
  const ready = useAtomValue(rolesReadyAtom(), { store: rolesStore });
  const sending = useAtomValue(rolePromptPendingAtom, {
    store: rolePromptStore,
  }).has(threadId);
  // Any unconfirmed role write for this thread, from this menu or elsewhere.
  const saving = useAtomValue(roleSavePendingAtom(threadId), { store: rolesStore });
  const [error, setError] = useState(false);
  const label = t.names[role];
  const title = error
    ? t.saveFailed
    : !ready
      ? t.loading
      : role === "none"
        ? t.chooseHint
        : t.changeHint(label);

  const choose = async (next: ThreadRole) => {
    // A role prompt in flight may still assign or prompt the current role;
    // changing it in parallel would race that send.
    if (next === role || isRolePromptPending(threadId)) return;
    setError(false);
    try {
      await setThreadRole(rpc, threadId, next);
    } catch {
      setError(true);
    }
  };

  const sendPrompt = async (target: AssignedThreadRole) => {
    if (isRolePromptPending(threadId)) return;
    setError(false);
    const outcome = await sendRolePrompt(sdk, rpc, threadId, target, {
      assign: target !== role,
    });
    if (!outcome.ok && outcome.reason === "assign-failed") setError(true);
    reportRolePromptOutcome(outcome);
  };

  return (
    <CompactViewportOverrideProvider isCompactViewport={isCompactViewport}>
      <DropdownMenu>
        <DropdownMenuTrigger
          className="session-tree-role-toggle"
          aria-label={`${t.title}: ${label}`}
          aria-busy={saving || sending || undefined}
          data-thread-role={role}
          data-conductor={role === "conductor" ? "true" : "false"}
          data-compact={isCompactViewport ? "true" : undefined}
          data-error={error ? "" : undefined}
          title={title}
          disabled={!ready}
        >
          <RoleGlyph role={role} />
          {isCompactViewport ? null : <span>{role === "none" ? t.button : label}</span>}
          {error ? <span aria-hidden="true">⚠</span> : null}
          {isCompactViewport ? null : <Chevron />}
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          mobileTitle={t.title}
          className="session-tree-role-menu"
        >
          <DropdownMenuLabel>{t.title}</DropdownMenuLabel>
          {THREAD_ROLES.map((option) => (
            <DropdownMenuItem
              key={option}
              role="menuitemradio"
              aria-checked={option === role}
              data-thread-role={option}
              className="session-tree-role-option"
              disabled={sending}
              onSelect={() => void choose(option)}
            >
              <RoleGlyph role={option} />
              <span>{t.names[option]}</span>
              <span aria-hidden="true" className="session-tree-role-check">
                {option === role ? "✓" : ""}
              </span>
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
          {role === "none" ? (
            (["orchestrator", "conductor"] as const).map((target) => (
              <DropdownMenuItem
                key={target}
                data-role-prompt={target}
                disabled={sending || saving}
                onSelect={() => void sendPrompt(target)}
              >
                <span>{t.assignAndSend[target]}</span>
              </DropdownMenuItem>
            ))
          ) : (
            <DropdownMenuItem
              data-role-prompt={role}
              disabled={sending || saving}
              onSelect={() => void sendPrompt(role)}
            >
              <span className="flex flex-col">
                <span>
                  {sending
                    ? t.sending
                    : saving
                      ? t.saving
                      : t.send}
                </span>
                <span className="session-tree-role-detail">
                  {t.sendDetail(label)}
                </span>
              </span>
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </CompactViewportOverrideProvider>
  );
}

// The id stays "conductor" so hosts that remember header actions keep it.
export const roleHeaderAction = {
  id: "conductor",
  // BB prints the title on the plugin page. The button has its own name in both languages.
  title: "Thread role",
  component: ({
    threadId,
    isCompactViewport,
  }: {
    threadId: string;
    isCompactViewport?: boolean;
  }) => (
    <RoleHeaderMenu
      key={threadId}
      threadId={threadId}
      isCompactViewport={isCompactViewport ?? false}
    />
  ),
};
