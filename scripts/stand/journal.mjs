import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {realpathSync, statSync} from 'node:fs';
import {basename, dirname, join} from 'node:path';

const plugin = 'oxi-op';
const day = 86_400_000;

// v0.1.20: journal.ts (action records) and server.ts (display receipts).
// Nothing is pending delivery. No provider, agent or credential is needed.
function row(i, size, now, instance) {
  const ms = now - Math.floor(i * 9 * day / (size - 1));
  const at = new Date(ms).toISOString();
  const id = randomUUID();
  const scope = 'example:session-' + (i % 31) + ':';
  if (i % 20 === 0) {
    return ['display:' + scope + id, {
      interactionId: id, mountedAt: at, lastSeenAt: at, visibleEver: true,
    }, ms];
  }
  const action = {id, instance, kind: 'run', label: 'run', profile: 'example',
    startedAt: at, updatedAt: at};
  const outcome = i % 11 === 0 ? {state: 'cancelled', cancelReason: 'user'}
    : {state: 'completed', result: {completed: true}};
  return ['action:' + scope + at + ':' + id, {...action, ...outcome}, ms];
}

function database(data, readOnly, work) {
  const file = join(data, 'bb.db');
  if (process.env.RUNNER_ENVIRONMENT !== 'github-hosted' || !process.env.RUNNER_TEMP ||
      dirname(dirname(data)) !== process.env.RUNNER_TEMP || !/^stand-\w{6}$/.test(basename(dirname(data))) ||
      realpathSync(file) !== file || !statSync(file).isFile() || statSync(file).nlink !== 1) {
    throw new Error('not a disposable database');
  }
  const db = new DatabaseSync(file, {readOnly, timeout: 5000});
  try {
    // Use the table created by the server, never a test DDL or a copied database.
    const columns = db.prepare("PRAGMA table_info('plugin_kv')").all().map(row => row.name);
    if (!['plugin_id', 'key', 'value', 'updated_at'].every(key => columns.includes(key))) {
      throw new Error('unexpected plugin_kv schema');
    }
    return work(db);
  } finally {
    db.close();
  }
}

function counts(db) {
  return db.prepare(`SELECT count(*) AS total,
    count(*) FILTER (WHERE key GLOB 'action:*') AS actions,
    count(*) FILTER (WHERE key GLOB 'display:*') AS display,
    count(*) FILTER (WHERE key GLOB 'recent:display:*') AS recent,
    count(*) FILTER (WHERE key = 'journal:maintenance:v2') AS marker
    FROM plugin_kv WHERE plugin_id = ?`).get(plugin);
}

export function seed(data, size) {
  return database(data, false, db => {
    const now = Date.now();
    const instance = randomUUID();
    db.exec('BEGIN IMMEDIATE');
    // A fresh v0.1.21 install can already have swept the empty journal.
    // Replace only this plugin's disposable partition with the legacy state.
    db.prepare('DELETE FROM plugin_kv WHERE plugin_id = ?').run(plugin);
    const insert = db.prepare('INSERT INTO plugin_kv (plugin_id, key, value, updated_at) VALUES (?, ?, ?, ?)');
    for (let i = 0; i < size; i++) {
      const [key, value, ms] = row(i, size, now, instance);
      insert.run(plugin, key, JSON.stringify(value), ms);
    }
    db.exec('COMMIT');
    return counts(db);
  });
}

export function inspect(data) {
  return database(data, true, counts);
}
