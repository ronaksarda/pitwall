import crypto from 'node:crypto';
import { kv } from '../store/kv.js';
import { filterVisible } from '../jira/client.js';

const TTL_SECONDS = 30 * 86400;

// One receipt per black-flag sweep. kept: [{ issueKey, field, event_type, reason }]
export async function saveReceipt({ agentKey, by, reverted, kept }) {
  const reasons = {};
  for (const k of kept) reasons[k.reason] = (reasons[k.reason] || 0) + 1;
  const receipt = {
    id: crypto.randomUUID(),
    agentKey,
    by,
    at: Date.now(),
    reverted,
    keptCount: kept.length,
    reasons,
    kept: kept.slice(0, 1000), // shortcut: KVS values are capped at 240 KB, move to SQL if sweeps get larger
  };
  await kv.set(`receipt:${receipt.id}`, receipt, { ttl: TTL_SECONDS });
}

export async function listReceipts() {
  const items = await kv.listByPrefix('receipt:');
  return items.map((x) => x.value).sort((a, b) => b.at - a.at);
}

function summarize({ reverted, keptCount, reasons }) {
  const entries = Object.entries(reasons);
  const why = entries.length === 1 ? entries[0][0] : entries.map(([reason, n]) => `${n} ${reason}`).join(', ');
  return `${reverted} undone${keptCount ? `, ${keptCount} kept: ${why}` : ''}`;
}

// Newest receipt that says something, listing only issues the viewer can browse. Counts cover every issue.
export async function latestReceipt(agentKey = null) {
  const all = await listReceipts();
  const receipt = all.find((r) => (!agentKey || r.agentKey === agentKey) && (r.reverted || r.keptCount));
  if (!receipt) return null;
  return { ...receipt, kept: await filterVisible(receipt.kept, (k) => k.issueKey), summary: summarize(receipt) };
}
