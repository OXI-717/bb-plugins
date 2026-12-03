import type { BbPluginApi } from '@get-bb/plugin-sdk';

// BB records each SQL string by index. Append new statements without editing existing ones.
const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS federation_bindings (localOwnerThreadId TEXT NOT NULL, ownerProjectId TEXT NOT NULL, serverId TEXT NOT NULL, projectId TEXT NOT NULL, remoteThreadId TEXT NOT NULL, alias TEXT, lastNotifiedSeq INTEGER NOT NULL, watchCursor INTEGER NOT NULL, namespace TEXT NOT NULL, configFingerprint TEXT NOT NULL, capability TEXT NOT NULL, bindingEpoch TEXT NOT NULL, PRIMARY KEY(localOwnerThreadId,serverId,projectId,remoteThreadId))`,
  `CREATE TABLE IF NOT EXISTS federation_notifications (localOwnerThreadId TEXT NOT NULL, serverId TEXT NOT NULL, projectId TEXT NOT NULL, remoteThreadId TEXT NOT NULL, eventSeq INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('notifying','notified','uncertain')), PRIMARY KEY(localOwnerThreadId,serverId,projectId,remoteThreadId,eventSeq))`,
  `CREATE TABLE IF NOT EXISTS federation_write_barriers (ownerThreadId TEXT PRIMARY KEY, markedAt INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS federation_action_audit (attempt TEXT PRIMARY KEY, at INTEGER NOT NULL, action TEXT NOT NULL, originServerId TEXT NOT NULL, ownerProjectId TEXT, ownerThreadId TEXT, serverId TEXT, projectId TEXT, threadId TEXT, idempotencyKey TEXT, outcome TEXT NOT NULL, finishedAt INTEGER)`,
  `CREATE TABLE IF NOT EXISTS federation_action_claims (ownerThreadId TEXT NOT NULL, idempotencyKey TEXT NOT NULL, fingerprint TEXT NOT NULL, attempt TEXT NOT NULL, at INTEGER NOT NULL, serverId TEXT NOT NULL, projectId TEXT NOT NULL, threadId TEXT NOT NULL, PRIMARY KEY(ownerThreadId,idempotencyKey))`,
  `CREATE INDEX IF NOT EXISTS federation_action_origin_rate ON federation_action_claims(ownerThreadId, at)`,
  `CREATE INDEX IF NOT EXISTS federation_action_destination_rate ON federation_action_claims(serverId, projectId, threadId, at)`,
  `CREATE TABLE IF NOT EXISTS federation_action_fingerprint_key (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS federation_action_origin (id INTEGER PRIMARY KEY CHECK(id=1), serverId TEXT NOT NULL)`,
];

export function openDatabase(bb: BbPluginApi) {
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  return db;
}
