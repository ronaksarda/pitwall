import crypto from 'node:crypto';

/**
 * Pure revert planner from an agent_events row + optional ADF snapshot.
 */
export function planRevert(row, adfSnapshot = null) {
  if (!row) return { kind: 'manual', why: 'Missing event row' };
  if (row.event_type === 'delete' || row.event_type === 'avi:jira:deleted:issue') {
    return { kind: 'irreversible' };
  }

  const field = row.field_id;
  switch (field) {
    case 'summary':
      return { kind: 'put', body: { summary: row.from_str ?? '' } };
    case 'priority':
      return row.from_val
        ? { kind: 'put', body: { priority: { id: String(row.from_val) } } }
        : { kind: 'manual', why: 'Missing prior priority id' };
    case 'assignee':
      return {
        kind: 'put',
        body: { assignee: row.from_val ? { accountId: String(row.from_val) } : null },
      };
    case 'labels':
      return {
        kind: 'put',
        body: { labels: (row.from_str || '').split(' ').filter(Boolean) },
      };
    case 'duedate':
      return { kind: 'put', body: { duedate: row.from_val || null } };
    case 'fixVersions': {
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
      if (adfSnapshot && typeof adfSnapshot === 'object') {
        return { kind: 'put', body: { description: adfSnapshot } };
      }
      return { kind: 'manual', why: 'Manual revert needed: no ADF description snapshot' };
    default:
      return { kind: 'manual', why: `Unsupported field for auto-revert: ${field}` };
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

/**
 * Execute revert with loop guard, stale check, and trace routing.
 */
export async function executeRevert(eventId, byAccountId, deps) {
  const { kv, sql, jira, publish } = deps;
  const row = await sql.getEventById(eventId);
  if (!row) return { status: 'NOT_FOUND', message: `Event ${eventId} not found` };

  const guardKey = row.changelog_id ? `revert:${row.changelog_id}` : `revert:ev:${row.id}`;
  if (await kv.get(guardKey)) {
    return { status: 'ALREADY_REVERTED', eventId: row.id };
  }

  const adfSnapshot = row.field_id === 'description' ? await kv.get(`adf:${row.issue_key}`) : null;
  const plan = planRevert(row, adfSnapshot);
  if (plan.kind === 'irreversible') {
    return { status: 'irreversible', message: 'Issue deletion cannot be reverted' };
  }
  if (plan.kind === 'manual') {
    return { status: 'manual', message: plan.why };
  }

  // Stale check against live Jira issue (skip for ADF description)
  if (row.field_id !== 'description') {
    const issue = await jira.getIssue(row.issue_key);
    const liveVal = extractLiveFieldValue(row.field_id, issue?.fields);
    const expectedVal = row.field_id === 'labels' ? (row.to_str || '') : (row.to_val ?? null);
    if (String(liveVal ?? '') !== String(expectedVal ?? '')) {
      return { status: 'manual', message: `Manual revert needed: ${row.field_id} changed since agent edit` };
    }
  }

  let chosenTransition = null;
  if (plan.kind === 'transition') {
    const transitions = await jira.getTransitions(row.issue_key);
    const matches = (transitions || []).filter(
      (t) =>
        (plan.toStatusId && String(t.to?.id) === plan.toStatusId) ||
        (plan.toStatusName && String(t.to?.name || '').toLowerCase() === plan.toStatusName.toLowerCase())
    );
    chosenTransition = matches.find((t) => !t.fields || Object.keys(t.fields).length === 0) || matches[0];
    if (!chosenTransition) {
      return { status: 'manual', message: `Manual revert needed: no transition to ${plan.toStatusName || plan.toStatusId}` };
    }
  }

  // Write loop guard after validation, roll back on Jira error
  await kv.set(guardKey, { at: Date.now(), by: byAccountId });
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

  const now = Date.now();
  await sql.markReverted(row.id, byAccountId, now);
  if (publish) await publish({ type: 'reverted', eventId: row.id, issueKey: row.issue_key });
  return { status: 'REVERTED', eventId: row.id, issueKey: row.issue_key, field: row.field_id };
}
