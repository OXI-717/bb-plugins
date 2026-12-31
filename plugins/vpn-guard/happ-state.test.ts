import {describe,expect,it,vi} from 'vitest';
import {judgeEvidence} from './remote-evidence.js';
import {evidenceSchema} from './contract.js';
import {providersUseTunnel} from './happ-state.js';
import {readPassiveState,selectVpnEvidence,type Reader,type VpnEvidence} from './passive-state.js';

const ID='11111111-2222-4333-8444-555555555555';
const OTHER='99999999-2222-4333-8444-555555555555';
const happService=(state='Connected',id=ID,name='Any name')=>`* (${state})      ${id} VPN (su.ffg.happ.plus) "${name}"                      [VPN:su.ffg.happ.plus]`;
const TAILSCALE_SERVICE=`* (Connected)      ${OTHER} VPN (io.tailscale.ipn.macsys) "Tailscale"                      [VPN:io.tailscale.ipn.macsys]`;
const services=(...lines:string[])=>['Available network connection services in the current set (*=enabled):',...lines,''].join('\n');
const status=({first='Connected',iface='utun6',primary=1,code=2}={})=>`${first}
Extended Status <dictionary> {
  ConnectionStatistics : <dictionary> {
    ConnectCount : 2
  }
  IPv4 : <dictionary> {
    Addresses : <array> {
      0 : 198.18.0.1
    }
    ExcludedRoutes : <array> {
      0 : <dictionary> {
        DestinationAddress : 198.51.100.0
        InterfaceName : utun9
        SubnetMask : 255.255.255.0
      }
    }
    InterfaceName : ${iface}
    Router : 198.18.0.1
  }
  IsPrimaryInterface : ${primary}
  NEStatus : 3
  Status : ${code}
}
`;
const ROUTES4=[
 'default            link#21            UCSg                utun6       ',
 'default            192.0.2.1          UGScIg                en0       ',
 '1.1.1.1            link#21            UHWIig              utun6       ',
 '8.8.8.8            192.0.2.1          UGHS                  en0       ',
 '10                 192.0.2.1          UGSc                  en0       ',
 '127                127.0.0.1          UCS                   lo0       ',
 '172.16/12          192.0.2.1          UGSc                  en0       ',
 '169.254            link#12            UCS                   en0      !',
 '192.0.2            link#12            UCS                   en0      !',
 '192.0.2.1          0:0:5e:0:53:1      UHLWIir               en0   1200',
];
const ROUTES6=[
 'default                                 fe80::%utun2                            UGcIg               utun2       ',
 '::1                                     ::1                                     UHL                   lo0       ',
 'fe80::%en0/64                           link#12                                 UCI                   en0       ',
 'ff02::%lo0/32                           ::1                                     UmCI                  lo0       ',
];
const table=(extra4:string[]=[],extra6:string[]=[],base4=ROUTES4)=>['Routing tables','','Internet:',
 'Destination        Gateway            Flags               Netif Expire',...base4,...extra4,'','Internet6:',
 'Destination                             Gateway                                 Flags               Netif Expire',...ROUTES6,...extra6,''].join('\n');
const TUNNEL=' 4321 Wed Nov 11 12:00:00 2026     /Applications/Happ.app/Contents/PlugIns/Tunnel.appex/Contents/MacOS/Tunnel';
// What a BB host daemon outside the graphical session sees: no services, but the files of its own user.
const files=({pid='4321',units=[7]}:{pid?:string;units?:number[]}={})=>[`p${pid}`,'fcwd','n/','ftxt','n/Applications/Happ.app/Contents/PlugIns/Tunnel.appex/Contents/MacOS/Tunnel',
 'f3','n','f4','n->0x1111111111111111',...units.flatMap((unit,index)=>[`f${5+index}`,`n[ctl com.apple.net.utun_control id 5 unit ${unit}]`]),
 'f7','n[ctl com.apple.netsrc id 7 unit 39]','f8','ncount=0, state=0xa','f10','n127.0.0.1:10808',''].join('\n');
const link=(tunnel='utun6',agent='\tagent domain:NetworkExtension type:VPN flags:0x3 desc:"VPN: Any name"\n')=>`${tunnel}: flags=8051<UP,POINTOPOINT,RUNNING,MULTICAST> mtu 1500 index 20
\teflags=4002080<TXSTART,NOAUTOIPV6LL,CHANNEL_DRV>
\txflags=4010004<NOAUTONX,IS_VPN,INBAND_WAKE_PKT>
\tinet 198.18.0.1 --> 198.18.0.1 netmask 0xffff0000
\tagent domain:Skywalk type:NetIf flags:0x8443 desc:"Userspace Networking"
\tagent domain:Skywalk type:FlowSwitch flags:0x4403 desc:"Userspace Networking"
${agent}\tlink quality: -1 (unknown)
\tstate availability: 0 (true)
`;
type Machine={files?:string;link?:string;route?:string;external?:string;ps?:string;list?:string;status?:string;table?:string;tailscale?:string;fail?:string};
function machine(options:Machine={}){
 const calls:string[][]=[];
 const read:Reader=async(file,args)=>{
  calls.push([file,...args]);
  if(options.fail&&[file,...args].join(' ').includes(options.fail))throw Error('command failed');
  if(file==='/sbin/route')return 'interface: '+(args.at(-1)==='default'?options.route??'utun6':options.external??options.route??'utun6');
  if(file==='/bin/ps')return options.ps??TUNNEL;
  if(file==='/usr/sbin/scutil')return args[1]==='list'?options.list??services(TAILSCALE_SERVICE,happService()):options.status??status();
  if(file==='/usr/sbin/netstat')return options.table??table();
  if(file==='/usr/sbin/lsof')return options.files??files();
  if(file==='/sbin/ifconfig'&&args[0]==='-v')return options.link??link(args[1]);
  if(file==='/sbin/ifconfig')return 'inet 100.80.1.2 --> 100.80.1.2';
  return options.tailscale??JSON.stringify({BackendState:'Stopped',Self:{TailscaleIPs:[]},ExitNodeStatus:null});
 };
 return {read,calls};
}
const observe=(options?:Machine)=>readPassiveState(machine(options).read,'darwin',()=>1000);
const TAILSCALE_EXIT=JSON.stringify({BackendState:'Running',Self:{TailscaleIPs:['100.80.1.2']},ExitNodeStatus:{ID:'example-exit',Online:true}});

describe('Happ on macOS',()=>{
 it('is accepted when its connected service owns the route, using only read commands',async()=>{
  const {read,calls}=machine();
  expect(await readPassiveState(read,'darwin',()=>1000)).toEqual({state:'connected',assurance:'system_ipv4',source:'happ',reason:'ok',updatedAt:1000,probeAt:null});
  const once=[['/sbin/route','-n','get','default'],['/sbin/route','-n','get','1.1.1.1'],['/bin/ps','-axo','pid=,lstart=,comm='],
   ['/usr/sbin/scutil','--nc','list'],['/usr/sbin/scutil','--nc','status',ID],['/usr/sbin/netstat','-rn']];
  expect(calls).toEqual([...once,...once]);
 });
 it('is found by its bundle whatever the service is called',async()=>{
  expect(await observe({list:services(happService('Connected',ID,'VPN (io.other.app) "x"'))})).toMatchObject({source:'happ'});
 });
 it.each<[string,Machine]>([
  ['the service is disconnected',{list:services(happService('Disconnected'))}],
  ['the status says that it is connecting',{status:status({first:'Connecting'})}],
  ['the extended status is not connected',{status:status({code:1})}],
  ['the service is not primary',{status:status({primary:0})}],
  ['the status is only a line',{status:'Connected\n'}],
  ['the default route is on another tunnel',{route:'utun7'}],
  ['the external route is outside',{external:'en0'}],
  ['the default route is not a tunnel',{route:'en0'}],
  ['the interface of an excluded route matches, but not the tunnel',{route:'utun9'}],
  ['another app is connected',{list:services(TAILSCALE_SERVICE)}],
  ['another service only has the bundle in its name',{list:services(TAILSCALE_SERVICE.replace('"Tailscale"',`"${happService()}"`))}],
  ['two Happ services are connected',{list:services(happService(),happService('Connected',OTHER))}],
  ['Tunnel belongs to another app',{ps:TUNNEL.replace('Happ.app','Other.app')}],
  ['another app carries the path of Tunnel in its own',{ps:TUNNEL.replace('/Applications','/tmp/x /Applications')}],
  ['only the window of Happ runs',{ps:' 4320 Wed Nov 11 12:00:00 2026     /Applications/Happ.app/Contents/MacOS/Happ'}],
  ['two tunnels of Happ run',{ps:TUNNEL+'\n'+TUNNEL.replace('4321','4322')}],
  ['the list of services fails',{fail:'--nc list'}],
  ['the status of the service fails',{fail:'--nc status'}],
  ['the route table fails',{fail:'netstat'}],
  ['the process list fails',{fail:'/bin/ps'}],
 ])('is unknown when %s',async(_name,options)=>{
  expect(await observe(options)).toEqual({state:'unknown',assurance:'invalid',reason:'invalid_evidence',updatedAt:null,probeAt:null});
 });
 it.each<[string,Machine]>([
  ['Happ restarts',{ps:TUNNEL.replace('4321 Wed Nov 11 12:00:00','4400 Wed Nov 11 12:01:00')}],
  ['Happ disconnects',{list:services(happService('Disconnected'))}],
  ['another Happ service connects',{list:services(happService('Connected',OTHER))}],
  ['the tunnel moves',{route:'utun7',status:status({iface:'utun7'}),table:table().replaceAll('utun6','utun7')}],
  ['a provider is excluded',{table:table(['104.16/13          192.0.2.1          UGSc                  en0       '])}],
 ])('is unknown when %s between the two observations',async(_name,later)=>{
  const before=machine(),after=machine(later);
  const read:Reader=(file,args)=>(before.calls.length<6?before:after).read(file,args);
  expect(await readPassiveState(read,'darwin',()=>1000)).toMatchObject({state:'unknown'});
  expect(after.calls.length).toBeGreaterThan(0);
 });
 it('is judged on the server like the other system evidence',async()=>{
  const evidence=await readPassiveState(machine().read,'darwin');
  expect(evidenceSchema.parse(evidence)).toEqual(evidence);
  const judge=(change:Partial<VpnEvidence>={})=>judgeEvidence({state:'connected',evidence:{...evidence,...change}}).state;
  expect(judge()).toBe('connected');
  expect(judge({updatedAt:Date.now()-11_000})).toBe('unknown');
  expect(judge({probeAt:Date.now()})).toBe('unknown');
 });
 it('does not replace the proof file of INCY',async()=>{
  const stored:VpnEvidence={state:'unknown',assurance:'invalid',reason:'probe_failed',updatedAt:null,probeAt:null};
  const passive=vi.fn(()=>observe());
  expect(await selectVpnEvidence(import.meta.filename,stored,passive)).toBe(stored);
  expect(await selectVpnEvidence(import.meta.filename+'.missing',stored,passive)).toMatchObject({source:'happ'});
 });
});

describe('Happ for a BB host outside the graphical session',()=>{
 const hidden=(options:Machine={})=>machine({list:services(),...options});
 const look=(options?:Machine)=>readPassiveState(hidden(options).read,'darwin',()=>1000);
 it('is accepted when its tunnel process holds the tunnel, using only read commands',async()=>{
  const {read,calls}=hidden();
  expect(await readPassiveState(read,'darwin',()=>1000)).toEqual({state:'connected',assurance:'system_ipv4',source:'happ',reason:'ok',updatedAt:1000,probeAt:null});
  const once=[['/sbin/route','-n','get','default'],['/sbin/route','-n','get','1.1.1.1'],['/bin/ps','-axo','pid=,lstart=,comm='],
   ['/usr/sbin/scutil','--nc','list'],['/usr/sbin/lsof','-nP','-a','-p','4321','-Fn'],['/sbin/ifconfig','-v','utun6'],['/usr/sbin/netstat','-rn']];
  expect(calls).toEqual([...once,...once]);
 });
 it.each<[string,Machine]>([
  ['another program holds the tunnel',{files:files({units:[]})}],
  ['Happ holds another tunnel',{files:files({units:[8]})}],
  ['the unit equals the number of the tunnel',{files:files({units:[6]})}],
  ['Happ holds two tunnels',{files:files({units:[7,8]})}],
  ['the files belong to another process',{files:files({pid:'43210'})}],
  ['the files cannot be seen',{files:''}],
  ['a file is named like the socket',{files:files({units:[]})+'f9\nn/tmp/[ctl com.apple.net.utun_control id 5 unit 7]\n'}],
  ['the tunnel is not a VPN of macOS',{link:link('utun6','')}],
  ['the VPN agent is not active',{link:link().replace('flags:0x3','flags:0x1')}],
  ['the VPN agent is not registered',{link:link().replace('flags:0x3','flags:0x2')}],
  ['the tunnel has the agent of another kind',{link:link().replace('NetworkExtension type:VPN','ids501 type:transport')}],
  ['the default route is on another tunnel',{route:'utun7'}],
  ['the default route is not a tunnel',{route:'en0'}],
  ['the external route is outside',{external:'en0'}],
  ['Happ is not running',{ps:''}],
  ['Tunnel belongs to another app',{ps:TUNNEL.replace('Happ.app','Other.app')}],
  ['two tunnels of Happ run',{ps:TUNNEL+'\n'+TUNNEL.replace('4321','4322')}],
  ['a provider is excluded',{table:table(['104.16/13          192.0.2.1          UGSc                  en0       '])}],
  ['IPv6 goes out past the tunnel',{table:table([],['default  fe80::1%en0  UGcg  en0'])}],
  ['the list is empty without its heading',{list:''}],
  ['the list names Happ as disconnected',{list:services(happService('Disconnected'))}],
  ['the list names only another service',{list:services(TAILSCALE_SERVICE)}],
  ['the list of services fails',{fail:'--nc list'}],
  ['the list of files fails',{fail:'lsof'}],
  ['the interface fails',{fail:'ifconfig -v'}],
  ['the route table fails',{fail:'netstat'}],
 ])('is unknown when %s',async(_name,options)=>{
  expect(await look(options)).toEqual({state:'unknown',assurance:'invalid',reason:'invalid_evidence',updatedAt:null,probeAt:null});
 });
 it.each<[string,Machine]>([
  ['Happ restarts',{ps:TUNNEL.replace('4321 Wed Nov 11 12:00:00','4400 Wed Nov 11 12:01:00'),files:files({pid:'4400'})}],
  ['the process number is used again',{ps:TUNNEL.replace('12:00:00','12:01:00')}],
  ['Happ lets the tunnel go',{files:files({units:[]})}],
  ['the tunnel moves',{route:'utun7',files:files({units:[8]}),table:table().replaceAll('utun6','utun7')}],
  ['the services become visible',{list:services(happService())}],
 ])('is unknown when %s between the two observations',async(_name,later)=>{
  const before=hidden(),after=hidden(later);
  const read:Reader=(file,args)=>(before.calls.length<7?before:after).read(file,args);
  expect(await readPassiveState(read,'darwin',()=>1000)).toMatchObject({state:'unknown'});
  expect(after.calls.length).toBeGreaterThan(0);
 });
 describe.each([
  ['AmneziaVPN','/Applications/AmneziaVPN.app/Contents/MacOS/AmneziaVPN-service'],
  ['OpenVPN Connect','/Library/Frameworks/OpenVPNConnect.framework/Versions/Current/usr/sbin/ovpnagent'],
 ])('next to %s',(_app,path)=>{
  const other=` 605 Wed Nov 11 11:00:00 2026     ${path}`,both=TUNNEL+'\n'+other;
  const moved=table().replaceAll('utun6','utun7');
  it.each<[string,Machine]>([
   ['it has the default route and Happ does not run',{ps:other,route:'utun7',table:moved,files:files({pid:'605',units:[8]})}],
   ['it has the default route and Happ keeps its own tunnel',{ps:both,route:'utun7',table:moved}],
   ['it has the default route and Happ keeps no tunnel',{ps:both,route:'utun7',table:moved,files:files({units:[]})}],
   ['its tunnel has no agent of macOS',{ps:both,route:'utun7',table:moved,link:link('utun7','')}],
   ['it takes the external route only',{ps:both,external:'utun7'}],
   ['it takes half of the addresses past Happ',{ps:both,table:table(['128.0/1            192.0.2.1          UGSc                utun7       '])}],
  ])('is unknown when %s',async(_name,options)=>{
   expect(await look(options)).toMatchObject({state:'unknown',reason:'invalid_evidence'});
  });
  it('accepts Happ while that service only waits',async()=>{
   expect(await look({ps:both})).toMatchObject({state:'connected',source:'happ'});
  });
 });
 it('still accepts a Tailscale exit next to a Happ that holds another tunnel',async()=>{
  expect(await look({route:'utun5',tailscale:TAILSCALE_EXIT})).toMatchObject({source:'tailscale',state:'connected'});
 });
});

describe('the other sources next to Happ',()=>{
 it('keeps INCY first and asks nothing about Happ',async()=>{
  const {read,calls}=machine({route:'utun244',ps:TUNNEL+'\n 1234 Wed Nov 11 12:00:00 2026 /Applications/incy.app/Contents/MacOS/incy'});
  expect(await readPassiveState(read,'darwin')).toMatchObject({source:'incy'});
  expect(calls.length).toBe(6);
 });
 it('asks nothing about Happ while its tunnel does not run',async()=>{
  const {read,calls}=machine({route:'utun5',ps:'',tailscale:TAILSCALE_EXIT});
  expect(await readPassiveState(read,'darwin')).toMatchObject({source:'tailscale'});
  expect(calls.some(([file])=>file==='/usr/sbin/scutil'||file==='/usr/sbin/netstat')).toBe(false);
 });
 it.each<[string,Machine]>([['disconnected',{list:services(happService('Disconnected'))}],['unreadable',{fail:'scutil'}]])('accepts a Tailscale exit while Happ is %s',async(_name,options)=>{
  expect(await observe({route:'utun5',tailscale:TAILSCALE_EXIT,...options})).toMatchObject({source:'tailscale',state:'connected'});
 });
});

describe('provider networks and the tunnel',()=>{
 const uses=(extra4:string[]=[],extra6:string[]=[])=>providersUseTunnel(table(extra4,extra6),'utun6');
 const route4=(to:string,flags='UGSc',netif='en0')=>`${to}  192.0.2.1  ${flags}  ${netif}`;
 const route6=(to:string,flags='UGc',netif='en0')=>`${to}  fe80::1%en0  ${flags}  ${netif}`;
 it('ignores exclusions that reach no provider',()=>{
  expect(uses()).toBe(true);
  expect(uses([route4('172.16/12'),route4('203.0.113.0/25'),route4('128.66')],[route6('2001:db8:1::/64')])).toBe(true);
 });
 it.each(['160.79.104/23','160.79.104.10','160.79','153.61.224/22','104.18.32.47','104.16/12','172.66.0.0/24','162.159.140.245/32','142.250/15','128.0/1','0/1','default'])('sees the exclusion of %s',to=>{
  expect(uses([route4(to)])).toBe(false);
 });
 it.each(['default','::/1','2000::/3','2606:4700::/32','2607:6bc0::10','2a00:1450:4000::/37'])('sees IPv6 traffic to %s outside',to=>{
  expect(uses([],[route6(to)])).toBe(false);
  expect(uses([],[route6(to,'UGc','utun3')])).toBe(false);
  expect(uses([],[route6(to,'UGc','utun6')])).toBe(true);
 });
 it('ignores a route bound to its own interface',()=>{
  expect(uses([route4('104.18.32.47','UHWIig')],[route6('default','UGcIg')])).toBe(true);
  expect(uses([route4('104.18.32.47','UHWig')])).toBe(false);
 });
 it.each([
  ['the IPv6 half is missing',table().split('Internet6:')[0]!],
  ['the default route is missing',table([],[],ROUTES4.slice(1))],
  ['it is empty',''],
 ])('does not trust a table when %s',(_name,text)=>{
  let result=false;
  try{result=providersUseTunnel(text,'utun6');}catch{/* An unreadable table is refused as well. */}
  expect(result).toBe(false);
 });
 it.each(['garbage','300.1/16  192.0.2.1  UGSc  en0','10/x  192.0.2.1  UGSc  en0','10/99  192.0.2.1  UGSc  en0'])('refuses an unreadable route %s',line=>{
  expect(()=>uses([line])).toThrow();
 });
});
