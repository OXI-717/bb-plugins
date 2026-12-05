import {defineRpcContract, type BbPluginApi} from '@get-bb/plugin-sdk';
import {z} from 'zod';
import type {WorkReference} from './work-bindings.js';

const selection = defineRpcContract({
  projectExtensionSelection: {input: z.null(), output: z.object({pluginId: z.string()})},
});
const description = z.object({
  title: z.string().min(1).max(2000),
  context: z.string().max(500000),
  fingerprint: z.string().max(500000).optional(),
});
const commandResult = z.object({
  exitCode: z.number().int(), stdout: z.string().optional(), stderr: z.string().optional(),
});

export function setupProjectExtension(bb: BbPluginApi) {
  const settings = bb.settings.define({
    projectExtensionPlugin: {type: 'string', label: 'Project extension plugin ID', default: ''},
  });
  async function selected() {
    return (await settings.get()).projectExtensionPlugin.trim();
  }
  bb.rpc.register(selection, {projectExtensionSelection: async () => ({pluginId: await selected()})});
  return {
    selected,
    async describe(pluginId: string, reference: WorkReference) {
      const result = await bb.sdk.plugins.callRpc({pluginId, method: 'projectExtensionDescribe', input: reference, outputSchema: description});
      if (reference.source === 'autopilot-acceptance' && !result.fingerprint?.trim())
        throw Error('Project extension must supply a fingerprint for acceptance work.');
      return result;
    },
    command(pluginId: string, command: string, argv: string[]) {
      return bb.sdk.plugins.callRpc({pluginId, method: 'projectExtensionCommand', input: {command, argv}, outputSchema: commandResult});
    },
  };
}
