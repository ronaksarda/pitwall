import crypto from 'node:crypto';
import { NOT_APPLIED } from '../store/sql.js';

/**
 * Pure revert planner from an agent_events row.
 * Jira may leave fromString null and put the value in from (or the reverse), so never treat one missing side as empty.
 */
export function planRevert(row) {
  if (!row) return { kind: 'manual', why: 'Missing event row' };
  if (row.event_type === 'delete' || row.event_type === 'avi:jira:deleted:issue') {
    return { kind: 'irreversible' };
  }

  // Jira can log one change of a multi-value field as one item per value. No single item knows the whole field.
  if (/:\d+$/.test(row.changelog_id || '')) {
    return { kind: 'manual', why: `Jira logged this ${row.field_id} change in several parts, so the old value is not certain` };
  }

  const field = row.field_id;
  const priorText = row.from_str ?? row.from_val;
  // Jira writes "was empty" as null on both sides; a name without its id is a value we cannot restore.
  const idLost = !row.from_val && Boolean(row.from_str);
  const unknown = { kind: 'manual', why: `Manual revert needed: the previous ${field} was not recorded` };
  switch (field) {
    case 'summary':
      return priorText ? { kind: 'put', body: { summary: priorText } } : unknown;
    case 'priority':
      return row.from_val
        ? { kind: 'put', body: { priority: { id: String(row.from_val) } } }
        : { kind: 'manual', why: 'Missing prior priority id' };
    case 'assignee':
      if (idLost) return unknown;
      return {
        kind: 'put',
        body: { assignee: row.from_val ? { accountId: String(row.from_val) } : null },
      };
    case 'labels':
      if (priorText == null) return unknown;
      return {
        kind: 'put',
        body: { labels: priorText.split(' ').filter(Boolean) },
      };
    case 'duedate':
      if (idLost) return unknown;
      return { kind: 'put', body: { duedate: row.from_val || null } };
    case 'fixVersions': {
      if (idLost) return unknown;
      const ids = row.from_val
        ? String(row.from_val).split(',').map((s) => s.trim()).filter(Boolean).map((id) => ({ id }))
        : [];
      return { kind: 'put', body: { fixVersions: ids } };
    }
    case 'status':
      return {
        kind: 'transition',
        toStatusId: row.from_val ? String(row.from_val) : null,
        toStatusName: row.from_str || null,
      };
    case 'description':
      return { kind: 'manual', why: 'Manual revert needed: restore the description from the issue history' };
    default:
      return { kind: 'manual', why: `Pit Wall cannot undo changes to: ${field}` };
  }
}

/**
 * Normalize live Jira issue.fields[fieldId] to match changelog to_val/to_str.
 */
export function extractLiveFieldValue(fieldId, fields = {}) {
  const val = fields[fieldId];
  switch (fieldId) {
    case 'priority':
    case 'status':
      return val?.id ? String(val.id) : null;
    case 'assignee':
      return val?.accountId ? String(val.accountId) : null;
    case 'labels':
      return Array.isArray(val) ? val.join(' ') : '';
    case 'fixVersions':
      return Array.isArray(val) ? val.map((v) => v.id).join(', ') : '';
    case 'summary':
    case 'duedate':
      return val ?? null;
    default:
      return val ?? null;
  }
}

// One side ('from' or 'to') of a logged change, comparable with extractLiveFieldValue: labels and summary as text, the rest by id
export function valueOf(row, side) {
  const [val, str] = [row[`${side}_val`], row[`${side}_str`]];
  return ['labels', 'summary'].includes(row.field_id) ? str ?? val : val ?? str;
}

// False when the field was changed after this edit
export function stillHolds(row, liveVal) {
  return String(liveVal ?? '') === String(valueOf(row, 'to') ?? '');
}

export function pickTransition(plan, transitions) {
  const matches = (transitions || []).filter(
    (t) =>
      (plan.toStatusId && String(t.to?.id) === plan.toStatusId) ||
      (plan.toStatusName && String(t.to?.name || '').toLowerCase() === plan.toStatusName.toLowerCase())
  );
  return matches.find((t) => !t.fields || Object.keys(t.fields).length === 0) || matches[0];
}

/**
 * Execute revert with loop guard, stale check, and trace routing.
 */
export async function executeRevert(eventId, byAccountId, deps) {
  const { kv, sql, jira, publish, rewindId } = deps;
  const row = await sql.getEventById(eventId);
  if (!row) return { status: 'NOT_FOUND', message: `Event ${eventId} not found` };

  if (NOT_APPLIED.includes(row.outcome)) {
    return { status: 'NOT_APPLIED', message: `Nothing to revert: this change was ${row.outcome} and never applied` };
  }

  const guardKey = `revert:ev:${row.id}`;
  const guard = await kv.get(guardKey);
  // The queue can deliver a Rewind again after it was cut off, perhaps between the write to Jira and the log
  const resumed = Boolean(rewindId) && guard?.rewindId === rewindId;
  if (row.reverted || (guard && !resumed)) {
    return { status: 'ALREADY_REVERTED', eventId: row.id, byThisRewind: resumed };
  }
  const done = async () => {
    await sql.markReverted(row.id, byAccountId, Date.now());
    if (publish) await publish({ type: 'reverted', eventId: row.id, issueKey: row.issue_key });
    return { status: 'REVERTED', eventId: row.id, issueKey: row.issue_key, field: row.field_id };
  };

  const plan = planRevert(row);
  if (plan.kind === 'irreversible') {
    return { status: 'irreversible', message: 'Issue deletion cannot be reverted' };
  }
  if (plan.kind === 'manual') {
    return { status: 'manual', message: plan.why };
  }

  // Stale check against live Jira issue
  const issue = await jira.getIssue(row.issue_key);
  const live = extractLiveFieldValue(row.field_id, issue?.fields);
  if (!stillHolds(row, live)) {
    if (resumed && String(live ?? '') === String(valueOf(row, 'from') ?? '')) return done();
    return { status: 'manual', message: `Manual revert needed: ${row.field_id} changed since agent edit`, reason: 'changed since' };
  }

  let chosenTransition = null;
  if (plan.kind === 'transition') {
    chosenTransition = pickTransition(plan, await jira.getTransitions(row.issue_key));
    if (!chosenTransition) {
      return { status: 'manual', message: `Manual revert needed: no transition to ${plan.toStatusName || plan.toStatusId}` };
    }
  }

  // Write loop guard after validation, roll back on Jira error
  await kv.set(guardKey, { at: Date.now(), by: byAccountId, ...(rewindId ? { rewindId } : {}) });
  const trace = `pitwall-revert-${crypto.randomUUID()}`;

  try {
    if (plan.kind === 'put') {
      await jira.putIssue(row.issue_key, { fields: plan.body }, trace);
    } else if (plan.kind === 'transition') {
      await jira.postTransition(row.issue_key, chosenTransition.id, trace);
    }
  } catch (err) {
    if (kv.del) await kv.del(guardKey).catch(() => {});
    throw err;
  }

  return done();
}
