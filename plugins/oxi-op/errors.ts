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
    ) {
        super('[' + code + '] ' + (reason ? '[op:' + reason + '] ' : '') + message);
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

export class OpError extends CodedError {
    constructor(
        readonly kind: OpFailure,
        readonly status?: number,
        code = 'op-exit',
    ) {
        super(code, (status === undefined ? '' : 'process exit ' + status + ' ') + 'output suppressed', kind);
    }
}
// Name why a key could not be read without repeating anything the provider or the item said.
export const keyReadFailure = (error: unknown, message: string, fallback: string) =>
    error instanceof CodedError ? new CodedError(error.code, message, error.reason) : new CodedError(fallback, message);
export const budgetExceeded = () =>
    new CodedError('project-budget-exceeded', 'The daily 1Password budget of this project is used up; 1Password was not contacted');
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
