import {expect,it,onTestFinished,vi} from 'vitest';
import {createFakePluginHost} from '@get-bb/plugin-sdk/testing';
import {setupControl} from './control-server';
import {rulesSource} from './catalog-server';

it('reads cached snapshots by project; failed refresh preserves the sample time',async()=>{
  const read=vi.fn().mockResolvedValue({state:'ok',summary:'rules',revision:'abc'});
  const spawn=vi.fn();
  const {bb,harness}=createFakePluginHost({sdk:{threads:{spawn}}});
  onTestFinished(()=>harness.dispose());
  setupControl(bb,async()=>{},read,async()=>{});
  const input={projectId:'alpha',action:'rules'};
  const call=(method:string,target=input)=>harness.behavior.callRpc(method,target);
  const sample=await call('controlCheck');
  expect(sample).toMatchObject({unavailable:false,last:{reading:{revision:'abc'}}});
  read.mockRejectedValue(Error('offline'));
  expect(await call('controlCheck')).toEqual({...sample as object,unavailable:true});
  expect(await call('controlStatus',{...input,projectId:'beta'})).toEqual({last:null,unavailable:false});
  expect(read).toHaveBeenCalledTimes(2);
  expect(spawn).not.toHaveBeenCalled();
  await expect(call('controlCheck',{...input,path:'override'} as typeof input)).rejects.toThrow();
});

it('inspects memory only by project and reports offline without losing last reading',async()=>{
  const state={projectId:'alpha',status:'linked',access:'available',read:true,mappingRevision:'rev'};
  const owner=vi.fn().mockResolvedValue(state);
  const {bb,harness}=createFakePluginHost({sdk:{plugins:{callRpc:owner}}});
  onTestFinished(()=>harness.dispose());
  setupControl(bb,async()=>{},vi.fn(),async()=>{});
  const input={projectId:'alpha',action:'memory'};
  const before=await harness.behavior.callRpc('controlCheck',input);
  expect(before).toMatchObject({unavailable:false,last:{reading:{revision:'rev'}}});
  expect(owner).toHaveBeenCalledWith(expect.objectContaining({pluginId:'oxi-memory',method:'memoryInspect',input:{projectId:'alpha'}}));
  owner.mockRejectedValue(Error('offline'));
  expect(await harness.behavior.callRpc('controlCheck',input)).toEqual({...before as object,unavailable:true});
});

it('routes rules only to a unique project source owned by the configured host',async()=>{
  const sources=[{hostId:'remote',path:'remote-root'}];
  const project={id:'alpha',sources};
  expect(()=>rulesSource(project,'alpha','local')).toThrow();
  sources.push({hostId:'local',path:'local-root'});
  expect(rulesSource(project,'alpha','local')).toBe('local-root');
  expect(()=>rulesSource(project,'beta','local')).toThrow();
  sources.push({hostId:'local',path:'another-root'});
  expect(()=>rulesSource(project,'alpha','local')).toThrow();
});
