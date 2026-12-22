import { chat, list } from '@forge/llm';
import { listEvents } from '../store/sql.js';
import { filterVisible } from '../jira/client.js';
import { logError } from '../log.js';

function buildDeterministicReport(rows, agentName) {
  if (!rows || rows.length === 0) {
    return [
      "## Steward's decision",
      `Track is clear${agentName ? ` for ${agentName}` : ''}. No agent events in the selected window.`,
      '',
      '## Incidents (issue key, time, rule)',
      '- None recorded.',
      '',
      '## Recommended action',
      'No action required.',
    ].join('\n');
  }

  const flagged = rows.filter((r) => r.verdict !== 'GREEN');
  const black = rows.filter((r) => r.verdict === 'BLACK');
  const decision = black.length > 0
    ? `SUSPENDED OR OVER LIMIT: ${black.length} change(s) by an agent that is suspended or over its rate limit.`
    : flagged.length > 0
      ? `NEEDS REVIEW: ${flagged.length} flagged change(s) out of ${rows.length} total require review.`
      : `OK: All ${rows.length} agent change(s) complied with policy.`;

  const incidentLines = (flagged.length > 0 ? flagged : rows.slice(0, 5))
    .slice(0, 15)
    .map((r) => {
      const time = new Date(Number(r.ts)).toISOString();
      const rules = r.policy_ids || '[]';
      return `- **${r.issue_key}** (${time}) · ${r.agent_name || r.actor_id} · ${r.field_id} · ${r.verdict} · ${rules}`;
    });

  return [
    "## Steward's decision",
    decision,
    '',
    '## Incidents (issue key, time, rule)',
    ...incidentLines,
    '',
    '## Recommended action',
    flagged.length > 0
      ? 'Review held items in Race Control Review Queue and revert unapproved changes.'
      : 'Continue monitoring.',
  ].join('\n');
}

export async function generateStewardReport({ agentName = null, sinceMinutes = 60, accountId = null } = {}) {
  const rows = await filterVisible(
    await listEvents({ agent: agentName, sinceMinutes, limit: 50 }),
    (r) => r.issue_key,
    accountId
  );
  const fallback = buildDeterministicReport(rows, [].concat(agentName)[0]);
  if (rows.length === 0) return { report: fallback, source: 'template' };

  try {
    let model = 'claude-sonnet-5-5';
    try {
      const available = await list();
      const sonnet = available?.models?.find((m) => m.class === 'sonnet' && m.status === 'active');
      if (sonnet) model = sonnet.model;
    } catch (err) {
      // Use default claude-sonnet-5-5
      logError('LLM model list', null, err);
    }

    const compactRows = rows.map((r) => ({
      id: r.id,
      ts: new Date(Number(r.ts)).toISOString(),
      agent: r.agent_name || r.actor_id,
      lane: r.lane,
      issue: r.issue_key,
      field: r.field_id,
      from: r.from_str ?? r.from_val,
      to: r.to_str ?? r.to_val,
      verdict: r.verdict,
      reasons: r.reasons,
      outcome: r.outcome,
      reverted: Boolean(r.reverted),
    }));

    const res = await chat({
      model,
      messages: [
        {
          role: 'system',
          content:
            'You are the Pit Wall Race Steward. Summarize the provided JSON Jira agent events concisely in markdown with exactly three headings: "## Steward\'s decision", "## Incidents (issue key, time, rule)", and "## Recommended action". Cite exact issue keys and ISO timestamps from the data only. Never invent events.',
        },
        {
          role: 'user',
          content: JSON.stringify(compactRows),
        },
      ],
    });
    const content = res?.choices?.[0]?.message?.content;
    const text = Array.isArray(content) ? content.map((part) => part?.text || '').join('') : content;
    if (text && typeof text === 'string') {
      return { report: text, source: 'forge-llm' };
    }
  } catch (err) {
    // Graceful fallback
    logError('LLM report', null, err);
  }
  return { report: fallback, source: 'template' };
}
