import {expect,it,vi} from 'vitest';
import {agyKeyReady,type RunProgram} from './agy-key-host.js';

/** The parts of the answer of macOS 15 that matter. */
const session=(...keys:string[])=>`<plist version="1.0"><dict><key>IOConsoleUsers</key><array><dict>${keys.map(key=>`\n\t<key>${key}</key>\n\t<true/>`).join('')}</dict></array></dict></plist>`;
const OPEN=session('kCGSSessionOnConsoleKey','kCGSessionLoginDoneKey'),LOCKED=session('CGSSessionScreenIsLocked','kCGSSessionOnConsoleKey','kCGSessionLoginDoneKey');
const mac=(screen:string,agent:number,code=0)=>vi.fn<RunProgram>(async program=>program==='/usr/sbin/ioreg'?{code,stdout:screen}:{code:agent,stdout:''});

it.each([
  ['the screen is unlocked',OPEN,1,0,true],['the screen is locked',LOCKED,1,0,false],['the agent holds a key',LOCKED,0,0,true],
  ['there is no agent',LOCKED,2,0,false],['nobody is logged in',session(),1,0,false],['the screen is unknown',OPEN,1,1,false],
])('when %s',async(_name,screen,agent,code,ready)=>expect(await agyKeyReady('darwin',mac(screen,agent,code))).toBe(ready));
it('only reads',async()=>{
  const program=mac(LOCKED,1);
  await agyKeyReady('darwin',program);
  expect(program.mock.calls).toEqual([['/usr/sbin/ioreg',['-n','Root','-d1','-a']],['/usr/bin/ssh-add',['-l']]]);
});
it('does not ask elsewhere, and passes on that a program is missing',async()=>{
  const program=mac(LOCKED,1);
  expect(await agyKeyReady('linux',program)).toBe(true);expect(program).not.toHaveBeenCalled();
  await expect(agyKeyReady('darwin',async()=>{throw Error('missing');})).rejects.toThrow('missing');
});
