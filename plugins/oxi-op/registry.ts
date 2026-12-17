import {CodedError, opJson} from './errors.js';

type Call = (args: string[]) => Promise<string>;
type Revision = {expectedId?: string; expectedVersion?: number};
const invalid = () => new CodedError('registry-unverified', 'Incomplete service registry reconciliation');
const idsIn = (text: string) => new Set(text.match(/\b[a-z2-7]{26}\b/g) ?? []);

async function listNotes(op: Call, vault: string, title: string) {
    const list = opJson(await op(['item', 'list', '--vault', vault, '--format=json', '--cache=false']));
    if (
        !Array.isArray(list) ||
        list.some((x) => typeof x?.title !== 'string' || typeof x.id !== 'string' || !/^[a-z0-9]{26}$/.test(x.id)) ||
        new Set(list.map((x) => x.id)).size !== list.length
    )
        throw invalid();
    const matches = list.filter((x) => x.title === title);
    if (matches.some((x) => x.category !== 'SECURE_NOTE'))
        throw new CodedError('not-a-note', 'Only service notes may be replaced');
    return matches.map((x) => String(x.id));
}
async function readNote(op: Call, vault: string, title: string, id: string) {
    const note = opJson(await op(['item', 'get', id, '--vault', vault, '--format=json', '--reveal', '--cache=false']));
    if (
        note?.id !== id ||
        note.vault?.id !== vault ||
        note.title !== title ||
        note.category !== 'SECURE_NOTE' ||
        !Number.isSafeInteger(note.version) ||
        note.version < 1
    )
        throw invalid();
    const fields = note.fields?.filter((x: {id: string}) => x.id === 'notesPlain') ?? [];
    const text = note.notesPlain ?? fields[0]?.value;
    if (
        fields.length > 1 ||
        fields[0]?.section ||
        (fields.length && fields[0].value !== text) ||
        typeof text !== 'string' ||
        !text.trim()
    )
        throw invalid();
    return {text, version: Number(note.version)};
}
async function reconcile(op: Call, ids: Set<string>) {
    const list = opJson(await op(['vault', 'list', '--format=json', '--cache=false']));
    if (
        !Array.isArray(list) ||
        list.some(
            (v) => typeof v?.name !== 'string' || !v.name.trim() || typeof v.id !== 'string' || !/^[a-z2-7]{26}$/.test(v.id),
        ) ||
        new Set(list.map((v) => v.id)).size !== list.length
    )
        throw invalid();
    const visible = list.filter((v) => ids.has(v.id));
    if (visible.length !== ids.size) throw invalid();
    return visible.map((v) => ({id: String(v.id), name: String(v.name)}));
}

export async function registryInventory(op: Call, vault: string, title: string) {
    const matches = await listNotes(op, vault, title);
    if (matches.length !== 1) throw invalid();
    const note = await readNote(op, vault, title, matches[0]);
    const ids = idsIn(note.text);
    if (!ids.size) throw invalid();
    return {expectedId: matches[0], expectedVersion: note.version, vaults: await reconcile(op, ids)};
}

// Create first. A failed read-back or a concurrent edit leaves the previous note intact.
export async function publishNote(
    op: Call,
    step: Revision & {vaultId: string; item: string; text: string},
    create: () => Promise<string>,
) {
    const {vaultId: vault, item: title, text, expectedId, expectedVersion} = step;
    const before = await listNotes(op, vault, title);
    if (before.length > 1 || before[0] !== expectedId || (!expectedId && expectedVersion !== undefined)) throw invalid();
    const next = idsIn(text);
    const previous = expectedId ? await readNote(op, vault, title, expectedId) : undefined;
    if (previous && !idsIn(previous.text).size) throw invalid();
    if (previous && (previous.version !== expectedVersion || [...idsIn(previous.text)].some((id) => !next.has(id))))
        throw invalid();
    if (next.size) await reconcile(op, next);
    const id = opJson(await create())?.id;
    if (typeof id !== 'string' || !/^[a-z0-9]{26}$/.test(id) || id === expectedId) throw invalid();
    const after = await listNotes(op, vault, title);
    if (after.length !== before.length + 1 || !after.includes(id) || (expectedId && !after.includes(expectedId)))
        throw invalid();
    if ((await readNote(op, vault, title, id)).text !== text) throw invalid();
    if (expectedId && previous) {
        const current = await readNote(op, vault, title, expectedId);
        if (current.version !== expectedVersion || current.text !== previous.text) throw invalid();
        await op(['item', 'delete', expectedId, '--vault', vault, '--archive']);
        const final = await listNotes(op, vault, title);
        if (final.length !== 1 || final[0] !== id) throw invalid();
    }
}
