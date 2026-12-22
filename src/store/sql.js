import { sql, migrationRunner } from '@forge/sql';
import { rateWindow } from '../policy/evaluate.js';
import { logError } from '../log.js';

const CREATE_AGENT_EVENTS = `CREATE TABLE IF NOT EXISTS agent_events (
  id VARCHAR(36) PRIMARY KEY,
  ts BIGINT NOT NULL,
  actor_id VARCHAR(128) NOT NULL,
  actor_kind VARCHAR(32) NOT NULL,
  agent_name VARCHAR(255),
  on_behalf_of VARCHAR(128),
  attribution_source VARCHAR(32),
  lane VARCHAR(16) NOT NULL,
  issue_key VARCHAR(64) NOT NULL,
  project_key VARCHAR(32) NOT NULL,
  event_type VARCHAR(64) NOT NULL,
  field_id VARCHAR(128),
  changelog_id VARCHAR(64),
  from_val TEXT,
  to_val TEXT,
  from_str TEXT,
  to_str TEXT,
  verdict VARCHAR(16) NOT NULL,
  policy_ids TEXT,
  reasons TEXT,
  reverted TINYINT DEFAULT 0,
  reverted_by VARCHAR(128),
  reverted_at BIGINT,
  INDEX idx_ts (ts),
  INDEX idx_actor_ts (actor_id, ts),
  INDEX idx_issue_ts (issue_key, ts)
)`;

// outcome: applied | held | denied | blocked, or still in place after an auto-revert: kept (not safe or possible) | revert_failed (error)
export const NOT_APPLIED = ['held', 'denied', 'blocked'];

let migrated = false;
let migratePromise = null;

export async function runMigrations() {
  // Never edit a released statement: Forge skips names that already ran
  await migrationRunner
    .enqueue('v001_agent_events', CREATE_AGENT_EVENTS)
    .enqueue('v002_outcome', "ALTER TABLE agent_events ADD COLUMN IF NOT EXISTS outcome VARCHAR(16) NOT NULL DEFAULT 'applied'")
    .enqueue('v003_idx_changelog', 'CREATE INDEX IF NOT EXISTS idx_changelog ON agent_events (changelog_id)')
    .run();
  migrated = true;
}

async function ensureMigrated() {
  if (migrated) return;
  if (!migratePromise) {
    migratePromise = runMigrations().catch((err) => {
      migratePromise = null;
      throw err;
    });
  }
  try {
    await migratePromise;
  } catch (err) {
    // Not marked as migrated: the next call retries, and this query reports its own error if the table is missing.
    logError('SQL migration', null, err);
  }
}

export async function insertEvent(row) {
  await ensureMigrated();
  await sql
    .prepare(
      `INSERT INTO agent_events (
        id, ts, actor_id, actor_kind, agent_name, on_behalf_of, attribution_source,
        lane, issue_key, project_key, event_type, field_id, changelog_id,
        from_val, to_val, from_str, to_str, verdict, policy_ids, reasons,
        outcome, reverted, reverted_by, reverted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bindParams(
      row.id,
      Number(row.ts),
      row.actor_id,
      row.actor_kind,
      row.agent_name ?? null,
      row.on_behalf_of ?? null,
      row.attribution_source ?? null,
      row.lane,
      row.issue_key,
      row.project_key,
      row.event_type,
      row.field_id ?? null,
      row.changelog_id ?? null,
      row.from_val ?? null,
      row.to_val ?? null,
      row.from_str ?? null,
      row.to_str ?? null,
      row.verdict,
      JSON.stringify(row.policy_ids || []),
      JSON.stringify(row.reasons || []),
      row.outcome || 'applied',
      row.reverted ? 1 : 0,
      row.reverted_by ?? null,
      row.reverted_at ?? null
    )
    .execute();
}

function agentClause(agent) {
  const names = [].concat(agent);
  const marks = names.map(() => '?').join(', ');
  return { clause: `(agent_name IN (${marks}) OR actor_id IN (${marks}))`, params: [...names, ...names] };
}

// Which of these changelog ids are already logged: Jira can deliver one event twice.
export async function loggedChangelogIds(ids) {
  if (ids.length === 0) return new Set();
  await ensureMigrated();
  const res = await sql
    .prepare(`SELECT changelog_id FROM agent_events WHERE changelog_id IN (${ids.map(() => '?').join(', ')})`)
    .bindParams(...ids)
    .execute();
  return new Set((res?.rows || []).map((r) => r.changelog_id));
}

function whereEvents({
  sinceMinutes = 1440,
  agent = null,
  issueKey = null,
  issueKeys = null,
  projectKey = null,
  lane = null,
  verdict = null,
  standing = false, // only agent changes that were applied and are not reverted
  fields = null,
  exceptFields = null,
  before = null, // { ts, id } of a row: only the rows listed after it
  upTo = null, // the other way round: that row and those listed before it
}) {
  const clauses = ['ts >= ?'];
  const params = [Date.now() - Math.min(Math.max(Number(sinceMinutes) || 1440, 1), 10080) * 60_000];
  const add = (clause, ...values) => {
    clauses.push(clause);
    params.push(...values);
  };
  const oneOf = (list) => `(${list.map(() => '?').join(', ')})`;

  if (agent) {
    const byAgent = agentClause(agent);
    add(byAgent.clause, ...byAgent.params);
  }
  if (issueKey) add('issue_key = ?', issueKey);
  if (issueKeys) add(`issue_key IN ${oneOf(issueKeys)}`, ...issueKeys);
  if (projectKey) add('project_key = ?', projectKey);
  if (lane) add('lane = ?', lane);
  if (verdict) add('verdict = ?', verdict);
  if (standing) add("reverted = 0 AND actor_kind <> 'human' AND outcome NOT IN ('held','denied','blocked')");
  if (fields) add(`field_id IN ${oneOf(fields)}`, ...fields);
  if (exceptFields) add(`(field_id IS NULL OR field_id NOT IN ${oneOf(exceptFields)})`, ...exceptFields);
  if (before) add('(ts < ? OR (ts = ? AND id > ?))', before.ts, before.ts, before.id);
  if (upTo) add('(ts > ? OR (ts = ? AND id <= ?))', upTo.ts, upTo.ts, upTo.id);
  return { where: clauses.join(' AND '), params };
}

export async function listEvents({ limit = 50, maxLimit = 50, ...filter } = {}) {
  await ensureMigrated();
  const clampedLimit = Math.min(Math.max(parseInt(limit, 10) || 50, 1), maxLimit);
  const { where, params } = whereEvents(filter);
  const res = await sql
    .prepare(`SELECT * FROM agent_events WHERE ${where} ORDER BY ts DESC, id LIMIT ${clampedLimit}`)
    .bindParams(...params)
    .execute();
  return res?.rows || [];
}

export async function countByField(filter) {
  await ensureMigrated();
  const { where, params } = whereEvents(filter);
  const res = await sql
    .prepare(`SELECT field_id, COUNT(*) AS cnt FROM agent_events WHERE ${where} GROUP BY field_id`)
    .bindParams(...params)
    .execute();
  return (res?.rows || []).map((r) => ({ field: r.field_id, count: Number(r.cnt) }));
}

export async function listEditedFields(filter) {
  await ensureMigrated();
  const { where, params } = whereEvents(filter);
  const res = await sql
    .prepare(`SELECT DISTINCT issue_key, field_id FROM agent_events WHERE ${where}`)
    .bindParams(...params)
    .execute();
  return res?.rows || [];
}

export async function getEventById(id) {
  await ensureMigrated();
  const res = await sql.prepare('SELECT * FROM agent_events WHERE id = ? LIMIT 1').bindParams(id).execute();
  return res?.rows?.[0] || null;
}

export async function getLatestFlaggedEventByIssue(issueKey) {
  await ensureMigrated();
  const res = await sql
    .prepare(
      "SELECT * FROM agent_events WHERE issue_key = ? AND reverted = 0 AND outcome NOT IN ('held','denied','blocked') AND verdict IN ('YELLOW','RED','BLACK') ORDER BY ts DESC LIMIT 1"
    )
    .bindParams(issueKey)
    .execute();
  return res?.rows?.[0] || null;
}

export async function countByActorSince(agent, sinceMs, lane = null) {
  await ensureMigrated();
  const { clause, params } = agentClause(agent);
  const res = await sql
    .prepare(`SELECT COUNT(*) AS cnt FROM agent_events WHERE ${clause} AND ts >= ?${lane ? ' AND lane = ?' : ''}`)
    .bindParams(...params, Number(sinceMs), ...(lane ? [lane] : []))
    .execute();
  return Number(res?.rows?.[0]?.cnt || 0);
}

// Changes per rate_limit window ({ minutes: count }); edits from before a restore do not count again.
export async function countByWindow(policies, agent, now, { restoredAt = 0, lane = null } = {}) {
  const out = {};
  for (const rule of policies) {
    if (!rule?.enabled || rule.type !== 'rate_limit') continue;
    const minutes = rateWindow(rule);
    out[minutes] ??= await countByActorSince(agent, Math.max(now - minutes * 60_000, restoredAt), lane);
  }
  return out;
}

// Leaves reverted rows alone: a sweep and a single revert can race.
export async function setOutcome(id, outcome, written = null) {
  await ensureMigrated();
  await sql
    .prepare(`UPDATE agent_events SET outcome = ?${written ? ', to_val = ?, to_str = ?, reasons = ?' : ''} WHERE id = ? AND reverted = 0`)
    .bindParams(outcome, ...(written ? [written.val, written.str, JSON.stringify(written.reasons)] : []), id)
    .execute();
}

export async function markReverted(id, by, at) {
  await ensureMigrated();
  await sql
    .prepare('UPDATE agent_events SET reverted = 1, reverted_by = ?, reverted_at = ? WHERE id = ?')
    .bindParams(by, Number(at), id)
    .execute();
}

// Name and account id of every app that edited Jira directly in the last 7 days
export async function directActors() {
  await ensureMigrated();
  const { where, params } = whereEvents({ sinceMinutes: 10080, lane: 'trackwatch' });
  const res = await sql
    .prepare(`SELECT DISTINCT agent_name, actor_id FROM agent_events WHERE ${where} AND actor_kind <> 'human'`)
    .bindParams(...params)
    .execute();
  return res?.rows || [];
}

// One row per agent name; direct edits under a name in splitNames get a row per account instead
export async function towerStats(sinceMinutes = 1440, splitNames = []) {
  await ensureMigrated();
  const sinceMs = Date.now() - Math.min(Math.max(Number(sinceMinutes) || 1440, 1), 10080) * 60_000;
  const split = splitNames.length > 0 ? `lane = 'trackwatch' AND agent_name IN (${splitNames.map(() => '?').join(', ')})` : '1 = 0';
  const res = await sql
    .prepare(
      `SELECT
        CASE WHEN ${split} THEN actor_id ELSE COALESCE(agent_name, actor_id) END AS agent_key,
        MAX(agent_name) AS shown_name,
        MAX(actor_id) AS actor_id,
        COUNT(*) AS total_changes,
        SUM(CASE WHEN verdict IN ('YELLOW','RED','BLACK') THEN 1 ELSE 0 END) AS violations,
        SUM(CASE WHEN outcome = 'held' OR (lane = 'trackwatch' AND reverted = 0 AND verdict <> 'GREEN' AND outcome NOT IN ('denied','blocked')) THEN 1 ELSE 0 END) AS open_items,
        MAX(ts) AS last_ts,
        MAX(CASE WHEN attribution_source = 'demo' THEN 1 ELSE 0 END) AS simulated
      FROM agent_events
      WHERE ts >= ?
      GROUP BY agent_key
      ORDER BY total_changes DESC
      LIMIT 50`
    )
    .bindParams(...splitNames, sinceMs)
    .execute();
  return res?.rows || [];
}

export async function countReverts({ actor_id: actorId, issue_key: issueKey, field_id: fieldId }, by, sinceMs) {
  await ensureMigrated();
  const res = await sql
    .prepare('SELECT COUNT(*) AS cnt FROM agent_events WHERE issue_key = ? AND actor_id = ? AND field_id = ? AND reverted = 1 AND reverted_by = ? AND reverted_at >= ?')
    .bindParams(issueKey, actorId, fieldId, by, Number(sinceMs))
    .execute();
  return Number(res?.rows?.[0]?.cnt || 0);
}

export async function deleteDemoEvents() {
  await ensureMigrated();
  await sql
    .prepare("DELETE FROM agent_events WHERE attribution_source = 'demo' OR changelog_id LIKE 'demo-%' OR id LIKE 'demo-%'")
    .execute();
}

const PERSON_COLUMNS = ['actor_id', 'on_behalf_of', 'reverted_by'];
const PERSON_VALUES = [['from_val', 'from_str'], ['to_val', 'to_str']];

// Every account the log mentions, with the time of its oldest row
export async function accountTimes() {
  await ensureMigrated();
  const parts = [
    ...PERSON_COLUMNS.map((c) => `SELECT ${c} AS id, MIN(ts) AS ts FROM agent_events GROUP BY ${c}`),
    ...PERSON_VALUES.map(([c]) => `SELECT ${c} AS id, MIN(ts) AS ts FROM agent_events WHERE field_id = 'assignee' GROUP BY ${c}`),
  ];
  const times = new Map();
  for (const part of parts) {
    for (const { id, ts } of (await sql.prepare(part).execute())?.rows || []) {
      if (id) times.set(id, Math.min(times.get(id) ?? Infinity, Number(ts)));
    }
  }
  return times;
}

export async function renameAccount(id, name) {
  await ensureMigrated();
  await sql.prepare("UPDATE agent_events SET agent_name = ? WHERE actor_id = ? AND actor_kind = 'human'").bindParams(name, id).execute();
  for (const [val, str] of PERSON_VALUES) {
    await sql.prepare(`UPDATE agent_events SET ${str} = ? WHERE field_id = 'assignee' AND ${val} = ?`).bindParams(name, id).execute();
  }
}

export async function forgetAccount(id, placeholder) {
  await ensureMigrated();
  await sql.prepare('UPDATE agent_events SET agent_name = ? WHERE actor_id = ?').bindParams(placeholder, id).execute();
  for (const [val, str] of PERSON_VALUES) {
    await sql.prepare(`UPDATE agent_events SET ${val} = ?, ${str} = ? WHERE field_id = 'assignee' AND ${val} = ?`).bindParams(placeholder, placeholder, id).execute();
  }
  for (const column of PERSON_COLUMNS) {
    await sql.prepare(`UPDATE agent_events SET ${column} = ? WHERE ${column} = ?`).bindParams(placeholder, id).execute();
  }
}
