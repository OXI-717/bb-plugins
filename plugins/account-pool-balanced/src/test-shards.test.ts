import { existsSync } from "node:fs";
import { expect, it } from "vitest";
import { ownsTest, parseShard, SPLIT_FILES } from "../test-shards.js";

it("gives every test to exactly one CI shard", () => {
  const shards = [1, 2, 3, 4].map((index) => ({ index, count: 4 }));
  for (const id of ["-12_0", "77_3", "77_2_0", "77_2_1", "77_2_1_9"])
    expect(shards.filter((shard) => ownsTest(id, shard)), id).toHaveLength(1);
  expect(() => ownsTest("77", shards[0]!)).toThrow("Unknown test id");
});

it("rejects a shard that would leave tests out", () => {
  expect(parseShard(undefined)).toBeUndefined();
  expect(parseShard("2/4")).toEqual({ index: 2, count: 4 });
  for (const value of ["0/4", "5/4", "4", "a/b"]) expect(() => parseShard(value), value).toThrow("Invalid test shard");
});

it("divides files that exist", () => {
  for (const file of SPLIT_FILES) expect(existsSync(new URL(`../${file}`, import.meta.url)), file).toBe(true);
});
