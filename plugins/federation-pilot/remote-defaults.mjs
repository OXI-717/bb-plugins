// Fields that the BB 0.52 web app reads without checking for absence, and that
// older remote servers do not send. Only absent fields are filled: reported
// values, `null` included, and unknown fields stay. This is not validation.

// Each gets a neutral value: no route, no warnings, the narrowest permission mode.
export const HOST_DEFAULTS = Object.freeze({
  type: "persistent", status: "disconnected", machineProviderId: null, ownerThreadId: null,
  kind: null, detectedKind: null, kindOverride: null, os: null, model: null,
  notifyWhenOffline: null, warnWhenOffline: false, maxPermissionMode: "accept-edits",
  lastSeenAt: null, route: null, lastRejectedProtocolVersion: null, createdAt: 0, updatedAt: 0,
});
export const LIFECYCLE_DEFAULTS = Object.freeze({ phase: "active", suspendedAt: null, message: null, pendingLog: "", teardown: null });

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const each = (value, visit) => Array.isArray(value) ? value.reduce((filled, item) => visit(item) || filled, false) : false;

/** Adds absent fields and tells whether there were any. */
function fill(record, defaults) {
  if (!isRecord(record)) return false;
  let filled = false;
  for (const [key, value] of Object.entries(defaults)) if (record[key] === undefined) {
    record[key] = Array.isArray(value) ? [...value] : isRecord(value) ? { ...value } : value;
    filled = true;
  }
  return filled;
}

const listedThread = (thread) => fill(thread, { workEnvironmentIds: [] });
const project = (value) => each(value?.threads, listedThread);
function threadDetail(thread) {
  const own = fill(thread, { failedTurn: null, workEnvironmentIds: [] });
  // `?include=environment,host` puts the machine record into the answer.
  const host = fill(thread?.host, { ...HOST_DEFAULTS, lifecycle: LIFECYCLE_DEFAULTS });
  return fill(thread?.host?.lifecycle, LIFECYCLE_DEFAULTS) || host || own;
}

function row(value) {
  if (!isRecord(value)) return false;
  if (value.kind === "turn") return each(value.children, row);
  if (value.kind !== "work") return false;
  if (value.workKind === "workflow") return fill(value, { script: null });
  if (value.workKind !== "delegation") return false;
  const own = fill(value, { backgroundScript: null });
  return each(value.childRows, row) || own;
}
function rowPatch(patch) {
  return each(patch?.ops, (op) => {
    if (!Array.isArray(op) || op[0] !== "set" || !Array.isArray(op[1])) return false;
    // A patch can set a whole list of nested rows or one row in it.
    const [parent, last] = [op[1].at(-2), op[1].at(-1)];
    const rows = (key) => key === "children" || key === "childRows";
    if (rows(last)) return each(op[2], row);
    return typeof last === "number" && rows(parent) && row(op[2]);
  });
}
const windowRows = (fields) => [fields?.activeWorkflows, fields?.activeBackgroundCommands, fields?.timelinePage?.olderRowUpdates]
  .reduce((filled, rows) => each(rows, row) || filled, false);

/** A whole timeline or an update of one, from an answer or a live frame. Changes it in place. */
export function fillTimeline(timeline) {
  if (!isRecord(timeline)) return false;
  if (isRecord(timeline.delta)) {
    // An update lists only what changed, so its absent window fields must stay absent.
    const { delta } = timeline;
    return [each(delta.upsertRows, row), each(delta.patchRows, rowPatch), windowRows(delta.fields)].includes(true);
  }
  if (!Array.isArray(timeline.rows)) return false;
  return [fill(timeline, { pendingSteers: [] }), each(timeline.rows, row), windowRows(timeline)].includes(true);
}

/** Fills a successful answer of a remote server in place and tells whether anything was absent. */
export function fillRemoteAnswer(path, data) {
  const route = path.split("?")[0];
  if (route === "/api/v1/sidebar-bootstrap") return each(data?.projects, project);
  if (route === "/api/v1/projects") return each(data, project);
  if (route === "/api/v1/threads") return each(data, listedThread);
  if (/^\/api\/v1\/threads\/thr_[a-z0-9]+$/.test(route)) return threadDetail(data);
  if (/^\/api\/v1\/threads\/thr_[a-z0-9]+\/timeline$/.test(route)) return fillTimeline(data);
  if (/^\/api\/v1\/threads\/thr_[a-z0-9]+\/timeline\/turn-summary-details$/.test(route)) return each(data?.rows, row);
  return false;
}
