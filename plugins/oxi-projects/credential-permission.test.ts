import {expect, it, vi} from 'vitest';
import {createFakePluginHost, makeHostResponse} from '@get-bb/plugin-sdk/testing';
import {setupMachineMarks} from './machine-marks-server';
import {setupWorkspace} from './workspace-server';

const connection = {id: 'example', name: 'Example', bbProjectId: 'p', autopilotProject: null, repositories: [{repo: 'org/a', account: 'second'}]};
const integrations = {memory: true, autopilot: true, tasknotes: true};
const extra = {githubAccountCliFallback: true, githubAccountTokenDirectory: '', settings: {githubAccountCliFallback: true}};

it('is off by default and no editor inside Projects can turn it on or change the directory', async () => {
  const {bb, harness} = createFakePluginHost({pluginId: 'oxi-projects', settings: {githubAccountTokenDirectory: '/sample'},
    sdk: {hosts: {list: async () => [makeHostResponse({id: 'host_a', name: 'Example'})]}}});
  harness.sdk.stub('plugins.getSettings', async () => {throw Error('offline');});
  const written: string[] = [];
  let read: undefined | (() => Promise<Record<string, unknown>>);
  const define = bb.settings.define.bind(bb.settings);
  vi.spyOn(bb.settings, 'define').mockImplementation(((descriptors: Parameters<typeof define>[0]) => {
    const handle = define(descriptors);
    if ('githubAccountCliFallback' in descriptors) read = () => handle.get() as Promise<Record<string, unknown>>;
    const save = handle.experimental_set.bind(handle);
    return {...handle, experimental_set: async (values: Parameters<typeof save>[0]) => {written.push(...Object.keys(values)); return save(values);}};
  }) as typeof bb.settings.define);
  try {
    await setupWorkspace(bb);
    setupMachineMarks(bb);
    const permission = async () => {
      const {githubAccountCliFallback, githubAccountTokenDirectory} = await read!();
      return {githubAccountCliFallback, githubAccountTokenDirectory};
    };
    const marks = async () => ({config: {enabled: true, hosts: {}}, revision: (await harness.callRpc('machineMarksRead', {}) as {revision: string}).revision});
    const before = {githubAccountCliFallback: false, githubAccountTokenDirectory: '/sample'};
    expect(await permission()).toEqual(before);
    // A strict contract may refuse the extra keys. Either answer is fine, a changed permission is not.
    for (const added of [extra, {}]) {
      const save = async (method: string, value: object) => {
        const answer = harness.callRpc(method, {...value, ...added});
        await (added === extra ? answer.catch(() => undefined) : answer);
        expect(await permission()).toEqual(before);
      };
      await save('github_saveProject', connection);
      await save('saveIntegrations', integrations);
      await save('machineMarksSave', await marks());
    }
    expect([...new Set(written)].sort()).toEqual(['enableAutopilot', 'enableMemory', 'enableTasknotes', 'projects', 'threadMachineMarks']);
  } finally {await harness.dispose();}
});
