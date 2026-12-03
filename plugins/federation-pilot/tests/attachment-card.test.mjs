import test from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {createElement as h,act} from 'react';
import {FederationInfoRows} from '../attachment-card.mjs';
import {createFederation} from '../federation-core.mjs';
import {createEnv} from './fake-env.mjs';
import {renderSlot} from '@get-bb/plugin-sdk/testing/app';
const flush=()=>new Promise(resolve=>setTimeout(resolve,0));
test('empty enabled row, bounded picker, attach and detach, then owner switch clears state',async()=>{
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost/'});globalThis.window=dom.window;globalThis.document=dom.window.document;globalThis.IS_REACT_ACT_ENVIRONMENT=true;
 const calls=[];let attached=[], finishDetach; const detachGate=new Promise(resolve=>{finishDetach=resolve;});globalThis.fetch=async(url,options={})=>{calls.push({url,options});let data;
  if(url.includes('/candidates'))data=url.includes('serverId=')?{servers:[],threads:[{serverId:'demo',projectId:'proj_remote',threadId:'thr_remote',title:'Synthetic',status:'idle'}],nextOffset:null}:{servers:[{serverId:'demo',projectId:'proj_remote',label:'Demo'}],threads:[],nextOffset:null};
  else if(url.includes('/attached?'))data={bindings:attached,eligible:!url.includes('thr_other')};
  else if(url.endsWith('/attach')){attached=[{serverId:'demo',projectId:'proj_remote',threadId:'thr_remote',title:'Synthetic',status:'idle',capability:'supported'}];data={binding:attached[0]};}
  else if(url.includes('/detach')){await detachGate;attached=[];data={detached:true};}
  else data={bindings:attached,eligible:true};
  return {ok:true,json:async()=>data};
 };
 let slot;
 try{
  slot=renderSlot({component:FederationInfoRows},{threadId:'thr_owner',projectId:'proj_owner'});
  await act(async()=>{await flush();});
  await new Promise(r=>setTimeout(r,30));
  await act(async()=>{await flush();});
  assert.match(document.body.textContent,/Remote threads.*Привязать/);
  await act(async()=>document.querySelector('button').click());
  await act(async()=>{await new Promise(r=>setTimeout(r,220));await flush();});
  assert.match(document.body.textContent,/Synthetic · idle/);
  await act(async()=>{[...document.querySelectorAll('button')].find(b=>b.textContent.includes('Synthetic · idle')).click();await flush();});
  assert.match(document.body.textContent,/watching/);
  let opens=0; window.open=()=>{opens++;};
  const clickAttached=()=>act(async()=>{[...document.querySelectorAll('button')].find(b=>b.textContent.includes('watching')).click();await flush();});
  await clickAttached();
  assert.match(document.querySelector('[role=alert]').textContent,/Cannot open/);
  assert.equal(slot.inspection.navigateCalls.length,0);
  const binding=attached[0];
  const e=createEnv({remotes:{demo:{'GET /api/v1/threads/thr_remote':{id:binding.threadId,projectId:binding.projectId}}}});
  const transport=createFederation({win:e.win,config:{servers:[{serverId:'demo',projectId:binding.projectId}]},pluginId:'federation-pilot'});
  window.__federationPilot=transport;
  try {
   assert.equal(transport.ownsRemoteThread(binding),false);
   await clickAttached();
   assert.deepEqual(slot.inspection.navigateCalls.at(-1),{method:'toThread',threadId:'thr_remote'});
   assert.equal(transport.ownsRemoteThread(binding),true);
   assert.equal(opens,0);
  } finally { transport.dispose(); }
  let probes=0;
  window.__federationPilot={ensureRemoteThread:async()=>{probes++;return true;},ownsRemoteThread:()=>true};
  const beforeDetach=slot.inspection.navigateCalls.length;
  await act(async()=>{document.querySelector('[aria-label="Detach Synthetic"]').click();await flush();});
  await clickAttached();
  assert.equal(probes,0);
  await act(async()=>{finishDetach();await flush();});
  assert.equal(slot.inspection.navigateCalls.length,beforeDetach);
  assert.doesNotMatch(document.body.textContent,/watching/);
  assert.equal(calls.filter(c=>c.options.method==='POST').length,2);
  await act(async()=>{slot.rerender(h(FederationInfoRows,{threadId:'thr_other',projectId:'proj_owner'}));await flush();});
  assert.doesNotMatch(document.body.textContent,/Synthetic/);
  assert.doesNotMatch(document.body.textContent,/Remote threads/);
  assert.equal(calls.at(-1).url.includes('thr_other'),true);
 }finally{slot?.unmount();dom.window.close();delete globalThis.window;delete globalThis.document;delete globalThis.fetch;}
});
