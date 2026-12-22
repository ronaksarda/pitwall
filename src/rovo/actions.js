import { listEvents, getEventById, getLatestFlaggedEventByIssue, markReverted } from '../store/sql.js';
import { kv, getRegistryMap } from '../store/kv.js';
import { jiraClient } from '../jira/client.js';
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

function safeError(err) {
  return { error: err?.message || 'Unexpected error', summary: `Error: ${err?.message || 'Unexpected error'}` };
}

async function resolveAgentFilter(nameOrKey) {
  if (!nameOrKey) return null;
  const registry = await getRegistryMap();
  if (registry[nameOrKey]) return nameOrKey;
  const lower = String(nameOrKey).toLowerCase();
  for (const [k, v] of Object.entries(registry)) {
    if (String(v?.displayName || '').toLowerCase() === lower || k.toLowerCase() === lower) {
      return k;
    }
  }
  return nameOrKey;
}

export async function aQueryActivity(payload = {}) {
  try {
    if (payload.issueKey && !ISSUE_KEY_RE.test(payload.issueKey)) {
      return { error: 'Invalid issueKey format', summary: 'Invalid issueKey format' };
    }
    const agent = await resolveAgentFilter(payload.agent);
    const rows = await listEvents({
      sinceMinutes: payload.sinceMinutes ?? 60,
      agent,
      issueKey: payload.issueKey || null,
      verdict: payload.verdict || null,
      limit: 50,
    });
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

export async function aPreflight(payload = {}) {
  try {
    if (!ALLOWED_FIELDS.has(payload.field)) {
      return { error: `Field "${payload.field}" not allowed`, summary: `Field "${payload.field}" not allowed` };
    }
    const res = await preflightPolicy(payload);
    return {
      ...res,
      summary: `${res.verdict}: ${res.wouldHold ? 'would hold for human approval' : 'would apply'} (${res.reasons.join('; ') || 'clean'})`,
    };
  } catch (err) {
    return safeError(err);
  }
}

export async function aGovernedUpdate(payload = {}, context = {}) {
  try {
    const res = await governedUpdate(payload, context);
    return { ...res, summary: res.message };
  } catch (err) {
    return safeError(err);
  }
}

export async function aListApprovals() {
  try {
    const approvals = await listPendingApprovals();
    return {
      approvals,
      count: approvals.length,
      summary: approvals.length === 0 ? 'No pending approvals.' : `${approvals.length} pending approval(s) in Race Control.`,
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

    const canEdit = await jiraClient.checkPermission('EDIT_ISSUES', row.issue_key);
    if (!canEdit) {
      return { error: `You need Edit permission on ${row.issue_key}`, summary: `You need Edit permission on ${row.issue_key}` };
    }

    const res = await executeRevert(targetEventId, context?.accountId || 'rovo-user', {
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
    const agentName = await resolveAgentFilter(payload.agentName);
    const flag = await blackFlag({ ...payload, agentName }, context);
    return {
      flag,
      summary: `BLACK flag active for ${agentName}: ${flag.reason}`,
    };
  } catch (err) {
    return safeError(err);
  }
}

export async function aExplainIncident(payload = {}) {
  try {
    const agentName = await resolveAgentFilter(payload.agentName);
    const res = await generateStewardReport({
      agentName: agentName || null,
      sinceMinutes: payload.sinceMinutes ?? 60,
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
