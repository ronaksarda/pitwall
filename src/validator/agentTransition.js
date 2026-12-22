import crypto from 'node:crypto';
import { kv, getPolicies, getAllFlags, getRegistryMap, getSettings } from '../store/kv.js';
import { insertEvent } from '../store/sql.js';

function matches(list, val) {
  return !Array.isArray(list) || list.length === 0 || list.includes('*') || list.includes(val);
}

export async function agentGate({ issue, user, transition }) {
  try {
    const accountId = user?.accountId || '';
    const [registry, flag, regMap, settings, policies, flags] = await Promise.all([
      kv.get(`registry:${accountId}`),
      kv.get(`flag:${accountId}`),
      getRegistryMap(),
      getSettings(),
      getPolicies(),
      getAllFlags(),
    ]);
    const isRegistered = Boolean(registry || regMap?.[accountId]);
    const isBlack = settings.blackFlagAll || flag?.state === 'BLACK';

    if (!isRegistered && !isBlack) {
      return { result: true };
    }

    const projectKey = (issue?.key || '').split('-')[0];
    const agentName = registry?.displayName || accountId;
    const targetName = transition?.to?.name || '';
    const targetId = String(transition?.to?.id || '');

    const matchingGuard = policies.find(
      (p) =>
        p.enabled &&
        p.type === 'transition_guard' &&
        (matches(p.match?.agents, accountId) || matches(p.match?.agents, agentName)) &&
        matches(p.match?.projects, projectKey) &&
        (p.statuses || ['Done', 'Released']).some((s) => String(s).toLowerCase() === targetName.toLowerCase())
    );

    if (!isBlack && !matchingGuard) {
      return { result: true };
    }

    const approvals = await kv.listByPrefix('approval:', 50);
    const hasApproval = approvals.some(
      ({ value: a }) =>
        a?.status === 'approved' &&
        a?.proposal?.issueKey === issue?.key &&
        a?.proposal?.field === 'status' &&
        (String(a.proposal.newValue).toLowerCase() === targetName.toLowerCase() ||
          String(a.proposal.newValue) === targetId)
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
      issue_key: issue?.key || 'UNKNOWN',
      project_key: projectKey || 'UNKNOWN',
      event_type: 'transition_blocked',
      field_id: 'status',
      changelog_id: null,
      from_val: String(transition?.from?.id || ''),
      to_val: targetId,
      from_str: transition?.from?.name || '',
      to_str: targetName,
      verdict: isBlack || flags[agentName]?.state === 'BLACK' ? 'BLACK' : 'RED',
      policy_ids: [matchingGuard?.id || 'black-flag'],
      reasons: [`Blocked transition to ${targetName || targetId} by workflow validator`],
      reverted: 0,
    });

    return {
      result: false,
      errorMessage: 'Pit Wall: agent transitions to Done need human approval (Pit Stop).',
    };
  } catch {
    return { result: true };
  }
}
