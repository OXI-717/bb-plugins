export const opFailureKinds = [
    'exit',
    'signal',
    'timeout',
    'cancelled',
    'overflow',
    'spawn',
    'cleanup',
    'broker-protocol',
    'broker-refused',
    'broker-unavailable',
    'invalid-json',
    'write-denied',
    'rate-limited',
] as const;
export type OpFailure = (typeof opFailureKinds)[number];

// Keep the legacy prefix for host RPC consumers. Only fixed categories cross the boundary.
export class CodedError extends Error {
    constructor(
        readonly code: string,
        message: string,
        readonly reason?: OpFailure,
        /** Which step failed and how, as a fixed code: never provider text. */
        readonly detail?: string,
    ) {
        super('[' + code + '] ' + (reason ? '[op:' + reason + '] ' : '') + (detail ? '[detail:' + detail + '] ' : '') + message);
    }
}
const codeTag = /\[([a-z0-9-]{1,40})\]/;
export const errorCode = (error: unknown) => codeTag.exec(error instanceof Error ? error.message : '')?.[1];
// The category directly follows the code; a tag further on belongs to caller text such as a key title.
export function opReason(error: unknown) {
    const code = error instanceof Error ? codeTag.exec(error.message) : null;
    const tag = code ? /^ \[op:([a-z-]+)\]/.exec(code.input.slice(code.index + code[0].length))?.[1] : undefined;
    return opFailureKinds.find((kind) => kind === tag);
}
export function errorDetail(error: unknown) {
    const code = error instanceof Error ? codeTag.exec(error.message) : null;
    return code ? /^(?: \[op:[a-z-]+\])? \[detail:([a-z0-9-]{1,40})\]/.exec(code.input.slice(code.index + code[0].length))?.[1] : undefined;
}

export class OpError extends CodedError {
    constructor(
        readonly kind: OpFailure,
        readonly status?: number,
        code = 'op-exit',
    ) {
        super(code, (status === undefined ? '' : 'process exit ' + status + ' ') + 'output suppressed', kind);
    }
}
/** `item-create-exit-12`: the op command, the kind of failure and the exit status, without its output. */
export const stepDetail = (step: string, error: unknown) =>
    step + '-' + (error instanceof OpError ? error.kind + (error.status === undefined ? '' : '-' + Math.abs(error.status)) : 'failed');
// Name why a key could not be read without repeating anything the provider or the item said.
export const keyReadFailure = (error: unknown, message: string, fallback: string) =>
    error instanceof CodedError ? new CodedError(error.code, message, error.reason) : new CodedError(fallback, message);
/** Daily calls that are still free: for this project, and for all projects down to the last one. */
export type Available = {project?: number; account?: number};
const budgetCodes = ['project-budget-exceeded', 'account-budget-exceeded', 'account-reserve-protected'];
/** A refusal of the daily budget comes before op starts, so there is nothing to review or clean up. */
export const isBudgetRefusal = (error: unknown) => budgetCodes.includes(errorCode(error) ?? '');
/** Name the limit that stands in the way of work which needs this many calls. */
export function budgetRefusal(calls: number, {project = Infinity, account = Infinity}: Available) {
    if (calls > project) return new CodedError('project-budget-exceeded', 'The daily 1Password budget of this project is used up; no key was read');
    if (calls > account) return new CodedError('account-budget-exceeded', 'The daily 1Password budget of all projects together is used up; no key was read');
    return new CodedError('account-reserve-protected', 'The rest of the daily 1Password budget of all projects is reserved for manual emergencies; no key was read');
}
// How many op calls a failed host call had made. The tag stands before the message, so caller text
// further on cannot imitate it, and its colon keeps it apart from a code.
const upstreamTag = /^([^[]*)\[upstream:(\d{1,6})\] /;
export const withUpstreamCalls = (error: unknown, calls: number) =>
    new Error('[upstream:' + calls + '] ' + (error instanceof Error ? error.message : 'Host operation failed'));
export function takeUpstreamCalls(error: unknown) {
    const tag = error instanceof Error ? upstreamTag.exec(error.message) : null;
    if (!tag) return undefined;
    (error as Error).message = tag[1] + (error as Error).message.slice(tag[0].length);
    return Number(tag[2]);
}
// Yes or no only: the text itself never leaves this function. The CLI quotes item and vault
// titles in its errors, so quoted parts are ignored and a title cannot look like a limit.
export function isRateLimited(stderr: string, args: string[]) {
    let text = stderr;
    for (const arg of args) text = text.replaceAll('"' + arg + '"', ' ');
    text = text.replace(/"[^"]*(?:"|$)/g, ' ');
    return /\(429\)|\b(?:http|status|code)[ :=]+429\b|too many requests|\brate[ -]?limit(?:s|ed|ing)?\b|\bquota exceeded\b|\bexceeded (?:\w+ ){0,3}quota\b/i.test(text);
}
export function opJson(output: string) {
    try {
        return JSON.parse(output);
    } catch {
        throw new OpError('invalid-json');
    }
}
