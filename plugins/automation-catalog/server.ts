import { PLUGIN_CLI_OUTPUT_MAX_BYTES, type BbPluginApi } from "@get-bb/plugin-sdk";
import { catalogMigration, catalogTaskIdIndex, migrateCatalogRunsIndex, registerCatalog } from "./src/catalog";
import { auditMigration } from "./src/audit";

const LIST_LIMIT = 100;
const LIST_USAGE = "bb automation-catalog list [--project ID] [--source ID] [--offset N] [--json]";
const FULL_LIST = "bb plugin rpc call automation-catalog catalog_list --json";

function listOptions(args: string[]) {
  const options = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const [name, value] = args.slice(index, index + 2);
    if (!["--project", "--source", "--offset"].includes(name)) throw new Error(`Unknown option: ${name}`);
    if (!value || value.startsWith("--")) throw new Error(`${name} needs a value`);
    if (options.has(name)) throw new Error(`${name} is given twice`);
    options.set(name, value);
  }
  const offset = options.get("--offset") ?? "0";
  if (!/^\d{1,9}$/.test(offset)) throw new Error("--offset needs a whole number, 0 or more");
  return { project: options.get("--project"), source: options.get("--source"), offset: Number(offset) };
}

export default function plugin(bb: BbPluginApi) {
  const db = bb.storage.database();
  db.exec("PRAGMA foreign_keys = ON");
  let reclaimSpace = false;
  db.transaction(() => {
    db.exec("CREATE TABLE IF NOT EXISTS catalog_migrations (version INTEGER PRIMARY KEY)");
    if (!db.prepare("SELECT version FROM catalog_migrations WHERE version = 1").get()) {
      db.exec(catalogMigration);
      db.prepare("INSERT INTO catalog_migrations(version) VALUES (1)").run();
    }
    if (!db.prepare("SELECT version FROM catalog_migrations WHERE version = 2").get()) {
      db.exec(auditMigration);
      db.prepare("INSERT INTO catalog_migrations(version) VALUES (2)").run();
    }
    if (!db.prepare("SELECT version FROM catalog_migrations WHERE version = 3").get()) {
      reclaimSpace = migrateCatalogRunsIndex(db);
      db.prepare("INSERT INTO catalog_migrations(version) VALUES (3)").run();
    }
    if (!db.prepare("SELECT version FROM catalog_migrations WHERE version = 4").get()) {
      db.exec(catalogTaskIdIndex);
      db.prepare("INSERT INTO catalog_migrations(version) VALUES (4)").run();
    }
  })();
  if (reclaimSpace) {
    try {
      db.exec("PRAGMA auto_vacuum = INCREMENTAL");
      db.exec("VACUUM");
    } catch {
      /* best-effort space reclamation after v3 prune */
    }
  }
  const catalog = registerCatalog(bb, db);
  function reply(value: unknown, stderr?: string) {
    const stdout = JSON.stringify(value);
    if (Buffer.byteLength(stdout) > PLUGIN_CLI_OUTPUT_MAX_BYTES) return { exitCode: 1, stderr: "Result exceeds CLI output limit; use catalog RPC or narrow history pagination." };
    return { exitCode: 0, stdout, ...(stderr ? { stderr } : {}) };
  }
  bb.cli.register({
    name: "automation-catalog",
    summary: "Inspect automation inventory and execution history",
    commands: [
      { name: "list", summary: `List up to ${LIST_LIMIT} catalog entries; "truncated" tells that more follow`, usage: LIST_USAGE },
      { name: "detail", summary: "Read execution history", usage: "bb automation-catalog detail <key> [--offset N] [--json]" },
    ],
    async run(argv) {
      const args = argv.filter(arg => arg !== "--json");
      const command = args.shift();
      if (command === "list") {
        const data = catalog.list();
        let options;
        try {
          options = listOptions(args);
          // An empty answer for a mistyped source would look like lost entries.
          if (options.source !== undefined && !data.sources.some(item => item.id === options!.source)) throw new Error(`Unknown source: ${options.source}`);
        } catch (error) {
          return { exitCode: 1, stderr: `${(error as Error).message}\nUsage: ${LIST_USAGE}` };
        }
        const { project, source, offset } = options;
        const found = data.tasks.filter(task => (project === undefined || task.projectId === project) && (source === undefined || task.sourceId === source));
        const tasks = found.slice(offset, offset + LIST_LIMIT);
        const truncated = offset + tasks.length < found.length;
        return reply({ ...data, tasks, total: found.length, truncated }, truncated
          ? `The list is incomplete: ${tasks.length} of ${found.length} entries are shown. For all entries run: ${FULL_LIST}` : undefined);
      }
      if (command === "detail" && (args.length === 1 || (args.length === 3 && args[1] === "--offset"))) {
        return reply(catalog.detail({ key: args[0], offset: Number(args[2] ?? 0), limit: 25 }));
      }
      return { exitCode: command === undefined || command === "--help" ? 0 : 1, stdout: `${LIST_USAGE}\n  Shows up to ${LIST_LIMIT} entries. "truncated": true means that more follow.\nbb automation-catalog detail <key> [--offset N] [--json]\nAll entries: ${FULL_LIST}\nPublish: bb plugin rpc call automation-catalog catalog_publish --input-file snapshot.json` };
    },
  });
}
