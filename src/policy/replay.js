import { evaluate, isDenied, rateWindow, AUTO } from './evaluate.js';
import { planRevert } from '../revert/revert.js';

/**
 * What one rule would have done to logged agent changes. Pure: writes and flags nothing.
 * flagged counts every direct edit it would have flagged; undoable, how many of those auto-undo could have undone.
 */
export function replayRule(rule, rows) {
  const windowMs = rateWindow(rule) * 60_000;
  const changes = rows
    .filter((r) => r.actor_kind !== 'human')
    .map((r) => ({ ...r, ts: Number(r.ts), agent: r.agent_name || r.actor_id }))
    .sort((a, b) => a.ts - b.ts);
  const out = { checked: changes.length, flagged: 0, undoable: 0, overLimit: 0, held: 0, denied: 0, hits: [] };

  const flags = {}; // agents the rule would have put over the limit stay there
  changes.forEach((row, i) => {
    const prior = changes.slice(0, i).filter((p) => p.agent === row.agent && p.lane === row.lane && p.ts >= row.ts - windowMs).length;
    const res = evaluate(
      {
        lane: row.lane,
        agentKey: row.agent,
        actorId: row.actor_id,
        projectKey: row.project_key,
        issueKey: row.issue_key,
        eventType: row.event_type,
        fieldId: row.field_id,
        toStatus: row.field_id === 'status' ? row.to_str : null,
      },
      [{ ...rule, enabled: true }],
      { changesInWindow: prior },
      flags
    );
    if (res.policyIds.length === 0) return;
    let effect = 'flagged';
    if (row.lane === 'pitlane') effect = isDenied(res) ? 'denied' : 'held';
    else if (rule.type !== 'rate_limit' && ['put', 'transition'].includes(planRevert(row).kind)) out.undoable += 1;
    if (row.lane !== 'pitlane' && res.verdict === 'BLACK' && !flags[row.agent]) {
      flags[row.agent] = { state: 'BLACK', by: AUTO };
      out.overLimit += 1;
    }
    out[effect] += 1;
    out.hits.push({ issueKey: row.issue_key, field: row.field_id, agent: row.agent, effect });
  });
  return out;
}
