import { beforeEach } from "vitest";
import { ownsTest, parseShard, SPLIT_FILES } from "./test-shards.js";

const shard = parseShard(process.env.POOL_TEST_SHARD);
if (shard) beforeEach(({ task, skip }) => {
  if (SPLIT_FILES.includes(task.file.name) && !ownsTest(task.id, shard)) skip();
});
