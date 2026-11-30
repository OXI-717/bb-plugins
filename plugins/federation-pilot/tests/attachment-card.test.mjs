import test from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {createElement as h,act} from 'react';
import {createRoot} from 'react-dom/client';
import {FederationInfoRows,previewHref} from '../attachment-card.mjs';
import {installTestPluginRuntime} from '@get-bb/plugin-sdk/testing/app';
const flush=()=>new Promise(resolve=>setTimeout(resolve,0));
test('thread switch clears previous rows before a new response; unsupported and errors are explicit',async()=>{
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost/'});
 globalThis.window=dom.window;globalThis.document=dom.window.document;globalThis.IS_REACT_ACT_ENVIRONMENT=true;
 installTestPluginRuntime();
 const pending=[];globalThis.fetch=async url=>new Promise(resolve=>pending.push({url,resolve}));
 const root=createRoot(document.getElementById('root'));
 try{
  await act(async()=>{root.render(h(FederationInfoRows,{threadId:'thr_first'}));});
  assert.match(pending[0].url,/thr_first/);
  await act(async()=>{pending.shift().resolve({ok:true,json:async()=>({bindings:[{serverId:'demo',projectId:'proj_demo',threadId:'thr_remote',title:'First thread',status:'idle',capability:'unsupported'}]})});await flush();});
  assert.match(document.body.textContent,/watch unsupported/);
  await act(async()=>{root.render(h(FederationInfoRows,{threadId:'thr_second'}));});
  assert.doesNotMatch(document.body.textContent,/First thread/);
  await act(async()=>{pending.shift().resolve({ok:false,status:503});await flush();});
  assert.match(document.body.textContent,/Unavailable: Attachment status unavailable \(503\)/);
  assert.doesNotMatch(document.body.textContent,/First thread/);
  assert.match(previewHref({serverId:'demo',projectId:'proj_demo',threadId:'thr_remote'}),/^\/api\/v1\/plugins\/federation-pilot\/http\/preview\?/);
 }finally{await act(async()=>root.unmount());dom.window.close();delete globalThis.window;delete globalThis.document;delete globalThis.fetch;}
});
