import { executeRevert } from '../revert/revert.js';
import { kv, getRegistryMap, agentNames } from '../store/kv.js';
import { getEventById, listEvents, markReverted, setOutcome, NOT_APPLIED } from '../store/sql.js';
import { jiraClient } from '../jira/client.js';
import { publishFeedEvent } from '../realtime/publish.js';
import { logError } from '../log.js';

const deps = {
  kv,
  sql: { getEventById, markReverted },
  jira: jiraClient,
  publish: publishFeedEvent,
};

// Never throws, so one bad issue cannot stop a sweep. A change left in place is marked on its row for the UI.
async function autoRevert(eventId, issueKey, by) {
  try {
    const res = await executeRevert(eventId, by, deps).catch((err) => {
      logError('auto-revert', issueKey, err);
      return { status: 'error' };
    });
    if (['error', 'manual', 'irreversible'].includes(res.status)) {
      await setOutcome(eventId, 'revert_failed');
      await publishFeedEvent({ type: 'revert_failed', eventId, issueKey });
    }
  } catch (err) {
    logError('auto-revert outcome', issueKey, err);
  }
}

export async function revertConsumer(event) {
  const payload = event?.body || event;
  if (!payload) return;

  if (payload.type === 'sweep' && payload.agentName) {
    const rows = await listEvents({
      sinceMinutes: 60,
      agent: agentNames(await getRegistryMap(), payload.agentName),
      limit: 50,
    });
    for (const row of rows) {
      if (!row.reverted && row.actor_kind !== 'human' && !NOT_APPLIED.includes(row.outcome)) {
        await autoRevert(row.id, row.issue_key, payload.by || 'pitwall-sweep');
      }
    }
    return;
  }

  if (payload.eventId) {
    await autoRevert(payload.eventId, payload.issueKey, payload.by || 'pitwall-auto');
  }
}
