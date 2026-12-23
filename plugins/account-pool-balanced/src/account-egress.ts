import { deflateSync, inflateSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { ProxySecrets, parseProxyUrl } from './proxy-secrets.js';
import { HttpScopeAcceptances, httpScopeAcceptInputSchema, profileFingerprint, type HttpScopeEnforcementSource } from './http-scope-acceptance.js';
import { z } from 'zod';
import { Pool, ProxyAgent, type Dispatcher } from 'undici';
import { describeTransportError } from './transport-diagnostics.js';
import { egressDiagnostic, type EgressDiagnostic, type EgressPhase, type EgressReason } from './egress-diagnostics.js';
import type { PoolKvStorage } from './core-storage.js';
import { keepEncoding, type KeepEncodingInit } from './upstream-transport.js';

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/);
const sshProfileSchema = z.object({
  id, version: z.number().int().positive(), label: z.string().min(1).max(120),
  node: id, hostIds: z.array(id).min(1).max(32),
  transport: z.literal('ssh-connect'),
  // An SSH LocalForward managed by the host. Never a credential-bearing public proxy.
  endpoint: z.string().url().refine(value => {
    const u = new URL(value);
    return u.protocol === 'http:' && u.hostname === '127.0.0.1' && !!u.port &&
      !u.username && !u.password && u.pathname === '/' && !u.search && !u.hash;
  }),
  dns: z.literal('remote'), ipv4: z.literal(true), ipv6: z.literal(false),
  failure: z.literal('closed'),
  expectedExit: z.array(z.ipv4()).min(1).max(16),
  assurance: z.literal('proxy-enforced'),
}).strict();
const httpProfileSchema = z.object({
  id, version:z.number().int().positive(),label:z.string().min(1).max(120),
  hostIds:z.array(id).min(1).max(32),transport:z.literal('http-connect'),
  endpoint:z.string().max(2048).refine(value=>{try{const u=parseProxyUrl(value);return !u.username&&!u.password;}catch{return false;}}),
  secretRef:z.string().uuid(), failure:z.literal('closed'),
}).strict();
export const egressProfileSchema=z.discriminatedUnion('transport',[sshProfileSchema,httpProfileSchema]);
export const accountProxyInputSchema=z.object({accountId:z.string().uuid(),url:z.string().min(1).max(4096)}).strict();
export const registerProxyInputSchema = z.object({
  id,
  label: z.string().trim().min(1).max(120),
  url: z.string().min(1).max(4096),
}).strict();
export type EgressProfile = z.infer<typeof egressProfileSchema>;
const refSchema = z.object({id, version:z.number().int().positive()}).strict();
export const egressStateSchema = z.object({schema:z.literal(1),profiles:z.array(egressProfileSchema).max(128),
  bindings:z.record(z.string().uuid(),refSchema),
  pins:z.record(z.string().max(2048),z.object({accountId:z.string().uuid(),ref:refSchema}).strict()).default({}),
  // Historical unassigned decisions prevent creating a later home pin.
  // Routing always follows the selected account binding.
  unassigned:z.record(z.string().max(2048),z.array(z.string().uuid()).min(1).max(128)).default({}),
  assignmentBlocked:z.boolean().default(false),
}).strict();
const displayNameSchema = z.string().trim().min(1).max(120);
const displayNamesSchema = z.record(z.string().regex(/^[a-zA-Z0-9_-]{1,80}:[1-9]\d*$/), displayNameSchema);
const displayNamesKey = 'account-egress-display-names-v1';
export const egressDisplayStateSchema = egressStateSchema.extend({displayNames: displayNamesSchema.optional()});
export const ROUTE_RETENTION_MS=30*86400000;
const MAX_REGISTRY_BYTES=240*1024; // Reserve space below the SDK's 256 KiB value bound.
const registryBytes=(state:unknown)=>Buffer.byteLength(JSON.stringify(state),'utf8');
type Registry = z.infer<typeof egressStateSchema>;
const decisionCount=(state:Registry)=>Object.keys(state.pins).length+
  Object.values(state.unassigned).reduce((n,accounts)=>n+accounts.length,0);
const COMPACT_AT=192*1024;
const MAX_EXPANDED_BYTES=1024*1024;
const MAX_DECISIONS=4096;
const MAP_PREFIX='z1:';

function pack(map:object) {
  return MAP_PREFIX+deflateSync(JSON.stringify(map),{level:1}).toString('base64');
}

// Keep small records readable by the legacy strict reader. Large records
// still use one atomic KV write, with profiles and bindings in plain JSON.
function encodeRegistry(state:Registry) {
  const size=registryBytes(state);
  if(size<COMPACT_AT || size>MAX_EXPANDED_BYTES)return state;
  const compact={...state,pins:pack(state.pins),unassigned:pack(state.unassigned)};
  return registryBytes(compact)<size?compact:state;
}

function unpack(value:unknown):unknown {
  if(typeof value!=='string'||!value.startsWith(MAP_PREFIX))throw Error('Invalid route map');
  const bytes=Buffer.from(value.slice(MAP_PREFIX.length),'base64');
  if(MAP_PREFIX+bytes.toString('base64')!==value)throw Error('Invalid route encoding');
  // Node's sync typings omit the info:true return overload.
  const result=inflateSync(bytes,{maxOutputLength:MAX_EXPANDED_BYTES,info:true}) as unknown as
    {engine:{bytesWritten:number};buffer:Buffer};
  // Reject trailing streams, invalid UTF-8, duplicate keys and noncanonical JSON.
  if(result.engine.bytesWritten!==bytes.length)throw Error('Trailing route data');
  const map=JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(result.buffer));
  if(!map || typeof map!=='object' || Array.isArray(map) || Object.keys(map).length>MAX_DECISIONS ||
     !result.buffer.equals(Buffer.from(JSON.stringify(map))))throw Error('Invalid route map');
  return map;
}

function decodeRegistry(value:unknown):Registry {
  try {
    const raw=value as Record<string,unknown>;
    const packed=typeof raw.pins==='string'||typeof raw.unassigned==='string';
    if(packed && registryBytes(raw)>256*1024)throw Error();
    const expanded=packed?{...raw,pins:unpack(raw.pins),unassigned:unpack(raw.unassigned)}:raw;
    if(registryBytes(expanded)>MAX_EXPANDED_BYTES)throw Error();
    const state=egressStateSchema.parse(expanded);
    if(decisionCount(state)>MAX_DECISIONS)throw Error();
    for(const field of ['pins','unassigned'] as const){
      if(Object.keys(state[field]).length!==Object.keys(expanded[field]??{}).length)throw Error();
    }
    return state;
  } catch {
    // Never recover with empty maps or expose a validation path containing a route.
    throw Error('Invalid egress registry.');
  }
}
function requireRegistrySpace(state:Registry){
  if(registryBytes(encodeRegistry(state))>MAX_REGISTRY_BYTES)throw Error('Egress registry byte capacity reached.');
}
export class EgressUnavailable extends Error {
  readonly code = 'POOL_EGRESS_UNAVAILABLE';
  /** Safe to log. The cause is reduced to a fixed code here and never retained. */
  readonly diagnostic:Readonly<EgressDiagnostic>;
  constructor(reason:EgressReason='unspecified',detail:{phase?:EgressPhase;elapsedMs?:number;cause?:unknown}={}){
    // Clients see the same message for every reason.
    super('Assigned account egress unavailable; no fallback or replay.');
    this.diagnostic=egressDiagnostic(reason,detail);
  }
}
export interface ScopedEgressAttempt {
  reserveRetry(): boolean;
  recheck(): Promise<void>;
  onFailure(error: unknown, phase: 'egress_connect' | 'egress_headers', attempt: 1 | 2, elapsedMs: number): void;
}

const RETRY_CONNECT_MS = 5_000;
const TRANSIENT_CONNECT_CODES = new Set([
  'EAI_AGAIN', 'ECONNRESET', 'ECONNREFUSED', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT', 'ETIMEDOUT', 'PROXY_CONNECT_TRANSIENT',
]);

class ProxyConnectFailure extends Error {
  constructor(cause: unknown) { super('Proxy CONNECT failed.', { cause }); }
}

function connectFailure(error: unknown): ProxyConnectFailure | null {
  for (let depth = 0; depth < 6 && error instanceof Error; depth++, error = error.cause) {
    if (error instanceof ProxyConnectFailure) return error;
  }
  return null;
}

/** Preserve the dispatcher's handler receiver, including handlers with private state. */
function withDispatchHooks(handler: Dispatcher.DispatchHandler, hooks: Dispatcher.DispatchHandler): Dispatcher.DispatchHandler {
  return new Proxy(handler, {
    get(target, key: keyof Dispatcher.DispatchHandler) {
      const hook = hooks[key];
      if (hook) return hook;
      const member = target[key];
      return typeof member === 'function' ? member.bind(target) : member;
    },
  });
}

function createProxyAgent(options: {uri: string; token?: string}, fresh = false) {
  const tls = { family: 4, ...(fresh ? { timeout: RETRY_CONNECT_MS } : {}) };
  return new ProxyAgent({
    ...options, allowH2: false, connect: { family: 4 }, proxyTls: tls, requestTls: tls,
    clientFactory: (origin, opts) => new Pool(origin, opts).compose(dispatch => (request, handler) => {
      if (request.method !== 'CONNECT') return dispatch(request, handler);
      return dispatch(fresh ? { ...request, headersTimeout: RETRY_CONNECT_MS } : request, withDispatchHooks(handler, {
        onRequestUpgrade(controller, status, headers, socket) {
          if (status === 200) return handler.onRequestUpgrade?.(controller, status, headers, socket);
          // A proxy rejection precedes origin TLS and all bytes of the origin request.
          socket.destroy();
          const code = [502, 503, 504].includes(status) ? 'PROXY_CONNECT_TRANSIENT' : 'PROXY_CONNECT_REJECTED';
          handler.onResponseError?.(controller, new ProxyConnectFailure(Object.assign(new Error('Proxy rejected CONNECT.'), { code })));
        },
        onResponseError(controller, error) {
          handler.onResponseError?.(controller, new ProxyConnectFailure(error));
        },
      }));
    }),
  });
}

export interface AccountRoute {
  assigned:boolean;
  profile:Readonly<EgressProfile>|null;
  /** Implementations must invoke beforeSend with the actual transport start after all awaits. */
  fetch(ipv4:boolean,beforeSend?:(send:()=>Promise<Response>)=>Promise<Response>,scopedAttempt?:ScopedEgressAttempt):typeof fetch|undefined;
  scopeAccepted?(accountId:string,now:number):boolean;
  assertScope?():void;
  assertCurrent?():void;
  prepareScope?():Promise<void>;
}

/** Server-owned selection, never read from client headers or model names. */
export class AccountEgress {
  private state:z.infer<typeof egressStateSchema> = {schema:1,profiles:[],bindings:{},pins:{},unassigned:{},assignmentBlocked:false};
  private displayNames: z.infer<typeof displayNamesSchema> = {};
  private readonly agents = new Map<string,{ dispatcher: ProxyAgent; options: { uri: string; token?: string } }>();
  private readonly freshAgents = new Set<ProxyAgent>();
  private readonly sessions = new Map<string,{accountId:string;route:AccountRoute}>();
  private readonly lastSeen=new Map<string,number>();
  private expiryCursor=0;
  private lastCleanup=Number.NEGATIVE_INFINITY;
  private mutation:Promise<unknown> = Promise.resolve();
  private readonly scopeAcceptances:HttpScopeAcceptances;
  constructor(private readonly kv:PoolKvStorage,private readonly hostId:()=>Promise<string>,
    private readonly accountExists:(id:string)=>Promise<boolean>,private readonly proxySecrets?:ProxySecrets,
    private readonly now:()=>number=Date.now,enforcement?:HttpScopeEnforcementSource,
    private readonly observedAt:(key:string)=>number|null=()=>null,
    private readonly endedAt:(key:string)=>Promise<number|null>=async()=>null){
      this.scopeAcceptances=new HttpScopeAcceptances(kv,now,enforcement);
    }
  private async persist(next:Registry, encoded=encodeRegistry(next)){
    if(registryBytes(encoded)>256*1024)throw Error('Egress registry byte capacity reached.');
    await this.kv.set('account-egress-v1',encoded);
    this.state=next;
  }
  async initialize(){
    const stored=await this.kv.get('account-egress-v1');if(stored!==undefined)this.state=decodeRegistry(stored);
    const displayNames = await this.kv.get(displayNamesKey);
    const parsedNames = displayNamesSchema.safeParse(displayNames);
    if (parsedNames.success) this.displayNames = parsedNames.data;
    await this.scopeAcceptances.initialize();
    await this.cleanup(stored!==undefined && typeof (stored as Registry).pins!=='string');
  }
  capacity(){return {decisions:decisionCount(this.state),maxDecisions:MAX_DECISIONS,bytes:registryBytes(encodeRegistry(this.state)),maxBytes:MAX_REGISTRY_BYTES,retentionMs:ROUTE_RETENTION_MS,trackedKeys:this.lastSeen.size,cachedRoutes:this.sessions.size};}
  cleanup(legacy=false){return this.update(async()=>{
    const now=this.now();if(now-this.lastCleanup<3600000)return;
    const next=structuredClone(this.state),known=new Map<string,boolean>();
    const exists=async(id:string)=>{if(!known.has(id))known.set(id,await this.accountExists(id));return known.get(id)!;};
    const keys=[...new Set([...Object.keys(next.pins),...Object.keys(next.unassigned)])];
    // Bound lifecycle lookups per sweep, rotating through large registries.
    const candidates=new Set([...keys,...keys].slice(this.expiryCursor,this.expiryCursor+16));
    this.expiryCursor=(this.expiryCursor+16)%Math.max(1,keys.length);
    for(const key of keys){
      const observed=this.observedAt(key);
      const last=Math.max(this.lastSeen.get(key)??observed??now,observed??0);
      this.lastSeen.set(key,last);
      // Last use alone says nothing about whether an archived thread can resume.
      if(candidates.has(key) && observed!==null && now-last>ROUTE_RETENTION_MS){
        const ended=await this.endedAt(key);
        if(ended!==null && ended>0 && now-ended>ROUTE_RETENTION_MS && this.lastSeen.get(key)===last){
          delete next.pins[key];delete next.unassigned[key];continue;
        }
      }
      const pin=next.pins[key];
      if(pin&&!await exists(pin.accountId)){delete next.pins[key];this.sessions.delete(key);}
      if(next.unassigned[key]){
        const retained=[];for(const id of next.unassigned[key])if(await exists(id))retained.push(id);
        if(retained.length)next.unassigned[key]=retained;else delete next.unassigned[key];
      }
    }
    const encoded=encodeRegistry(next);
    const migrated=legacy && encoded!==next;
    const bytes=registryBytes(encoded), count=decisionCount(next);
    if(count>=MAX_DECISIONS || bytes>=MAX_REGISTRY_BYTES)next.assignmentBlocked=true;
    else if((migrated || count<decisionCount(this.state)) && bytes+16384<MAX_REGISTRY_BYTES &&
      registryBytes(next)+16384<MAX_EXPANDED_BYTES && Object.values(next.unassigned).every(ids=>ids.length<128)){
      next.assignmentBlocked=false;
    }
    if(migrated || JSON.stringify(next)!==JSON.stringify(this.state))await this.persist(next);
    for(const key of this.lastSeen.keys())if(!next.pins[key]&&!next.unassigned[key]){this.lastSeen.delete(key);this.sessions.delete(key);}
    for(const key of this.sessions.keys())if(!next.pins[key]&&!next.unassigned[key])this.sessions.delete(key);
    this.lastCleanup=now;
  });}
  snapshot(){return structuredClone(this.state);}

  async currentUsageRoute(accountId: string): Promise<string | null> {
    const ref = this.state.bindings[accountId];
    if (!ref) return "";
    const host = await this.hostId();
    const current = this.state.bindings[accountId];
    if (current?.id !== ref.id || current.version !== ref.version) return null;
    const profile = this.state.profiles.find(item => item.id === ref.id && item.version === ref.version);
    return profile?.hostIds.includes(host) ? JSON.stringify([ref.id, ref.version]) : null;
  }
  displaySnapshot() {
    return {...this.snapshot(), displayNames: {...this.displayNames}};
  }
  setDisplayName(ref: z.input<typeof refSchema>, name: string) {
    return this.update(async () => {
      const {id, version} = refSchema.parse(ref);
      if (!this.state.profiles.some(profile => profile.id === id && profile.version === version)) {
        throw new Error('Egress profile not found.');
      }
      const next = {...this.displayNames, [`${id}:${version}`]: displayNameSchema.parse(name)};
      await this.kv.set(displayNamesKey, next);
      this.displayNames = next;
    });
  }
  async acceptScope(value:unknown){
    const input=httpScopeAcceptInputSchema.parse(value);
    const profile=this.state.profiles.find(p=>p.id===input.profile.id&&p.version===input.profile.version);
    if(!profile||profile.transport!=='http-connect'||profileFingerprint(profile)!==input.profileFingerprint||
      !profile.hostIds.includes(input.hostId)||await this.hostId()!==input.hostId||!await this.accountExists(input.accountId))
      throw new EgressUnavailable('scope_denied',{phase:'configure'});
    return this.scopeAcceptances.accept(input);
  }
  revokeScope(value:unknown){return this.scopeAcceptances.revoke(value);}
  /** Saved home preference; eligibility is checked by the selector. */
  pinnedAccount(sessionKey:string):string|null{return this.state.pins[sessionKey]?.accountId??null;}
  /** Follow the conversation's saved exit, even after a home rebind. */
  quotaRouteMatches(key:string, home:string, target:string, acquired?:AccountRoute):boolean {
    const pin = this.state.pins[key];
    const binding = this.state.bindings[target];
    if (!pin) {
      return !!this.state.unassigned[key]?.includes(home) && !this.state.bindings[home] && !binding &&
        (!acquired || (!acquired.assigned && acquired.profile === null));
    }
    return pin.accountId === home && binding?.id === pin.ref.id && binding.version === pin.ref.version &&
      (!acquired || (acquired.assigned && acquired.profile?.id === pin.ref.id &&
        acquired.profile.version === pin.ref.version && acquired.profile.failure === 'closed'));
  }
  /** Placement preference only: keep eligible home accounts despite load. */
  compatible(accountId:string,sessionKey:string|null):boolean{
    if(!sessionKey)return true;
    const pinned=this.sessions.get(sessionKey)?.accountId??this.state.pins[sessionKey]?.accountId;
    if(pinned!==undefined)return pinned===accountId;
    return true;
  }
  validateNativeProfile(ref:{id:string;version:number},hostId:string):void{
    const profile=this.state.profiles.find(p=>p.id===ref.id&&p.version===ref.version);
    if(!profile||profile.transport!=='ssh-connect')throw new EgressUnavailable('profile_missing',{phase:'native'});
    if(!profile.hostIds.includes(hostId))throw new EgressUnavailable('host_mismatch',{phase:'native'});
  }
  private update<T>(change:()=>Promise<T>){
    const next=this.mutation.then(change);this.mutation=next.then(()=>undefined,()=>undefined);return next;
  }
  configure(input:unknown){return this.update(async()=>{
    const profile=egressProfileSchema.parse(input);
    const old=this.state.profiles.find(p=>p.id===profile.id&&p.version===profile.version);
    if(old && JSON.stringify(old)!==JSON.stringify(profile))throw new Error('Egress versions are immutable.');
    if(old)return;
    const next=egressStateSchema.parse({...this.state,profiles:[...this.state.profiles,profile]});
    requireRegistrySpace(next);
    await this.persist(next);
  });}
  /** Raw URLs enter only through the private operator RPC, never provider env. */
  async configureProxy(input:unknown){
    const parsed=accountProxyInputSchema.safeParse(input);
    if(!parsed.success)throw Error('Invalid account proxy settings.');
    const {accountId,url}=parsed.data;
    if(!await this.accountExists(accountId))throw Error('Account proxy unavailable.');
    const ref = await this.saveProxy(parseProxyUrl(url));
    await this.bind(accountId,ref);
  }
  registerProxy(input: z.input<typeof registerProxyInputSchema>) {
    const {id, label, url} = registerProxyInputSchema.parse(input);
    return this.saveProxy(parseProxyUrl(url), {id, label});
  }
  private async saveProxy(url: URL, named?: {id: string; label: string}) {
    const hostId = await this.hostId();
    const credentials = url.href;
    url.username = '';
    url.password = '';
    return this.update(async () => {
      if (!this.proxySecrets) throw new Error('Proxy credential storage is unavailable.');
      const secretRef = randomUUID();
      const ref = {id: named?.id ?? 'proxy-' + secretRef, version: 1};
      const label = named?.label ?? ('Прокси ' + url.hostname).slice(0, 120);
      const existing = this.state.profiles.find(profile => profile.id === ref.id && profile.version === ref.version);
      if (existing) {
        if (existing.transport === 'http-connect' && existing.endpoint === url.href &&
            existing.label === label && existing.hostIds.length === 1 && existing.hostIds[0] === hostId &&
            await this.proxySecrets.read(existing.secretRef) === credentials) return ref;
        throw new Error('Egress versions are immutable.');
      }
      const profile = httpProfileSchema.parse({
        ...ref, label, hostIds: [hostId], transport: 'http-connect',
        endpoint: url.href, secretRef, failure: 'closed',
      });
      const next = egressStateSchema.parse({...this.state, profiles: [...this.state.profiles, profile]});
      requireRegistrySpace(next);
      await this.proxySecrets.write(secretRef, credentials);
      await this.persist(next);
      return ref;
    });
  }
  bind(accountId:string,ref:z.infer<typeof refSchema>|null){return this.update(async()=>{
    z.string().uuid().parse(accountId);
    if(!await this.accountExists(accountId))throw Error('Account unavailable or its native transport is not supported.');
    const bindings={...this.state.bindings};
    if(ref===null)delete bindings[accountId];else{
      if(this.state.assignmentBlocked)throw Error('Egress tracking capacity reached; new assignments require a coordinated drain/reset.');
      const parsed=refSchema.parse(ref);
      if(!this.state.profiles.some(p=>p.id===parsed.id&&p.version===parsed.version))throw Error('Configure the egress version first.');
      bindings[accountId]=parsed;
    }
    const next=egressStateSchema.parse({...this.state,bindings});
    // An old larger snapshot may still be safely reduced during rollback.
    if(ref!==null)requireRegistrySpace(next);
    await this.persist(next);
  });}
  /** Read the full proxy URL and require it to match the immutable profile. */
  private async readProxy(profile:Extract<EgressProfile,{transport:'http-connect'}>):Promise<URL>{
    const began=performance.now();
    const fail=(reason:EgressReason,detail:{cause?:unknown}={})=>
      new EgressUnavailable(reason,{phase:'proxy_secret',elapsedMs:performance.now()-began,...detail});
    if(!this.proxySecrets)throw fail('secret_storage_missing');
    let url:URL,clean:URL;
    try{
      url=parseProxyUrl(await this.proxySecrets.read(profile.secretRef));
      clean=new URL(url);clean.username='';clean.password='';
    }catch(cause){throw fail('secret_unreadable',{cause});}
    if(clean.href!==profile.endpoint)throw fail('secret_mismatch');
    return url;
  }
  async acquire(accountId:string,sessionKey?:string|null):Promise<AccountRoute>{
    const began=performance.now();
    const fail=(reason:EgressReason,phase:EgressPhase,detail:{cause?:unknown}={})=>
      new EgressUnavailable(reason,{phase,elapsedMs:performance.now()-began,...detail});
    if(sessionKey&&(this.state.pins[sessionKey]||this.state.unassigned[sessionKey]))this.lastSeen.set(sessionKey,this.now());
    await this.cleanup();
    const old=sessionKey?this.sessions.get(sessionKey):undefined;
    if(old?.accountId===accountId){if( old.route.profile && !old.route.profile.hostIds.includes(await this.hostId()))throw fail('host_mismatch','acquire');return old.route;}
    const pin=sessionKey?this.state.pins[sessionKey]:undefined;
    const ref=pin?.accountId===accountId?pin.ref:this.state.bindings[accountId];
    let route:AccountRoute={assigned:false,profile:null,fetch:()=>undefined};
    if(ref){
      const value=this.state.profiles.find(p=>p.id===ref.id&&p.version===ref.version);
      const routeHost=await this.hostId();
      if(!value)throw fail('profile_missing','acquire');
      if(!value.hostIds.includes(routeHost))throw fail('host_mismatch','acquire');
      const profile=Object.freeze(structuredClone(value));
      const key=JSON.stringify(profile);
      let agent=this.agents.get(key);
      if(!agent){
        const uri=profile.endpoint;let token:string|undefined;
        if(profile.transport==='http-connect'){
          const u=await this.readProxy(profile);
          if(u.username||u.password)token='Basic '+Buffer.from(decodeURIComponent(u.username)+':'+decodeURIComponent(u.password)).toString('base64');
        }
        const options = { uri, token };
        try { agent = { dispatcher: createProxyAgent(options), options }; }
        catch (cause) { throw fail('proxy_agent_failed', 'proxy_agent', { cause }); }
        this.agents.set(key, agent);
      }
      const { dispatcher, options } = agent;
      const send = (beforeSend?: (send: () => Promise<Response>) => Promise<Response>, scoped?: ScopedEgressAttempt): typeof fetch => async (input, init) => {
        const sendBegan = performance.now();
        const url = new URL(input instanceof Request ? input.url : String(input));
        const assertHost = async () => {
          const currentHost = await this.hostId();
          if (!profile.hostIds.includes(currentHost) || beforeSend && currentHost !== routeHost)
            throw new EgressUnavailable('host_mismatch', { phase: 'dispatch' });
          if (url.protocol !== 'https:' || url.hostname.includes(':'))
            throw new EgressUnavailable('target_rejected', { phase: 'dispatch' });
        };
        await assertHost();
        const assertSameProfile = () => {
          const pin = sessionKey ? this.state.pins[sessionKey] : undefined;
          const current = pin?.accountId === accountId ? pin.ref : this.state.bindings[accountId];
          if (current?.id !== profile.id || current.version !== profile.version)
            throw new EgressUnavailable('binding_changed', { phase: 'dispatch' });
        };
        const start = (proxy: ProxyAgent, attempt: 1 | 2) => async () => {
          init?.signal?.throwIfAborted();
          if (attempt === 2) assertSameProfile();
          let originStarted = false;
          const tracked = scoped ? proxy.compose(dispatch => (request, handler) => dispatch(request, withDispatchHooks(handler, {
            onRequestStart(controller, context) {
              originStarted = true;
              handler.onRequestStart?.(controller, context);
            },
          }))) : proxy;
          const transport = (init as KeepEncodingInit | undefined)?.keepEncoding ? keepEncoding(tracked) : tracked;
          const began = performance.now();
          try { return await fetch(input, { ...init, redirect: 'error', dispatcher: transport } as RequestInit); }
          catch (error) {
            const elapsedMs = performance.now() - began;
            const connect = connectFailure(error);
            const phase = connect ? 'egress_connect' : 'egress_headers';
            try { scoped?.onFailure(error, phase, attempt, elapsedMs); }
            catch { /* Diagnostics cannot change admission. */ }
            // Only a failure returned by the CONNECT dispatcher can establish that
            // this POST was never sent. A socket/timeout code alone cannot.
            if (scoped && attempt === 1 && !originStarted && !init?.signal?.aborted &&
                init?.method === 'POST' && init.body instanceof ArrayBuffer && connect &&
                TRANSIENT_CONNECT_CODES.has(describeTransportError(connect).code)) throw connect;
            // A request timeout is a failure of this egress. Any other abort comes from
            // the caller or from a hub deadline, which the hub reports itself.
            const canceled = init?.signal?.aborted && describeTransportError(init.signal.reason).category !== 'timeout';
            throw new EgressUnavailable(canceled ? 'canceled' : connect ? 'proxy_connect_failed' : 'upstream_request_failed',
              { phase, elapsedMs, cause: error });
          }
        };
        const admit = (run: () => Promise<Response>) => beforeSend ? beforeSend(run) : run();
        try { return await admit(start(dispatcher, 1)); }
        catch (error) {
          if (!scoped || !(error instanceof ProxyConnectFailure)) throw error;
          if (!scoped.reserveRetry())
            throw new EgressUnavailable('retry_exhausted', { phase: 'egress_connect', elapsedMs: performance.now() - sendBegan, cause: error });
          await scoped.recheck();
          await assertHost();
          init?.signal?.throwIfAborted();
          assertSameProfile();
          let fresh: ProxyAgent;
          try { fresh = createProxyAgent(options, true); }
          catch (cause) { throw new EgressUnavailable('proxy_agent_failed', { phase: 'proxy_agent', cause }); }
          this.freshAgents.add(fresh);
          try { return await admit(start(fresh, 2)); }
          finally {
            void fresh.close().catch(() => undefined).finally(() => this.freshAgents.delete(fresh));
          }
        }
      };
      route={assigned:true,profile,fetch:(_ipv4,beforeSend,scoped)=>send(beforeSend,scoped),
        prepareScope:()=>this.scopeAcceptances.prepare({accountId,hostId:routeHost,
          profile:{id:profile.id,version:profile.version},profileFingerprint:profileFingerprint(profile)}),
        scopeAccepted:(id,now)=>id===accountId&&profile.transport==='http-connect'&&this.scopeAcceptances.allowed({
          accountId,hostId:routeHost,profile:{id:profile.id,version:profile.version},profileFingerprint:profileFingerprint(profile),
        },now)};
    }
    // Check both assigned and ordinary routes at replay dispatch, after any queue wait.
    route.assertCurrent = () => {
      const home = sessionKey ? this.state.pins[sessionKey] : undefined;
      const current = home?.accountId === accountId ? home.ref : this.state.bindings[accountId];
      if (current?.id !== ref?.id || current?.version !== ref?.version)
        throw new EgressUnavailable('binding_changed', { phase: 'dispatch' });
    };
    // Pins survive settings edits. Capacity only limits new bookkeeping.
    // Providers outside central egress retain their policy even at capacity.
    if(sessionKey && (ref || await this.accountExists(accountId))){
      await this.update(async()=>{
        const prior=this.state.pins[sessionKey];
        if(prior)return;
        const unassigned=this.state.unassigned[sessionKey]??[];
        if(this.state.assignmentBlocked)return;
        if(!prior && (ref ? this.state.unassigned[sessionKey]===undefined : !unassigned.includes(accountId))){
          const next=ref
            ? {...this.state,pins:{...this.state.pins,[sessionKey]:{accountId,ref}}}
            : {...this.state,unassigned:{...this.state.unassigned,[sessionKey]:[...unassigned,accountId]}};
          const count=decisionCount(next);
          if(count===MAX_DECISIONS)next.assignmentBlocked=true;
          const encoded=encodeRegistry(next);
          if(count>MAX_DECISIONS || sessionKey.length>2048 || !ref && unassigned.length>=128 || registryBytes(encoded)>MAX_REGISTRY_BYTES){
            if(ref)return;
            // Preserve ordinary service. Stop new bindings before forgetting
            // an unassigned route, rather than evicting a warm decision.
            const blocked={...this.state,assignmentBlocked:true};
            await this.persist(blocked);return;
          }
          await this.persist(next,encoded);
        }
        if(ref && this.state.pins[sessionKey]?.accountId===accountId)this.sessions.set(sessionKey,{accountId,route});
      });
    }
    return route;
  }
  async browserProxy(accountId:string):Promise<string|undefined>{
    const route=await this.acquire(accountId);
    if(!route.assigned)return undefined;
    const profile=route.profile;
    if(!profile||profile.transport!=='http-connect')throw new EgressUnavailable('profile_missing',{phase:'acquire'});
    return (await this.readProxy(profile)).href;
  }
  async close() {
    await Promise.all([...this.agents.values()].map(a => a.dispatcher).concat([...this.freshAgents]).map(a => a.destroy()));
  }
}
