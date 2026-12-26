// The only check of addresses that a call asks the browser to open, for both kinds of BrowserOS servers.
import { hostname, networkInterfaces } from 'node:os';

export class ArgumentError extends Error {}
/** The browser host as seen from itself: its own names and addresses, and the ports closed there. */
export type Local = {names:string[]; addresses:string[]; ports:ReadonlySet<number>};

const localNames=['localhost','localhost.localdomain','ip6-localhost','ip6-loopback'];
const metadataNames=['metadata','metadata.google.internal','metadata.goog','instance-data','instance-data.ec2.internal'];
// Fixed service addresses of cloud providers outside the link-local range.
const metadataAddresses=['100.100.100.200','168.63.129.16','fd00:ec2::254','fd20:ce::254'];

/** An address as eight groups; IPv4 becomes its mapped form. Null for a name. */
function groups(host:string):number[]|null {
  const v4=/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if(v4) {
    const [a,b,c,d]=v4.slice(1).map(Number) as [number,number,number,number];
    return [0,0,0,0,0,0xffff,a*256+b,c*256+d];
  }
  if(!host.includes(':'))return null;
  // The URL parser shortens the address and turns a dotted tail into groups.
  let text:string;
  try{text=new URL(`http://[${host.replace(/%.*$/,'')}]/`).hostname.slice(1,-1);}catch{return null;}
  const [left,right]=text.split('::') as [string,string?];
  const read=(part:string)=>part ? part.split(':').map(item=>parseInt(item,16)) : [];
  const head=read(left), tail=right===undefined ? [] : read(right);
  return [...head,...Array<number>(8-head.length-tail.length).fill(0),...tail];
}
/** The IPv4 address that an IPv6 address carries: mapped, compatible, translated or 6to4. */
function embedded(g:number[]):[number,number]|null {
  const zero=(from:number,to:number)=>g.slice(from,to).every(item=>item===0);
  if(zero(0,5) && g[5]===0xffff || zero(0,4) && g[4]===0xffff && g[5]===0)return [g[6]!,g[7]!];
  if(zero(0,6) && (g[6]!==0 || g[7]!>1))return [g[6]!,g[7]!];
  if(g[0]===0x64 && g[1]===0xff9b && (zero(2,6) || g[2]===1))return [g[6]!,g[7]!];
  if(g[0]===0x2002)return [g[1]!,g[2]!];
  return null;
}
const canonical=(host:string)=>{const g=groups(host);if(!g)return null;return (embedded(g) ?? g).join();};

export function localHost(ports:Iterable<number>):Local {
  return {names:[hostname()],addresses:Object.values(networkInterfaces()).flatMap(list=>list ?? []).map(item=>item.address),ports:new Set(ports)};
}

function closed(url:URL,local:Local):'service'|'port'|null {
  // The URL parser has already turned decimal, octal, hexadecimal and escaped forms into the usual one.
  const host=url.hostname.replace(/^\[|\]$/g,'').replace(/\.+$/,'').toLowerCase();
  const g=groups(host);
  let own:boolean;
  if(g) {
    const v4=embedded(g);
    if(v4 ? v4[0]===0xa9fe : (g[0]! & 0xffc0)===0xfe80)return 'service';
    if(metadataAddresses.some(item=>canonical(item)===canonical(host)))return 'service';
    const first=v4 ? v4[0]>>8 : -1;
    own=first===127 || first===0 || g.slice(0,7).every(item=>item===0) && g[7]!<=1 || local.addresses.some(item=>canonical(item)===canonical(host));
  } else {
    if(metadataNames.includes(host))return 'service';
    own=localNames.includes(host) || host.endsWith('.localhost') || local.names.some(name=>{
      const full=name.toLowerCase().replace(/\.+$/,''), short=full.split('.')[0]!;
      return [full,short,`${short}.local`].includes(host);
    });
  }
  return own && local.ports.has(Number(url.port) || (url.protocol==='https:' ? 443 : 80)) ? 'port' : null;
}

/** Only websites: browser pages and local files would open the browser itself to page tools. */
export function address(url:string,tool:string,local:Local):string {
  // The parsed form is sent, so that the browser cannot read the address differently.
  let parsed:URL;
  try{parsed=new URL(url);}catch{throw new ArgumentError(`${tool}: write the whole address, such as https://example.com/`);}
  if(parsed.href==='about:blank')return parsed.href;
  if(!['http:','https:'].includes(parsed.protocol)) {
    // `localhost:3000` parses as a scheme and a path.
    const hint=/^\s*(localhost|[\w-]+(\.[\w-]+)+):\d+([/?#]|\s*$)/i.test(url) ? '. Write http:// in front of the address, such as http://localhost:3000/' : '';
    throw new ArgumentError(`${tool} refuses ${parsed.protocol} URLs; only http(s) is allowed${hint}`);
  }
  const reason=closed(parsed,local);
  if(reason==='service')throw new ArgumentError(`${tool} refuses link-local and cloud metadata addresses`);
  if(reason==='port')throw new ArgumentError(`${tool} refuses this port of the browser host: it belongs to BB or BrowserOS. Other local ports are open; the closed ones are listed in the plugin settings`);
  return parsed.href;
}

/** Checks every address in the arguments and returns them in the parsed form. */
export function checkedAddresses(tool:string,args:Record<string,unknown>,local:Local):Record<string,unknown> {
  const check=(value:unknown,name:string)=>{
    if(typeof value!=='string')throw new ArgumentError(`${name}: url must be text`);
    return address(value,name,local);
  };
  const checked={...args};
  // An empty address means none. Every tool is covered, whatever a BrowserOS version does with the field.
  if(args.url!=null && args.url!=='')checked.url=check(args.url,tool==='tabs' ? 'tabs new' : tool);
  if(Array.isArray(args.destinations))checked.destinations=args.destinations.map(item=>({...item,url:check(item?.url,tool)}));
  return checked;
}

/** The setting is a list of ports; a wrong entry must not open a port silently. */
export function parsePorts(raw:string):number[] {
  return raw.split(/[\s,]+/).filter(Boolean).map(item=>{
    const port=/^\d{1,5}$/.test(item) ? Number(item) : 0;
    if(port<1 || port>65535)throw new Error('Invalid closed local ports setting: use port numbers separated by commas');
    return port;
  });
}
