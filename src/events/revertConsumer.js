import { executeRevert } from '../revert/revert.js';
import { getPlan, dropPlan } from '../revert/rewind.js';
import { runDemo } from '../demo/seed.js';
import { kv } from '../store/kv.js';
import { getEventById, markReverted, setOutcome } from '../store/sql.js';
import { jiraClient } from '../jira/client.js';
import { publishFeedEvent } from '../realtime/publish.js';
import { saveReceipt } from '../revert/receipts.js';
import { logError } from '../log.js';

const deps = {
  kv,
  sql: { getEventById, markReverted },
  jira: jiraClient,
  publish: publishFeedEvent,
};

// Never throws, so one bad issue cannot stop a sweep. Returns 'undone', why the change is still there,
// or null when another revert got to it. What is still there is marked on its row for the UI.
async function autoRevert(eventId, issueKey, by, rewindId) {
  const res = await executeRevert(eventId, by, { ...deps, rewindId }).catch((err) => {
    logError('auto-revert', issueKey, err);
    return { status: 'error', reason: 'error' };
  });
  if (res.status === 'REVERTED' || res.byThisRewind) return 'undone';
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

async function displayNameOf(by) {
  const user = await jiraClient.fetchUser(by).catch(() => null);
  return user?.displayName || by;
}

// Undo what the admin saw in a Rewind preview, newest edit of each field first, and nothing else
async function sweep(previewId) {
  const plan = await getPlan(previewId);
  if (!plan) return; // queue events can arrive twice
  const { agentKey, by, undo, never, workItems, firstEdit, lastEdit } = plan;
  const startedAt = Date.now();
  const kept = [...plan.kept];
  for (const k of kept) if (['changed', 'cannot'].includes(k.kind)) await setOutcome(k.eventId, 'kept');
  let reverted = 0;
  const stuck = new Map(); // once one edit of a field stays, the older ones below it stay too
  for (const { eventId, issueKey, field } of undo) {
    const key = `${issueKey}|${field}`;
    let result = stuck.get(key);
    if (result) await setOutcome(eventId, 'kept');
    else result = await autoRevert(eventId, issueKey, by, previewId);
    if (result === 'undone') reverted += 1;
    else if (result) {
      stuck.set(key, result);
      kept.push({ issueKey, field, reason: result });
    }
  }
  await saveReceipt({
    agentKey,
    by: await displayNameOf(by),
    reverted,
    kept,
    never,
    workItems,
    firstEdit,
    lastEdit,
    leftOut: kept.filter((k) => k.kind === 'left').length,
    durationMs: Date.now() - startedAt,
  });
  await dropPlan(previewId);
  await publishFeedEvent({ type: 'receipt', agentName: agentKey });
}

export async function revertConsumer(event) {
  const payload = event?.body || event;
  if (!payload) return;

  if (payload.type === 'sweep') {
    if (payload.previewId) await sweep(payload.previewId);
    return;
  }

  if (payload.type === 'demo') {
    await runDemo(payload.runId);
    return;
  }

  if (payload.eventId) {
    await autoRevert(payload.eventId, payload.issueKey, payload.by || 'pitwall-auto');
  }
}
