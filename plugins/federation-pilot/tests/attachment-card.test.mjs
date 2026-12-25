import test from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {readFileSync} from 'node:fs';
import {createElement as h,act} from 'react';
import {FederationCardRows,FederationInfoRows} from '../attachment-card.mjs';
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
  assert.match(document.body.textContent,/Remote threads.*\+ Attach/);
  await act(async()=>document.querySelector('button').click());
  await act(async()=>{await new Promise(r=>setTimeout(r,220));await flush();});
  assert.match(document.body.textContent,/Synthetic · idle/);
  await act(async()=>{[...document.querySelectorAll('button')].find(b=>b.textContent.includes('Synthetic · idle')).click();await flush();});
  assert.match(document.body.textContent,/watching/);
  let opens=0; window.open=()=>{opens++;};
  const clickAttached=()=>act(async()=>{[...document.querySelectorAll('button')].find(b=>b.textContent.includes('watching')).click();await flush();});
  // The transport appears only after the first configuration answer.
  assert.equal(window.__federationPilot,undefined);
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

test('the attachment card and picker ship theme-bound styles and speak one language',async()=>{
 const css=readFileSync(new URL('../app.css',import.meta.url),'utf8');
 assert.match(readFileSync(new URL('../app.mjs',import.meta.url),'utf8'),/^import '\.\/app\.css';$/m);
 // Colours come from BB theme variables only, so light, dark and custom palettes work.
 assert.doesNotMatch(css,/#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\(/);
 // BB's Info tab row gives its label a narrow column, and the label here is the thread's name.
 assert.match(css,/\.federation-info\s*\{[^}]*--detail-label-width:/);
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost/'});globalThis.window=dom.window;globalThis.document=dom.window.document;globalThis.IS_REACT_ACT_ENVIRONMENT=true;
 const row={serverId:'demo',projectId:'proj_remote',threadId:'thr_remote',title:'Synthetic',status:'idle'};
 globalThis.fetch=async url=>({ok:true,json:async()=>url.includes('/candidates')
  ?(url.includes('serverId=')?{servers:[],threads:[row],nextOffset:25,limitReached:true}:{servers:[{serverId:'demo',projectId:'proj_remote',label:'Demo'}],threads:[],nextOffset:null})
  :{bindings:[{...row,threadId:'thr_attached',capability:'supported'},{...row,threadId:'thr_degraded',capability:'watch-unsupported'}],eligible:true}});
 let slot;
 try{
  for(const component of [FederationCardRows,FederationInfoRows]){
   slot=renderSlot({component},{threadId:'thr_owner',projectId:'proj_owner'});
   await act(async()=>{await new Promise(r=>setTimeout(r,30));});
   await act(async()=>document.querySelector('button').click());
   await act(async()=>{await new Promise(r=>setTimeout(r,220));await flush();});
   const picker=document.querySelector('.federation-picker');
   assert.ok(picker,'picker rendered');
   assert.equal(Boolean(document.querySelector('.federation-attachments.federation-info')),component===FederationInfoRows);
   const classes=new Set([...document.querySelectorAll('[class]')].flatMap(node=>[...node.classList]).filter(name=>name.startsWith('federation-')));
   assert.ok(classes.has('federation-attachments')&&classes.has('federation-picker')&&classes.has('federation-candidates'));
   for(const name of classes)assert.match(css,new RegExp(`\\.${name}(?![\\w-])`),`no style rule for .${name}`);
   const words=[document.body.textContent,...[...document.querySelectorAll('[placeholder],[aria-label],[title]')].flatMap(node=>['placeholder','aria-label','title'].map(name=>node.getAttribute(name)??''))].join(' ');
   assert.doesNotMatch(words,/[\u0400-\u04FF]/);
   // A degraded binding says it is not watched, without the internal capability code.
   assert.match(words,/demo · Synthetic · idle · not watching/);
   assert.doesNotMatch(words,/watch-unsupported|watch watch/);
   slot.unmount();slot=undefined;
  }
 }finally{slot?.unmount();dom.window.close();delete globalThis.window;delete globalThis.document;delete globalThis.fetch;}
});
