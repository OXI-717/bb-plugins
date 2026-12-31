import {BlockList} from 'node:net';
import type {Reader} from './passive-state.js';
import {PROVIDER_NETWORKS} from './provider-networks.js';

const HAPP_SERVICE=/^\*?\s*\(Connected\)\s+([0-9A-Fa-f-]{36})\s+VPN \(su\.ffg\.happ\.plus\)\s/gm;
// The path must follow the start time, so another program cannot carry it in its own path.
const HAPP_TUNNEL=/^\s*[1-9][0-9]*\s+\S+\s+\S+\s+[0-9]+\s+[0-9:]+\s+[0-9]{4}\s+\/Applications\/Happ\.app\/Contents\/PlugIns\/Tunnel\.appex\/Contents\/MacOS\/Tunnel\s*$/;
// macOS shows the services of a user only inside the graphical session of that user. A BB host
// daemon that runs as a system service gets the heading alone.
const NO_SERVICES=/^Available network connection services in the current set \(\*=enabled\):\s*$/;
// A file name in this output starts with a slash, so a file cannot look like the socket.
const UTUN_SOCKET=/^n\[ctl com\.apple\.net\.utun_control id [0-9]+ unit ([0-9]+)\]$/gm;
// Bits 1 and 2 say that the agent is registered and active. The description holds the name the user gave.
const VPN_AGENT=/^\s+agent domain:NetworkExtension type:VPN flags:(0x[0-9a-f]+) desc:/m;

type Family='ipv4'|'ipv6';
type Route={family:Family;address:string;prefix:number;scoped:boolean;netif:string};

/** One line of `netstat -rn`. It writes 10/8 as `10` and 192.0.2.0/24 as `192.0.2`. */
function parseRoute(line:string,family:Family):Route {
  const [destination,,flags,netif]=line.trim().split(/\s+/);
  if(!destination||!flags||!netif||!/^[A-Za-z0-9]+$/.test(flags))throw Error('Unreadable route');
  // `I` binds a route to sockets that chose its interface; `i` means something else.
  const rest={family,scoped:flags.includes('I'),netif};
  if(destination==='default')return {...rest,address:family==='ipv4'?'0.0.0.0':'::',prefix:0};
  const [network='',mask]=destination.replace(/%[^/]+/,'').split('/');
  if(mask!==undefined&&!/^[0-9]{1,3}$/.test(mask))throw Error('Unreadable route');
  if(family==='ipv6')return {...rest,address:network,prefix:mask===undefined?128:Number(mask)};
  const octets=network.split('.');
  return {...rest,address:[...octets,'0','0','0'].slice(0,Math.max(4,octets.length)).join('.'),prefix:mask===undefined?octets.length*8:Number(mask)};
}
function parseRoutes(table:string):Route[] {
  const routes:Route[]=[];
  const seen=new Set<Family>();
  let family:Family|null=null;
  for(const line of table.split(/\r?\n/)){
    if(/^Internet6?:\s*$/.test(line)){family=line.startsWith('Internet6')?'ipv6':'ipv4';seen.add(family);continue;}
    if(!family||!line.trim()||/^Destination\s+Gateway\s/.test(line))continue;
    routes.push(parseRoute(line,family));
  }
  if(seen.size!==2)throw Error('Incomplete route table');
  return routes;
}

const providers=new BlockList();
for(const [address,prefix,family] of PROVIDER_NETWORKS)providers.addSubnet(address,prefix,family);
/** Two networks overlap only when one of them contains the first address of the other. */
function reachesProvider({address,prefix,family}:Route):boolean {
  const route=new BlockList();
  route.addSubnet(address,prefix,family);
  return providers.check(address,family)||PROVIDER_NETWORKS.some(([network,,kind])=>kind===family&&route.check(network,kind));
}
/**
 * Whether ordinary traffic to every known provider network enters the tunnel, in both
 * families. A default route covers every network, so an IPv6 default elsewhere fails too.
 */
export function providersUseTunnel(table:string,tunnel:string):boolean {
  const routes=parseRoutes(table).filter(route=>!route.scoped);
  return routes.some(({family,prefix,netif})=>family==='ipv4'&&prefix===0&&netif===tunnel)&&
    !routes.some(route=>route.netif!==tunnel&&reachesProvider(route));
}

/** The connected service of Happ, when it is primary and has this tunnel. */
async function primaryService(read:Reader,list:string,tunnel:string):Promise<string|null> {
  const services=[...list.matchAll(HAPP_SERVICE)];
  const service=services[0]?.[1];
  if(!service||services.length!==1)return null;
  const status=await read('/usr/sbin/scutil',['--nc','status',service]);
  // The indentation tells the tunnel of the service from the interfaces of its excluded routes.
  const ipv4=/^ {2}IPv4 : <dictionary> \{\r?\n([\s\S]*?)^ {2}\}/m.exec(status)?.[1]??'';
  if(!/^Connected\r?\n/.test(status)||!/^ {2}Status : 2\r?$/m.test(status)||!/^ {2}IsPrimaryInterface : 1\r?$/m.test(status)||
    /^ {4}InterfaceName : (utun[0-9]+)\r?$/m.exec(ipv4)?.[1]!==tunnel)return null;
  return service;
}
/**
 * The tunnel process of Happ, when it holds this tunnel itself. For a session that cannot see VPN
 * services. The kernel names the control socket of every tunnel: its unit is the number of the
 * interface plus one. The interface must also be an active VPN of NetworkExtension.
 */
async function tunnelHolder(read:Reader,pid:string,tunnel:string):Promise<string|null> {
  const [files,link]=await Promise.all([
    read('/usr/sbin/lsof',['-nP','-a','-p',pid,'-Fn']),
    read('/sbin/ifconfig',['-v',tunnel]),
  ]);
  const units=[...files.matchAll(UTUN_SOCKET)];
  if(!files.startsWith('p'+pid+'\n')||units.length!==1||'utun'+(Number(units[0]![1])-1)!==tunnel||
    (Number(VPN_AGENT.exec(link)?.[1]??0)&3)!==3)return null;
  return 'process';
}

/** Happ owns the tunnel, and no known provider network bypasses it. Null when that is not certain. */
export async function happSnapshot(read:Reader,tunnel:string,processes:string) {
  const cores=processes.split('\n').filter(line=>HAPP_TUNNEL.test(line));
  if(cores.length!==1)return null;
  const core=cores[0]!.trim();
  const list=await read('/usr/sbin/scutil',['--nc','list']);
  const owner=NO_SERVICES.test(list)?await tunnelHolder(read,core.split(/\s/)[0]!,tunnel):await primaryService(read,list,tunnel);
  if(!owner)return null;
  if(!providersUseTunnel(await read('/usr/sbin/netstat',['-rn']),tunnel))return null;
  return {source:'happ' as const,epoch:owner+'|'+core,tunnel};
}
