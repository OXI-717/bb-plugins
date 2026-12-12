import type { SidebarThread } from "../model/sidebar-thread.js";

// BB 0.52 resolves environment status and host lifecycle from the ID itself.
// Preserve the menu fields consumed directly by BB 0.49 without guessing either.
export function toThreadActionTarget(
  thread: SidebarThread,
) {
  return {
    id: thread.id,
    projectId: thread.projectId,
    parentThreadId: thread.parentThreadId,
    parentNotifications: thread.parentNotifications,
    archivedAt: thread.archivedAt,
    pinnedAt: thread.pinnedAt,
    sectionId: thread.sectionId,
    isUnread: thread.isUnread,
    isHidden: thread.isHidden,
    status: thread.status,
    environment:
      thread.environment?.id == null
        ? null
        : { id: thread.environment.id, path: thread.environment.path },
  };
}
