import { definePluginApp } from '@get-bb/plugin-sdk/app';
import { mountFederation } from './lifecycle.mjs';
import {FederationCardRows,FederationInfoRows} from './attachment-card.mjs';
import {StopApprovalCard} from './approval-card.mjs';
import {STOP_APPROVAL_RENDERER} from './approval-contract.ts';
const PLUGIN_ID = typeof __BB_PLUGIN_ID__ === 'string' ? __BB_PLUGIN_ID__ : 'federation-pilot';
export default definePluginApp(app => {
  app.slots.pendingInteraction({id:STOP_APPROVAL_RENDERER,component:StopApprovalCard});
  app.contentScripts.register({id:'federation-transport',mount:context=>mountFederation(context,window,PLUGIN_ID)});
  app.slots.experimental_threadContextCardRow({id:'remote-bindings',group:'thread',component:FederationCardRows});
  app.slots.experimental_threadInfoRow({id:'remote-bindings',group:'thread',component:FederationInfoRows});
});
