import crypto from 'node:crypto';
import { evaluate, isDenied, AUTO } from '../policy/evaluate.js';
import { kv, getPolicies, getRegistryMap, getSettings, resolveAgentKey, agentNames, getFlag } from '../store/kv.js';
import { insertEvent, countByWindow, listEvents, setOutcome } from '../store/sql.js';
import { agentScope } from '../store/agents.js';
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

function toList(field, value) {
  if (Array.isArray(value)) return value.map((v) => String(v?.id || v?.name || v));
  if (field === 'labels') return String(value ?? '').split(/[,\s]+/).filter(Boolean);
  if (field === 'fixVersions') return String(value ?? '').split(',').map((v) => v.trim()).filter(Boolean);
  return [String(value?.id || value?.name || (value ?? '')).trim()];
}

// Requests may name ids or names, so either may match.
function holdsRequested(field, requested, { val, str }) {
  const norm = (v) => toList(field, v).map((x) => (field === 'summary' ? x : x.toLowerCase())).sort().join('\n');
  return [val, str].some((live) => norm(live) === norm(requested));
}

// What Jira holds after a write, with a note when that is not what was asked for: a workflow or automation
// can change it. If it cannot be read, the submitted value makes a later revert manual, never wrong.
async function readWritten(issueKey, field, newValue) {
  try {
    const written = await readField(issueKey, field);
    if (holdsRequested(field, newValue, written)) return written;
    logError('write check', issueKey, new Error(`${field} differs from the request`));
    return { ...written, status: 'APPLIED_DIFFERENT', note: `Jira accepted the write but differs from the request: ${field} is now "${written.str ?? ''}"` };
  } catch (err) {
    logError('read after write', issueKey, err);
    const submitted = toList(field, newValue).join(field === 'labels' ? ' ' : ', ');
    return { val: submitted, str: submitted, status: 'APPLIED_UNVERIFIED', note: `Jira accepted the write, but ${field} could not be read back to check it` };
  }
}

// Rule ids that evaluate gives an agent that was already stopped
const STOPPED = ['black-flag', 'black-flag-all', 'over-limit'];

// A rate_limit rule reached BLACK, as opposed to a flag that was already set.
export function isRateLimitBlack({ verdict, policyIds }) {
  return verdict === 'BLACK' && !policyIds.some((id) => STOPPED.includes(id));
}

const NEXT_STEPS = {
  proceed: 'Call governed-update with the same values.',
  submit_and_wait: 'You may call governed-update once. A person must approve the change before it is written, by default someone other than the person who asked.',
  wait_for_approval: 'Do not send this change again. Tell the user that a person must approve it in Race Control, by default someone other than the person who asked. Call check-approval with the approvalId later.',
  wait_and_retry: 'Stop sending changes until the rate window has passed, then continue more slowly.',
  ask_admin: 'Stop, and tell the user. Only a Jira admin can change this.',
  drop_change: 'Do not retry this change or try another route. Tell the user which rule stopped it.',
};

// The rules behind an answer and the one thing the agent should do next, as fields it can act on
function guidance(code, { policyIds, reasons }) {
  return { rules: policyIds.map((id, i) => ({ id, reason: reasons[i] })), nextStep: { code, text: NEXT_STEPS[code] } };
}

function afterDenial(evalRes, bound) {
  // Waiting helps only while the agent is not marked Over limit, which needs a bound name
  if (isRateLimitBlack(evalRes)) return bound ? 'ask_admin' : 'wait_and_retry';
  return [...STOPPED, 'caller-mismatch'].some((id) => evalRes.policyIds.includes(id)) ? 'ask_admin' : 'drop_change';
}

// Shared by preflight and governedUpdate. Agents may use their registry key or display name.
// The name is self-declared, unless the registry entry names the one account that may use it.
async function evaluateProposal({ agentName, issueKey, field, newValue }, accountId) {
  const registry = await getRegistryMap();
  const agentKey = resolveAgentKey(registry, agentName);
  const allowed = registry[agentKey]?.allowedAccountId;
  if (allowed && allowed !== accountId) {
    const reasons = [`Caller is not the account bound to agent "${agentKey}"`];
    return { agentKey, impostor: true, evalRes: { verdict: 'RED', action: 'DENY', policyIds: ['caller-mismatch'], reasons } };
  }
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
      bound: Boolean(allowed),
      blackFlagAll: settings.blackFlagAll,
    },
    policies,
    { byWindow: await countByWindow(policies, names, Date.now(), { restoredAt: flag?.since }) },
    { [agentKey]: flag }
  );
  return { agentKey, bound: Boolean(allowed), evalRes };
}

export async function preflightPolicy({ agentName, issueKey, field, newValue }, ctx) {
  validateProposal({ agentName, issueKey, field });
  const { evalRes, bound } = await evaluateProposal({ agentName, issueKey, field, newValue }, ctx?.accountId);

  const wouldDeny = isDenied(evalRes);
  const wouldHold = !wouldDeny && (evalRes.action === 'HOLD' || evalRes.verdict === 'YELLOW');
  return {
    verdict: evalRes.verdict,
    action: evalRes.action,
    reasons: evalRes.reasons,
    policyIds: evalRes.policyIds,
    wouldDeny,
    wouldHold,
    ...guidance(wouldDeny ? afterDenial(evalRes, bound) : wouldHold ? 'submit_and_wait' : 'proceed', evalRes),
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
      const reasons = [`caller lacks EDIT_ISSUES on ${issueKey}`];
      return { status: 'DENIED', message: `DENIED: ${reasons[0]}`, verdict: 'RED', ...guidance('ask_admin', { policyIds: ['edit-permission'], reasons }) };
    }
  }

  const { agentKey, bound, impostor, evalRes } = await evaluateProposal(
    { agentName, issueKey, field, newValue },
    ctx?.accountId
  );
  // An impostor's attempts are logged under its own account, never counted against the agent it named
  const loggedAs = impostor ? requestedBy : agentKey;

  const minuteBucket = Math.floor(Date.now() / 60_000);
  const idemHash = crypto
    .createHash('sha1')
    .update(`${requestedBy}|${agentKey}|${issueKey}|${field}|${JSON.stringify(newValue)}|${minuteBucket}`)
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
  const submitted = toList(field, newValue).join(field === 'labels' ? ' ' : ', ');
  let to = { val: submitted, str: submitted };

  let result;
  if (isDenied(evalRes)) {
    result = { status: 'DENIED', message: `DENIED: ${evalRes.reasons.join('; ')}`, verdict: evalRes.verdict, eventId, ...guidance(afterDenial(evalRes, bound), evalRes) };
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
    result = { status: 'HELD_FOR_APPROVAL', approvalId, message: `HELD_FOR_APPROVAL:${approvalId}`, verdict: evalRes.verdict, eventId, ...guidance('wait_for_approval', evalRes) };
  } else {
    // Without the old value a later revert would blank the field
    if (!from) throw new Error(`Could not read ${field} on ${issueKey}, so nothing was written. Try again.`);
    const trace = `pitwall-pitlane-${eventId}`;
    await applyJiraWrite(issueKey, field, newValue, trace);
    to = await readWritten(issueKey, field, newValue);
    const status = to.status || 'APPLIED';
    result = { status, message: to.note ? `${status}: ${to.note}` : status, verdict: 'GREEN', eventId };
  }

  await insertEvent({
    id: eventId,
    ts,
    actor_id: loggedAs,
    actor_kind: 'pitlane',
    agent_name: loggedAs,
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
    reasons: [...evalRes.reasons, ...(to.note ? [to.note] : [])],
    outcome: { HELD_FOR_APPROVAL: 'held', DENIED: 'denied' }[result.status] || 'applied',
    reverted: 0,
  });

  // A self-declared name proves nothing, so it may not put another agent over its limit
  if (bound && isRateLimitBlack(evalRes)) {
    await blackFlag({ agentName: agentKey, reason: evalRes.reasons.join('; ') }, { accountId: AUTO }, { skipPermCheck: true });
  }
  await kv.set(idemKey, result, { ttl: 120 });
  await publishFeedEvent({ id: eventId, verdict: evalRes.verdict, issueKey });
  return result;
}

// Whether this viewer may not approve what they asked for through an agent. Unsure counts as yes.
export async function needsOtherApprover({ requestedBy }, accountId) {
  if (!accountId || accountId !== requestedBy) return false;
  if ((await getSettings()).requireSecondPerson) return true;
  return !(await jiraClient.checkPermission('ADMINISTER').catch(() => false));
}

export async function decideApproval({ approvalId, decision, reason }, ctx) {
  const key = `approval:${approvalId}`;
  const approval = await kv.get(key);
  if (!approval) throw new Error(`Approval ${approvalId} not found`);
  const issueKey = approval.proposal.issueKey;
  const canEdit = await jiraClient.checkPermission('EDIT_ISSUES', issueKey);
  if (!canEdit) {
    throw new Error(`You need Edit permission on ${issueKey} to decide this approval. Ask a project admin.`);
  }
  if (approval.status !== 'pending') return approval;
  if (decision === 'approve' && (await needsOtherApprover(approval, ctx?.accountId))) {
    throw new Error("You asked for this through an agent, so someone else must approve it. Jira admins can change this in Stewards' Room.");
  }

  let written = null;
  if (decision === 'approve') {
    const { agentName, field, newValue, fromKnown, fromVal } = approval.proposal;
    const [settings, flag] = await Promise.all([getSettings(), getFlag(agentNames(await getRegistryMap(), agentName))]);
    if (settings.blackFlagAll || flag?.state === 'BLACK') {
      throw new Error(`Nothing was written: ${agentName} is suspended or over its limit. Restore it first, or deny this request.`);
    }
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
    if (written.note) approval.note = written.note;
  } else {
    approval.status = 'denied';
    approval.decisionReason = String(reason || '').trim().slice(0, 500);
  }
  approval.decidedBy = ctx?.accountId || 'human';
  approval.decidedAt = Date.now();
  await kv.set(key, approval);
  await setOutcome(approval.eventId, written ? 'applied' : 'denied', written && {
    ...written,
    reasons: [...approval.reasons, ...(written.note ? [written.note] : []), ...(approval.decidedBy === approval.requestedBy ? ['Approved by the person who asked for it'] : [])],
  });
  await publishFeedEvent({ id: approval.eventId, verdict: approval.status, issueKey });
  return approval;
}

// Undoes nothing from before: that is Rewind, which an admin previews first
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
  const registry = await getRegistryMap();
  if (flag.by !== AUTO) await agentScope(registry, agentName); // refuses a name that two accounts share
  const agentKey = resolveAgentKey(registry, agentName);
  // A breach may not replace what is already set, least of all an admin's own suspension
  const current = flag.by === AUTO && (await getFlag(agentNames(registry, agentName)));
  if (current?.state === 'BLACK') return current;
  await kv.set(`flag:${agentKey}`, flag);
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
  const registry = await getRegistryMap();
  await agentScope(registry, agentName);
  const [agentKey, ...aliases] = agentNames(registry, agentName);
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
