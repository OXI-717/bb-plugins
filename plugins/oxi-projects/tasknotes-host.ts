import {execFile} from 'node:child_process';
import {z} from 'zod';
import {copy} from './copy';
import {notesConnection, note} from './tasknotes-contract';
type Connection = z.infer<typeof notesConnection>;
export function safeNotePath(path: string) {
  return (
    !!path &&
    !path.includes('//') &&
    !path.includes('\0') &&
    !/^[A-Za-z]:/.test(path) &&
    !path.startsWith('/') &&
    !path.includes('\\') &&
    !path.split('/').some((p) => p === '..' || p === '.') &&
    path.endsWith('.md')
  );
}
function run(c: Connection, args: string[], signal: AbortSignal) {
  return new Promise<unknown>((resolve, reject) =>
    execFile(
      c.executable,
      args,
      {
        signal,
        timeout: 25000,
        maxBuffer: 8 * 1024 * 1024,
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          LANG: process.env.LANG,
          OXI_VAULT_PATH: c.vaultPath,
        },
      },
      (error, stdout) => {
        if (error) return reject(Error(copy.ru.server.notesCli));
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(Error(copy.ru.server.notesJson));
        }
      },
    ),
  );
}

const cliNote = note.extend({projects: z.array(z.string()).nullish()});
const tasks = z.array(cliNote);
const cliList = z.union([
  tasks,
  z.object({tasks, skipped: z.array(z.object({path: z.string(), error: z.string()}))}),
]);
function inScope(connection: Connection, row: z.infer<typeof cliNote>) {
  const {path, tags, archived, projects} = row;
  if (row.status.trim().toLowerCase() === 'archived') return false;
  const parts = path.split('/');
  if (!safeNotePath(path) || archived || parts.some((part) => /^_?archive(d)?$/i.test(part))) return false;
  if (parts[0] === '_PROJECTS' && parts[1] !== connection.projectName) return false;
  if (
    projects?.length &&
    !projects.some((link) => {
      const target = link.replace(/^\[\[|\]\]$/g, '').split('|')[0];
      return (target.startsWith('_PROJECTS/') ? target.split('/')[1] : target) === connection.projectName;
    })
  )
    return false;
  return (
    (!connection.folders.length ||
      connection.folders.some((folder) => path.startsWith(folder.replace(/\/$/, '') + '/'))) &&
    connection.tags.every((tag) => tags.includes(tag))
  );
}
export async function listNotes(connection: Connection, signal: AbortSignal) {
  const parsed = cliList.safeParse(
    await run(connection, ['list', '--json', '--project', connection.projectName], signal),
  );
  if (!parsed.success) throw Error(copy.ru.server.notesList);
  const result = parsed.data;
  const rows = (Array.isArray(result) ? result : result.tasks)
    .filter((row) => inScope(connection, row))
    .map((row) => note.parse(row));
  return Array.isArray(result) ? rows : {tasks: rows, skipped: result.skipped.length};
}
export async function readNote(connection: Connection, path: string, signal: AbortSignal) {
  if (!safeNotePath(path)) throw Error(copy.ru.server.notesPath);
  const result = await listNotes(connection, signal);
  if (!(Array.isArray(result) ? result : result.tasks).some((row) => row.path === path))
    throw Error(copy.ru.server.notesForeign);
  const shown = cliNote.safeParse(await run(connection, ['show', '--json', path], signal));
  if (!shown.success || shown.data.path !== path || !inScope(connection, shown.data))
    throw Error(copy.ru.server.notesForeign);
  return note.parse(shown.data);
}
