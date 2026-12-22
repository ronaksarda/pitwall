import { evaluate, isDenied, rateWindow } from './evaluate.js';

/**
 * What one rule would have done to logged agent changes. Pure: writes and flags nothing.
 */
export function replayRule(rule, rows) {
  const windowMs = rateWindow(rule) * 60_000;
  const changes = rows
    .filter((r) => r.actor_kind !== 'human')
    .map((r) => ({ ...r, ts: Number(r.ts), agent: r.agent_name || r.actor_id }))
    .sort((a, b) => a.ts - b.ts);
  const out = { checked: changes.length, flagged: 0, undone: 0, held: 0, denied: 0, hits: [] };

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
      { changesInWindow: prior }
    );
    if (res.policyIds.length === 0) return;
    let effect;
    if (row.lane === 'pitlane') effect = isDenied(res) ? 'denied' : 'held';
    else effect = res.action === 'REVERT' || res.verdict === 'BLACK' ? 'undone' : 'flagged';
    out[effect] += 1;
    out.hits.push({ issueKey: row.issue_key, field: row.field_id, agent: row.agent, effect });
  });
  return out;
}
