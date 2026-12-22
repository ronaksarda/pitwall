import crypto from 'node:crypto';
import { Queue } from '@forge/events';
import { evaluate } from '../policy/evaluate.js';
import { kv, getPolicies, getRegistryMap, getSettings, resolveAgentKey, agentNames, getFlag } from '../store/kv.js';
import { insertEvent, countByWindow, listEvents, setOutcome } from '../store/sql.js';
import { jiraClient } from '../jira/client.js';
import { extractLiveFieldValue } from '../revert/revert.js';
import { publishFeedEvent } from '../realtime/publish.js';
import { logError } from '../log.js';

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

// Current value: val is what the revert stale check compares, str is for people.
async function readField(issueKey, field) {
  const issue = await jiraClient.getIssue(issueKey);
  const cur = issue?.fields?.[field];
  const str = Array.isArray(cur)
    ? cur.map((v) => v?.name || v).join(field === 'labels' ? ' ' : ', ')
    : cur?.name || cur?.displayName || cur;
  return { val: extractLiveFieldValue(field, issue?.fields), str: str ?? null };
}

// What Jira holds after a write. If it cannot be read, the submitted value makes a later revert manual, never wrong.
async function readWritten(issueKey, field, newValue) {
  try {
    return await readField(issueKey, field);
  } catch (err) {
    logError('read after write', issueKey, err);
    const submitted = typeof newValue === 'object' ? JSON.stringify(newValue) : String(newValue ?? '');
    return { val: submitted, str: submitted };
  }
}

// A rate_limit rule reached BLACK, as opposed to a flag that was already set.
export function isRateLimitBlack({ verdict, policyIds }) {
  return verdict === 'BLACK' && !policyIds.some((id) => id === 'black-flag' || id === 'black-flag-all');
}

// Shared by preflight and governedUpdate. Agents may use their registry key or display name.
async function evaluateProposal({ agentName, issueKey, field, newValue }) {
  const registry = await getRegistryMap();
  const agentKey = resolveAgentKey(registry, agentName);
  const names = agentNames(registry, agentName);
  const [policies, flag, settings] = await Promise.all([getPolicies(), getFlag(names), getSettings()]);
  let toStatus = field === 'status' ? String(newValue || '') : null;
  // Writes accept a status id, so guards must see the name behind it
  if (toStatus && /^\d+$/.test(toStatus)) toStatus = await jiraClient.getStatusName(toStatus);

  const evalRes = evaluate(
    {
      lane: 'pitlane',
      agentKey,
      actorId: registry[agentKey]?.displayName,
      projectKey: issueKey.split('-')[0],
      issueKey,
      eventType: 'update',
      fieldId: field,
      toStatus,
      registered: Boolean(registry[agentKey]),
      blackFlagAll: settings.blackFlagAll,
    },
    policies,
    { byWindow: await countByWindow(policies, names, Date.now(), flag?.since) },
    { [agentKey]: flag }
  );
  return { agentKey, evalRes };
}

export async function preflightPolicy({ agentName, issueKey, field, newValue }) {
  validateProposal({ agentName, issueKey, field });
  const { evalRes } = await evaluateProposal({ agentName, issueKey, field, newValue });

  return {
    verdict: evalRes.verdict,
    action: evalRes.action,
    reasons: evalRes.reasons,
    policyIds: evalRes.policyIds,
    wouldHold: evalRes.action === 'HOLD' || evalRes.verdict === 'YELLOW',
  };
}

export async function governedUpdate(
  { agentName, issueKey, field, newValue, reason },
  ctx,
  { attributionSource = 'pitlane', skipPermCheck = false } = {}
) {
  validateProposal({ agentName, issueKey, field });
  const requestedBy = ctx?.accountId || 'unknown';
  if (!skipPermCheck) {
    const canEdit = Boolean(ctx?.accountId) && (await jiraClient.checkPermission('EDIT_ISSUES', issueKey, ctx.accountId));
    if (!canEdit) {
      return { status: 'DENIED', message: `DENIED: caller lacks EDIT_ISSUES on ${issueKey}`, verdict: 'RED' };
    }
  }

  const { agentKey, evalRes } = await evaluateProposal({ agentName, issueKey, field, newValue });

  const minuteBucket = Math.floor(Date.now() / 60_000);
  const idemHash = crypto
    .createHash('sha1')
    .update(`${agentKey}|${issueKey}|${field}|${JSON.stringify(newValue)}|${minuteBucket}`)
    .digest('hex');
  const idemKey = `idem:${idemHash}`;

  const cached = await kv.get(idemKey);
  if (cached) return cached;

  const eventId = crypto.randomUUID();
  const ts = Date.now();
  const from = await readField(issueKey, field).catch((err) => {
    logError('read before write', issueKey, err);
    return null;
  });
  const submitted = Array.isArray(newValue)
    ? (field === 'labels' ? newValue.join(' ') : newValue.map((v) => v?.id || v?.name || v).join(', '))
    : String(newValue ?? '');
  let to = { val: submitted, str: submitted };

  let result;
  if (evalRes.verdict === 'RED' || evalRes.verdict === 'BLACK' || evalRes.action === 'DENY') {
    result = { status: 'DENIED', message: `DENIED: ${evalRes.reasons.join('; ')}`, verdict: evalRes.verdict, eventId };
  } else if (evalRes.action === 'HOLD' || evalRes.verdict === 'YELLOW') {
    const approvalId = crypto.randomUUID();
    await kv.set(`approval:${approvalId}`, {
      id: approvalId,
      eventId,
      proposal: {
        agentName: agentKey,
        issueKey,
        field,
        newValue,
        reason: String(reason || ''),
        fromKnown: Boolean(from),
        fromVal: from?.val ?? null,
        fromStr: from?.str ?? null,
      },
      attributionSource,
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
    // Without the old value a later revert would blank the field
    if (!from) throw new Error(`Could not read ${field} on ${issueKey}, so nothing was written. Try again.`);
    const trace = `pitwall-pitlane-${eventId}`;
    await applyJiraWrite(issueKey, field, newValue, trace);
    to = await readWritten(issueKey, field, newValue);
    result = { status: 'APPLIED', message: 'APPLIED', verdict: 'GREEN', eventId };
  }

  await insertEvent({
    id: eventId,
    ts,
    actor_id: agentKey,
    actor_kind: 'pitlane',
    agent_name: agentKey,
    on_behalf_of: requestedBy,
    attribution_source: attributionSource,
    lane: 'pitlane',
    issue_key: issueKey,
    project_key: issueKey.split('-')[0],
    event_type: 'update',
    field_id: field,
    changelog_id: null,
    from_val: from?.val ?? null,
    to_val: to.val,
    from_str: from?.str ?? null,
    to_str: to.str,
    verdict: evalRes.verdict,
    policy_ids: evalRes.policyIds,
    reasons: evalRes.reasons,
    outcome: { APPLIED: 'applied', HELD_FOR_APPROVAL: 'held', DENIED: 'denied' }[result.status],
    reverted: 0,
  });

  if (isRateLimitBlack(evalRes)) {
    await blackFlag({ agentName: agentKey, reason: evalRes.reasons.join('; ') }, { accountId: 'pitwall-auto' }, { skipPermCheck: true });
  }
  await kv.set(idemKey, result, { ttl: 120 });
  await publishFeedEvent({ id: eventId, verdict: evalRes.verdict, issueKey });
  return result;
}

export async function decideApproval({ approvalId, decision }, ctx) {
  const key = `approval:${approvalId}`;
  const approval = await kv.get(key);
  if (!approval) throw new Error(`Approval ${approvalId} not found`);
  const issueKey = approval.proposal.issueKey;
  const canEdit = await jiraClient.checkPermission('EDIT_ISSUES', issueKey);
  if (!canEdit) {
    throw new Error(`You need Edit permission on ${issueKey} to decide this approval. Ask a project admin.`);
  }
  if (approval.status !== 'pending') return approval;
  if (ctx?.accountId && ctx.accountId === approval.requestedBy) {
    throw new Error("Four-eyes rule: you can't approve your own agent's change.");
  }

  let written = null;
  if (decision === 'approve') {
    const { field, newValue, fromKnown, fromVal } = approval.proposal;
    if (!fromKnown) {
      throw new Error(`Nothing was written: ${field} on ${issueKey} could not be read when this was requested. Deny it and have the agent ask again.`);
    }
    const live = await readField(issueKey, field);
    if (String(live.val ?? '') !== String(fromVal ?? '')) {
      throw new Error(`Nothing was written: ${field} on ${issueKey} changed since this was requested. Deny it and have the agent ask again.`);
    }
    const trace = `pitwall-pitlane-${approval.eventId}`;
    await applyJiraWrite(issueKey, field, newValue, trace);
    written = await readWritten(issueKey, field, newValue);
    approval.status = 'approved';
  } else {
    approval.status = 'denied';
  }
  approval.decidedBy = ctx?.accountId || 'human';
  approval.decidedAt = Date.now();
  await kv.set(key, approval);
  await setOutcome(approval.eventId, written ? 'applied' : 'denied', written);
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
  const agentKey = resolveAgentKey(await getRegistryMap(), agentName);
  await kv.set(`flag:${agentKey}`, flag);
  await revertQueue.push({ body: { type: 'sweep', agentName: agentKey, by: ctx?.accountId || 'admin' } });
  await publishFeedEvent({ type: 'black_flag', agentName: agentKey });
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
  const [agentKey, ...aliases] = agentNames(await getRegistryMap(), agentName);
  await kv.set(`flag:${agentKey}`, flag);
  // A flag may have been set by display name before the agent was registered
  for (const alias of aliases) {
    if (await kv.get(`flag:${alias}`)) await kv.set(`flag:${alias}`, flag);
  }
  await publishFeedEvent({ type: 'restore', agentName: agentKey });
  return flag;
}

export async function listPendingApprovals() {
  const items = await kv.listByPrefix('approval:');
  return items
    .map((x) => x.value)
    .filter((a) => a && a.status === 'pending')
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

export async function listAllApprovals() {
  const items = await kv.listByPrefix('approval:');
  return items
    .map((x) => x.value)
    .filter(Boolean)
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

export async function getRecentEventsForIssue(issueKey) {
  return listEvents({ issueKey, limit: 50 });
}
