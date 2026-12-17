import {z} from 'zod';
import {CodedError} from './errors.js';

const identifier = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,47}$/);
const field = z.object({id: identifier, section: identifier.optional()}).strict();
const category = z.enum(['LOGIN', 'API_CREDENTIAL', 'PASSWORD', 'SECURE_NOTE']);
export const privateValue = z.string().min(1).max(16000);
export const planShape = {category, fields: z.array(field).min(1).max(12)};
export type Plan = {category: z.infer<typeof category>; fields: z.infer<typeof field>[]};
const primary = {LOGIN: 'password', API_CREDENTIAL: 'credential', PASSWORD: 'password', SECURE_NOTE: 'notesPlain'};
export function validPlan(plan: Plan) {
    const ids = new Set(plan.fields.map((f) => f.id.toLowerCase()));
    return (
        ids.size === plan.fields.length &&
        plan.fields.some((f) => !f.section && f.id === primary[plan.category]) &&
        plan.fields.every((f) =>
            f.section
                ? !['password', 'username', 'credential', 'notesplain'].includes(f.id.toLowerCase())
                : f.id === primary[plan.category] || (plan.category === 'LOGIN' && f.id === 'username'),
        )
    );
}
export const formSubmission = z.object({...planShape, values: z.array(privateValue).min(1).max(12)}).strict();

type Field = {id: string; section?: {id: string}; value?: string; label?: string; type?: string};
type Item = {
    id?: string;
    category?: string;
    title?: string;
    vault?: {id: string};
    fields: Field[];
    sections?: {id: string; label: string}[];
};

export function fillTemplate(template: Item, title: string, plan: Plan, values: string[]) {
    const invalid = () => new CodedError('template-fields', 'Unexpected template fields');
    if (
        !Array.isArray(template?.fields) ||
        template.category !== plan.category ||
        (template.sections !== undefined && !Array.isArray(template.sections))
    )
        throw invalid();
    template.title = title;
    for (const [index, spec] of plan.fields.entries()) {
        const matches = template.fields.filter((f) => f?.id === spec.id);
        if (!spec.section) {
            if (matches.length !== 1 || matches[0].section) throw invalid();
            matches[0].value = values[index];
        } else {
            if (matches.length) throw invalid();
            template.sections ??= [];
            const section = {id: spec.section, label: spec.section};
            const existing = template.sections.filter((x) => x.id === section.id);
            if (existing.length > 1 || (existing.length && existing[0].label !== section.label)) throw invalid();
            if (!existing.length) template.sections.push(section);
            template.fields.push({id: spec.id, label: spec.id, type: 'CONCEALED', section, value: values[index]});
        }
    }
    return template;
}

export const loginPlan: Plan = {category: 'LOGIN', fields: [{id: 'username'}, {id: 'password'}]};
export function matchesItem(item: Item, vault: string, itemId: string, title: string, plan: Plan, values: string[]) {
    return (
        item?.id === itemId &&
        item.vault?.id === vault &&
        item.title === title &&
        item.category === plan.category &&
        Array.isArray(item.fields) &&
        (!item.sections ||
            (Array.isArray(item.sections) && new Set(item.sections.map((s) => s.id)).size === item.sections.length)) &&
        plan.fields.every((spec, i) => {
            const matches = item.fields.filter((f) => f?.id === spec.id);
            if (matches.length !== 1) return false;
            const field = matches[0];
            if (
                spec.section
                    ? field.section?.id !== spec.section || !item.sections?.some((s) => s.id === spec.section)
                    : field.section !== undefined
            )
                return false;
            return (field.value ?? (spec.id === 'username' ? '' : undefined)) === values[i];
        })
    );
}
