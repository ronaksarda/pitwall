import { privacy } from '@forge/api';
import { jiraClient } from './jira/client.js';
import { kv } from './store/kv.js';
import { accountTimes, forgetAccount, renameAccount } from './store/sql.js';
import { logError } from './log.js';

const LAST_KEY = 'privacy:lastReport';
const STORED = ['registry:', 'flag:', 'approval:', 'receipt:'];
const ACCOUNT_ID = /\b(?:\d{6}:[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{24})\b/g;
export const REMOVED = 'removed-user';

async function storedRecords() {
  return (await Promise.all(STORED.map((prefix) => kv.listByPrefix(prefix)))).flat();
}

async function removeFromRecords(records, id) {
  for (const { key, value } of records) {
    if (key.endsWith(`:${id}`)) await kv.del(key);
    else if (JSON.stringify(value).includes(id)) {
      const next = JSON.parse(JSON.stringify(value).replaceAll(id, REMOVED));
      if (next.proposal?.fromVal === REMOVED) next.proposal.fromStr = null;
      await kv.set(key, next);
    }
  }
}

// Atlassian requires apps that keep personal data to report the accounts every week,
// and to erase or refresh the ones it names in the answer.
export async function reportPersonalData() {
  const now = Date.now();
  const last = (await kv.get(LAST_KEY)) || 0;
  const times = await accountTimes();
  for (const { key, value } of await storedRecords()) {
    for (const id of `${key} ${JSON.stringify(value)}`.match(ACCOUNT_ID) || []) if (!times.has(id)) times.set(id, now);
  }
  const accounts = [...times]
    .filter(([id]) => id.match(ACCOUNT_ID)?.[0] === id)
    .map(([accountId, ts]) => ({ accountId, updatedAt: new Date(Math.max(ts, last)).toISOString() }));
  try {
    for (const { accountId, status } of await privacy.reportPersonalData(accounts)) {
      if (status === 'closed') {
        await forgetAccount(accountId, REMOVED);
        await removeFromRecords(await storedRecords(), accountId);
      } else {
        await renameAccount(accountId, (await jiraClient.fetchUser(accountId))?.displayName || null);
      }
    }
    await kv.set(LAST_KEY, now);
  } catch (err) {
    logError('personal data report', null, err?.status ? new Error(`status ${err.status}`) : err);
  }
}
