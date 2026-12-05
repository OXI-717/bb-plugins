import {mkdtemp, writeFile, rm, symlink, chmod, realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect, it, vi} from 'vitest';
import {accountDirectoryRunner} from './account-directory';
import {accountClient,type Runner} from './api';

it('verifies each selected account and rejects substitutions or unsafe files', async () => {
 const root = await mkdtemp(join(await realpath(tmpdir()),'example-accounts-'));
 const base = vi.fn<Runner>(async (args,env) => args[1]==='user' ? String(env.GH_TOKEN).split('-')[1] : '[]');
 const runner = accountDirectoryRunner(base,async()=>root);
 try {
   for (const name of ['first','second']) {
     await writeFile(join(root,name),'sample-'+name,{mode:0o600});
     const request = await accountClient(name,runner);
     await request(['api','repos/example/project/issues']);
     expect(base.mock.lastCall?.[1].GH_TOKEN).toBe('sample-'+name);
   }
   await writeFile(join(root,'first'),'sample-second');
   await expect(accountClient('first',runner)).rejects.toThrow('identity');
   await chmod(join(root,'second'),0o644);
   await expect(accountClient('second',runner)).rejects.toThrow('unavailable');
   await symlink(join(root,'second'),join(root,'third'));
   await expect(accountClient('third',runner)).rejects.toThrow('unavailable');
 } finally {await rm(root,{recursive:true});}
});
