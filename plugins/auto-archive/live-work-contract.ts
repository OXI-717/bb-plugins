// What the server asks the machine of a quiet thread. The answer holds numbers
// only: no command, path, environment variable or git output leaves the machine.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const id = z.string().min(1).max(160);
const count = z.number().int().nonnegative();

export const liveWorkContract = defineRpcContract({
  check: {
    input: z.object({
      threads: z.array(id).max(20_000),
      /** Checkouts that BB removes after the archive. */
      worktrees: z.array(z.object({ id, paths: z.array(z.string().min(1).max(4096)).min(1).max(50) })).max(20_000),
      budgetMs: z.number().int().min(100).max(120_000),
    }),
    output: z.object({
      /** Detached processes by thread, or null when processes could not be listed. */
      threads: z.record(id, count).nullable(),
      worktrees: z.record(id, z.object({
        /** Detached processes working inside, or null when they could not be listed. */
        processes: count.nullable(),
        /** Commits that no remote has, or null when that is unknown. */
        commits: count.nullable(),
        reason: z.enum(["git", "remote", "timeout"]).optional(),
      })),
    }),
  },
});
export type LiveWorkInput = z.infer<typeof liveWorkContract.check.input>;
export type LiveWorkOutput = z.infer<typeof liveWorkContract.check.output>;
export type WorktreeState = LiveWorkOutput["worktrees"][string];
