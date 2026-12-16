// @vitest-environment jsdom
import React from 'react';
import {expect,it,vi} from 'vitest';
import {render,screen,fireEvent,act} from '@testing-library/react';
import {ControlPanel} from './control-view';
const {rpc}=vi.hoisted(()=>({rpc:{call:vi.fn()}}));
vi.mock('@get-bb/plugin-sdk/app',()=>({useRpc:()=>rpc}));
vi.mock('./work-actions',()=>({WorkActions:()=>null}));
it('keeps the previous sample on failure and discards late updates across project switches',async()=>{
  const sample={at:1700000000000,reading:{state:'ok',revision:'abc',summary:'First project'}};
  let finish!:()=>void;
  rpc.call.mockImplementation(async(method,{projectId,action})=>{
    if(projectId==='a' && action==='memory') {
      if(method==='controlCheck')await new Promise<void>(r=>{finish=r;});
      return {unavailable:true,last:sample};
    }
    return {unavailable:false,last:null};
  });
  const panel=render(<ControlPanel projectId="a" memoryEnabled/>);
  expect(await screen.findByText('Недоступен')).toBeTruthy();
  expect(panel.container.querySelector('time')?.dateTime).toBe(new Date(sample.at).toISOString());
  fireEvent.click(screen.getAllByRole('button',{name:'Проверить · 0 токенов'})[1]!);
  panel.rerender(<ControlPanel projectId="b" memoryEnabled/>);
  await act(async()=>finish());
  expect(screen.queryByText(/First project/)).toBeNull();
  expect(screen.queryByText('Недоступен')).toBeNull();
});
