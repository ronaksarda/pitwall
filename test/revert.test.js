import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { planRevert, extractLiveFieldValue, executeRevert } from '../src/revert/revert.js';

describe('revert.planRevert', () => {
  it('plans summary PUT', () => {
    const p = planRevert({ event_type: 'update', field_id: 'summary', from_str: 'Old title' });
    assert.deepEqual(p, { kind: 'put', body: { summary: 'Old title' } });
  });

  it('plans priority PUT', () => {
    const p = planRevert({ event_type: 'update', field_id: 'priority', from_val: '3' });
    assert.deepEqual(p, { kind: 'put', body: { priority: { id: '3' } } });
  });

  it('plans assignee PUT and null unassign', () => {
    assert.deepEqual(
      planRevert({ event_type: 'update', field_id: 'assignee', from_val: 'acc-1' }),
      { kind: 'put', body: { assignee: { accountId: 'acc-1' } } }
    );
    assert.deepEqual(
      planRevert({ event_type: 'update', field_id: 'assignee', from_val: null }),
      { kind: 'put', body: { assignee: null } }
    );
    assert.deepEqual(
      planRevert({ event_type: 'update', field_id: 'assignee', from_val: '' }),
      { kind: 'put', body: { assignee: null } }
    );
  });

  it('falls back to from_val when from_str is null, and is manual when the prior value is unknown', () => {
    const plan = (field_id, from_str, from_val) => planRevert({ event_type: 'update', field_id, from_str, from_val });
    assert.deepEqual(plan('summary', null, 'Old title').body, { summary: 'Old title' });
    assert.deepEqual(plan('labels', null, 'bug p1').body, { labels: ['bug', 'p1'] });
    assert.deepEqual(plan('labels', '', null).body, { labels: [] });
    for (const field of ['summary', 'labels']) assert.equal(plan(field, null, null).kind, 'manual');
    for (const field of ['assignee', 'duedate', 'fixVersions']) {
      assert.equal(plan(field, 'Priya', null).kind, 'manual');
      assert.equal(plan(field, null, null).kind, 'put'); // Jira's encoding of "was empty"
    }
  });

  it('plans labels PUT with empty guard', () => {
    assert.deepEqual(
      planRevert({ event_type: 'update', field_id: 'labels', from_str: 'bug  p1 ' }),
      { kind: 'put', body: { labels: ['bug', 'p1'] } }
    );
  });

  it('plans fixVersions PUT for single, multi, and null', () => {
    assert.deepEqual(
      planRevert({ event_type: 'update', field_id: 'fixVersions', from_val: '10001, 10002' }),
      { kind: 'put', body: { fixVersions: [{ id: '10001' }, { id: '10002' }] } }
    );
    assert.deepEqual(
      planRevert({ event_type: 'update', field_id: 'fixVersions', from_val: null }),
      { kind: 'put', body: { fixVersions: [] } }
    );
  });

  it('plans status transition', () => {
    assert.deepEqual(
      planRevert({ event_type: 'update', field_id: 'status', from_val: '10001', from_str: 'To Do' }),
      { kind: 'transition', toStatusId: '10001', toStatusName: 'To Do' }
    );
  });

  it('plans description as manual', () => {
    assert.equal(planRevert({ event_type: 'update', field_id: 'description' }).kind, 'manual');
  });

  it('marks delete as irreversible', () => {
    assert.deepEqual(
      planRevert({ event_type: 'delete', field_id: null }),
      { kind: 'irreversible' }
    );
  });
});

describe('revert.extractLiveFieldValue', () => {
  it('normalizes priority, assignee, status, labels, fixVersions', () => {
    const fields = {
      priority: { id: '1' },
      assignee: { accountId: 'u1' },
      status: { id: '3' },
      labels: ['a', 'b'],
      fixVersions: [{ id: '10' }],
    };
    assert.equal(extractLiveFieldValue('priority', fields), '1');
    assert.equal(extractLiveFieldValue('assignee', fields), 'u1');
    assert.equal(extractLiveFieldValue('status', fields), '3');
    assert.equal(extractLiveFieldValue('labels', fields), 'a b');
    assert.equal(extractLiveFieldValue('fixVersions', fields), '10');
  });
});

describe('revert.executeRevert', () => {
  it('returns ALREADY_REVERTED when loop guard key exists', async () => {
    const store = new Map([['revert:ev:ev-1', true]]);
    let jiraCalled = false;
    const res = await executeRevert('ev-1', 'admin-1', {
      kv: { get: async (k) => store.get(k), set: async (k, v) => store.set(k, v) },
      sql: {
        getEventById: async () => ({ id: 'ev-1', changelog_id: 'cl-1', issue_key: 'SCRUM-1', field_id: 'priority', from_val: '3', to_val: '1', event_type: 'update' }),
        markReverted: async () => {},
      },
      jira: { getIssue: async () => { jiraCalled = true; } },
      publish: async () => {},
    });
    assert.equal(res.status, 'ALREADY_REVERTED');
    assert.equal(jiraCalled, false);
  });

  it('returns manual when field changed since event', async () => {
    const store = new Map();
    let putCalled = false;
    const res = await executeRevert('ev-1', 'admin-1', {
      kv: { get: async (k) => store.get(k), set: async (k, v) => store.set(k, v) },
      sql: {
        getEventById: async () => ({ id: 'ev-1', changelog_id: 'cl-2', issue_key: 'SCRUM-1', field_id: 'priority', from_val: '3', to_val: '1', event_type: 'update' }),
        markReverted: async () => {},
      },
      jira: {
        getIssue: async () => ({ fields: { priority: { id: '2' } } }),
        putIssue: async () => { putCalled = true; },
      },
      publish: async () => {},
    });
    assert.equal(res.status, 'manual');
    assert.equal(putCalled, false);
    assert.equal(store.has('revert:ev:ev-1'), false);
  });

  it('writes loop guard before PUT, sends pitwall-revert trace, marks reverted, publishes', async () => {
    const store = new Map();
    const order = [];
    const res = await executeRevert('ev-1', 'admin-1', {
      kv: {
        get: async (k) => store.get(k),
        set: async (k, v) => { order.push('kv.set'); store.set(k, v); },
      },
      sql: {
        getEventById: async () => ({ id: 'ev-1', changelog_id: 'cl-3', issue_key: 'SCRUM-1', field_id: 'priority', from_val: '3', to_val: '1', event_type: 'update' }),
        markReverted: async () => { order.push('markReverted'); },
      },
      jira: {
        getIssue: async () => ({ fields: { priority: { id: '1' } } }),
        putIssue: async (_k, _body, trace) => {
          order.push('putIssue');
          assert.ok(trace.startsWith('pitwall-revert-'));
        },
      },
      publish: async () => { order.push('publish'); },
    });
    assert.equal(res.status, 'REVERTED');
    assert.deepEqual(order, ['kv.set', 'putIssue', 'markReverted', 'publish']);
  });

  it('rolls back loop guard key if Jira PUT throws', async () => {
    const store = new Map();
    await assert.rejects(
      () =>
        executeRevert('ev-1', 'admin-1', {
          kv: {
            get: async (k) => store.get(k),
            set: async (k, v) => store.set(k, v),
            del: async (k) => store.delete(k),
          },
          sql: {
            getEventById: async () => ({ id: 'ev-1', changelog_id: 'cl-4', issue_key: 'SCRUM-1', field_id: 'priority', from_val: '3', to_val: '1', event_type: 'update' }),
            markReverted: async () => {},
          },
          jira: {
            getIssue: async () => ({ fields: { priority: { id: '1' } } }),
            putIssue: async () => { throw new Error('429'); },
          },
          publish: async () => {},
        }),
      /429/
    );
    assert.equal(store.has('revert:ev:ev-1'), false);
  });
});
