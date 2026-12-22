import { publishGlobal } from '@forge/realtime';

export async function publishFeedEvent(payload) {
  try {
    // Keep global channel payload minimal (ids/verdicts only)
    await publishGlobal('pitwall-feed', JSON.stringify(payload));
  } catch {
    // Fallback is 4s polling in UI; never fail core writes on realtime
  }
}
