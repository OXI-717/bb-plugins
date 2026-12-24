import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Synthetic fixture for pool-update.test.ts, which still exercises the old
 * installer. Pooler entry points do not import this module.
 */
export class ManagementAccess {
  constructor(private readonly fixtureDirectory: string) {}

  async initialize(): Promise<void> {
    await mkdir(this.fixtureDirectory, { recursive: true, mode: 0o700 });
    const key = 'synthetic-updater-fixture'.padEnd(43, '0');
    await writeFile(path.join(this.fixtureDirectory, 'operator.env'),
      `POOL_MANAGEMENT_KEY=${key}\n`, { flag: 'wx', mode: 0o600 });
  }

  close(): void {
    // The test owns and cleans up the fixture directory.
  }
}
