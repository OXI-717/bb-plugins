import assert from 'node:assert/strict';
import {test} from 'node:test';
import {startServer} from './fake-bb.ts';

test('selects a single extension for CLI commands and scoped work preparation', async () => {
 const calls:string[] = [];
 const server = await startServer({
   catalog:[{id:'sample', bbProjectId:'proj_a', repos:[], autopilotProject:'example'}],
   settings:{projectExtensionPlugin:'sample-extension',enableAutopilot:true},
   extensionRpc: async ({pluginId,method,input}) => {
     assert.equal(pluginId,'sample-extension');
     calls.push(method);
     if (method === 'projectExtensionCommand') {
       assert.deepEqual(input,{command:'activity',argv:['list','--json']});
       return {exitCode:0,stdout:'[]'};
     }
     assert.equal(method,'projectExtensionDescribe');
     return {title:'Example',context:'Sample context'};
   }
 });
 try {
   assert.deepEqual(await server.rpc.projectExtensionSelection(null),{pluginId:'sample-extension'});
   assert.equal((await server.cli(['activity','list','--json'])).stdout,'[]');
   const reference = {projectId:'proj_a',source:'autopilot',kind:'issue',locator:'["sample","example","observation"]'};
   const draft = await server.rpc.prepareWork({reference}) as {prompt:string;id:string};
   assert.match(draft.prompt,/Sample context/);
   await assert.rejects(server.rpc.prepareWork({reference:{...reference,projectId:'proj_b'}}));
   await assert.rejects(server.rpc.prepareWork({reference:{...reference,source:'autopilot-acceptance',locator:'["sample","example"]'}}),/fingerprint/);
   await server.rpc.github_saveProject({id:'sample',name:'Sample',bbProjectId:'proj_b',repositories:[],autopilotProject:'example'});
   await assert.rejects(server.rpc.prepareWork({reference}),/не связан/);
   await assert.rejects(server.rpc.launchWork({reference,draftId:draft.id,request:{
     projectId:'proj_a',providerId:'sample',model:'test',permissionMode:'auto',reasoningLevel:'low',executionInputSources:{},environment:{type:'reuse',environmentId:'env'},
     input:[{type:'text',text:'Task',mentions:[]}]
   }}),/не связан/);
   assert.deepEqual(calls,['projectExtensionCommand','projectExtensionDescribe','projectExtensionDescribe']);
 } finally {await server.dispose();}
});
