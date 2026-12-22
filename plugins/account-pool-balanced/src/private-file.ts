import { randomUUID } from "node:crypto";
import { lstat, readFile, rename, unlink, writeFile } from "node:fs/promises";

/** JSON from a credential file that only the server user can read. A missing file rejects with ENOENT. */
export async function readPrivateJson(file: string, maxBytes: number): Promise<unknown> {
  const info = await lstat(file);
  if (!info.isFile() || info.size > maxBytes || info.nlink !== 1 ||
      (process.platform !== "win32" && (info.mode & 0o077))) throw Error("Unsafe credential file.");
  return JSON.parse(await readFile(file, "utf8"));
}

/** Replaces the file in one step, so a failure leaves the previous content in place. */
export async function writePrivateJson(file: string, value: unknown): Promise<void> {
  const temporary = file + "." + randomUUID();
  try {
    await writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: "wx" });
    await rename(temporary, file);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}
