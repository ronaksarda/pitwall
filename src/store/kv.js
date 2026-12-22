import { kvs, WhereConditions } from '@forge/kvs';
import { DEFAULT_POLICIES } from '../policy/defaults.js';

export function sanitizeKey(key) {
  const s = String(key || 'unknown').replace(/[^a-zA-Z0-9:._\s-#]/g, '-').trim();
  return s || 'unknown';
}

export const kv = {
  async get(key) {
    return kvs.get(sanitizeKey(key));
  },
  async set(key, value, opts) {
    const safeKey = sanitizeKey(key);
    if (opts?.ttl) {
      return kvs.set(safeKey, value, { ttl: { value: opts.ttl, unit: 'SECONDS' } });
    }
    return kvs.set(safeKey, value);
  },
  async del(key) {
    return kvs.delete(sanitizeKey(key));
  },
  async listByPrefix(prefix, limit = 50) {
    const res = await kvs.query().where('key', WhereConditions.beginsWith(sanitizeKey(prefix))).limit(limit).getMany();
    return (res?.results || []).map((r) => ({ key: r.key, value: r.value }));
  },
};

export async function getPolicies() {
  const stored = await kv.get('policies');
  if (Array.isArray(stored) && stored.length > 0) return stored;
  await kv.set('policies', DEFAULT_POLICIES);
  return DEFAULT_POLICIES;
}

export async function savePolicies(policies) {
  await kv.set('policies', policies);
  return policies;
}

export async function getAllFlags() {
  const items = await kv.listByPrefix('flag:', 50);
  const out = {};
  for (const { key, value } of items) {
    out[key.slice('flag:'.length)] = value;
  }
  return out;
}

export async function getRegistryMap() {
  const items = await kv.listByPrefix('registry:', 50);
  const out = {};
  for (const { key, value } of items) {
    out[key.slice('registry:'.length)] = value;
  }
  return out;
}

export async function getSettings() {
  const s = await kv.get('settings');
  return {
    enableSessionsSignal: s?.enableSessionsSignal ?? true,
    logHumans: s?.logHumans ?? false,
    blackFlagAll: s?.blackFlagAll ?? false,
  };
}

export async function saveSettings(partial) {
  const current = await getSettings();
  const next = { ...current, ...partial };
  await kv.set('settings', next);
  return next;
}
