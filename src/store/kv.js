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
  async listByPrefix(prefix) {
    const out = [];
    let cursor;
    do {
      let query = kvs.query().where('key', WhereConditions.beginsWith(sanitizeKey(prefix))).limit(100);
      if (cursor) query = query.cursor(cursor);
      const res = await query.getMany();
      out.push(...(res?.results || []).map((r) => ({ key: r.key, value: r.value })));
      cursor = res?.nextCursor;
    } while (cursor);
    return out;
  },
};

// Registry key for a key or display name; unregistered names come back unchanged.
export function resolveAgentKey(registry, name) {
  const key = sanitizeKey(name);
  if (registry[key]) return key;
  const lower = String(name).toLowerCase();
  const hit = Object.entries(registry).find(
    ([k, v]) => k.toLowerCase() === lower || String(v?.displayName || '').toLowerCase() === lower
  );
  return hit ? hit[0] : name;
}

// Every name one agent may be stored under: rows and flags can carry the key or the display name.
export function agentNames(registry, name) {
  const key = resolveAgentKey(registry, name);
  return [...new Set([key, registry[key]?.displayName, name].filter(Boolean))];
}

function strongestFlag(flags) {
  return flags.find((f) => f?.state === 'BLACK') || flags.find(Boolean) || null;
}

// Decisions read flags by key: KVS queries are only eventually consistent, so a list can miss a new flag.
export async function getFlag(names) {
  return strongestFlag(await Promise.all(names.map((n) => kv.get(`flag:${n}`))));
}

// Same choice from an already loaded getAllFlags() map, for display.
export function pickFlag(flags, names) {
  return strongestFlag(names.map((n) => flags[sanitizeKey(n)]));
}

export async function getPolicies() {
  const stored = await kv.get('policies');
  if (Array.isArray(stored)) return stored;
  await kv.set('policies', DEFAULT_POLICIES);
  return DEFAULT_POLICIES;
}

export async function savePolicies(policies) {
  await kv.set('policies', policies);
  return policies;
}

export async function getAllFlags() {
  const items = await kv.listByPrefix('flag:');
  const out = {};
  for (const { key, value } of items) {
    out[key.slice('flag:'.length)] = value;
  }
  return out;
}

export async function getRegistryMap() {
  const items = await kv.listByPrefix('registry:');
  const out = {};
  for (const { key, value } of items) {
    out[key.slice('registry:'.length)] = value;
  }
  return out;
}

export async function getSettings() {
  const s = await kv.get('settings');
  return {
    logHumans: s?.logHumans ?? false,
    blackFlagAll: s?.blackFlagAll ?? false,
    requireSecondPerson: s?.requireSecondPerson ?? true,
  };
}

export async function saveSettings(partial) {
  const current = await getSettings();
  const next = { ...current, ...partial };
  await kv.set('settings', next);
  return next;
}
