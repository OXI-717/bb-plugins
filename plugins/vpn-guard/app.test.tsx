// @vitest-environment jsdom
import {readFileSync,readdirSync} from 'node:fs';
import {act,cleanup,fireEvent,waitFor} from '@testing-library/react';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {loadPluginApp,renderSlot} from '@get-bb/plugin-sdk/testing/app';
import {guardFixture} from './ui-fixture.js';
import {configurationSchema,rpcContract} from './contract.js';
import {copy} from './copy.js';

const app=await loadPluginApp(()=>import('./app.js'));
// The panel follows the browser language; most expectations below are Russian.
const browserLanguage=(language:string)=>vi.spyOn(navigator,'language','get').mockReturnValue(language);
beforeEach(()=>{browserLanguage('ru-RU');});
afterEach(()=>{cleanup();vi.restoreAllMocks();localStorage.clear();Reflect.deleteProperty(window,'oxiUnsavedUiLanguage');});

describe('interface language',()=>{
 const open=()=>renderSlot(app.navPanels[0]!,{subPath:''},{rpc:{status:()=>guardFixture()}});
 const shown=(slot:ReturnType<typeof open>)=>({
  lang:slot.getByRole('main').getAttribute('lang'),
  pressed:['RU','EN'].filter(name=>slot.getByRole('button',{name}).getAttribute('aria-pressed')==='true'),
  refresh:!!slot.queryByRole('button',{name:/^(Обновить статус|Обновляем…)$/}),
 });
 const russian={lang:'ru',pressed:['RU'],refresh:true},english={lang:'en',pressed:['EN'],refresh:false};

 it.each([
  ['ru-RU',russian],['ru',russian],['en-US',english],['de-DE',english],['rue',english],
 ])('follows a %s browser and saves nothing',async(language,expected)=>{
  browserLanguage(language);
  const slot=open();await slot.findAllByText('Demo machine');
  expect(shown(slot)).toEqual(expected);
  expect(localStorage.length).toBe(0);
 });

 it.each([['ru','de-DE',russian],['en','ru-RU',english]])('keeps %s saved by an older Guard in a %s browser',async(saved,language,expected)=>{
  browserLanguage(language);localStorage.setItem('vpn-guard-language',saved);
  const slot=open();await slot.findAllByText('Demo machine');
  expect(shown(slot)).toEqual(expected);
 });

 it.each([['RU','en-US',russian],['EN','ru-RU',english]])('keeps a manual %s choice after reopening in a %s browser',async(name,language,expected)=>{
  browserLanguage(language);
  const first=open();await first.findAllByText('Demo machine');
  fireEvent.click(first.getByRole('button',{name}));
  expect(shown(first)).toEqual(expected);
  // The key is public to the other plugins, so its name is fixed here.
  expect(localStorage.getItem('oxi-ui-language')).toBe(name.toLowerCase());
  cleanup();
  const second=open();await second.findAllByText('Demo machine');
  expect(shown(second)).toEqual(expected);
 });

 it('prefers the common choice to the older Guard key',async()=>{
  localStorage.setItem('vpn-guard-language','ru');localStorage.setItem('oxi-ui-language','en');
  const slot=open();await slot.findAllByText('Demo machine');
  expect(shown(slot)).toEqual(english);
 });

 it('ignores an unknown saved value',async()=>{
  localStorage.setItem('oxi-ui-language','de');
  const slot=open();await slot.findAllByText('Demo machine');
  expect(shown(slot)).toEqual(russian);
 });

 it('follows a choice made in another plugin or tab without a reload',async()=>{
  const slot=open();await slot.findAllByText('Demo machine');
  localStorage.setItem('oxi-ui-language','en');
  act(()=>{window.dispatchEvent(new Event('oxi-ui-language'));});
  expect(shown(slot)).toEqual(english);
  localStorage.setItem('oxi-ui-language','ru');
  act(()=>{window.dispatchEvent(new StorageEvent('storage',{key:'oxi-ui-language'}));});
  expect(shown(slot)).toEqual(russian);
 });

 it.each([['ru-RU',russian,'EN',english],['de-DE',english,'RU',russian]])('still opens and switches in a %s browser without storage',async(language,initial,name,next)=>{
  browserLanguage(language);
  vi.spyOn(window,'localStorage','get').mockImplementation(()=>{throw new DOMException('denied','SecurityError');});
  const slot=open();await slot.findAllByText('Demo machine');
  expect(shown(slot)).toEqual(initial);
  fireEvent.click(slot.getByRole('button',{name}));
  expect(shown(slot)).toEqual(next);
 });
});

it('shows manual refresh progress and gets fresh data after an existing read',async()=>{
 let finish!:(value:ReturnType<typeof guardFixture>)=>void;
 const pending=new Promise<ReturnType<typeof guardFixture>>(resolve=>{finish=resolve;});
 const slot=renderSlot(app.navPanels[0]!,{subPath:''},{rpc:{status:()=>pending}});
 fireEvent.click(slot.getByRole('button',{name:'Обновить статус'}));
 expect((slot.getByRole('button',{name:'Обновляем…'}) as HTMLButtonElement).disabled).toBe(true);
 expect(slot.rpcCalls.filter(call=>call.method==='status')).toHaveLength(1);
 finish(guardFixture());
 await slot.findByRole('button',{name:'Обновить статус'});
 await slot.findByText(/Данные получены/);
 expect(slot.rpcCalls.filter(call=>call.method==='status')).toHaveLength(2);
});

it('reports a failed manual refresh instead of confirming old data',async()=>{
 let fail!:(reason:Error)=>void;let calls=0;
 const slot=renderSlot(app.navPanels[0]!,{subPath:''},{rpc:{status:()=>++calls===1?guardFixture():new Promise((_,reject)=>{fail=reject;})}});
 await slot.findAllByText('Demo machine');
 fireEvent.click(slot.getByRole('button',{name:'Обновить статус'}));
 await waitFor(()=>expect(fail).toBeTypeOf('function'));
 fail(Error('Synthetic status failure'));
 await slot.findByText('Последние данные не подтверждены. Обновите состояние перед изменениями.');
 expect((slot.getByRole('button',{name:'Обновить статус'}) as HTMLButtonElement).disabled).toBe(false);
});

it('preserves saved enforcement and automation binding while discarding the retired switch',()=>{
 const config=configurationSchema.parse({mode:'enforce',manualBlock:false,hostIds:['demo-server'],suspendNativePluginsGlobally:false,requireVerifiedVpn:false,coordinateAutomations:true,automationControllerPath:'/controller/oxi-auto'});
 expect(config).not.toHaveProperty('requireVerifiedVpn');
 expect(config).toMatchObject({mode:'enforce',hostIds:['demo-server'],coordinateAutomations:true,automationControllerPath:'/controller/oxi-auto'});
 expect(rpcContract).not.toHaveProperty('setVerifiedVpn');
});

it('has no optional VPN verification checkbox',async()=>{
 const slot=renderSlot(app.navPanels[0]!,{subPath:''},{rpc:{status:()=>guardFixture()}});
 await slot.findAllByText('Demo machine');
 expect(slot.queryByRole('checkbox',{name:'Требовать подтверждённый VPN /2'})).toBeNull();
});

it('resumes automations without a review checkbox or client-supplied revision',async()=>{
 const status=guardFixture();status.coordinateAutomations=true;
 const slot=renderSlot(app.navPanels[0]!,{subPath:''},{rpc:{status:()=>status,automationAction:()=>status}});
 const resume=await slot.findByRole('button',{name:'Возобновить'});
 expect(slot.queryByRole('checkbox',{name:/Проверил/})).toBeNull();
 fireEvent.click(resume);
 await waitFor(()=>expect(slot.rpcCalls).toContainEqual({method:'automationAction',input:{action:'resume'}}));
});

it('keeps manual Block available while automation Resume waits and ignores its stale response',async()=>{
 let status=guardFixture();status.coordinateAutomations=true;
 let finish!:(value:typeof status)=>void;
 const resume=new Promise<typeof status>(resolve=>{finish=resolve;});
 const slot=renderSlot(app.navPanels[0]!,{subPath:''},{rpc:{status:()=>status,automationAction:()=>resume,setManualBlock:()=>{status={...status,manualBlock:true};return status;}}});
 fireEvent.click(await slot.findByRole('button',{name:'Возобновить'}));
 const block=slot.getByRole('button',{name:'Заблокировать все выбранные'}) as HTMLButtonElement;
 expect(block.disabled).toBe(false);fireEvent.click(block);
 await slot.findByText('Ручной блок включён');
 const reads=slot.rpcCalls.filter(c=>c.method==='status').length;
 finish({...status,manualBlock:false});
 await waitFor(()=>expect(slot.rpcCalls.filter(c=>c.method==='status').length).toBeGreaterThan(reads));
 await waitFor(()=>expect(slot.getByRole('button',{name:'Снять общий блок'})).toBeTruthy());
 expect(slot.queryByRole('button',{name:'Заблокировать все выбранные'})).toBeNull();
});

it('renders event causes and controller progress in Russian',async()=>{
 const status=guardFixture();status.coordinateAutomations=true;status.automations.busy=true;status.automations.needsReconcile=true;
 status.events=[{at:1,kind:'vpn_blocked',hostId:'demo-server',reason:'host_rpc_failed'}];
 const slot=renderSlot(app.navPanels[0]!,{subPath:''},{rpc:{status:()=>status}});
 await slot.findByText('Применяется');
 expect(slot.getByText(/машина не ответила на запрос статуса/)).toBeTruthy();
 expect((slot.getByRole('button',{name:'Заблокировать все выбранные'}) as HTMLButtonElement).disabled).toBe(false);
});

it('shows unavailable state instead of indefinite loading after the first status failure',async()=>{
  const slot=renderSlot(app.navPanels[0]!,{subPath:''},{rpc:{status:()=>{throw new Error('synthetic status unavailable');}}});
  await slot.findByText('Статус недоступен');
  expect(slot.queryByText('Загрузка')).toBeNull();
  expect((slot.getByRole('checkbox',{name:'Защита по VPN'}) as HTMLInputElement).disabled).toBe(true);
});

it('does not expose pause or resume for an unconnected automation controller',async()=>{
  const slot=renderSlot(app.navPanels[0]!,{subPath: ""},{rpc:{status:()=>guardFixture()}});
  await slot.findAllByText('Demo machine');
  expect(slot.queryByRole('button',{name:'Приостановить'})).toBeNull();
  expect(slot.queryByRole('button',{name:'Возобновить'})).toBeNull();
});

it('uses one setting control for VPN enforcement and sends the selected mode',async()=>{
  const status=guardFixture();
  const slot=renderSlot(app.navPanels[0]!,{subPath: ""},{rpc:{status:()=>status,setMode:()=>({...status,mode:'observe'})}});
  const setting=await slot.findByRole('checkbox',{name:'Защита по VPN'});
  fireEvent.click(setting);
  await waitFor(()=>expect(slot.rpcCalls).toContainEqual({method:'setMode',input:{mode:'observe'}}));
  expect((setting as HTMLInputElement).checked).toBe(false);
});

it('keeps restoration separate from disabling automatic suspension',async()=>{
  const status=guardFixture();status.suspendNativePluginsGlobally=true;status.ownedDisabledPlugins=['provider-codex'];
  const slot=renderSlot(app.navPanels[0]!,{subPath: ""},{rpc:{status:()=>status,setGlobalSuspension:()=>({...status,suspendNativePluginsGlobally:false})}});
  const setting=await slot.findByRole('checkbox',{name:'Приостанавливать встроенные Codex и Claude без VPN'});
  fireEvent.click(setting);
  await waitFor(()=>expect(slot.rpcCalls).toContainEqual({method:'setGlobalSuspension',input:{enabled:false,acknowledgeGlobalImpact:false}}));
  expect(slot.rpcCalls.some(call=>call.method==='restoreOwned')).toBe(false);
  expect(slot.getByRole('button',{name:'Восстановить плагины'})).toBeTruthy();
});

it('does not offer native restoration while selected VPN evidence is unknown',async()=>{
  const status=guardFixture();status.ownedDisabledPlugins=['provider-codex'];status.hosts[0]!.vpn='unknown';
  const slot=renderSlot(app.navPanels[0]!,{subPath: ""},{rpc:{status:()=>status}});
  await slot.findAllByText(/VPN неизвестен/);
  expect((slot.getByRole('button',{name:'Восстановить плагины'}) as HTMLButtonElement).disabled).toBe(true);
});

it('allows explicit restoration after leaving enforcement and clearing machine scope',async()=>{
  const status=guardFixture();status.mode='observe';status.hostIds=[];status.hosts=[];status.ownedDisabledPlugins=['provider-codex'];
  const slot=renderSlot(app.navPanels[0]!,{subPath:''},{rpc:{status:()=>status,restoreOwned:()=>({...status,ownedDisabledPlugins:[]})}});
  const restore=await slot.findByRole('button',{name:'Восстановить плагины'});
  expect((restore as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(restore);
  await waitFor(()=>expect(slot.rpcCalls).toContainEqual({method:'restoreOwned',input:null}));
});

it('does not treat cached connected evidence as fresh after a status failure',async()=>{
  const status=guardFixture();status.ownedDisabledPlugins=['provider-codex'];let fail=false;
  const slot=renderSlot(app.navPanels[0]!,{subPath:''},{rpc:{status:()=>{if(fail)throw new Error('synthetic status unavailable');return status;}}});
  await slot.findByRole('button',{name:'Восстановить плагины'});
  fail=true;fireEvent.click(slot.getByRole('button',{name:'Обновить статус'}));
  await slot.findByText('Последние данные не подтверждены. Обновите состояние перед изменениями.');
  expect((slot.getByRole('button',{name:'Восстановить плагины'}) as HTMLButtonElement).disabled).toBe(true);
});

it('releases a manual block without restoring native plugins or changing VPN policy',async()=>{
  const status=guardFixture();status.manualBlock=true;status.ownedDisabledPlugins=['provider-codex'];
  const slot=renderSlot(app.navPanels[0]!,{subPath:''},{rpc:{status:()=>status,setManualBlock:()=>({...status,manualBlock:false})}});
  fireEvent.click(await slot.findByRole('button',{name:'Снять общий блок'}));
  await waitFor(()=>expect(slot.rpcCalls).toContainEqual({method:'setManualBlock',input:{blocked:false}}));
  expect(slot.rpcCalls.some(call=>['restoreOwned','setMode'].includes(call.method))).toBe(false);
  expect((slot.getByRole('checkbox',{name:'Защита по VPN'}) as HTMLInputElement).checked).toBe(true);
  expect(slot.getByRole('button',{name:'Восстановить плагины'})).toBeTruthy();
});

it('distinguishes a routine controller check from applying changes',async()=>{
 const status=guardFixture();status.coordinateAutomations=true;status.automations.busy=true;status.automations.needsReconcile=false;
 const slot=renderSlot(app.navPanels[0]!,{subPath:''},{rpc:{status:()=>status}});
 await slot.findByText('Проверяется');expect(slot.queryByText('Применяется')).toBeNull();
});

it('shows not linked after disconnecting a failed controller with no remaining hold',async()=>{
 const status=guardFixture();status.coordinateAutomations=false;status.automations.error='Controller unavailable';status.automations.needsReconcile=false;
 const slot=renderSlot(app.navPanels[0]!,{subPath:''},{rpc:{status:()=>status}});
 await slot.findByText('Не подключено');expect(slot.queryByText('Частично')).toBeNull();
});

it('labels historical stops without claiming they still wait and only navigates on click',async()=>{
 const status=guardFixture();status.stoppedThreadIds=['demo-thread-a','demo-thread-b'];
 const slot=renderSlot(app.navPanels[0]!,{subPath:''},{rpc:{status:()=>status},sdk:{threads:{get:async({threadId})=>({id:threadId,title:'Example '+threadId}) as never}}});
 await slot.findByText('Ранее остановлено Guard');
 expect(slot.getByText(/не число заблокированных сейчас/)).toBeTruthy();
 fireEvent.click(slot.getByText('Ранее остановлено Guard'));
 const button=await slot.findByRole('button',{name:'Example demo-thread-a'});fireEvent.click(button);
 expect(slot.navigateCalls).toContainEqual(expect.objectContaining({method:'toThread',threadId:'demo-thread-a'}));
 expect(slot.rpcCalls.every(c=>c.method==='status')).toBe(true);
});
it('explains historical stops in English',async()=>{
 localStorage.setItem('oxi-ui-language','en');const status=guardFixture();status.stoppedThreadIds=['demo-thread-a'];
 const slot=renderSlot(app.navPanels[0]!,{subPath:''},{rpc:{status:()=>status}});
 await slot.findByText('Previously stopped by Guard');expect(slot.getByText(/not a count of threads currently blocked/)).toBeTruthy();
});

it('loads titles only when history is expanded and labels missing and untitled threads',async()=>{
 const status=guardFixture();status.stoppedThreadIds=['demo-named','demo-empty','demo-missing'];let reads=0;
 const slot=renderSlot(app.navPanels[0]!,{subPath:''},{rpc:{status:()=>status},sdk:{threads:{get:async({threadId})=>{reads++;if(threadId==='demo-missing')throw new Error('unavailable');return {id:threadId,title:threadId==='demo-empty'?null:'Planning next release'} as never;}}}});
 await slot.findByText('Ранее остановлено Guard');expect(reads).toBe(0);fireEvent.click(slot.getByText('Ранее остановлено Guard'));
 await slot.findByRole('button',{name:'Planning next release'});expect(slot.getByRole('button',{name:'Без названия'})).toBeTruthy();
 expect(slot.getByText('Тред недоступен')).toBeTruthy();expect(slot.queryByRole('button',{name:/demo-/})).toBeNull();
});
it('bounds title lookups and stops queued reads when history closes',async()=>{
 const status=guardFixture();status.stoppedThreadIds=Array.from({length:12},(_,i)=>`demo-thread-${i}`);
 let reads=0;let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});
 const slot=renderSlot(app.navPanels[0]!,{subPath:''},{rpc:{status:()=>status},sdk:{threads:{get:async({threadId})=>{reads++;await gate;return {id:threadId,title:'Late title'} as never;}}}});
 await slot.findByText('Ранее остановлено Guard');fireEvent.click(slot.getByText('Ранее остановлено Guard'));
 await waitFor(()=>expect(reads).toBe(4));fireEvent.click(slot.getByText('Ранее остановлено Guard'));
 await waitFor(()=>expect(slot.queryByText('Загружаем названия тредов…')).toBeNull());release();
 await new Promise(r=>setTimeout(r,10));expect(reads).toBe(4);expect(slot.queryByText('Late title')).toBeNull();
});
it('keeps the shared four-read limit after closing and reopening history',async()=>{
 const status=guardFixture();status.stoppedThreadIds=Array.from({length:8},(_,i)=>`demo-thread-${i}`);
 let reads=0;let running=0;let peak=0;let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});
 const slot=renderSlot(app.navPanels[0]!,{subPath:''},{rpc:{status:()=>status},sdk:{threads:{get:async({threadId})=>{reads++;running++;peak=Math.max(peak,running);await gate;running--;return {id:threadId,title:'Named '+threadId} as never;}}}});
 await slot.findByText('Ранее остановлено Guard');fireEvent.click(slot.getByText('Ранее остановлено Guard'));await waitFor(()=>expect(reads).toBe(4));
 fireEvent.click(slot.getByText('Ранее остановлено Guard'));await waitFor(()=>expect(slot.queryByText('Загружаем названия тредов…')).toBeNull());
 fireEvent.click(slot.getByText('Ранее остановлено Guard'));await slot.findByText('Загружаем названия тредов…');expect(reads).toBe(4);
 release();await slot.findByRole('button',{name:'Named demo-thread-0'});expect(peak).toBe(4);
});

it('shows Continue for an unchanged owned stop and hides technical identifiers',async()=>{
 const status=guardFixture();status.stoppedThreadIds=['demo-stopped'];status.stopHistory=[{threadId:'demo-stopped',hostId:'demo-server',at:1000,reason:'manual_block'}];
 const slot=renderSlot(app.navPanels[0]!,{subPath:''},{rpc:{status:()=>status,resumeThread:()=>({accepted:true})},sdk:{threads:{get:async()=>({title:'Interrupted work',status:'idle',updatedAt:999,queuedMessageCount:0}) as never}}});
 const history=await slot.findByText('Ранее остановлено Guard');fireEvent.click(history.closest('summary')!);fireEvent(history.closest('details')!,new Event('toggle'));
 fireEvent.click(await slot.findByRole('button',{name:'Продолжить'}));
 await waitFor(()=>expect(slot.rpcCalls).toContainEqual({method:'resumeThread',input:{threadId:'demo-stopped',stoppedAt:1000}}));
 expect(slot.queryByText('demo-stopped')).toBeNull();
 await slot.findByRole('button',{name:'Запуск запрошен'});
});

it('allows Continue on its healthy host despite another host and unrelated native pause',async()=>{
 const status=guardFixture();status.hostIds.push('offline-host');status.hosts.push({id:'offline-host',name:'Offline',selected:true,available:false,vpn:'unknown',evidence:null});
 status.ownedDisabledPlugins=['provider-codex'];status.stoppedThreadIds=['demo-devin'];status.stopHistory=[{threadId:'demo-devin',hostId:'demo-server',at:1000,reason:'manual_block'}];
 const slot=renderSlot(app.navPanels[0]!,{subPath:''},{rpc:{status:()=>status,resumeThread:()=>({accepted:true})},sdk:{threads:{get:async()=>({title:'Devin work',providerId:'acp-oxi-devin-pool',status:'idle',updatedAt:999,queuedMessageCount:0}) as never}}});
 fireEvent.click(await slot.findByText('Ранее остановлено Guard'));
 const resume=await slot.findByRole('button',{name:'Продолжить'}) as HTMLButtonElement;expect(resume.disabled).toBe(false);
 fireEvent.click(resume);await waitFor(()=>expect(slot.rpcCalls).toContainEqual({method:'resumeThread',input:{threadId:'demo-devin',stoppedAt:1000}}));
});

it.each(['host','owned','ambiguous','manual'])('keeps Continue disabled for its own %s fence',async fence=>{
 const status=guardFixture();status.stoppedThreadIds=['demo-codex'];status.stopHistory=[{threadId:'demo-codex',hostId:'demo-server',at:1000,reason:'manual_block'}];
 if(fence==='host')status.hosts[0]!.vpn='unknown';if(fence==='owned')status.ownedDisabledPlugins=['provider-codex'];if(fence==='ambiguous')status.ambiguousPluginChanges=['provider-codex'];if(fence==='manual')status.manualBlock=true;
 const slot=renderSlot(app.navPanels[0]!,{subPath:''},{rpc:{status:()=>status},sdk:{threads:{get:async()=>({title:'Codex work',providerId:'codex',status:'idle',updatedAt:999,queuedMessageCount:0}) as never}}});
 fireEvent.click(await slot.findByText('Ранее остановлено Guard'));
 expect((await slot.findByRole('button',{name:'Продолжить'}) as HTMLButtonElement).disabled).toBe(true);
});

it('offers Continue again for a new stop of the same thread',async()=>{
 let updatedAt=999;let title='Repeated work';let status=guardFixture();status.stoppedThreadIds=['demo-repeat'];status.stopHistory=[{threadId:'demo-repeat',hostId:'demo-server',at:1000,reason:'manual_block'}];
 const slot=renderSlot(app.navPanels[0]!,{subPath:''},{rpc:{status:()=>status,resumeThread:()=>({accepted:true})},sdk:{threads:{get:async()=>({title,providerId:'codex',status:'idle',updatedAt,queuedMessageCount:0}) as never}}});
 fireEvent.click(await slot.findByText('Ранее остановлено Guard'));fireEvent.click(await slot.findByRole('button',{name:'Продолжить'}));
 await slot.findByRole('button',{name:'Запуск запрошен'});
 updatedAt=1999;title='Repeated work after second stop';
 status={...status,stopHistory:[...status.stopHistory!,{threadId:'demo-repeat',hostId:'demo-server',at:2000,reason:'manual_block'}]};
 fireEvent.click(slot.getByRole('button',{name:'Обновить статус'}));
 await slot.findByRole('button',{name:'Repeated work after second stop'});
 const resume=await slot.findByRole('button',{name:'Продолжить'}) as HTMLButtonElement;expect(resume.disabled).toBe(false);fireEvent.click(resume);
 await waitFor(()=>expect(slot.rpcCalls).toContainEqual({method:'resumeThread',input:{threadId:'demo-repeat',stoppedAt:2000}}));
});

it.each([{available:true,manual:false,disabled:false},{available:false,manual:false,disabled:true},{available:true,manual:true,disabled:true}])('handles direct host readiness without VPN proof: %j',async({available,manual,disabled})=>{
 const status=guardFixture();status.coordinateAutomations=true;status.manualBlock=manual;status.directHostIds=status.hostIds;
 status.hosts=status.hosts.map(h=>({...h,networkMode:'direct',vpn:null,evidence:null,available}));
 const slot=renderSlot(app.navPanels[0]!,{subPath:''},{rpc:{status:()=>status,automationAction:()=>status}});
 const resume=await slot.findByRole('button',{name:'Возобновить'});
 expect((resume as HTMLButtonElement).disabled).toBe(disabled);
 if(available)expect((await slot.findAllByText('Прямое подключение')).length).toBeGreaterThan(0);
});

it('uses the OXI name in navigation and the rendered heading',()=>{
 expect(app.navPanels[0]!.title).toBe('OXI VPN Guard');
 const slot=renderSlot(app.navPanels[0]!,{subPath:''},{rpc:{status:()=>guardFixture()}});
 expect(slot.getByRole('heading',{name:'OXI VPN Guard',level:1})).toBeTruthy();
});

it('toggles only the chosen machine using a server-owned host ID',async()=>{
 const status=guardFixture();status.hostIds.push('demo-laptop');
 status.hosts.push({...status.hosts[0]!,id:'demo-laptop',name:'Demo laptop'});
 const slot=renderSlot(app.navPanels[0]!,{subPath:''},{rpc:{status:()=>status,setHostManualBlock:(input:unknown)=>{const {hostId,blocked}=rpcContract.setHostManualBlock.input.parse(input);return {...status,manualBlockHostIds:blocked?[hostId]:[]};}}});
 fireEvent.click(await slot.findByRole('button',{name:'Заблокировать: Demo laptop'}));
 await slot.findByRole('button',{name:'Снять блок: Demo laptop'});
 expect(slot.rpcCalls).toContainEqual({method:'setHostManualBlock',input:{hostId:'demo-laptop',blocked:true}});
 expect(slot.getByRole('button',{name:'Заблокировать: Demo machine'})).toBeTruthy();
 expect(slot.rpcCalls.some(c=>c.method==='setManualBlock')).toBe(false);
 fireEvent.click(slot.getByRole('button',{name:'Снять блок: Demo laptop'}));
 await waitFor(()=>expect(slot.rpcCalls).toContainEqual({method:'setHostManualBlock',input:{hostId:'demo-laptop',blocked:false}}));
});

function failedRecovery(error:string,automations:Partial<ReturnType<typeof guardFixture>['automations']>={}) {
 const status=guardFixture();status.coordinateAutomations=true;
 Object.assign(status.automations,{needsReconcile:true,error,retryAt:Date.now()+20_000,...automations});
 return status;
}
const refusedRecovery='Error: Automation controller refused the action. (action=resume, code=snapshot_changed)';

it('keeps the reason of a failed recovery in view while the next attempt runs',async()=>{
 const status=failedRecovery(refusedRecovery,{busy:true,retryAt:Date.now()-1_000});
 const slot=renderSlot(app.navPanels[0]!,{subPath:''},{rpc:{status:()=>status}});
 await slot.findByText('Расписания изменились во время восстановления. Следующая попытка возьмёт свежий список.');
 // Once in the overview and once next to the reason.
 expect(slot.getAllByText(/Блокировка или действие выполнены не полностью/)).toHaveLength(2);
 expect(slot.queryByText('Применяется')).toBeNull();
 expect(slot.queryByText(/Следующая попытка не раньше/)).toBeNull();
});

it('announces the next attempt only between attempts',async()=>{
 const slot=renderSlot(app.navPanels[0]!,{subPath:''},{rpc:{status:()=>failedRecovery(refusedRecovery)}});
 await slot.findByText(/Следующая попытка не раньше/);
});

it.each([
 ['ru','Error: Automation controller timed out. (action=resume)','Контроллер не успел закончить за отведённое время. Следующая попытка начнётся автоматически.'],
 ['ru','Error: Automation controller unavailable.','Контроллер не дал понятного ответа. Следующая попытка начнётся автоматически.'],
 ['ru','Error: Automation controller refused the action. (action=resume, code=hold_active)','Действует другая пауза или блокировка. Снимите её, чтобы возобновить расписания.'],
 ['en','Error: Automation controller refused the action. (action=hold, code=journal_invalid)','The pause journal on the controller machine is damaged and needs a manual review.'],
 ['en','Error: Automation controller timed out. (action=status)','The controller did not finish in time. The next attempt starts automatically.'],
 ['en','Error: Automation controller refused the action. (action=hold, code=future_code)','Action failed. Check the error details.'],
])('explains a controller problem in %s: %s',async(language,error,explanation)=>{
 localStorage.setItem('oxi-ui-language',language);
 const slot=renderSlot(app.navPanels[0]!,{subPath:''},{rpc:{status:()=>failedRecovery(error)}});
 await slot.findByText(explanation);
 // The exact error stays available for diagnosis.
 expect(slot.getByText(error)).toBeTruthy();
});

it.each([
 ['applies a change',true,false],
 ['only checks its state',false,true],
])('keeps Pause available while the controller %s',async(_case,needsReconcile,resumeAvailable)=>{
 const status=guardFixture();status.coordinateAutomations=true;
 Object.assign(status.automations,{busy:true,needsReconcile});
 const slot=renderSlot(app.navPanels[0]!,{subPath:''},{rpc:{status:()=>status,automationAction:()=>status}});
 const pause=await slot.findByRole('button',{name:'Приостановить'}) as HTMLButtonElement;
 await waitFor(()=>expect(pause.disabled).toBe(false));
 // A recovery in progress needs no second one.
 expect((slot.getByRole('button',{name:'Возобновить'}) as HTMLButtonElement).disabled).toBe(!resumeAvailable);
 fireEvent.click(pause);
 await waitFor(()=>expect(slot.rpcCalls).toContainEqual({method:'automationAction',input:{action:'pause'}}));
});

const starText={ru:'Звезда на GitHub',en:'Star on GitHub'};
type StarState='loading'|'error'|'empty'|'normal';
it.each((['ru','en'] as const).flatMap(language=>(['loading','error','empty','normal'] as StarState[]).map(state=>({language,state}))))(
 'ends the $language description with one quiet GitHub link: $state',async({language,state})=>{
  localStorage.setItem('oxi-ui-language',language);
  const status=()=>{
    if(state==='loading')return new Promise<ReturnType<typeof guardFixture>>(()=>{});
    if(state==='error')throw new Error('synthetic status unavailable');
    return state==='empty'?{...guardFixture(),hosts:[],events:[]}:guardFixture();
  };
  const slot=renderSlot(app.navPanels[0]!,{subPath:''},{rpc:{status}});
  if(state==='error')await slot.findByRole('alert');
  if(state==='empty')await slot.findByText(language==='ru'?'Машины для защиты не выбраны.':'No protected machines selected.');
  if(state==='normal')await slot.findAllByText('Demo machine');
  const links=slot.getAllByRole('link');
  expect(links).toHaveLength(1);
  const link=links[0]!;
  expect(link.textContent).toBe(starText[language]);
  expect(Object.fromEntries(link.getAttributeNames().map(name=>[name,link.getAttribute(name)]))).toEqual({
    class:'vg-star',href:'https://github.com/OXI-717/bb-plugins',target:'_blank',rel:'noopener noreferrer',
  });
  expect(link.querySelectorAll('[aria-hidden=true]')).toHaveLength(2);
  // In the description under the title, outside every control group, collapsed section and warning.
  expect(link.parentElement?.previousElementSibling?.matches('header')).toBe(true);
  expect(link.parentElement?.textContent).toBe(`${copy[language].description} ${starText[language]}`);
  expect(slot.container.querySelector('footer')).toBeNull();
  expect(link.closest('section,details,[role=alert],[role=status]')).toBeNull();
  expect(link.parentElement?.querySelector('button,input')).toBeNull();
  expect(slot.rpcCalls.every(call=>call.method==='status')).toBe(true);
});

it('switches the GitHub link with the panel language without duplicating it',async()=>{
 const slot=renderSlot(app.navPanels[0]!,{subPath:''},{rpc:{status:()=>guardFixture()}});
 await slot.findAllByText('Demo machine');
 expect(slot.getByRole('link').textContent).toBe(starText.ru);
 fireEvent.click(slot.getByRole('button',{name:'EN'}));
 expect(slot.getByRole('link').textContent).toBe(starText.en);
});

it('keeps the GitHub request out of agent instructions and machine output',()=>{
 const root=import.meta.dirname;
 const skills=readdirSync(`${root}/skills`,{recursive:true,withFileTypes:true}).filter(entry=>entry.isFile()).map(entry=>`${entry.parentPath}/${entry.name}`);
 expect(skills.length).toBeGreaterThan(0);
 for(const file of [...skills,...['server.ts','host.ts','contract.ts'].map(name=>`${root}/${name}`)])
  expect(readFileSync(file,'utf8'),file).not.toMatch(/★|star on github|звезд[ау] на github|поставить звезду|user\/starred/iu);
});

describe('released or weakened protection',()=>{
 it('shows the latest changes first with their author',async()=>{
  const status=guardFixture();
  status.changes=[{at:1_000,kind:'manual_block_released',by:{kind:'plugin',pluginId:'demo-plugin'}},{at:2_000,kind:'host_direct',hostId:'demo-server',by:{kind:'thread',threadId:'thr_demo'}}];
  const slot=renderSlot(app.navPanels[0]!,{subPath:''},{rpc:{status:()=>status}});
  const section=(await slot.findByText(copy.ru.changes)).closest('details')!;
  await waitFor(()=>expect(section.open).toBe(true));
  expect(Array.from(section.querySelectorAll('li p'),node=>node.textContent)).toEqual([
   'Машина: нужен VPN → прямой выход · Demo machine','Кто: тред thr_demo (со слов клиента)',
   'Ручной блок: включён → снят · все выбранные машины','Кто: плагин demo-plugin',
  ]);
  fireEvent.click(slot.getByRole('button',{name:'EN'}));
  expect(section.textContent).toContain('By: thread thr_demo (as reported by the client)');
 });
 it('stays closed while there is nothing to show',async()=>{
  const slot=renderSlot(app.navPanels[0]!,{subPath:''},{rpc:{status:()=>guardFixture()}});
  await slot.findAllByText('Demo machine');
  expect(slot.getByText(copy.ru.changes).closest('details')!.open).toBe(false);
  expect(slot.getByText(copy.ru.noChanges)).toBeTruthy();
 });
});
