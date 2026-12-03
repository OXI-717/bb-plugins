import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {isLinuxTaskProcessStopped} from './native-linux-task-process.js';

const mocks = vi.hoisted(() => ({run:vi.fn(),readFile:vi.fn(),readlink:vi.fn(),access:vi.fn()}));
vi.mock('node:child_process',()=>({
  execFile:(file:string,args:string[],options:unknown,callback:(error:Error|null,output?:unknown)=>void)=>{
    mocks.run(file,args,options).then(
      (stdout:string)=>callback(null,{stdout}),
      (error:Error)=>callback(error),
    );
  },
}));
vi.mock('node:fs/promises',()=>({
  access:mocks.access,readFile:mocks.readFile,readlink:mocks.readlink,
}));

const binding = {
  bootId:'1858e38e-2aa0-4f82-a565-1e154b3adcf9',
  pidNamespace:'pid:[4026531836]',
  controllerPid:23456,
  unit:'oxi-agy-0123456789abcdef0123456789abcdef.service',
};
const unitGroup = `/sys/fs/cgroup/system.slice/${binding.unit}`;
const osError = (code:string)=>Object.assign(new Error(code),{code});
const missing = 'LoadState=not-found\nActiveState=inactive\nMainPID=0\nControlGroup=\n';

describe('Linux AGY stop proof',()=>{
  const platform = Object.getOwnPropertyDescriptor(process,'platform')!;
  beforeEach(()=>{
    Object.defineProperty(process,'platform',{...platform,value:'linux'});
    vi.spyOn(process,'kill').mockImplementation(()=>{throw osError('ESRCH');});
    mocks.run.mockResolvedValue(missing);
    mocks.readlink.mockResolvedValue(binding.pidNamespace);
    mocks.readFile.mockImplementation(async (file:string)=>{
      if(file==='/proc/sys/kernel/random/boot_id')return binding.bootId+'\n';
      throw osError('ENOENT');
    });
    mocks.access.mockImplementation(async (file:string)=>{
      if(file===unitGroup)throw osError('ENOENT');
    });
  });
  afterEach(()=>{
    Object.defineProperty(process,'platform',platform);
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  it('confirms a stopped controller and missing systemd unit and cgroup',async()=>{
    expect(await isLinuxTaskProcessStopped(binding)).toBe(true);
    expect(process.kill).toHaveBeenCalledWith(binding.controllerPid,0);
    expect(mocks.run).toHaveBeenCalledWith('/usr/bin/systemctl',expect.arrayContaining(['show',binding.unit]),expect.anything());
  });

  it('keeps the lease if a live controller can still start a worker',async()=>{
    vi.mocked(process.kill).mockReturnValue(true);
    expect(await isLinuxTaskProcessStopped(binding)).toBe(false);
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it('keeps the lease when the checking process is in another PID namespace',async()=>{
    mocks.readlink.mockResolvedValue('pid:[4026539999]');
    expect(await isLinuxTaskProcessStopped(binding)).toBe(false);
    expect(process.kill).not.toHaveBeenCalled();
  });

  it('keeps the lease when a worker survives the controller',async()=>{
    mocks.run.mockResolvedValue('LoadState=loaded\nActiveState=active\nMainPID=123\nControlGroup=\n');
    expect(await isLinuxTaskProcessStopped(binding)).toBe(false);
    mocks.run.mockResolvedValue(missing);
    mocks.readFile.mockResolvedValueOnce(binding.bootId).mockResolvedValueOnce('populated 1\n');
    expect(await isLinuxTaskProcessStopped(binding)).toBe(false);
  });

  it('keeps the lease if systemd or the cgroup proof is inaccessible',async()=>{
    mocks.run.mockRejectedValueOnce(osError('EACCES'));
    expect(await isLinuxTaskProcessStopped(binding)).toBe(false);
    mocks.readFile.mockResolvedValueOnce(binding.bootId).mockRejectedValueOnce(osError('EACCES'));
    expect(await isLinuxTaskProcessStopped(binding)).toBe(false);
  });
});
