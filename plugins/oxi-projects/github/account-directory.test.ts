import {mkdtemp, writeFile, rm, symlink, chmod, realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect, it, vi} from 'vitest';
import {accountDirectoryRunner} from './account-directory';
import {accountClient,type Runner} from './api';
import {GithubCliError} from './cli-failure';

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

it('after 401 reads the credential file again and repeats the read only with another token', async () => {
 const root = await mkdtemp(join(await realpath(tmpdir()),'example-accounts-'));
 const read = ['api','repos/example/project/issues'];
 const base = vi.fn<Runner>(async (args,env) => {
   if (env.GH_TOKEN==='sample-old' && args[1]!=='user') throw new GithubCliError('authentication',null);
   return args[1]==='user' ? 'first' : '[]';
 });
 try {
   await writeFile(join(root,'first'),'sample-old',{mode:0o600});
   const request = await accountClient('first',accountDirectoryRunner(base,async()=>root));
   await expect(request(read)).rejects.toMatchObject({kind:'authentication'});
   expect(base).toHaveBeenCalledTimes(2);
   await writeFile(join(root,'first'),'sample-new');
   expect(await request(read)).toBe('[]');
   expect(base.mock.calls.every(([args])=>args[0]==='api')).toBe(true);
 } finally {await rm(root,{recursive:true});}
});
