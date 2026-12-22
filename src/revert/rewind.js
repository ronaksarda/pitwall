import crypto from 'node:crypto';
import { Queue } from '@forge/events';
import { kv, getRegistryMap, agentNames } from '../store/kv.js';
import { listEvents } from '../store/sql.js';
import { jiraClient } from '../jira/client.js';
import { planRevert, pickTransition, extractLiveFieldValue, stillHolds, valueOf } from './revert.js';

const WINDOWS = [15, 60, 1440];
// shortcut: newest 300 edits per lane, so preview fits 25 s and the undo fits 15 min; split the undo over several jobs to raise it
const MAX_EDITS = 300;
const MAX_TRANSITION_READS = 50;
const PLAN_TTL = 3600;
const FIELDS = ['summary', 'priority', 'assignee', 'labels', 'duedate', 'fixVersions', 'status'];

const planKey = (id) => `rewind:${id}`;

// Rows come newest first by time. Jira's changelog ids settle edits that share a time or were delivered out of order.
function newestFirst(rows) {
  const id = (r) => Number(r.changelog_id?.split(':')[0]);
  return rows.every((r) => id(r) > 0) ? [...rows].sort((a, b) => id(b) - id(a)) : rows;
}

async function readTransitions(issueKeys) {
  const out = new Map();
  const keys = issueKeys.slice(0, MAX_TRANSITION_READS); // the rest is checked when the undo runs
  for (let i = 0; i < keys.length; i += 10) {
    await Promise.all(keys.slice(i, i + 10).map(async (key) => {
      out.set(key, await jiraClient.getTransitions(key).catch(() => null));
    }));
  }
  return out;
}

/**
 * What undoing an agent's direct edits would do, field by field. Writes nothing to Jira or the log;
 * the plan is kept for an hour so that confirmRewind undoes exactly what was shown.
 */
export async function previewRewind({ agentKey, sinceMinutes }, ctx) {
  if (!agentKey) throw new Error('agentKey required');
  if (!WINDOWS.includes(sinceMinutes)) throw new Error('Choose the last 15 minutes, 1 hour or 24 hours.');
  const names = agentNames(await getRegistryMap(), agentKey);
  const filter = { agent: names, sinceMinutes, standing: true, limit: MAX_EDITS + 1, maxLimit: MAX_EDITS + 1 };
  const [direct, pitlane] = await Promise.all(['trackwatch', 'pitlane'].map((lane) => listEvents({ ...filter, lane })));
  const rows = [...direct.slice(0, MAX_EDITS), ...pitlane.slice(0, MAX_EDITS)];

  // Read as the viewer: Jira leaves out what they cannot browse, and so does the plan
  const live = new Map();
  if (rows.length > 0) {
    const keys = [...new Set(rows.map((r) => r.issue_key))];
    for (const issue of await jiraClient.readIssues(keys, FIELDS)) live.set(issue.key, issue.fields);
  }
  const visible = rows.filter((r) => live.has(r.issue_key) || r.event_type === 'delete');

  const chains = new Map();
  const kept = [];
  const keep = (row, kind, reason, detail = reason) =>
    kept.push({ eventId: row.id, issueKey: row.issue_key, field: row.field_id, event_type: row.event_type, kind, reason, detail });
  for (const row of visible) {
    if (row.lane === 'pitlane') {
      // Only a GREEN Pit Lane change is written without a hold
      keep(row, 'pitlane', row.verdict === 'GREEN' ? 'passed policy in Pit Lane' : 'approved by a person');
      continue;
    }
    const key = `${row.issue_key}|${row.field_id}`;
    chains.set(key, [...(chains.get(key) || []), row]);
  }
  const transitions = await readTransitions([...chains.values()].filter(([r]) => r.field_id === 'status').map(([r]) => r.issue_key));

  const undo = [];
  const fields = [];
  for (const chain of chains.values()) {
    const ordered = newestFirst(chain);
    const { issue_key: issueKey, field_id: field } = ordered[0];
    let value = extractLiveFieldValue(field, live.get(issueKey));
    let stuck = false; // once one edit stays, so do the older ones below it
    const undone = [];
    for (const row of ordered) {
      const plan = planRevert(row);
      const options = undone.length === 0 && transitions.get(issueKey);
      if (plan.kind === 'irreversible') keep(row, 'cannot', 'cannot be undone', 'A deleted issue cannot be restored');
      else if (plan.kind === 'manual') keep(row, 'cannot', 'cannot be undone', plan.why);
      else if (stuck || !stillHolds(row, value)) keep(row, 'changed', 'changed since');
      else if (plan.kind === 'transition' && options && !pickTransition(plan, options)) {
        keep(row, 'cannot', 'cannot be undone', `The workflow has no transition back to ${plan.toStatusName || 'the old status'}`);
      } else {
        undone.push(row);
        value = valueOf(row, 'from');
        continue;
      }
      stuck = true;
    }
    if (undone.length === 0) continue;
    undo.push(...undone.map((r) => ({ eventId: r.id, issueKey, field })));
    const last = undone.at(-1);
    fields.push({ issueKey, field, edits: undone.length, now: undone[0].to_str ?? undone[0].to_val, after: last.from_str ?? last.from_val });
  }

  const previewId = undo.length > 0 ? crypto.randomUUID() : null;
  if (previewId) {
    await kv.set(planKey(previewId), { agentKey: names[0], by: ctx.accountId, at: Date.now(), undo, kept }, { ttl: PLAN_TTL });
  }
  const count = (kind) => kept.filter((k) => k.kind === kind).length;
  return {
    previewId,
    agentKey: names[0],
    counts: { undo: undo.length, changed: count('changed'), cannot: count('cannot'), pitlane: count('pitlane'), hidden: rows.length - visible.length },
    truncated: direct.length > MAX_EDITS || pitlane.length > MAX_EDITS,
    fields,
    kept,
  };
}

export async function getPlan(previewId) {
  return kv.get(planKey(previewId));
}

export async function dropPlan(previewId) {
  await kv.del(planKey(previewId));
}

export async function confirmRewind({ previewId }, ctx) {
  const plan = previewId && (await getPlan(previewId));
  // Expired KVS values can be readable for a while
  if (!plan || plan.by !== ctx.accountId || Date.now() - plan.at > PLAN_TTL * 1000) {
    throw new Error('This preview has expired. Preview again.');
  }
  if (plan.queued) throw new Error('This Rewind is already running.');
  await kv.set(planKey(previewId), { ...plan, queued: true }, { ttl: PLAN_TTL });
  await new Queue({ key: 'pitwall-revert' }).push({ body: { type: 'sweep', previewId } });
  return { agentKey: plan.agentKey, count: plan.undo.length };
}
