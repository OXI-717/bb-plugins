import test from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {createElement as h,act} from 'react';
import {renderSlot} from '@get-bb/plugin-sdk/testing/app';
import {FederationInfoRows} from '../attachment-card.mjs';
const flush=()=>new Promise(r=>setTimeout(r,0));
test('old attach completion cannot replace the next owner rows',async()=>{
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost/'});
 globalThis.window=dom.window;globalThis.document=dom.window.document;globalThis.IS_REACT_ACT_ENVIRONMENT=true;
 let completeAttach;const calls=[];
 globalThis.fetch=async(url,opts={})=>{calls.push({url,opts});let data;
  if(url.includes('/candidates'))data=url.includes('serverId=')?{servers:[],threads:[{serverId:'demo',projectId:'proj_remote',threadId:'thr_remote',title:'Candidate',status:'idle'}],nextOffset:null}:{servers:[{serverId:'demo',projectId:'proj_remote',label:'Demo'}],threads:[],nextOffset:null};
  else if(url.endsWith('/attach'))return new Promise(resolve=>{completeAttach=()=>resolve({ok:true,json:async()=>({binding:{}})});});
  else if(url.includes('threadId=thr_a'))data={eligible:true,bindings:[{serverId:'demo',projectId:'proj_remote',threadId:'thr_arow',title:'A row',status:'idle',capability:'supported'}]};
  else data={eligible:true,bindings:[{serverId:'demo',projectId:'proj_remote',threadId:'thr_brow',title:'B row',status:'idle',capability:'supported'}]};
  return {ok:true,json:async()=>data};
 };
 let slot;try{
  slot=renderSlot({component:FederationInfoRows},{threadId:'thr_a',projectId:'proj_owner'});
  await act(async()=>{await flush();});
  assert.match(document.body.textContent,/A row/);
  await act(async()=>document.querySelector('button').click());
  await act(async()=>{await new Promise(r=>setTimeout(r,220));await flush();});
  await act(async()=>{const candidate=[...document.querySelectorAll('button')].find(b=>b.textContent.includes('Candidate'));candidate.click();candidate.click();await flush();});
  assert.equal(typeof completeAttach,'function');
  assert.equal(calls.filter(c=>c.opts.method==='POST').length,1,'rapid double-click must make one write');
  await act(async()=>{slot.rerender(h(FederationInfoRows,{threadId:'thr_b',projectId:'proj_owner'}));await flush();});
  assert.match(document.body.textContent,/B row/);
  await act(async()=>{completeAttach();await flush();await flush();});
  assert.match(document.body.textContent,/B row/,'stale A refresh replaced B state');
  assert.ok(calls.filter(c=>c.opts.method==='POST').every(c=>JSON.parse(c.opts.body).ownerThreadId==='thr_a'));
 }finally{slot?.unmount();dom.window.close();delete globalThis.window;delete globalThis.document;delete globalThis.fetch;}
});
test('503 renders an unavailable row in Card and Info; explicit ineligibility stays hidden',async()=>{
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost/'});
 globalThis.window=dom.window;globalThis.document=dom.window.document;globalThis.IS_REACT_ACT_ENVIRONMENT=true;
 let fail=true;globalThis.fetch=async()=>fail?{ok:false,status:503,json:async()=>({error:'Synthetic unavailable'})}:{ok:true,json:async()=>({eligible:false,bindings:[]})};
 let slot;try{
  for(const component of [FederationInfoRows,(await import('../attachment-card.mjs')).FederationCardRows]){
   slot=renderSlot({component},{threadId:'thr_owner',projectId:'proj_owner'});
   await act(async()=>{await flush();});
   assert.match(document.body.textContent,/Remote threads.*Unavailable: Synthetic unavailable/);
   assert.doesNotMatch(document.body.textContent,/Привязать/);
   slot.unmount();slot=null;
  }
  fail=false;slot=renderSlot({component:FederationInfoRows},{threadId:'thr_owner',projectId:'proj_owner'});
  await act(async()=>{await flush();});
  assert.doesNotMatch(document.body.textContent,/Remote threads/);
 }finally{slot?.unmount();dom.window.close();delete globalThis.window;delete globalThis.document;delete globalThis.fetch;}
});
