import { publishGlobal } from '@forge/realtime';
import { logError } from '../log.js';

export async function publishFeedEvent({ issueKey, ...payload }) {
  try {
    // Ids and verdicts only: every viewer gets this channel, so issueKey is for the log line and never sent
    await publishGlobal('pitwall-feed', JSON.stringify(payload));
  } catch (err) {
    logError('publish', issueKey, err);
    // Fallback is 4s polling in UI; never fail core writes on realtime
  }
}
