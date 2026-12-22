import { listEvents, getEventById, getLatestFlaggedEventByIssue, markReverted } from '../store/sql.js';
import { kv, getRegistryMap, agentNames, getSettings } from '../store/kv.js';
import { jiraClient, filterVisible, isMissingConsent } from '../jira/client.js';
import { publishFeedEvent } from '../realtime/publish.js';
import { executeRevert } from '../revert/revert.js';
import {
  ISSUE_KEY_RE,
  ALLOWED_FIELDS,
  preflightPolicy,
  governedUpdate,
  listPendingApprovals,
  blackFlag,
} from '../pitlane/governedUpdate.js';
import { generateStewardReport } from '../llm/stewardReport.js';

// The caller, set by Forge in the second handler argument. Never read identity from the payload: callers control it.
function callerId(context) {
  return context?.principal?.accountId || null;
}

function safeError(err) {
  // Forge shows its consent prompt only if this error leaves the function
  if (isMissingConsent(err)) throw err;
  return { error: err?.message || 'Unexpected error', summary: `Error: ${err?.message || 'Unexpected error'}` };
}

async function resolveAgentFilter(nameOrKey) {
  if (!nameOrKey) return null;
  return agentNames(await getRegistryMap(), nameOrKey);
}

export async function aQueryActivity(payload = {}, context = {}) {
  try {
    if (payload.issueKey && !ISSUE_KEY_RE.test(payload.issueKey)) {
      return { error: 'Invalid issueKey format', summary: 'Invalid issueKey format' };
    }
    const agent = await resolveAgentFilter(payload.agent);
    const logged = await listEvents({
      sinceMinutes: payload.sinceMinutes ?? 60,
      agent,
      issueKey: payload.issueKey || null,
      verdict: payload.verdict || null,
      limit: 50,
    });
    const rows = await filterVisible(logged, (r) => r.issue_key, callerId(context));
    const counts = { GREEN: 0, YELLOW: 0, RED: 0, BLACK: 0 };
    for (const r of rows) {
      if (counts[r.verdict] !== undefined) counts[r.verdict] += 1;
    }
    const summary =
      rows.length === 0
        ? 'Track is clear. No matching events.'
        : `Found ${rows.length} event(s) (${counts.GREEN} GREEN, ${counts.YELLOW} YELLOW, ${counts.RED} RED, ${counts.BLACK} BLACK).`;
    return { events: rows, count: rows.length, counts, summary };
  } catch (err) {
    return safeError(err);
  }
}

export async function aPreflight(payload = {}, context = {}) {
  try {
    if (!ALLOWED_FIELDS.has(payload.field)) {
      return { error: `Field "${payload.field}" not allowed`, summary: `Field "${payload.field}" not allowed` };
    }
    const res = await preflightPolicy(payload, { accountId: callerId(context) });
    return {
      ...res,
      summary: `${res.verdict}: ${res.wouldDeny ? 'would be denied' : res.wouldHold ? 'would hold for human approval' : 'would apply'} (${res.reasons.join('; ') || 'clean'})`,
    };
  } catch (err) {
    return safeError(err);
  }
}

export async function aGovernedUpdate(payload = {}, context = {}) {
  try {
    const res = await governedUpdate(
      {
        agentName: payload.agentName,
        issueKey: payload.issueKey,
        field: payload.field,
        newValue: payload.newValue,
        reason: payload.reason,
      },
      { accountId: callerId(context) }
    );
    return { ...res, summary: res.message };
  } catch (err) {
    return safeError(err);
  }
}

export async function aListApprovals(_payload = {}, context = {}) {
  try {
    const pending = await filterVisible(await listPendingApprovals(), (a) => a.proposal?.issueKey, callerId(context));
    const approvals = pending.slice(0, 50);
    return {
      approvals,
      count: approvals.length,
      summary: approvals.length === 0 ? 'No pending approvals.' : `${approvals.length} pending approval(s) in Race Control.`,
    };
  } catch (err) {
    return safeError(err);
  }
}

// Same answer for a missing request and one the caller may not see
export async function aCheckApproval(payload = {}, context = {}) {
  try {
    const caller = callerId(context);
    const approval = await kv.get(`approval:${payload.approvalId}`);
    const mine = caller && approval?.requestedBy === caller;
    const [found] = !approval || mine ? [approval] : await filterVisible([approval], (a) => a.proposal.issueKey, caller);
    if (!found) return { status: 'NOT_FOUND', summary: 'No such request, or you cannot browse its issue.' };
    const { status, proposal, decisionReason, note, decidedAt } = found;
    const needsOther = status === 'pending' && (await getSettings()).requireSecondPerson;
    return {
      status,
      issueKey: proposal.issueKey,
      field: proposal.field,
      reason: decisionReason || null,
      note: note || null,
      decidedAt,
      summary: `${proposal.issueKey} ${proposal.field}: ${status}${note ? `. ${note}` : ''}${needsOther ? '. The person who asked cannot approve it, so someone else must approve it in Race Control' : ''}`,
    };
  } catch (err) {
    return safeError(err);
  }
}

export async function aRevertChange(payload = {}, context = {}) {
  try {
    let targetEventId = payload.eventId;
    if (!targetEventId && payload.issueKey) {
      if (!ISSUE_KEY_RE.test(payload.issueKey)) {
        return { error: 'Invalid issueKey', summary: 'Invalid issueKey' };
      }
      const latest = await getLatestFlaggedEventByIssue(payload.issueKey);
      if (!latest) {
        return { status: 'NOT_FOUND', summary: `No un-reverted flagged agent change found on ${payload.issueKey}.` };
      }
      targetEventId = latest.id;
    }
    if (!targetEventId) {
      return { error: 'Provide eventId or issueKey', summary: 'Provide eventId or issueKey' };
    }

    const row = await getEventById(targetEventId);
    if (!row) return { status: 'NOT_FOUND', summary: `Event ${targetEventId} not found.` };

    const canEdit = await jiraClient.checkPermission('EDIT_ISSUES', row.issue_key, callerId(context));
    if (!canEdit) {
      return { error: `You need Edit permission on ${row.issue_key}`, summary: `You need Edit permission on ${row.issue_key}` };
    }

    const res = await executeRevert(targetEventId, callerId(context) || 'rovo-user', {
      kv,
      sql: { getEventById, markReverted },
      jira: jiraClient,
      publish: publishFeedEvent,
    });
    return { ...res, summary: res.message || `${res.status}: ${row.issue_key} ${row.field_id}` };
  } catch (err) {
    return safeError(err);
  }
}

export async function aBlackFlag(payload = {}, context = {}) {
  try {
    const { agentName, reason } = payload;
    const flag = await blackFlag({ agentName, reason }, { accountId: callerId(context) });
    return {
      flag,
      summary: `${agentName} is suspended: ${flag.reason}. Nothing was undone. A Jira admin can preview and undo its earlier direct edits with Rewind in Race Control.`,
    };
  } catch (err) {
    return safeError(err);
  }
}

export async function aExplainIncident(payload = {}, context = {}) {
  try {
    const agentName = await resolveAgentFilter(payload.agentName);
    const res = await generateStewardReport({
      agentName,
      sinceMinutes: payload.sinceMinutes ?? 60,
      accountId: callerId(context),
    });
    const decisionLine = res.report
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('#'));
    return {
      ...res,
      summary: decisionLine || `Steward report generated (${res.source}).`,
    };
  } catch (err) {
    return safeError(err);
  }
}
