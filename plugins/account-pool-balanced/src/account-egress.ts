import { deflateSync, inflateSync } from 'node:zlib';
import { createHash, randomUUID } from 'node:crypto';
import { ProxySecrets, parseProxyUrl } from './proxy-secrets.js';
import { HttpScopeAcceptances, httpScopeAcceptInputSchema, profileFingerprint, type HttpScopeEnforcementSource } from './http-scope-acceptance.js';
import { z } from 'zod';
import { accountRefSchema } from './contracts.js';
import { ianaTimezone } from './browser-profiles.js';
import { Pool, ProxyAgent, type Dispatcher } from 'undici';
import { describeTransportError } from './transport-diagnostics.js';
import { egressDiagnostic, type EgressDiagnostic, type EgressPhase, type EgressReason } from './egress-diagnostics.js';
import type { PoolKvStorage } from './core-storage.js';
import { conversationScope, type EgressDecisions, type RouteDecision, type ArchivedDecision } from './egress-decisions.js';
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
export const accountProxyInputSchema=z.object({accountId:accountRefSchema,url:z.string().min(1).max(4096)}).strict();
export const registerProxyInputSchema = z.object({
  id,
  label: z.string().trim().min(1).max(120),
  url: z.string().min(1).max(4096),
}).strict();
export type EgressProfile = z.infer<typeof egressProfileSchema>;
const refSchema = z.object({id, version:z.number().int().positive()}).strict();
type ProfileRef = z.infer<typeof refSchema>;
export interface BrowserExit {
  /** With its credentials. It goes to the browser's machine only when that machine can reach it. */
  proxyUrl:string;
  timezone?:string;
  /** Set when only the pool server can reach the exit. Names this account on this exit. */
  serverKey?:string;
}
const serverExitKey=(accountId:string,profile:EgressProfile)=>
  createHash('sha256').update(JSON.stringify([accountId,profile.id,profile.version,profile.endpoint])).digest('hex').slice(0,24);
const refKey = (ref: ProfileRef) => `${ref.id}:${ref.version}`;
const refKeySchema = z.string().regex(/^[a-zA-Z0-9_-]{1,80}:[1-9]\d*$/);
export const egressStateSchema = z.object({schema:z.literal(1),profiles:z.array(egressProfileSchema).max(128),
  bindings:z.record(z.string().uuid(),refSchema),
  pins:z.record(z.string().max(2048),z.object({accountId:z.string().uuid(),ref:refSchema}).strict()).default({}),
  // Historical unassigned decisions prevent creating a later home pin.
  // Routing always follows the selected account binding.
  unassigned:z.record(z.string().max(2048),z.array(z.string().uuid()).min(1).max(128)).default({}),
  assignmentBlocked:z.boolean().default(false),
}).strict();
const displayNameSchema = z.string().trim().min(1).max(120);
const displayNamesSchema = z.record(refKeySchema, displayNameSchema);
const displayNamesKey = 'account-egress-display-names-v1';
const timezonesSchema = z.record(refKeySchema, z.string().max(128).refine(value => ianaTimezone(value) !== null));
/** Kept apart from the profiles: an earlier version refuses a registry with a field it does not know. */
const timezonesKey = 'account-egress-timezones-v1';
const retiredSchema = z.array(refKeySchema).max(128);
const retiredKey = 'account-egress-retired-v1';
export const egressDisplayStateSchema = egressStateSchema.extend({
  /** Antigravity accounts of the official client included. Their bindings are stored apart. */
  bindings: z.record(accountRefSchema, refSchema),
  displayNames: displayNamesSchema.optional(),
  /** Timezones the operator set for exits whose country has several. */
  timezones: timezonesSchema.optional(),
  /** Decisions kept in the plugin database: their number and how many conversations hold each profile. */
  archived: z.object({decisions: z.number().int().positive(), pins: z.record(refKeySchema, z.number().int().positive())}).strict().optional(),
  retired: retiredSchema.optional(),
  /** The saved list cannot be read, so every version counts as retired. */
  retiredDamaged: z.literal(true).optional(),
});
export const ROUTE_RETENTION_MS=30*86400000;
const MAX_REGISTRY_BYTES=240*1024; // Reserve space below the SDK's 256 KiB value bound.
const registryBytes=(state:unknown)=>Buffer.byteLength(JSON.stringify(state),'utf8');
type Registry = z.infer<typeof egressStateSchema>;
const decisionCount=(state:Registry)=>Object.keys(state.pins).length+
  Object.values(state.unassigned).reduce((n,accounts)=>n+accounts.length,0);
const COMPACT_AT=192*1024;
const MAX_EXPANDED_BYTES=1024*1024;
const MAX_DECISIONS=4096;
const MAX_KEY_LENGTH=2048, MAX_ACCOUNTS=128; // Bounds of the stored maps above.
// Cold decisions leave the record well before it reaches a hard limit.
const ARCHIVE_AT=7/8, ARCHIVE_TO=1/2;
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
/** How close the record is to its nearest hard limit. */
const fill=(state:Registry)=>Math.max(decisionCount(state)/MAX_DECISIONS,
  registryBytes(encodeRegistry(state))/MAX_REGISTRY_BYTES,registryBytes(state)/MAX_EXPANDED_BYTES);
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

/** Durable storage behind the KV record. Without it the record keeps its hard limits. */
export interface RouteHistory {
  decisions:EgressDecisions;
  /** Reads the accounts once. The check refuses a home that was admitted only temporarily. */
  homes():Promise<(key:string,accountId:string)=>boolean>;
  /** Whether BB confirms that a deleted thread is gone; null when it cannot tell. */
  threadGone(key:string):Promise<boolean|null>;
  onFailure?(error:unknown):void;
}
const CAPACITY_REACHED='Egress tracking capacity reached; new assignments require a coordinated drain/reset.';

/** Server-owned selection, never read from client headers or model names. */
export class AccountEgress {
  private state:z.infer<typeof egressStateSchema> = {schema:1,profiles:[],bindings:{},pins:{},unassigned:{},assignmentBlocked:false};
  private displayNames: z.infer<typeof displayNamesSchema> = {};
  /** Accounts whose own client opens the connections: their exits are kept and served apart. Set by the server. */
  native?: {
    has(accountId: string): boolean;
    bindings(): Record<string, ProfileRef>;
    bind(accountId: string, ref: ProfileRef | null): Promise<void>;
    proxy(accountId: string, url: string): Promise<void>;
  };
  private timezones: z.infer<typeof timezonesSchema> = {};
  private readonly agents = new Map<string,{ dispatcher: ProxyAgent; options: { uri: string; token?: string } }>();
  private readonly freshAgents = new Set<ProxyAgent>();
  private readonly sessions = new Map<string,{accountId:string;route:AccountRoute}>();
  private readonly lastSeen=new Map<string,number>();
  /** An older version may have used exits without saving them: at the byte limit it does not even set the block. */
  private inherited=false;
  /** Null while the saved list is damaged. */
  private retired:ReadonlySet<string>|null=new Set();
  private expiryCursor='';
  private lastCleanup=Number.NEGATIVE_INFINITY;
  private mutation:Promise<unknown> = Promise.resolve();
  private readonly scopeAcceptances:HttpScopeAcceptances;
  constructor(private readonly kv:PoolKvStorage,private readonly hostId:()=>Promise<string>,
    private readonly accountExists:(id:string)=>Promise<boolean>,private readonly proxySecrets?:ProxySecrets,
    private readonly now:()=>number=Date.now,enforcement?:HttpScopeEnforcementSource,
    private readonly history?:RouteHistory){
      this.scopeAcceptances=new HttpScopeAcceptances(kv,now,enforcement);
    }
  private async persist(next:Registry, encoded=encodeRegistry(next)){
    if(registryBytes(encoded)>256*1024)throw Error('Egress registry byte capacity reached.');
    await this.kv.set('account-egress-v1',encoded);
    this.state=next;
  }
  async initialize(){
    const stored=await this.kv.get('account-egress-v1');if(stored!==undefined)this.state=decodeRegistry(stored);
    this.inherited=this.state.assignmentBlocked||fill(this.state)>=ARCHIVE_AT;
    const displayNames = await this.kv.get(displayNamesKey);
    const parsedNames = displayNamesSchema.safeParse(displayNames);
    if (parsedNames.success) this.displayNames = parsedNames.data;
    const timezones = timezonesSchema.safeParse(await this.kv.get(timezonesKey));
    if (timezones.success) this.timezones = timezones.data;
    const retired = await this.kv.get(retiredKey), list = retiredSchema.safeParse(retired);
    if (retired !== undefined) this.retired = list.success ? new Set(list.data) : null;
    await this.scopeAcceptances.initialize();
    await this.cleanup(stored!==undefined && typeof (stored as Registry).pins!=='string');
  }
  capacity(){
    let archived:{archived?:number;maxArchived?:number}={};
    try{
      const {decisions}=this.history??{},count=decisions?.count();
      if(count)archived={archived:count,maxArchived:decisions!.capacity};
    }catch{/* The status stays readable when this storage is not. */}
    return {decisions:decisionCount(this.state),maxDecisions:MAX_DECISIONS,bytes:registryBytes(encodeRegistry(this.state)),maxBytes:MAX_REGISTRY_BYTES,retentionMs:ROUTE_RETENTION_MS,trackedKeys:this.lastSeen.size,cachedRoutes:this.sessions.size,...archived};
  }
  cleanup(legacy=false){return this.update(async()=>{
    const now=this.now();if(now-this.lastCleanup<3600000)return;
    const next=structuredClone(this.state),known=new Map<string,boolean>(),{history}=this;
    const exists=async(id:string)=>{if(!known.has(id))known.set(id,await this.accountExists(id));return known.get(id)!;};
    for(const key of new Set([...Object.keys(next.pins),...Object.keys(next.unassigned)])){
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
    else if(!history && (migrated || count<decisionCount(this.state)) && bytes+16384<MAX_REGISTRY_BYTES &&
      registryBytes(next)+16384<MAX_EXPANDED_BYTES && Object.values(next.unassigned).every(ids=>ids.length<MAX_ACCOUNTS)){
      next.assignmentBlocked=false;
    }
    if(migrated || JSON.stringify(next)!==JSON.stringify(this.state))await this.persist(next);
    this.lastCleanup=now;
    // Requests are served from the record as it is when durable storage is not available.
    if(history)try{
      for(const id of history.decisions.accounts())if(!await exists(id))history.decisions.removeAccount(id);
      const settled=await this.settle(this.state);
      if(settled!==this.state)await this.persist(settled);
    }catch(error){history.onFailure?.(error);}
    const {pins,unassigned}=this.state;
    for(const seen of [this.lastSeen,this.sessions])for(const key of seen.keys())if(!pins[key]&&!unassigned[key])seen.delete(key);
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
    const {decisions} = this.history ?? {}, archived = decisions?.count(), retired = this.retiredVersions();
    return {
      ...this.snapshot(), displayNames: {...this.displayNames},
      bindings: {...this.state.bindings, ...this.native?.bindings()},
      ...(Object.keys(this.timezones).length ? {timezones: {...this.timezones}} : {}),
      ...(archived ? {archived: {decisions: archived, pins: decisions!.profiles()}} : {}),
      ...(retired.size ? {retired: [...retired]} : {}), ...(this.retiredDamaged ? {retiredDamaged: true as const} : {}),
    };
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
  /** The browser of an account on this exit uses this timezone. Null returns to detection. */
  setTimezone(ref: z.input<typeof refSchema>, timezone: string | null) {
    return this.update(async () => {
      const key = refKey(refSchema.parse(ref));
      if (!this.state.profiles.some(profile => refKey(profile) === key)) throw new Error('Egress profile not found.');
      if (timezone !== null && ianaTimezone(timezone) === null) throw new Error('Use an IANA timezone, for example Europe/Berlin.');
      const {[key]: _previous, ...others} = this.timezones;
      const next = timezone === null ? others : {...others, [key]: timezone};
      await this.kv.set(timezonesKey, next);
      this.timezones = next;
    });
  }
  get retiredDamaged(): boolean { return this.retired === null; }
  /** A damaged list could have named any version, so all of them stay hidden until the operator restores one. */
  private retiredVersions(): ReadonlySet<string> { return this.retired ?? new Set(this.state.profiles.map(refKey)); }
  /** Hide a version from new assignments. Its history, saved exits and current bindings stay as they are. */
  setRetired(ref: z.input<typeof refSchema>, retired: boolean) {
    return this.update(async () => {
      const key = refKey(refSchema.parse(ref));
      if (!this.state.profiles.some(profile => refKey(profile) === key)) throw new Error('Egress profile not found.');
      const next = new Set(this.retiredVersions());
      if (retired) next.add(key); else next.delete(key);
      await this.kv.set(retiredKey, retiredSchema.parse([...next]));
      this.retired = next;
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
  /** The record is newer than an archived copy of the same conversation. */
  private decision(key:string):RouteDecision{
    const pin=this.state.pins[key],unassigned=this.state.unassigned[key];
    if(pin||unassigned)return {pin,unassigned};
    try{return this.history?.decisions.get(key)??{};}
    // The conversation may have a saved exit. Refuse it rather than guess another.
    catch(cause){throw new EgressUnavailable('registry_unavailable',{phase:'acquire',cause});}
  }
  /** Saved home preference; eligibility is checked by the selector. */
  pinnedAccount(sessionKey:string):string|null{return this.decision(sessionKey).pin?.accountId??null;}
  /** Follow the conversation's saved exit, even after a home rebind. */
  quotaRouteMatches(key:string, home:string, target:string, acquired?:AccountRoute):boolean {
    const {pin, unassigned} = this.decision(key);
    const binding = this.state.bindings[target];
    if (!pin) {
      return !!unassigned?.includes(home) && !this.state.bindings[home] && !binding &&
        (!acquired || (!acquired.assigned && acquired.profile === null));
    }
    return pin.accountId === home && binding?.id === pin.ref.id && binding.version === pin.ref.version &&
      (!acquired || (acquired.assigned && acquired.profile?.id === pin.ref.id &&
        acquired.profile.version === pin.ref.version && acquired.profile.failure === 'closed'));
  }
  /** Placement preference only: keep eligible home accounts despite load. */
  compatible(accountId:string,sessionKey:string|null):boolean{
    if(!sessionKey)return true;
    const pinned=this.sessions.get(sessionKey)?.accountId??this.decision(sessionKey).pin?.accountId;
    if(pinned!==undefined)return pinned===accountId;
    return true;
  }
  /** For the exit of an official client: any current profile of this host may be assigned. */
  assignableOn(ref:ProfileRef,hostId:string):boolean{
    return !this.retiredVersions().has(refKey(ref))&&this.state.profiles.some(p=>refKey(p)===refKey(ref)&&p.hostIds.includes(hostId));
  }
  /** Proxy address of a profile with its credentials. It stays inside the server process. */
  async proxyTarget(ref:ProfileRef):Promise<URL>{
    const profile=this.state.profiles.find(p=>refKey(p)===refKey(ref));
    if(!profile)throw new EgressUnavailable('profile_missing',{phase:'native'});
    if(!profile.hostIds.includes(await this.hostId()))throw new EgressUnavailable('host_mismatch',{phase:'native'});
    return profile.transport==='http-connect'?this.readProxy(profile):new URL(profile.endpoint);
  }
  validateNativeProfile(ref:{id:string;version:number},hostId:string):void{
    const profile=this.state.profiles.find(p=>p.id===ref.id&&p.version===ref.version);
    if(!profile||profile.transport!=='ssh-connect')throw new EgressUnavailable('profile_missing',{phase:'native'});
    if(!profile.hostIds.includes(hostId))throw new EgressUnavailable('host_mismatch',{phase:'native'});
  }
  private update<T>(change:()=>Promise<T>){
    const next=this.mutation.then(change);this.mutation=next.then(()=>undefined,()=>undefined);return next;
  }
  /** Move cold decisions to durable storage once the record nears a hard limit. The caller saves the smaller record. */
  private relieve(state:Registry):Registry{
    const {history}=this;
    if(!history||fill(state)<ARCHIVE_AT)return state;
    const {decisions}=history,observed=new Map(decisions.observations().map(row=>[row.key,row.lastUsedAt]));
    const age=(key:string)=>Math.max(this.lastSeen.get(key)??0,observed.get(key)??0);
    const coldest=(map:object)=>Object.keys(map).sort((a,b)=>age(a)-age(b));
    const movable:ArchivedDecision[]=[],moved:ArchivedDecision[]=[];
    let next=state,room=decisions.capacity-decisions.count();
    // An older version reads only the record, so saved exits leave it last.
    for(const key of [...coldest(state.unassigned).filter(key=>!state.pins[key]),...coldest(state.pins)]){
      const decision={pin:state.pins[key],unassigned:state.unassigned[key]},growth=decisions.growth(key,decision);
      // The copy left by an interrupted write needs no room. A different exit in the table is not replaced:
      // that conversation stays in the record, which wins.
      if(growth===null||growth>Math.max(room,0))continue;
      room-=growth;
      movable.push({key,decision,lastUsedAt:age(key)||this.now()});
    }
    while(movable.length&&fill(next)>ARCHIVE_TO){
      const pins={...next.pins},unassigned={...next.unassigned};
      for(const item of movable.splice(0,Math.ceil(movable.length/4))){
        moved.push(item);
        delete pins[item.key];delete unassigned[item.key];
      }
      next={...next,pins,unassigned};
    }
    decisions.save(moved);
    for(const {key} of moved){this.sessions.delete(key);this.lastSeen.delete(key);}
    return next;
  }
  /** The record may still have room of its own when durable storage refuses. */
  private relieved(state:Registry):Registry{
    try{return this.relieve(state);}catch(error){this.history?.onFailure?.(error);return state;}
  }
  /** Conversations the pool served without saving a decision, each with the exit it used. */
  private async unrecorded(state:Registry,accountId?:string):Promise<ArchivedDecision[]>{
    const {decisions}=this.history!,mayKeepHome=await this.history!.homes(),found:ArchivedDecision[]=[];
    for(const {key,accountId:id,lastUsedAt} of decisions.observations(accountId)){
      const ref=state.bindings[id];
      // A session inside a thread is observed too, but only its thread has a decision. Both kinds of session look the
      // same, so both are saved where one may lack its decision: on an exit after an older version, else after a block.
      if(!conversationScope(key)?.threadId&&!(ref?this.inherited:state.assignmentBlocked))continue;
      if(state.pins[key]||state.unassigned[key]||!mayKeepHome(key,id)||decisions.has(key))continue;
      found.push({key,decision:ref?{pin:{accountId:id,ref}}:{unassigned:[id]},lastUsedAt});
    }
    return found;
  }
  /**
   * Make room in the record. After a block or an older version, save every conversation that was served without
   * a decision; before a binding change, those of its account. The block ends only when all of them are saved.
   * Throws without changing the record.
   */
  private async settle(state:Registry,accountId?:string):Promise<Registry>{
    const {history}=this;if(!history)return state;
    const all=state.assignmentBlocked||this.inherited;
    let complete=state;
    if(all||accountId!==undefined){
      const unassigned={...state.unassigned},started:ArchivedDecision[]=[];
      for(const item of await this.unrecorded(state,all?undefined:accountId))
        if(item.decision.unassigned&&item.key.length<=MAX_KEY_LENGTH)unassigned[item.key]=item.decision.unassigned;
        else started.push(item);
      // These exits are in use and their observations do not last, so a full table takes them as well.
      history.decisions.save(started,MAX_DECISIONS);
      this.inherited=false;
      complete={...state,unassigned};
    }
    const next=this.relieve(complete);
    if(fill(next)<1)return next.assignmentBlocked?{...next,assignmentBlocked:false}:next;
    // Conversations without an exit do not fit. Keep the block, and the room that was gained.
    const rest=this.relieve(state);
    return rest.assignmentBlocked?rest:{...rest,assignmentBlocked:true};
  }
  /** A conversation without a saved decision follows its account, so a new binding must not come first. */
  private async beforeRebind(accountId:string,unbinding=false):Promise<Registry>{
    let state=this.state;
    try{state=await this.settle(state,accountId);}
    catch(error){
      this.history?.onFailure?.(error);
      if(!unbinding||!await this.unrecorded(state,accountId).then(rows=>rows.length===0,()=>false))throw Error(CAPACITY_REACHED);
    }
    if(state.assignmentBlocked&&!unbinding)throw Error(CAPACITY_REACHED);
    return state;
  }
  /** Save a new decision. A conversation starts on an assigned exit only if that exit is saved for it. */
  private async record(key:string,accountId:string,ref?:ProfileRef){
    const {history}=this,{assignmentBlocked}=this.state,prior=this.decision(key);
    if(prior.pin||prior.unassigned&&(ref||prior.unassigned.includes(accountId)||prior.unassigned.length>=MAX_ACCOUNTS))return;
    if(history)try{history.decisions.requireShare(key);}
    catch(cause){
      // Without an exit there is none to lose, so the request goes on unsaved.
      if(!ref)return;
      history.onFailure?.(cause);
      throw new EgressUnavailable('registry_unavailable',{phase:'acquire',cause});
    }
    const pin=ref&&{accountId,ref},unassigned=[...prior.unassigned??[],accountId];
    const archived=prior.unassigned&&!this.state.unassigned[key];
    if(key.length<=MAX_KEY_LENGTH&&!archived&&(history||!assignmentBlocked)&&decisionCount(this.state)<MAX_DECISIONS){
      this.lastSeen.set(key,this.now());
      const next=this.relieved(pin?{...this.state,pins:{...this.state.pins,[key]:pin}}
        :{...this.state,unassigned:{...this.state.unassigned,[key]:unassigned}});
      if(decisionCount(next)===MAX_DECISIONS)next.assignmentBlocked=true;
      const encoded=encodeRegistry(next);
      if(registryBytes(encoded)<=MAX_REGISTRY_BYTES){await this.persist(next,encoded);return;}
    }
    let cause:unknown;
    // The record wins, so it would hide a copy of a list that it holds itself.
    if(history&&!this.state.unassigned[key])try{
      history.decisions.save([{key,decision:pin?{pin}:{unassigned},lastUsedAt:this.now()}]);return;
    }catch(error){
      cause=error;
      // Without an exit the request goes on, so the log names the start of the block and not every request.
      if(ref||!assignmentBlocked)history.onFailure?.(error);
    }
    // Nothing has been sent. An exit used now without a trace could be replaced by a later binding.
    if(history&&ref)throw new EgressUnavailable('registry_unavailable',{phase:'acquire',cause});
    // Preserve ordinary service. Stop new bindings before forgetting a route, rather than evicting a warm decision.
    if(!assignmentBlocked)await this.persist({...this.state,assignmentBlocked:true});
  }
  /** BB reported the thread deleted. Its decisions leave the record and stay readable until the retention ends. */
  endThread(threadId:string,at:number){return this.update(async()=>{
    const {history}=this;if(!history)return;
    const pins={...this.state.pins},unassigned={...this.state.unassigned},moved:ArchivedDecision[]=[];
    for(const key of new Set([...Object.keys(pins),...Object.keys(unassigned)])){
      if(conversationScope(key)?.threadId!==threadId)continue;
      moved.push({key,decision:{pin:pins[key],unassigned:unassigned[key]},lastUsedAt:this.lastSeen.get(key)??at});
      delete pins[key];delete unassigned[key];
    }
    // They leave the record now and the table after the retention, so a full table must not lose the event.
    // The first rows past its limit may hold exits of an older version.
    history.decisions.save(moved,2*MAX_DECISIONS);
    history.decisions.end(threadId,at);
    if(moved.length)await this.persist({...this.state,pins,unassigned});
  });}
  /** The key of an issued client was revoked, so nothing can continue its conversations. */
  forgetClient(clientId:string){return this.update(async()=>{
    const owned=(key:string)=>conversationScope(key)?.clientId===clientId;
    const others=<T>(map:Record<string,T>)=>Object.fromEntries(Object.entries(map).filter(([key])=>!owned(key)));
    this.history?.decisions.removeClient(clientId);
    const next={...this.state,pins:others(this.state.pins),unassigned:others(this.state.unassigned)};
    if(decisionCount(next)<decisionCount(this.state))await this.persist(next);
    for(const key of this.sessions.keys())if(owned(key))this.sessions.delete(key);
  });}
  /** Forget threads that were deleted before the retention period, once BB confirms that they are gone. */
  async expire(signal?:AbortSignal,limit=64):Promise<void>{
    const {history}=this;if(!history)return;
    const before=this.now()-ROUTE_RETENTION_MS,keys=history.decisions.ended(before,this.expiryCursor,limit);
    this.expiryCursor=keys.length<limit?'':keys.at(-1)!;
    for(const key of keys){
      if(signal?.aborted)return;
      // BB is asked outside the mutation queue, so a slow answer delays no request.
      const gone=await history.threadGone(key);
      if(gone!==null)await this.update(async()=>{
        if(gone)history.decisions.forget(key,before);else history.decisions.revive(key);
      });
    }
  }
  configure(input:unknown){return this.update(async()=>{
    const profile=egressProfileSchema.parse(input);
    const old=this.state.profiles.find(p=>p.id===profile.id&&p.version===profile.version);
    if(old && JSON.stringify(old)!==JSON.stringify(profile))throw new Error('Egress versions are immutable.');
    if(old)return;
    const state=this.relieved(this.state);
    const next=egressStateSchema.parse({...state,profiles:[...state.profiles,profile]});
    requireRegistrySpace(next);
    await this.persist(next);
  });}
  /** Raw URLs enter only through the private operator RPC, never provider env. */
  async configureProxy(input:unknown){
    const parsed=accountProxyInputSchema.safeParse(input);
    if(!parsed.success)throw Error('Invalid account proxy settings.');
    if(this.native?.has(parsed.data.accountId))return this.native.proxy(parsed.data.accountId,parseProxyUrl(parsed.data.url).href);
    const {accountId}=parsed.data,url=parseProxyUrl(parsed.data.url),hostId=await this.hostId();
    return this.update(async()=>{
      if(!await this.accountExists(accountId))throw Error('Account proxy unavailable.');
      const ref=this.state.bindings[accountId];
      const current=ref&&this.state.profiles.find(profile=>refKey(profile)===refKey(ref));
      // The same address saved again keeps its profile.
      if(current&&await this.sameProxy(current,url,hostId))return;
      await this.saveProxy(await this.beforeRebind(accountId),url,hostId,{accountId});
    });
  }
  async registerProxy(input: z.input<typeof registerProxyInputSchema>) {
    const {id, label, url: value} = registerProxyInputSchema.parse(input);
    const url = parseProxyUrl(value), hostId = await this.hostId();
    return this.update(async () => {
      const existing = this.state.profiles.find(profile => profile.id === id && profile.version === 1);
      if (!existing) return this.saveProxy(this.relieved(this.state), url, hostId, {id, label});
      if (existing.label === label && await this.sameProxy(existing, url, hostId)) return {id, version: 1};
      throw new Error('Egress versions are immutable.');
    });
  }
  private async sameProxy(profile: EgressProfile, url: URL, hostId: string): Promise<boolean> {
    return profile.transport === 'http-connect' && profile.hostIds.length === 1 && profile.hostIds[0] === hostId &&
      await this.proxySecrets?.read(profile.secretRef).catch(() => null) === url.href;
  }
  /** One write saves the profile with its binding, so a refused change leaves neither a profile nor a credential. */
  private async saveProxy(state: Registry, url: URL, hostId: string, use: {accountId?: string} | {id: string; label: string}): Promise<ProfileRef> {
    if (!this.proxySecrets) throw new Error('Proxy credential storage is unavailable.');
    const secretRef = randomUUID(), endpoint = new URL(url);
    endpoint.username = '';
    endpoint.password = '';
    const ref = {id: 'id' in use ? use.id : 'proxy-' + secretRef, version: 1};
    const profile = httpProfileSchema.parse({
      ...ref, label: 'id' in use ? use.label : ('Прокси ' + url.hostname).slice(0, 120), hostIds: [hostId],
      transport: 'http-connect', endpoint: endpoint.href, secretRef, failure: 'closed',
    });
    const next = egressStateSchema.parse({...state, profiles: [...state.profiles, profile],
      bindings: 'id' in use || !use.accountId ? state.bindings : {...state.bindings, [use.accountId]: ref}});
    requireRegistrySpace(next);
    await this.proxySecrets.write(secretRef, url.href);
    await this.persist(next);
    return ref;
  }
  /** The private proxy of an account whose own client opens the connections. The same address keeps its profile. */
  async privateProxy(value: string, current: ProfileRef | null): Promise<ProfileRef> {
    const url = parseProxyUrl(value), hostId = await this.hostId();
    return this.update(async () => {
      const profile = current && this.state.profiles.find(entry => refKey(entry) === refKey(current));
      if (profile && await this.sameProxy(profile, url, hostId)) return current;
      return this.saveProxy(this.relieved(this.state), url, hostId, {});
    });
  }
  bind(accountId:string,ref:ProfileRef|null){
    if(this.native?.has(accountId))return this.native.bind(accountId,ref);
    return this.update(async()=>{
    z.string().uuid().parse(accountId);
    if(!await this.accountExists(accountId))throw Error('Account unavailable or its native transport is not supported.');
    const state=await this.beforeRebind(accountId,ref===null);
    const bindings={...state.bindings};
    if(ref===null)delete bindings[accountId];else{
      const parsed=refSchema.parse(ref),current=bindings[accountId];
      if(!state.profiles.some(p=>p.id===parsed.id&&p.version===parsed.version))throw Error('Configure the egress version first.');
      if(this.retiredVersions().has(refKey(parsed))&&(!current||refKey(current)!==refKey(parsed)))
        throw Error((this.retiredDamaged?'The list of retired egress profiles is damaged, so every version counts as retired.'
          :'This egress profile is retired.')+' Restore it before a new assignment.');
      bindings[accountId]=parsed;
    }
    const next=egressStateSchema.parse({...state,bindings});
    // An old larger snapshot may still be safely reduced during rollback.
    if(ref!==null)requireRegistrySpace(next);
    await this.persist(next);
  });
  }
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
    if(sessionKey){
      if(this.state.pins[sessionKey]||this.state.unassigned[sessionKey])this.lastSeen.set(sessionKey,this.now());
      else try{this.history?.decisions.touch(sessionKey,this.now());}catch{/* An ended conversation is also checked with BB. */}
    }
    await this.cleanup();
    const old=sessionKey?this.sessions.get(sessionKey):undefined;
    if(old?.accountId===accountId){if( old.route.profile && !old.route.profile.hostIds.includes(await this.hostId()))throw fail('host_mismatch','acquire');return old.route;}
    const pin=sessionKey?this.decision(sessionKey).pin:undefined;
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
          const pin = sessionKey ? this.decision(sessionKey).pin : undefined;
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
      const home = sessionKey ? this.decision(sessionKey).pin : undefined;
      const current = home?.accountId === accountId ? home.ref : this.state.bindings[accountId];
      if (current?.id !== ref?.id || current?.version !== ref?.version)
        throw new EgressUnavailable('binding_changed', { phase: 'dispatch' });
    };
    // Pins survive settings edits. Capacity only limits new bookkeeping.
    // Providers outside central egress retain their policy even at capacity.
    if(sessionKey && (ref || await this.accountExists(accountId))){
      await this.update(async()=>{
        if(this.decision(sessionKey).pin)return;
        await this.record(sessionKey,accountId,ref);
        if(ref && this.decision(sessionKey).pin?.accountId===accountId)this.sessions.set(sessionKey,{accountId,route});
      });
      // A parallel request may have saved this conversation's exit after the binding was read here.
      const saved=this.decision(sessionKey).pin;
      if(saved?.accountId===accountId&&(!ref||refKey(saved.ref)!==refKey(ref)))return this.acquire(accountId,sessionKey);
    }
    return route;
  }
  /** The assigned exit as a browser needs it. Undefined only for an account without an exit. */
  async browserExit(accountId:string):Promise<BrowserExit|undefined>{
    const route=await this.acquire(accountId);
    if(!route.assigned)return undefined;
    const profile=route.profile;
    if(!profile)throw new EgressUnavailable('profile_missing',{phase:'acquire'});
    const timezone=this.timezones[refKey(profile)],shared=timezone===undefined?{}:{timezone};
    return profile.transport==='http-connect'?{proxyUrl:(await this.readProxy(profile)).href,...shared}
      // This address exists on the pool server only.
      :{proxyUrl:new URL(profile.endpoint).href,...shared,serverKey:serverExitKey(accountId,profile)};
  }
  /** The loopback address behind a server key, while the account still uses that exit. */
  serverExit(accountId:string,key:string):URL|null{
    const ref=this.state.bindings[accountId];
    const profile=ref&&this.state.profiles.find(p=>refKey(p)===refKey(ref));
    return profile?.transport==='ssh-connect'&&serverExitKey(accountId,profile)===key?new URL(profile.endpoint):null;
  }
  /** Refuses new requests. Open responses finish, so do not wait for this during a stop. */
  async close() {
    // A connection that failed earlier is destroyed already, and closing it again rejects.
    await Promise.allSettled([...this.agents.values()].map(a => a.dispatcher).concat([...this.freshAgents]).map(a => a.close()));
  }
}
