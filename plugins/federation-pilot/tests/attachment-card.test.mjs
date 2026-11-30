import test from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {createElement as h,act} from 'react';
import {FederationInfoRows,previewHref,threadHref,navigationHref} from '../attachment-card.mjs';
import {createFederation} from '../federation-core.mjs';
import {createEnv,PRIMARY_BOOTSTRAP} from './fake-env.mjs';
import {renderSlot} from '@get-bb/plugin-sdk/testing/app';
const flush=()=>new Promise(resolve=>setTimeout(resolve,0));
test('empty enabled row, bounded picker, attach and detach, then owner switch clears state',async()=>{
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost/'});globalThis.window=dom.window;globalThis.document=dom.window.document;globalThis.IS_REACT_ACT_ENVIRONMENT=true;
 const calls=[];let attached=[];globalThis.fetch=async(url,options={})=>{calls.push({url,options});let data;
  if(url.includes('/candidates'))data=url.includes('serverId=')?{servers:[],threads:[{serverId:'demo',projectId:'proj_remote',threadId:'thr_remote',title:'Synthetic',status:'idle'}],nextOffset:null}:{servers:[{serverId:'demo',projectId:'proj_remote',label:'Demo'}],threads:[],nextOffset:null};
  else if(url.includes('/attached?'))data={bindings:attached,eligible:!url.includes('thr_other')};
  else if(url.endsWith('/attach')){attached=[{serverId:'demo',projectId:'proj_remote',threadId:'thr_remote',title:'Synthetic',status:'idle',capability:'supported'}];data={binding:attached[0]};}
  else if(url.includes('/detach')){attached=[];data={detached:true};}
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
  window.__federationPilot={ownsRemoteThread:b=>b.serverId==='demo'&&b.projectId==='proj_remote'&&b.threadId==='thr_remote'};
  await act(async()=>{[...document.querySelectorAll('button')].find(b=>b.textContent.includes('watching')).click();});
  assert.deepEqual(slot.inspection.navigateCalls.at(-1),{method:'toThread',threadId:'thr_remote'});
  const beforeDetach=slot.inspection.navigateCalls.length;
  await act(async()=>{document.querySelector('[aria-label="Detach Synthetic"]').click();await flush();});
  assert.equal(slot.inspection.navigateCalls.length,beforeDetach);
  assert.doesNotMatch(document.body.textContent,/watching/);
  assert.equal(calls.filter(c=>c.options.method==='POST').length,2);
  await act(async()=>{slot.rerender(h(FederationInfoRows,{threadId:'thr_other',projectId:'proj_owner'}));await flush();});
  assert.doesNotMatch(document.body.textContent,/Synthetic/);
  assert.doesNotMatch(document.body.textContent,/Remote threads/);
  assert.equal(calls.at(-1).url.includes('thr_other'),true);
 }finally{slot?.unmount();dom.window.close();delete globalThis.window;delete globalThis.document;delete globalThis.fetch;}
});
test('native route uses actual transport ownership of the complete tuple',async()=>{
 const peers=[{serverId:'alpha',projectId:'proj_alpha',label:'Alpha'},{serverId:'beta',projectId:'proj_beta',label:'Beta'}];
 const e=createEnv({primary:{'GET /api/v1/sidebar-bootstrap':PRIMARY_BOOTSTRAP},remotes:{alpha:{'GET /api/v1/sidebar-bootstrap':{projects:[{id:'proj_alpha',threads:[{id:'thr_alpha',projectId:'proj_alpha'}]}]}},beta:{'GET /api/v1/sidebar-bootstrap':{projects:[{id:'proj_beta',threads:[{id:'thr_beta',projectId:'proj_beta'}]}]}}}});
 const transport=createFederation({win:e.win,config:{servers:peers},pluginId:'federation-pilot'});e.win.__federationPilot=transport;
 try{
  const b={serverId:'alpha',projectId:'proj_alpha',threadId:'thr_alpha'};
  assert.equal(navigationHref(b,e.win),previewHref(b));
  await e.win.fetch('/api/v1/sidebar-bootstrap');
  assert.equal(navigationHref(b,e.win),threadHref(b));
  for(const wrong of [{...b,serverId:'beta'},{...b,projectId:'proj_beta'},{...b,threadId:'thr_beta'}])assert.equal(navigationHref(wrong,e.win),previewHref(wrong));
  assert.equal(typeof transport.conflicts,'function');
 }finally{transport.dispose();}
});
