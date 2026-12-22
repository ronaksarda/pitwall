import { executeRevert } from '../revert/revert.js';
import { kv, getRegistryMap, agentNames } from '../store/kv.js';
import { getEventById, listAllEvents, markReverted, setOutcome, NOT_APPLIED } from '../store/sql.js';
import { jiraClient } from '../jira/client.js';
import { publishFeedEvent } from '../realtime/publish.js';
import { saveReceipt } from '../revert/receipts.js';
import { logError } from '../log.js';

const SWEEP_MINUTES = 60; // the black-flag dialog states this number

const deps = {
  kv,
  sql: { getEventById, markReverted },
  jira: jiraClient,
  publish: publishFeedEvent,
};

// Never throws, so one bad issue cannot stop a sweep. Returns 'undone', why the change is still there,
// or null when another revert got to it. What is still there is marked on its row for the UI.
async function autoRevert(eventId, issueKey, by) {
  const res = await executeRevert(eventId, by, deps).catch((err) => {
    logError('auto-revert', issueKey, err);
    return { status: 'error', reason: 'error' };
  });
  if (res.status === 'REVERTED') return 'undone';
  if (!['error', 'manual', 'irreversible'].includes(res.status)) return null;
  try {
    if ((await getEventById(eventId))?.reverted) return null;
    await setOutcome(eventId, res.status === 'error' ? 'revert_failed' : 'kept');
    await publishFeedEvent({ type: 'not_reverted', eventId, issueKey });
  } catch (err) {
    logError('auto-revert outcome', issueKey, err);
  }
  return res.reason || 'cannot be undone';
}

async function describeTrigger(by) {
  if (by === 'pitwall-auto') return 'Rate limit';
  const user = await jiraClient.fetchUser(by).catch(() => null);
  return user?.displayName || by;
}

// Undo direct edits only. Pit Lane changes passed policy or a person approved them, so they stay.
async function sweep({ agentName, by = 'pitwall-sweep' }) {
  const rows = await listAllEvents({
    sinceMinutes: SWEEP_MINUTES,
    agent: agentNames(await getRegistryMap(), agentName),
  });
  let reverted = 0;
  const kept = [];
  for (const row of rows) {
    if (row.reverted || row.actor_kind === 'human' || NOT_APPLIED.includes(row.outcome)) continue;
    let result;
    if (row.lane === 'pitlane') {
      // Only a GREEN Pit Lane change is written without a hold
      result = row.verdict === 'GREEN' ? 'passed policy in Pit Lane' : 'approved by a person';
    } else {
      result = await autoRevert(row.id, row.issue_key, by);
    }
    if (result === 'undone') reverted += 1;
    else if (result) kept.push({ issueKey: row.issue_key, field: row.field_id, event_type: row.event_type, reason: result });
  }
  await saveReceipt({ agentKey: agentName, by: await describeTrigger(by), reverted, kept });
  await publishFeedEvent({ type: 'receipt', agentName });
}

export async function revertConsumer(event) {
  const payload = event?.body || event;
  if (!payload) return;

  if (payload.type === 'sweep' && payload.agentName) {
    await sweep(payload);
    return;
  }

  if (payload.eventId) {
    await autoRevert(payload.eventId, payload.issueKey, payload.by || 'pitwall-auto');
  }
}
