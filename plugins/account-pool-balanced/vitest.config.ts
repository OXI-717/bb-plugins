import { relative } from "node:path";
import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import { parseShard, SPLIT_FILES } from "./test-shards.js";

const shard = parseShard(process.env.POOL_TEST_SHARD);

/** Every shard opens the slowest files; test-shard-setup.ts divides their tests. */
class ShardSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]) {
    const { index, count } = this.ctx.config.shard ?? {};
    if (!shard || index !== shard.index || count !== shard.count) throw new Error("--shard and POOL_TEST_SHARD must be equal");
    const split = (file: TestSpecification) => SPLIT_FILES.includes(relative(this.ctx.config.root, file.moduleId));
    return [...files.filter(split), ...await super.shard(files.filter((file) => !split(file)))];
  }
}

// Every discovered test is required; new root/UI tests need no manual registration.
export default defineConfig({ test: {
  include: ["src/**/*.test.ts", "src/**/*.test.tsx", "*.test.ts", "*.test.tsx"],
  maxWorkers: 2,
  setupFiles: ["./test-shard-setup.ts", "./russian-browser.ts"],
  sequence: { sequencer: ShardSequencer },
} });
