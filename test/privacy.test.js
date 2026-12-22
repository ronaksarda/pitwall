import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { state, reset } from './helpers/forge.js';

const { reportPersonalData } = await import('../src/privacy.js');
const { insertEvent, runMigrations } = await import('../src/store/sql.js');

const GONE = '712020:11111111-1111-1111-1111-111111111111';
const RENAMED = '5b10ac8d82e05b22cc7d4ef5';
const row = (extra) => ({ id: crypto.randomUUID(), ts: 1000, actor_id: 'release-bot', actor_kind: 'agent', lane: 'trackwatch', issue_key: 'DEMO-1', project_key: 'DEMO', event_type: 'update', verdict: 'GREEN', ...extra });
const everything = () => JSON.stringify([[...state.kv], state.db.prepare('SELECT * FROM agent_events').all()]);

describe('personal data report', () => {
  beforeEach(async () => {
    reset();
    await runMigrations();
    await insertEvent(row({ actor_id: GONE, actor_kind: 'human', agent_name: 'Gone Person', reverted_by: GONE }));
    await insertEvent(row({ field_id: 'assignee', from_val: GONE, from_str: 'Gone Person', to_val: RENAMED, to_str: 'Old Name' }));
    state.kv.set('approval:1', { requestedBy: GONE, decidedBy: RENAMED, proposal: { field: 'assignee', fromVal: GONE, fromStr: 'Gone Person' } });
    state.kv.set(`registry:${GONE}`, { displayName: 'Gone Person' });
  });

  it('reports only real accounts, erases closed ones and refreshes renamed ones', async () => {
    state.accountUpdates = [{ accountId: GONE, status: 'closed' }, { accountId: RENAMED, status: 'updated' }];
    state.users[RENAMED] = { displayName: 'New Name' };
    await reportPersonalData();
    assert.deepEqual(state.reported.map((a) => a.accountId).sort(), [RENAMED, GONE]);
    assert.equal(state.reported[0].updatedAt, new Date(1000).toISOString());
    const left = everything();
    assert.doesNotMatch(left, /Gone Person|11111111|Old Name/);
    assert.match(left, /New Name/);
    assert.match(left, new RegExp(RENAMED));
  });

  it('changes nothing and tries again when the report fails', async () => {
    const before = everything();
    state.reportError = { status: 403 };
    await reportPersonalData();
    assert.equal(everything(), before);
    assert.match(state.logs.join(), /personal data report.*status 403/);
  });
});
