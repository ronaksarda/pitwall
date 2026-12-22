import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { resolveActor } from '../src/attribution/resolve.js';

function makeDeps(overrides = {}) {
  const store = new Map();
  return {
    kv: {
      async get(k) { return store.get(k); },
      async set(k, v) { store.set(k, v); },
    },
    fetchUser: async () => ({ accountType: 'atlassian', displayName: 'Priya' }),
    searchSessions: async () => [],
    settings: { enableSessionsSignal: true, logHumans: false },
    ...overrides,
  };
}

describe('attribution.resolveActor', () => {
  it('skips pitwall-revert-* trace without calling kv or fetchUser', async () => {
    let called = false;
    const deps = makeDeps({
      kv: { async get() { called = true; }, async set() { called = true; } },
      fetchUser: async () => { called = true; return {}; },
    });
    const res = await resolveActor({ webhookTraceValue: 'pitwall-revert-123', atlassianId: 'a1' }, deps);
    assert.equal(res.skip, true);
    assert.equal(called, false);
  });

  it('skips pitwall-pitlane-* trace', async () => {
    const res = await resolveActor({ webhookTraceValue: 'pitwall-pitlane-456', atlassianId: 'a1' }, makeDeps());
    assert.equal(res.skip, true);
  });

  it('attributes pitwall-sim-<name>-* trace as demo app', async () => {
    const res = await resolveActor(
      { webhookTraceValue: 'pitwall-sim-release-bot-abc123', atlassianId: 'app-id' },
      makeDeps()
    );
    assert.equal(res.skip, false);
    assert.equal(res.actor_kind, 'app');
    assert.equal(res.agent_name, 'release-bot');
    assert.equal(res.attribution_source, 'demo');
  });

  it('hits registry before accountType or sessions', async () => {
    const deps = makeDeps();
    await deps.kv.set('registry:bot-1', { displayName: 'release-bot', trust: 'pro' });
    const res = await resolveActor({ atlassianId: 'bot-1' }, deps);
    assert.equal(res.actor_kind, 'app');
    assert.equal(res.agent_name, 'release-bot');
    assert.equal(res.attribution_source, 'registry');
  });

  it('uses cached acctType when registry misses', async () => {
    let fetched = false;
    const deps = makeDeps({ fetchUser: async () => { fetched = true; return {}; } });
    await deps.kv.set('acctType:app-2', 'app');
    const res = await resolveActor({ atlassianId: 'app-2' }, deps);
    assert.equal(res.actor_kind, 'app');
    assert.equal(res.attribution_source, 'accountType');
    assert.equal(fetched, false);
  });

  it('fetches and caches acctType on cache miss', async () => {
    const deps = makeDeps({
      fetchUser: async () => ({ accountType: 'app', displayName: 'AutoBot' }),
    });
    const res = await resolveActor({ atlassianId: 'app-3' }, deps);
    assert.equal(res.actor_kind, 'app');
    assert.equal(res.agent_name, 'AutoBot');
    assert.deepEqual(await deps.kv.get('acctType:app-3'), { accountType: 'app', displayName: 'AutoBot' });
  });

  it('resolves active agent session as agent_on_behalf', async () => {
    const deps = makeDeps({
      searchSessions: async () => [{ agentName: 'Rovo Triage Agent', startedByAccountId: 'priya-1', state: 'ACTIVE' }],
    });
    const res = await resolveActor({ atlassianId: 'priya-1', issue: { key: 'SCRUM-12' } }, deps);
    assert.equal(res.actor_kind, 'agent_on_behalf');
    assert.equal(res.agent_name, 'Rovo Triage Agent');
    assert.equal(res.on_behalf_of, 'priya-1');
    assert.equal(res.attribution_source, 'sessions');
  });

  it('swallows searchSessions error and falls back to human', async () => {
    const deps = makeDeps({
      searchSessions: async () => { throw new Error('403'); },
      settings: { enableSessionsSignal: true, logHumans: true },
    });
    const res = await resolveActor({ atlassianId: 'priya-1', issue: { key: 'SCRUM-12' } }, deps);
    assert.equal(res.skip, false);
    assert.equal(res.actor_kind, 'human');
  });

  it('skips human when logHumans is false', async () => {
    const res = await resolveActor({ atlassianId: 'priya-1', issue: { key: 'SCRUM-12' } }, makeDeps());
    assert.equal(res.skip, true);
  });
});
