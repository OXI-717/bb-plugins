/**
 * What a Guard check of a direct machine answers for each outcome of the read of that machine.
 * VPN Guard reads it for `networkDecisionV5`, Account Pooler for `networkDecisionV6`. The tests of
 * both run this one table, so the two cannot drift apart. No imports: either plugin can load it.
 */
type Answer = {allowed: boolean; temporary: boolean; reason: string};
export interface DirectReadOutcome {name: string; read: (hostId: string) => Promise<unknown>; answer: Answer}

const direct: Answer = {allowed: true, temporary: false, reason: 'direct'};
const refused: Answer = {allowed: false, temporary: false, reason: 'vpn_unavailable'};
const later = (reason: string): Answer => ({allowed: false, temporary: true, reason});
const record = (hostId: string, more: object = {}) => ({id: hostId, status: 'connected', lifecycle: {phase: 'active'}, ...more});
const gives = (name: string, value: (hostId: string) => unknown, answer: Answer): DirectReadOutcome => ({name, read: async hostId => value(hostId), answer});
const fails = (name: string, fields: object, answer: Answer, message = 'Request failed'): DirectReadOutcome =>
  ({name, read: async () => {throw Object.assign(new Error(message), fields);}, answer});

export const DIRECT_READ_OUTCOMES: readonly DirectReadOutcome[] = [
  gives('connected and active', hostId => record(hostId), direct),
  gives('disconnected', hostId => record(hostId, {status: 'disconnected'}), later('host_unavailable')),
  gives('not active', hostId => record(hostId, {lifecycle: {phase: 'suspending'}}), later('host_unavailable')),
  gives('another machine', () => record('host_another'), refused),
  gives('null', () => null, refused),
  gives('unreadable', () => 'unreadable', refused),
  fails('401', {status: 401, code: 'unauthenticated'}, refused),
  fails('403', {status: 403, code: 'forbidden'}, refused),
  fails('404', {status: 404}, refused),
  fails('410', {status: 410}, refused),
  fails('code host_not_found', {status: 400, code: 'host_not_found'}, refused),
  fails('code host_unavailable', {status: 502, code: 'host_unavailable'}, refused),
  fails('body code host_not_found', {status: 400, body: {code: 'host_not_found'}}, refused),
  fails('body code host_unavailable', {status: 502, body: {code: 'host_unavailable'}}, refused),
  fails('404 that names a timeout', {status: 404}, refused, 'Request timed out'),
  fails('500', {status: 500, code: 'internal_error'}, later('check_failed')),
  fails('503', {status: 503, body: 'busy'}, later('check_failed')),
  fails('connection lost', {cause: {code: 'ECONNRESET'}}, later('check_failed'), 'fetch failed'),
  fails('message Host is not connected', {}, later('check_failed'), 'Host is not connected'),
  fails('request timed out', {}, later('timeout'), 'Request timed out'),
  fails('code host_rpc_timeout', {code: 'host_rpc_timeout'}, later('timeout')),
  fails('body code command_timeout', {status: 504, body: {code: 'command_timeout'}}, later('timeout')),
  fails('timeout code beside a text body', {status: 500, code: 'host_rpc_timeout', body: 'text'}, later('check_failed')),
  fails('code request_cancelled', {code: 'request_cancelled'}, later('timeout')),
  fails('aborted', {name: 'AbortError'}, later('timeout')),
  {name: 'no answer', read: () => new Promise(() => {}), answer: later('timeout')},
];
