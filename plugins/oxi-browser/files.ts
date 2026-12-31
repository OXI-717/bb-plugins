// Files that agents select on websites, and the plugin's own copies of downloads and PDF files.
// Reading happens on the machine of the thread, the copies stay on the browser host.
import { constants, type BigIntStats } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, open, readdir, readlink, realpath, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join, sep } from 'node:path';
import { ArgumentError } from './address.ts';

const MiB=1024*1024;
/**
 * All files of one `upload` call together. BrowserOS accepts requests of up to 4 MiB, and contents
 * grow by a third on the way; the rest is room for the script and the names.
 */
export const uploadLimit=3_000_000;
export const uploadSize=`${uploadLimit/1_000_000} MB`;
export const uploadCount=20;
/** The folder in the storage of a thread that `upload` reads. */
export const uploadFolder='browser-files';
export const keepDays=7;
/** Space for the plugin's copies: of one thread, and of all threads on the browser host. */
export const threadSpace=64*MiB, hostSpace=512*MiB;
/** Small and empty files also take a place, so the number of copies is limited too. */
export const threadCopies=200, hostCopies=1000;
/** A copy that a browser may still have to read is not removed to make space during this time. */
export const holdMinutes=60;

export type NamedFile={name:string;data:string};
/** A file already read, or the path of a copy that `download` or `pdf` returned. */
export type UploadItem=NamedFile|{own:string};
/** Also the list that travels between machines. */
export const reasonNames=['outside','nested','space','hidden','link','missing','kind','size','changed','unreadable','expired','storage'] as const;
export type Reason=typeof reasonNames[number];
export type ReadResult={files:NamedFile[]}|{refused:{reason:Reason;index:number}};

const how=`Copy the file into the folder ${uploadFolder} in the storage of this thread ($BB_THREAD_STORAGE/${uploadFolder}) and pass its name. A path that download or pdf returned in this thread also works.`;
const reasons:Record<Reason,string>={
  outside:`it is outside the files of this thread. ${how}`,
  hidden:'hidden files, hidden folders and ".." are not accepted. Copy the file under an ordinary name.',
  nested:`files in folders below ${uploadFolder} are not accepted. Copy the file directly into ${uploadFolder} and pass its name.`,
  space:`the browser host has no space for more files now. Files selected within the last ${holdMinutes} minutes are kept until the website has read them; try again later.`,
  link:'links are not accepted. Copy the file itself.',
  missing:`there is no such file. ${how}`,
  kind:'it is not an ordinary file. Pass each file by name; folders are not accepted.',
  size:`all files of one call may have up to ${uploadSize} together. Use smaller files or separate calls.`,
  changed:'it changed while it was read. Wait until it is complete and try again.',
  unreadable:'it cannot be read.',
  expired:`the plugin no longer has this copy. Download or print it again. ${how}`,
  storage:'this thread has no storage folder that the plugin can read. Only paths that download or pdf returned in this thread work here.',
};
/** Without a storage folder nothing can be copied there, so these two reasons must not advise it. */
const withoutStorage:Partial<Record<Reason,string>>={
  outside:reasons.storage,
  expired:'the plugin no longer has this copy. Download or print it again.',
};
/** The place in the list names the file, so that no path is repeated. */
export const refusal=(reason:Reason,index:number,count:number,storage=true)=>
  new ArgumentError(`upload: ${count>1 ? `file ${index+1} of ${count}` : 'the file'} was not accepted: ${(storage ? null : withoutStorage[reason]) ?? reasons[reason]} Nothing was selected.`);

export class Refused extends Error {
  readonly reason:Reason;
  constructor(reason:Reason){super(reason);this.reason=reason;}
}
const code=(e:unknown)=>(e as NodeJS.ErrnoException)?.code;
const failed=(e:unknown):Refused=>e instanceof Refused ? e
  : new Refused(['ENOENT','ENOTDIR'].includes(code(e)!) ? 'missing' : code(e)==='ELOOP' ? 'link' : 'unreadable');

/** The names given to `upload`. */
export function uploadList(args:Record<string,unknown>):string[] {
  const files=args.files ?? (args.file==null ? null : [args.file]);
  if(!Array.isArray(files) || files.some(item=>typeof item!=='string' || !item))throw new ArgumentError(`upload: provide file or files as text: the name of a file in the folder ${uploadFolder} of this thread, or a path that download or pdf returned.`);
  if(files.length>uploadCount)throw new ArgumentError(`upload: up to ${uploadCount} files are accepted in one call. Nothing was selected.`);
  return files as string[];
}

/** The name inside the upload folder, or null for a path to somewhere else. */
export function folderName(file:string,storageRoot:string|null):string|null {
  if(/^([\\/]|[A-Za-z]:[\\/])/.test(file)) {
    for(const slash of ['/','\\']) {
      const folder=`${storageRoot?.replace(/[\\/]+$/,'')}${slash}${uploadFolder}${slash}`;
      if(storageRoot && file.startsWith(folder))return file.slice(folder.length);
    }
    return null;
  }
  const name=file.replace(/^(\.\/)+/,'');
  return name.startsWith(uploadFolder+'/') ? name.slice(uploadFolder.length+1) : name;
}

const same=(a:BigIntStats,b:BigIntStats)=>a.ino===b.ino && a.dev===b.dev;
/**
 * Reads the ordinary file `parent/folder/name`. The folder and the file are compared before and after
 * the reading. On Linux the system also confirms the place of the opened file.
 */
async function readInside(parent:string,folder:string,name:string,limit:number):Promise<Buffer> {
  try {
    if(name.startsWith('.'))throw new Refused('hidden');
    if(name.includes('\0'))throw new Refused('missing');
    const base=join(await realpath(parent),folder), path=join(base,name);
    const inBase=await lstat(base,{bigint:true});
    if(inBase.isSymbolicLink())throw new Refused('link');
    const named=await lstat(path,{bigint:true});
    if(named.isSymbolicLink())throw new Refused('link');
    if(!named.isFile())throw new Refused('kind');
    const file=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW ?? 0)|(constants.O_NONBLOCK ?? 0));
    try {
      const before=await file.stat({bigint:true});
      if(!before.isFile())throw new Refused('kind');
      // A second name of the same file may lie anywhere.
      if(before.nlink>1n)throw new Refused('link');
      if(before.size>BigInt(limit))throw new Refused('size');
      const check=async()=>{
        if(process.platform==='linux' && await readlink(`/proc/self/fd/${file.fd}`).catch(()=>null)!==path)throw new Refused('changed');
        const [real,folderNow,fileNow]=[await realpath(base),await lstat(base,{bigint:true}),await lstat(path,{bigint:true})];
        if(real!==base || !same(folderNow,inBase) || !same(fileNow,before) || !same(named,before))throw new Refused('changed');
      };
      await check();
      const size=Number(before.size), data=Buffer.alloc(size+1); let length=0;
      for(;;) {
        const {bytesRead}=await file.read(data,length,data.length-length,length);
        length+=bytesRead; if(!bytesRead || length>size)break;
      }
      const after=await file.stat({bigint:true});
      if(length!==size || after.size!==before.size || after.mtimeNs!==before.mtimeNs || after.ctimeNs!==before.ctimeNs)throw new Refused('changed');
      await check();
      return data.subarray(0,size);
    } finally {await file.close();}
  } catch(e) {throw failed(e);}
}

/** Runs on the machine of the thread. Either all files are returned or none. */
export async function readThreadFiles(storageRoot:string,names:string[]):Promise<ReadResult> {
  const files:NamedFile[]=[]; let left=uploadLimit;
  for(const [index,name] of names.entries()) {
    try {
      const parts=name.split(sep==='\\' ? /[\\/]/ : '/').filter(part=>part!=='' && part!=='.');
      if(!parts.length)throw new Refused('missing');
      if(parts.some(part=>part.startsWith('.')))throw new Refused('hidden');
      if(parts.length>1)throw new Refused('nested');
      const data=await readInside(storageRoot,uploadFolder,parts[0]!,left);
      left-=data.length; files.push({name:parts[0]!,data:data.toString('base64')});
    } catch(e) {return {refused:{reason:failed(e).reason,index}};}
  }
  return {files};
}

/** A name from a website or a tool as one ordinary file name. */
export function plainName(name:unknown,fallback:string):string {
  const last=String(name ?? '').split(/[\\/]/).at(-1)!.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,'_').trim().replace(/^\.+/,'_');
  if(!last)return fallback;
  const dot=last.lastIndexOf('.'), end=dot>0 && last.length-dot<=20 ? last.slice(dot) : '';
  // Cut first: the loop below is slow for a very long name.
  let start=(end ? last.slice(0,dot) : last).slice(0,240).replace(/[\ud800-\udbff]$/,'');
  while(Buffer.byteLength(start+end)>240)start=[...start].slice(0,-1).join('');
  return start+end;
}

const uuid=/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
type Slot={dir:string;key:string;size:number;time:number;upload:boolean};
/** An empty file that marks a copy made for `upload`. No kept file has a name with a leading dot. */
const uploadMark='.upload';
// All threads of the plugin share one worker, so the space is counted by one call at a time.
let turn:Promise<unknown>=Promise.resolve();
/** Folders whose file is still being written. They are counted, and may be removed, once the file is in place. */
const pending=new Set<string>();
const inTurn=<T>(job:()=>Promise<T>):Promise<T>=>{const next=turn.then(job);turn=next.catch(()=>{});return next;};

/** Private copies on the browser host: `files/<thread key>/<random ID>/<name>`. */
export class FileStore {
  private readonly root:string;
  private readonly dataDir:string;
  private readonly most:{thread:number;host:number};
  constructor(dataDir:string,most={thread:threadCopies,host:hostCopies}){this.dataDir=dataDir;this.root=join(dataDir,'files');this.most=most;}

  /** An empty private folder for one file. */
  async slot(key:string):Promise<string> {
    const dir=join(this.root,key,randomUUID());
    pending.add(dir);
    try {await mkdir(dir,{recursive:true,mode:0o700});} catch(e) {pending.delete(dir);throw e;}
    return dir;
  }
  /** Gives the only file of a slot its name. Null, and no file, if it is not an ordinary file or too large. */
  async settle(dir:string,name:string):Promise<{path:string;bytes:number}|null> {
    return await this.place(dir,name).catch(()=>null);
  }
  private async place(dir:string,name:string):Promise<{path:string;bytes:number}> {
    try {
      const incoming=join(dir,'incoming'), info=await lstat(incoming);
      if(!info.isFile() || info.size>threadSpace)throw new Error('not kept');
      await chmod(incoming,0o600);
      const path=join(dir,name); await rename(incoming,path);
      if(!await this.clean({dir,size:info.size}))throw new Refused('space');
      return {path,bytes:info.size};
    } catch(e) {await this.drop(dir);throw e;}
  }
  async add(key:string,name:string,data:Buffer,upload=false):Promise<string> {
    const dir=await this.slot(key);
    try {
      if(upload)await writeFile(join(dir,uploadMark),'',{mode:0o600,flag:'wx'});
      await writeFile(join(dir,'incoming'),data,{mode:0o600,flag:'wx'});
    } catch(e) {await this.drop(dir);throw e;}
    return (await this.place(dir,name)).path;
  }
  /** Copies a file that BrowserOS has just saved. */
  async copy(key:string,name:string,from:string):Promise<{path:string;bytes:number}|null> {
    let dir:string|null=null;
    try {
      const info=await lstat(from);
      if(!info.isFile() || info.size>threadSpace)return null;
      dir=await this.slot(key);
      await copyFile(from,join(dir,'incoming'),constants.COPYFILE_EXCL);
    } catch {if(dir)await this.drop(dir);return null;}
    return await this.settle(dir,name);
  }
  /** Reads a copy of this thread. A path of another thread is refused before the disk is touched. */
  async read(key:string,path:string,limit:number):Promise<NamedFile> {
    const folder=join(this.root,key)+sep, parts=path.startsWith(folder) ? path.slice(folder.length).split(sep) : [];
    if(parts.length!==2 || !uuid.test(parts[0]!) || !parts[1])throw new Refused('outside');
    try {return {name:parts[1],data:(await readInside(this.root,join(key,parts[0]!),parts[1],limit)).toString('base64')};}
    catch(e) {const refused=failed(e);throw refused.reason==='missing' ? new Refused('expired') : refused;}
  }
  /** Removes a slot and the files in it, never a folder below it. */
  async drop(dir:string):Promise<void> {
    pending.delete(dir);
    try {
      for(const name of await readdir(dir))await unlink(join(dir,name)).catch(()=>{});
      await rmdir(dir); await rmdir(dirname(dir));
    } catch {/* Another file is still there, or the folder is already gone. */}
  }
  private async slots():Promise<Slot[]> {
    const found:Slot[]=[];
    const list=(dir:string)=>readdir(dir,{withFileTypes:true}).catch(()=>[]);
    for(const thread of await list(this.root))if(thread.isDirectory() && /^[0-9a-f]{64}$/.test(thread.name))
      for(const item of await list(join(this.root,thread.name)))if(item.isDirectory() && uuid.test(item.name)) {
        const dir=join(this.root,thread.name,item.name); let size=0;
        try {
          // A copied file may keep an old time; its folder has the time of the copy.
          const time=(await lstat(dir)).mtimeMs;
          const names=await readdir(dir);
          for(const name of names)size+=(await lstat(join(dir,name))).size;
          found.push({dir,key:thread.name,size,time,upload:names.includes(uploadMark)});
        } catch {/* Removed meanwhile. */}
      }
    return found.sort((a,b)=>a.time-b.time);
  }
  /**
   * Removes expired copies, then the oldest ones until the new file fits. Copies for `upload` go last,
   * and not within the first hour. False, and no copy but the new one is removed, if there is no space.
   * Only the plugin's own files.
   */
  clean(added:{dir:string;size:number}|null=null):Promise<boolean> {
    return inTurn(async()=>{
      const now=Date.now(), limit=now-keepDays*86_400_000, key=added && basename(dirname(added.dir));
      let kept:Slot[]=[], fits=true; const leaving:Slot[]=[];
      for(const slot of await this.slots()) {
        if(slot.dir===added?.dir || pending.has(slot.dir))continue;
        if(slot.time<limit)await this.drop(slot.dir); else kept.push(slot);
      }
      for(const [mine,space,copies] of [[true,threadSpace,this.most.thread],[false,hostSpace,this.most.host]] as const) {
        const counted=kept.filter(slot=>!mine || slot.key===key); let used=(added?.size ?? 0)+counted.reduce((sum,slot)=>sum+slot.size,0), count=(added ? 1 : 0)+counted.length;
        for(const slot of [...counted.filter(slot=>!slot.upload),...counted.filter(slot=>slot.upload && slot.time<now-holdMinutes*60_000)]) {
          if(used<=space && count<=copies)break;
          leaving.push(slot); used-=slot.size; count--; kept=kept.filter(item=>item!==slot);
        }
        if(used>space || count>copies)fits=false;
      }
      if(added && !fits)await this.drop(added.dir); else for(const slot of leaving)await this.drop(slot.dir);
      if(added)pending.delete(added.dir);
      // Versions before 0.1.10 kept PDF files of all threads here.
      const earlier=join(this.dataDir,'pdf');
      for(const name of await readdir(earlier).catch(()=>[] as string[]))if(/^page-\d+-[0-9a-f-]{36}\.pdf$/.test(name))
        try{if((await lstat(join(earlier,name))).mtimeMs<limit)await unlink(join(earlier,name));}catch{/* It waits for the next time. */}
      return fits;
    });
  }
}

/** The files of one `upload` call on the browser host. Either all of them are returned or none. */
export async function collect(store:FileStore,key:string,items:UploadItem[],storage=true):Promise<NamedFile[]> {
  const files:NamedFile[]=[]; let left=uploadLimit;
  for(const [index,item] of items.entries()) {
    let file:NamedFile;
    try {file='own' in item ? await store.read(key,item.own,Math.max(0,left)) : item;}
    catch(e) {throw refusal(failed(e).reason,index,items.length,storage);}
    left-=Buffer.byteLength(file.data,'base64');
    if(left<0)throw refusal('size',index,items.length);
    files.push(file);
  }
  return files;
}
