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
export const errorCode = (error: unknown) => /\[([a-z0-9-]{1,40})\]/.exec(error instanceof Error ? error.message : '')?.[1];
export function opReason(error: unknown) {
    const tag = error instanceof Error ? /\[op:([a-z-]+)\]/.exec(error.message)?.[1] : undefined;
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
export function opJson(output: string) {
    try {
        return JSON.parse(output);
    } catch {
        throw new OpError('invalid-json');
    }
}
