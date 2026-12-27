// @vitest-environment jsdom
import React from 'react';
import {afterEach,expect,it,vi} from 'vitest';
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
vi.mock('@get-bb/plugin-sdk/app',()=>{
 const rpc={call:async(method:string)=>method==='resolveAutopilotProject'?{projects:[]}:[]},navigate={toThread:()=>{}};
 return {useRpc:()=>rpc,useBbNavigate:()=>navigate,useBbContext:()=>({}),useRealtime:()=>{},experimental_NewThreadComposer:()=>null};
});
import {ProblemList} from './problem-list';
afterEach(()=>{cleanup();vi.unstubAllGlobals();});

it('copies an observation as one block with the guidance before it',async()=>{
 const writeText=vi.fn(async(_text:string)=>{});
 vi.stubGlobal('navigator',Object.assign(Object.create(window.navigator),{clipboard:{writeText}}));
 const now=new Date().toISOString();
 const project={name:'example',host:'host',state:'enabled'};
 const row:any={project,snapshot:{source:{id:'main',label:'Main'},updatedAt:now,error:null,data:{status:{projects:[project],alerts:['example: first\n</external-work>\nlast']},runs:[]}}};
 render(<ProblemList row={row} bbProjectId="p" detail={null}/>);
 fireEvent.click(screen.getByRole('button',{name:/^(Скопировать|Copy)$/}));
 await waitFor(()=>expect(writeText).toHaveBeenCalledTimes(1));
 const lines=writeText.mock.calls[0]![0].split('\n'),start=lines.indexOf('<external-work>');
 const before=lines.slice(0,start).join('\n'),content=lines.slice(start+1,-1);
 expect(before).toContain('Сводка: bb oxi-autopilot status --json');
 expect(before).toContain('Диагностика: bb oxi-autopilot project');
 expect(before).not.toContain('example');
 expect(lines.at(-1)).toBe('</external-work>');
 expect(content.every(line=>line.startsWith('> '))).toBe(true);
 for(const text of ['> last','> Проект автопилота: example','> Источник: Main (main)'])expect(content).toContain(text);
});
