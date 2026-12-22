import crypto from 'node:crypto';
import { Queue } from '@forge/events';
import { evaluate } from '../policy/evaluate.js';
import { kv, getPolicies, getAllFlags, getRegistryMap, getSettings } from '../store/kv.js';
import { insertEvent, countByActorSince, listEvents } from '../store/sql.js';
import { jiraClient } from '../jira/client.js';
import { publishFeedEvent } from '../realtime/publish.js';

export const ISSUE_KEY_RE = /^[A-Z][A-Z0-9_]+-\d+$/;
export const ALLOWED_FIELDS = new Set([
  'summary',
  'priority',
  'assignee',
  'labels',
  'duedate',
  'fixVersions',
  'status',
]);

const revertQueue = new Queue({ key: 'pitwall-revert' });

export function validateProposal({ agentName, issueKey, field }) {
  if (!agentName || typeof agentName !== 'string') throw new Error('Invalid agentName');
  if (!ISSUE_KEY_RE.test(issueKey || '')) throw new Error(`Invalid issueKey: ${issueKey}`);
  if (!ALLOWED_FIELDS.has(field)) throw new Error(`Field "${field}" is not in allowlist`);
}

function buildUpdateBody(field, newValue) {
  switch (field) {
    case 'summary':
      return { fields: { summary: String(newValue ?? '') } };
    case 'priority':
      return { fields: { priority: typeof newValue === 'object' ? newValue : { name: String(newValue) } } };
    case 'assignee':
      return { fields: { assignee: newValue ? { accountId: String(newValue) } : null } };
    case 'labels': {
      const arr = Array.isArray(newValue)
        ? newValue
        : String(newValue || '').split(/[,\s]+/).filter(Boolean);
      return { fields: { labels: arr } };
    }
    case 'duedate':
      return { fields: { duedate: newValue || null } };
    case 'fixVersions': {
      const arr = Array.isArray(newValue)
        ? newValue
        : String(newValue || '').split(',').map((s) => s.trim()).filter(Boolean).map((name) => ({ name }));
      return { fields: { fixVersions: arr } };
    }
    default:
      throw new Error(`Unsupported PUT field: ${field}`);
  }
}

async function applyJiraWrite(issueKey, field, newValue, trace) {
  if (field === 'status') {
    const transitions = await jiraClient.getTransitions(issueKey);
    const target = String(newValue).toLowerCase();
    const match = transitions.find(
      (t) => String(t.to?.name || '').toLowerCase() === target || String(t.to?.id || '') === String(newValue)
    );
    if (!match) throw new Error(`No workflow transition to "${newValue}" on ${issueKey}`);
    await jiraClient.postTransition(issueKey, match.id, trace);
    return;
  }
  await jiraClient.putIssue(issueKey, buildUpdateBody(field, newValue), trace);
}

export async function preflightPolicy({ agentName, issueKey, field, newValue }) {
  validateProposal({ agentName, issueKey, field });
  const projectKey = issueKey.split('-')[0];
  const [policies, flags, registry, settings, prior] = await Promise.all([
    getPolicies(),
    getAllFlags(),
    getRegistryMap(),
    getSettings(),
    countByActorSince(agentName, Date.now() - 60_000),
  ]);
  const registered = Boolean(registry[agentName]);

  const evalRes = evaluate(
    {
      lane: 'pitlane',
      agentKey: agentName,
      projectKey,
      issueKey,
      eventType: 'update',
      fieldId: field,
      toStatus: field === 'status' ? String(newValue || '') : null,
      registered,
      blackFlagAll: settings.blackFlagAll,
    },
    policies,
    { changesInWindow: prior },
    flags
  );

  return {
    verdict: evalRes.verdict,
    action: evalRes.action,
    reasons: evalRes.reasons,
    policyIds: evalRes.policyIds,
    wouldHold: evalRes.action === 'HOLD' || evalRes.verdict === 'YELLOW',
  };
}

export async function governedUpdate(
  { agentName, issueKey, field, newValue, reason, attributionSource = 'pitlane', skipUserPermCheck = false },
  ctx
) {
  validateProposal({ agentName, issueKey, field });
  const requestedBy = ctx?.accountId || 'unknown';
  if (!skipUserPermCheck && ctx?.accountId && attributionSource !== 'demo') {
    const canEdit = await jiraClient.checkPermission('EDIT_ISSUES', issueKey).catch(() => true);
    if (!canEdit) {
      return { status: 'DENIED', message: `DENIED: caller lacks EDIT_ISSUES on ${issueKey}`, verdict: 'RED' };
    }
  }

  const minuteBucket = Math.floor(Date.now() / 60_000);
  const idemHash = crypto
    .createHash('sha1')
    .update(`${agentName}|${issueKey}|${field}|${JSON.stringify(newValue)}|${minuteBucket}`)
    .digest('hex');
  const idemKey = `idem:${idemHash}`;

  const cached = await kv.get(idemKey);
  if (cached) return cached;

  const projectKey = issueKey.split('-')[0];
  const [policies, flags, registry, settings, prior] = await Promise.all([
    getPolicies(),
    getAllFlags(),
    getRegistryMap(),
    getSettings(),
    countByActorSince(agentName, Date.now() - 60_000),
  ]);
  const registered = Boolean(registry[agentName]);

  const evalRes = evaluate(
    {
      lane: 'pitlane',
      agentKey: agentName,
      projectKey,
      issueKey,
      eventType: 'update',
      fieldId: field,
      toStatus: field === 'status' ? String(newValue || '') : null,
      registered,
      blackFlagAll: settings.blackFlagAll,
    },
    policies,
    { changesInWindow: prior },
    flags
  );

  const eventId = crypto.randomUUID();
  const ts = Date.now();
  let fromVal = null;
  let fromStr = null;

  try {
    const issue = await jiraClient.getIssue(issueKey);
    const cur = issue?.fields?.[field];
    if (Array.isArray(cur)) {
      if (field === 'labels') {
        fromVal = null;
        fromStr = cur.join(' ');
      } else {
        fromVal = cur.map((v) => v?.id || v?.name || v).join(', ');
        fromStr = cur.map((v) => v?.name || v?.id || v).join(', ');
      }
    } else if (cur && typeof cur === 'object') {
      fromVal = cur.id || cur.accountId || null;
      fromStr = cur.name || cur.displayName || JSON.stringify(cur);
    } else {
      fromVal = cur ?? null;
      fromStr = cur != null ? String(cur) : null;
    }
  } catch {
    // Proceed even if pre-read fails
  }

  const normalizedTo = Array.isArray(newValue)
    ? (field === 'labels' ? newValue.join(' ') : newValue.map((v) => v?.id || v?.name || v).join(', '))
    : String(newValue ?? '');

  let result;
  if (evalRes.verdict === 'RED' || evalRes.verdict === 'BLACK' || evalRes.action === 'DENY') {
    result = { status: 'DENIED', message: `DENIED: ${evalRes.reasons.join('; ')}`, verdict: evalRes.verdict, eventId };
  } else if (evalRes.action === 'HOLD' || evalRes.verdict === 'YELLOW') {
    const approvalId = crypto.randomUUID();
    await kv.set(`approval:${approvalId}`, {
      id: approvalId,
      eventId,
      proposal: { agentName, issueKey, field, newValue, reason: String(reason || ''), fromVal, fromStr },
      verdict: evalRes.verdict,
      reasons: evalRes.reasons,
      requestedBy,
      status: 'pending',
      createdAt: ts,
      decidedBy: null,
      decidedAt: null,
    });
    result = { status: 'HELD_FOR_APPROVAL', approvalId, message: `HELD_FOR_APPROVAL:${approvalId}`, verdict: evalRes.verdict, eventId };
  } else {
    const trace = `pitwall-pitlane-${eventId}`;
    await applyJiraWrite(issueKey, field, newValue, trace);
    result = { status: 'APPLIED', message: 'APPLIED', verdict: 'GREEN', eventId };
  }

  await insertEvent({
    id: eventId,
    ts,
    actor_id: agentName,
    actor_kind: 'pitlane',
    agent_name: agentName,
    on_behalf_of: requestedBy,
    attribution_source: attributionSource,
    lane: 'pitlane',
    issue_key: issueKey,
    project_key: projectKey,
    event_type: 'update',
    field_id: field,
    changelog_id: null,
    from_val: fromVal,
    to_val: normalizedTo,
    from_str: fromStr,
    to_str: normalizedTo,
    verdict: evalRes.verdict,
    policy_ids: evalRes.policyIds,
    reasons: evalRes.reasons,
    reverted: 0,
  });

  await kv.set(idemKey, result, { ttl: 120 });
  await publishFeedEvent({ id: eventId, verdict: evalRes.verdict, issueKey });
  return result;
}

export async function decideApproval({ approvalId, decision }, ctx) {
  const key = `approval:${approvalId}`;
  const approval = await kv.get(key);
  if (!approval) throw new Error(`Approval ${approvalId} not found`);
  if (approval.status !== 'pending') return approval;

  const issueKey = approval.proposal.issueKey;
  const canEdit = await jiraClient.checkPermission('EDIT_ISSUES', issueKey);
  if (!canEdit) {
    throw new Error(`You need Edit permission on ${issueKey} to decide this approval. Ask a project admin.`);
  }
  if (ctx?.accountId && ctx.accountId === approval.requestedBy) {
    throw new Error("Four-eyes rule: you can't approve your own agent's change.");
  }

  if (decision === 'approve') {
    const { field, newValue } = approval.proposal;
    const trace = `pitwall-pitlane-${approval.eventId}`;
    await applyJiraWrite(issueKey, field, newValue, trace);
    approval.status = 'approved';
  } else {
    approval.status = 'denied';
  }
  approval.decidedBy = ctx?.accountId || 'human';
  approval.decidedAt = Date.now();
  await kv.set(key, approval);
  await publishFeedEvent({ id: approval.eventId, verdict: approval.status, issueKey });
  return approval;
}

export async function blackFlag({ agentName, reason }, ctx, { skipPermCheck = false } = {}) {
  if (!agentName) throw new Error('agentName required');
  if (!skipPermCheck) {
    const isAdmin = await jiraClient.checkPermission('ADMINISTER');
    if (!isAdmin) throw new Error('Jira Administrator permission is required to black-flag an agent.');
  }
  const flag = {
    state: 'BLACK',
    since: Date.now(),
    reason: String(reason || 'Suspended by Race Control'),
    by: ctx?.accountId || 'admin',
  };
  await kv.set(`flag:${agentName}`, flag);
  await revertQueue.push({ body: { type: 'sweep', agentName, by: ctx?.accountId || 'admin' } });
  await publishFeedEvent({ type: 'black_flag', agentName });
  return flag;
}

export async function restoreAgent({ agentName }, ctx, { skipPermCheck = false } = {}) {
  if (!agentName) throw new Error('agentName required');
  if (!skipPermCheck) {
    const isAdmin = await jiraClient.checkPermission('ADMINISTER');
    if (!isAdmin) throw new Error('Jira Administrator permission is required to restore an agent.');
  }
  const flag = {
    state: 'GREEN',
    since: Date.now(),
    reason: 'Restored by Race Control',
    by: ctx?.accountId || 'admin',
  };
  await kv.set(`flag:${agentName}`, flag);
  await publishFeedEvent({ type: 'restore', agentName });
  return flag;
}

export async function listPendingApprovals() {
  const items = await kv.listByPrefix('approval:', 50);
  return items
    .map((x) => x.value)
    .filter((a) => a && a.status === 'pending')
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .slice(0, 50);
}

export async function listAllApprovals() {
  const items = await kv.listByPrefix('approval:', 50);
  return items
    .map((x) => x.value)
    .filter(Boolean)
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .slice(0, 50);
}

export async function getRecentEventsForIssue(issueKey) {
  return listEvents({ issueKey, limit: 50 });
}
