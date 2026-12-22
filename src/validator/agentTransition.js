import crypto from 'node:crypto';
import { kv, getPolicies, getRegistryMap, getSettings, agentNames, getFlag } from '../store/kv.js';
import { insertEvent } from '../store/sql.js';
import { jiraClient } from '../jira/client.js';
import { agentState } from '../policy/evaluate.js';
import { logError } from '../log.js';

const APPROVAL_WINDOW_MS = 15 * 60_000;

function matches(list, val) {
  return !Array.isArray(list) || list.length === 0 || list.includes('*') || list.includes(val);
}

// The only place that knows the validator payload. Jira documents only ids on to/from, and no from on create.
function readPayload({ issue, user, transition }) {
  return {
    issueKey: issue?.key || '',
    accountId: user?.accountId || '',
    from: { id: String(transition?.from?.id || ''), name: transition?.from?.name || '' },
    to: { id: String(transition?.to?.id || ''), name: transition?.to?.name || '' },
  };
}

export async function agentGate(payload) {
  const { issueKey, accountId, from, to } = readPayload(payload || {});
  try {
    const registry = await getRegistryMap();
    // Only known agents are gated: nothing here may ever block a human, not even Black Flag All.
    if (!registry[accountId]) return { result: true };

    const [settings, policies, flag] = await Promise.all([
      getSettings(),
      getPolicies(),
      getFlag(agentNames(registry, accountId)),
    ]);
    const state = agentState(flag, settings.blackFlagAll);
    const isBlack = state !== 'GREEN';

    if (!to.name && to.id) {
      // A failed lookup must not let a black-flagged agent through.
      to.name = await jiraClient.getStatusName(to.id).catch((err) => {
        logError('agentGate status lookup', issueKey, err);
        return '';
      });
    }

    const projectKey = issueKey.split('-')[0];
    const agentName = registry[accountId].displayName || accountId;

    const matchingGuard = policies.find(
      (p) =>
        p.enabled &&
        p.type === 'transition_guard' &&
        (matches(p.match?.agents, accountId) || matches(p.match?.agents, agentName)) &&
        matches(p.match?.projects, projectKey) &&
        (p.statuses || ['Done', 'Released']).some((s) => String(s).toLowerCase() === to.name.toLowerCase())
    );

    if (!isBlack && !matchingGuard) {
      return { result: true };
    }

    const approvals = await kv.listByPrefix('approval:');
    const hasApproval = approvals.some(
      ({ value: a }) =>
        a?.status === 'approved' &&
        Date.now() - a.decidedAt < APPROVAL_WINDOW_MS &&
        a?.proposal?.issueKey === issueKey &&
        a?.proposal?.field === 'status' &&
        (String(a.proposal.newValue).toLowerCase() === to.name.toLowerCase() ||
          String(a.proposal.newValue) === to.id)
    );

    if (hasApproval && !isBlack) {
      return { result: true };
    }

    await insertEvent({
      id: crypto.randomUUID(),
      ts: Date.now(),
      actor_id: accountId,
      actor_kind: 'app',
      agent_name: agentName,
      on_behalf_of: null,
      attribution_source: 'validator',
      lane: 'trackwatch',
      issue_key: issueKey || 'UNKNOWN',
      project_key: projectKey || 'UNKNOWN',
      event_type: 'transition_blocked',
      field_id: 'status',
      changelog_id: null,
      from_val: from.id,
      to_val: to.id,
      from_str: from.name,
      to_str: to.name,
      verdict: isBlack ? 'BLACK' : 'RED',
      policy_ids: [isBlack ? (state === 'OVER' ? 'over-limit' : 'black-flag') : matchingGuard.id],
      reasons: [`Blocked transition to ${to.name || to.id} by workflow validator`],
      outcome: 'blocked',
      reverted: 0,
    });

    return {
      result: false,
      errorMessage: isBlack
        ? 'Pit Wall: this agent is suspended or over its limit. A Jira admin can restore it in Race Control.'
        : `Pit Wall: agents need a person's approval to move work to ${to.name}.`,
    };
  } catch (err) {
    // Allow on internal error, so Pit Wall can never freeze a customer's workflow.
    logError('agentGate', issueKey, err);
    return { result: true };
  }
}
