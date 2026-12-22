import {z} from 'zod';
import {CodedError} from './errors.js';

type Issue = z.core.$ZodIssue;
const units: Record<string, string> = {string: ' character', array: ' item'};
const amount = (limit: number | bigint, origin: string) =>
    limit + (units[origin] ? units[origin] + (Number(limit) === 1 ? '' : 's') : '');

// Object keys can come from the caller, for example a whole NAME=value pair. Only field names
// declared by the schema are printed; any other key becomes '*'.
const location = (path: Issue['path'], known: readonly string[]) =>
    path
        .map((part) =>
            typeof part === 'number' ? '[' + part + ']' : '.' + (known.includes(String(part)) ? String(part) : '*'),
        )
        .join('');

// Limits, types and options below come from the schema, never from the rejected input.
function reason(issue: Issue): string {
    switch (issue.code) {
        case 'invalid_type':
            return ' must be ' + (/^[aeiou]/.test(issue.expected) ? 'an ' : 'a ') + issue.expected;
        case 'too_big':
            return (units[issue.origin] ? ' must have at most ' : ' must be at most ') + amount(issue.maximum, issue.origin);
        case 'too_small':
            return (units[issue.origin] ? ' must have at least ' : ' must be at least ') + amount(issue.minimum, issue.origin);
        case 'invalid_value':
            return ' must be one of: ' + issue.values.map(String).join(', ');
        case 'unrecognized_keys':
            return ' has an unknown field';
        case 'invalid_format':
            return ' has an invalid format';
        case 'invalid_key': {
            const custom = issue.issues.find((nested) => nested.code === 'custom');
            return custom ? reason(custom) : ' is not an accepted name';
        }
        case 'custom':
            // Refinement texts are constants in this plugin.
            return ': ' + issue.message;
        default:
            return ' has an unsupported value';
    }
}

// Validator and JSON parser errors can quote their input, and BB logs whatever a command throws.
// Refuse with the field name and the violated rule only; the original error is not attached.
export function parseInput<T extends z.ZodType>(schema: T, value: unknown, field: string, known: readonly string[] = []): z.output<T> {
    const parsed = schema.safeParse(value);
    if (parsed.success) return parsed.data;
    const [issue] = parsed.error.issues;
    throw new CodedError('invalid-input', field + location(issue.path, known) + reason(issue));
}
export function parseJson<T extends z.ZodType>(schema: T, raw: string, field: string, known: readonly string[] = []): z.output<T> {
    let value: unknown;
    try {
        value = JSON.parse(raw);
    } catch {
        throw new CodedError('invalid-input', field + ' must be valid JSON');
    }
    return parseInput(schema, value, field, known);
}
