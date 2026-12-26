import { pursueArguments } from './tool-contract.ts';

export const allowedTools = new Set(['tabs','tab_groups','history','navigate','snapshot','diff','act','download','upload','read','grep','screenshot','pdf','wait','windows','evaluate_in_page','pursue']);

/** Optionally puts a note of the plugin in front of the reply. */
export function cleanToolReply(reply: unknown, note?: string): unknown {
  if (!reply || typeof reply !== 'object') return reply;
  const result=reply as Record<string,unknown>;
  if (!Array.isArray(result.content)) return reply;
  // This vendor-generated hint advertises an intentionally unavailable tool.
  // Match the complete standalone block; preserve page text and all other data.
  const tip=/^Tip: this session is "[^\r\n]+" — rename it with name_session name="<2-3 word task label>"$/;
  const content=result.content.filter(item=>!(item?.type==='text' && typeof item.text==='string' && tip.test(item.text)));
  return {...result,content:note ? [{type:'text',text:note},...content] : content};
}

export function projectBinding(raw: string, projectId: string): string | null {
  const bindings = JSON.parse(raw);
  if (!bindings || Array.isArray(bindings) || typeof bindings !== 'object') throw new Error('Invalid project bindings');
  for (const value of Object.values(bindings)) if (typeof value !== 'string' || !value.trim() || value.length > 200) throw new Error('Invalid profile name');
  return Object.hasOwn(bindings, projectId) ? bindings[projectId] : null;
}
export function browserBinding(projects: string, threads: string, projectId: string, threadId: string): string | null {
  const bindings=JSON.parse(threads);
  if (!bindings || Array.isArray(bindings) || typeof bindings!=='object') throw new Error('Invalid thread bindings');
  for (const entry of Object.values(bindings)) {
    const value=entry as {projectId?:unknown;profile?:unknown}|null;
    if (!value || typeof value!=='object' || Array.isArray(value) || typeof value.projectId!=='string' || !value.projectId || typeof value.profile!=='string' || !value.profile.trim() || value.profile.length>200) throw new Error('Invalid thread profile');
  }
  if (Object.hasOwn(bindings,threadId)) {
    const entry=bindings[threadId];
    // A moved thread must be deliberately rebound, never inherit its old grant.
    return entry.projectId===projectId ? entry.profile : null;
  }
  return projectBinding(projects,projectId);
}
// Errors quote these rules, never the arguments: values, labels and unknown names may hold private text.
const pursueRules: Record<string, string> = {
  page:'page must be the ID of an owned page (integer, 0 or more)',
  goal:'goal must be text and not empty',
  values:'values must be an object with text values',
  destinations:'destinations must be a list of {label, url}, both text, without other fields',
  maxSteps:'maxSteps must be an integer from 1 to 40',
};
export function cleanArguments(tool: string, input: unknown): Record<string, unknown> {
  if (!allowedTools.has(tool)) throw new Error('Tool is not exposed by BB');
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Expected tool arguments');
  if (tool === 'pursue') {
    if (JSON.stringify(input).length > 256_000) throw new Error('Input too large');
    const parsed = pursueArguments.safeParse(input);
    if (!parsed.success) {
      const reasons = parsed.error.issues.map(issue =>
        pursueRules[String(issue.path[0])] ?? 'only page, goal, values, destinations and maxSteps are accepted');
      throw new Error('Invalid pursue arguments: ' + [...new Set(reasons)].join('; '));
    }
    // Recognize explicit secret labels. The caller must supply only non-sensitive text.
    for (const label of Object.keys(parsed.data.values ?? {})) {
      const normalized = label.replace(/[^a-z0-9]/gi,'').toLowerCase();
      const word = /^otp$|password|passphrase|token|apikey|privatekey|secret|cardnumber|carddetails|paymentcard|securitycode|cvv|cvc|onetimecode/.exec(normalized)?.[0];
      if (word) {
        throw new Error(`Invalid pursue arguments: a label in values contains "${word}"; pursue accepts no passwords, tokens or card details, and other text needs a different label`);
      }
    }
    return parsed.data;
  }
  const {session: _session, ...rest} = input as Record<string, unknown>;
  if (JSON.stringify(rest).length > 256_000) throw new Error('Input too large');
  return rest;
}
/** The server refused the request itself, so nothing was performed. */
export class BrowserRejection extends Error {
  /** The server's words. Only profile and tool-set errors show them: elsewhere they may repeat arguments. */
  readonly detail:string;
  constructor(detail:unknown) {super('BrowserOS RPC rejected the request');this.detail=typeof detail==='string' ? detail : '';}
}
export function parseReply(body: string, id: number): unknown {
  const frames = body.trim().startsWith('{') ? [body] : body.split(/\r?\n\r?\n/).map(frame => frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')).filter(Boolean);
  for (const frame of frames) {
    const message = JSON.parse(frame);
    if (message.id !== id) continue;
    if (message.error) throw new BrowserRejection(message.error.message);
    if (!Object.hasOwn(message, 'result')) throw new Error('BrowserOS result missing');
    return message.result;
  }
  throw new Error('BrowserOS response did not match request');
}
