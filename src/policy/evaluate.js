// The actor behind every automatic flag and undo
export const AUTO = 'pitwall-auto';

// What to call an agent. Only an admin suspends one; BLACK set by AUTO is Over limit, where direct edits still land.
export function agentState(flag, blackFlagAll = false) {
  if (blackFlagAll) return 'BLACK';
  if (flag?.state !== 'BLACK') return 'GREEN';
  return flag.by === AUTO ? 'OVER' : 'BLACK';
}

const VERDICT_RANK = { GREEN: 0, YELLOW: 1, RED: 2, BLACK: 3 };
const ACTION_RANK = { ALLOW: 0, HOLD: 1, REVERT: 2, DENY: 3 };

function matchesList(list, value) {
  if (!Array.isArray(list) || list.length === 0) return true;
  return list.includes('*') || list.includes(value);
}

function pickHigherVerdict(current, next) {
  return VERDICT_RANK[next] > VERDICT_RANK[current] ? next : current;
}

function pickHigherAction(current, next) {
  if (!next) return current;
  if (!current) return next;
  return ACTION_RANK[next] > ACTION_RANK[current] ? next : current;
}

export function isDenied({ verdict, action }) {
  return verdict === 'RED' || verdict === 'BLACK' || action === 'DENY';
}

export function rateWindow(rule) {
  return Number(rule.windowMinutes) > 0 ? Number(rule.windowMinutes) : 1;
}

/**
 * Pure policy evaluator. stats.byWindow holds logged changes per rate window in minutes,
 * stats.changesInWindow adds changes that are not logged yet.
 */
export function evaluate(input, policies = [], stats = {}, flags = {}) {
  const {
    lane = 'trackwatch',
    agentKey = '',
    actorId = '',
    projectKey = '',
    eventType = 'update',
    fieldId = null,
    toStatus = null,
    registered = true,
    bound = false, // the caller's account is the one registered for this name
    blackFlagAll = false,
  } = input || {};

  if (blackFlagAll) {
    return {
      verdict: 'BLACK',
      action: lane === 'pitlane' ? 'DENY' : 'REVERT',
      policyIds: ['black-flag-all'],
      reasons: ['Site-wide black flag is on: all agents are suspended'],
    };
  }

  const flag = flags?.[agentKey] || (actorId ? flags?.[actorId] : null);
  const over = agentState(flag) === 'OVER';
  const suspended = flag?.state === 'BLACK' && {
    verdict: 'BLACK',
    action: lane === 'pitlane' ? 'DENY' : 'REVERT',
    policyIds: [over ? 'over-limit' : 'black-flag'],
    reasons: [`Agent ${agentKey || actorId} is ${over ? 'over its limit' : 'suspended'}${flag.reason ? `: ${flag.reason}` : ''}`],
  };
  // Nobody chose this state, so it only flags direct edits; a rule set to auto-undo still applies to them
  const flagOnly = over && lane !== 'pitlane';
  if (suspended && !flagOnly) return suspended;

  let verdict = flagOnly ? 'BLACK' : 'GREEN';
  let action = flagOnly ? 'HOLD' : null;
  const policyIds = flagOnly ? suspended.policyIds : [];
  const reasons = flagOnly ? suspended.reasons : [];

  if (lane === 'pitlane' && !registered) {
    verdict = pickHigherVerdict(verdict, 'YELLOW');
    action = pickHigherAction(action, 'HOLD');
    policyIds.push('unregistered-agent');
    reasons.push(`Unregistered agent "${agentKey}" requires human approval`);
  }

  for (const rule of policies) {
    if (!rule?.enabled) continue;
    if (!matchesList(rule.match?.agents, agentKey) && (!actorId || !matchesList(rule.match?.agents, actorId))) {
      continue;
    }

    // In Pit Lane a name is self-declared, so an exemption counts there only for a bound agent
    const exempt = rule.type === 'rate_limit' && (lane !== 'pitlane' || bound) && rule.match?.exemptAgents;
    if (exempt && (exempt.includes(agentKey) || exempt.includes(actorId))) continue;

    let hit = false;
    let ruleVerdict = rule.severity || 'YELLOW';
    let ruleAction = rule.action || 'HOLD';
    let reason = null;

    if (rule.type === 'project_scope') {
      if (!matchesList(rule.match?.projects, projectKey)) {
        hit = true;
        reason = `Project ${projectKey} outside allowed scope`;
      }
    } else if (!matchesList(rule.match?.projects, projectKey)) {
      continue;
    } else if (rule.type === 'bulk_delete_guard') {
      if (eventType === 'delete' || eventType === 'avi:jira:deleted:issue') {
        hit = true;
        ruleVerdict = 'RED';
        ruleAction = lane === 'pitlane' ? 'DENY' : (rule.action || 'REVERT');
        reason = 'Agent issue deletion is blocked by bulk_delete_guard';
      }
    } else if (rule.type === 'field_guard') {
      if (fieldId && Array.isArray(rule.fields) && rule.fields.includes(fieldId)) {
        hit = true;
        reason = `Field "${fieldId}" is guarded by ${rule.id}`;
      }
    } else if (rule.type === 'transition_guard') {
      const targets = rule.statuses || ['Done', 'Released'];
      if (fieldId === 'status' && toStatus && targets.some((s) => String(s).toLowerCase() === String(toStatus).toLowerCase())) {
        hit = true;
        reason = `Transition to "${toStatus}" requires human approval`;
      }
    } else if (rule.type === 'rate_limit') {
      const limit = Number(rule.limit ?? 6);
      const minutes = rateWindow(rule);
      const prior = Number(stats?.byWindow?.[minutes] ?? 0) + Number(stats?.changesInWindow ?? 0);
      if (prior >= 2 * limit) {
        hit = true;
        ruleVerdict = 'BLACK';
        ruleAction = lane === 'pitlane' ? 'DENY' : 'HOLD';
        reason = `Rate limit exceeded (${prior + 1} > ${2 * limit} in ${minutes}m)`;
      } else if (prior >= limit) {
        hit = true;
        ruleVerdict = 'YELLOW';
        ruleAction = rule.action === 'REVERT' ? 'HOLD' : rule.action || 'HOLD'; // undoing here would be a bulk undo
        reason = `Rate limit warning (${prior + 1} > ${limit} in ${minutes}m)`;
      }
    }

    if (hit) {
      verdict = pickHigherVerdict(verdict, ruleVerdict);
      action = pickHigherAction(action, ruleAction);
      policyIds.push(rule.id);
      reasons.push(reason);
    }
  }

  return { verdict, action, policyIds, reasons };
}
