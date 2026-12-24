/** The slowest files. CI divides them by test, all other files by file. */
export const SPLIT_FILES = ["src/server.test.ts", "app.test.tsx", "src/client-scope.test.ts",
  "src/browser-native-transport.test.ts", "src/egress-decisions.test.ts"];

export type Shard = { index: number; count: number };

export function parseShard(value: string | undefined): Shard | undefined {
  if (!value) return undefined;
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(value);
  const shard = match && { index: Number(match[1]), count: Number(match[2]) };
  if (!shard || shard.index > shard.count) throw new Error(`Invalid test shard: ${value}`);
  return shard;
}

/** Vitest numbers a test by its place in the file: `<file>_<suite>_<test>`.
 *  The place alone decides, so every shard agrees without sharing state. */
export function ownsTest(id: string, shard: Shard): boolean {
  const place = id.split("_").slice(1).map(Number);
  if (!place.length || !place.every(Number.isInteger)) throw new Error(`Unknown test id: ${id}`);
  return place.reduce((sum, part) => sum + part, 0) % shard.count === shard.index - 1;
}
