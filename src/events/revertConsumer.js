import { executeRevert } from '../revert/revert.js';
import { kv } from '../store/kv.js';
import { getEventById, listEvents, markReverted } from '../store/sql.js';
import { jiraClient } from '../jira/client.js';
import { publishFeedEvent } from '../realtime/publish.js';

const deps = {
  kv,
  sql: { getEventById, markReverted },
  jira: jiraClient,
  publish: publishFeedEvent,
};

export async function revertConsumer(event) {
  const payload = event?.body || event;
  if (!payload) return;

  if (payload.type === 'sweep' && payload.agentName) {
    const rows = await listEvents({ sinceMinutes: 60, agent: payload.agentName, limit: 50 });
    for (const row of rows) {
      if (!row.reverted) {
        try {
          await executeRevert(row.id, payload.by || 'pitwall-sweep', deps);
        } catch {
          // Continue sweeping remaining events even if one issue 404s
        }
      }
    }
    return;
  }

  if (payload.eventId) {
    try {
      await executeRevert(payload.eventId, payload.by || 'pitwall-auto', deps);
    } catch {
      // Never crash consumer indefinitely on 404/400
    }
  }
}
