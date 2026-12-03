import type {Permission} from './configuration.ts';

export type Inventory = {projectId: string, threads: Set<string>, hosts: Set<string>, environments: Set<string>};
const selectors = ['projectId', 'hostId', 'environmentId', 'threadId', 'parentThreadId', 'sourceThreadId'];
const identity = /^(proj|thr|host|env)_[a-z0-9]+$/;
const listPaths = new Set([
  '/api/v1/sidebar-bootstrap', '/api/v1/projects', '/api/v1/threads',
  '/api/v1/hosts', '/api/v1/environments',
]);
const scopedReads = [
  /^\/api\/v1\/threads\/thr_[a-z0-9]+(?:\/(?:child-summary|timeline|timeline\/turn-summary-details|context|head-state|conversation-outline|output|events|queued-messages|prompt-history|tabs|default-execution-options|messages\/\d+))?$/,
  /^\/api\/v1\/projects\/proj_[a-z0-9]+(?:\/(?:default-execution-options|prompt-history|sources|commands|skills|branches|branch-options))?$/,
  /^\/api\/v1\/hosts\/host_[a-z0-9]+$/,
  /^\/api\/v1\/environments\/env_[a-z0-9]+$/,
];
const systemPaths = new Set([
  '/api/v1/system/execution-options', '/api/v1/system/providers',
  '/api/v1/system/providers/state', '/api/v1/system/environment-providers',
]);

export function routingIds(path: string): string[] {
  const url = new URL(path, 'http://remote.invalid');
  return [...new Set([
    ...url.pathname.split('/').filter(segment => identity.test(segment)),
    ...selectors.flatMap(key => url.searchParams.getAll(key)),
  ])];
}

export function proxyScope(method: string, path: string, body: unknown): 'list' | 'read' | null {
  if ((method !== 'GET' && method !== 'HEAD') || body !== null || !validRequestPath(method, path)) return null;
  const url = new URL(path, 'http://remote.invalid');
  if (selectors.some(key => url.searchParams.getAll(key).length > 1)) return null;
  if (listPaths.has(url.pathname)) return 'list';
  if (scopedReads.some(route => route.test(url.pathname))) return 'read';
  if (method === 'GET' && /^\/api\/v1\/threads\/thr_[a-z0-9]+\/events\/wait$/.test(url.pathname) &&
      [...url.searchParams.keys()].length === 3 && url.searchParams.get('type') === 'turn/completed' &&
      /^\d+$/.test(url.searchParams.get('afterSeq') ?? '') && url.searchParams.get('waitMs') === '12000') return 'read';
  if (systemPaths.has(url.pathname) && routingIds(path).length > 0) return 'read';
  return null;
}

export function classifyRequest(method: string, path: string, body: unknown, inventory: Inventory, permissions: readonly Permission[]) {
  const scope = proxyScope(method, path, body);
  if (!scope || !permissions.includes(scope)) return {ok:false, reason:'Route or scope is unavailable through the federation read proxy.'};
  for (const id of routingIds(path)) {
    const owned = id === inventory.projectId || inventory.threads.has(id) || inventory.hosts.has(id) || inventory.environments.has(id);
    if (!owned) return {ok:false, reason:'Request is outside the configured project.'};
  }
  return {ok:true};
}

export function validRequestPath(method:string,path:string):boolean{
  if(method!=='GET'&&method!=='HEAD')return false;
  if(!/^\/api\/v1\/[a-zA-Z0-9_/-]+$/.test(path.split('?')[0])||path.split('?')[0].includes('//')||path.split('?')[0].endsWith('/')||/[\\\r\n#]/.test(path))return false;
  // SDK event filters encode the slash in event names, not in the route.
  // Exempt only this bounded metadata read; keep every other raw-path guard.
  const query=new URL(path,'http://remote.invalid').searchParams;
  const types=query.getAll('types');
  const stopMetadata=(method==='GET'||method==='HEAD')&&/^\/api\/v1\/threads\/thr_[a-z0-9]+\/events$/.test(path.split('?')[0])&&
    types.length===1&&['turn/started,system/thread/interrupted','system/thread/interrupted,turn/started'].includes(types[0]!)&&
    query.getAll('limit').length===1&&query.get('limit')==='1'&&query.getAll('order').length===1&&query.get('order')==='desc';
  const completionWait=method==='GET'&&/^\/api\/v1\/threads\/thr_[a-z0-9]+\/events\/wait$/.test(path.split('?')[0])&&
    query.getAll('type').length===1&&query.get('type')==='turn/completed'&&query.getAll('afterSeq').length===1&&/^\d+$/.test(query.get('afterSeq')??'')&&
    query.getAll('waitMs').length===1&&query.get('waitMs')==='12000';
  const guarded=completionWait?path.replace(/([?&]type=)[^&#]*/,'$1completion'):stopMetadata?path.replace(/([?&]types=)[^&#]*/,'$1stop-boundaries'):path;
  if(!path.startsWith('/api/v1/')||/[\\\r\n#]/.test(path)||/%2f|%5c|%2e/i.test(guarded)||path.split('?')[0].split('/').some(s=>s==='.'||s==='..'))return false;
  return true;
}
