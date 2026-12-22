import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../src/policy/evaluate.js';
import { DEFAULT_POLICIES } from '../src/policy/defaults.js';

describe('policy.evaluate', () => {
  const baseInput = {
    lane: 'trackwatch',
    agentKey: 'release-bot',
    projectKey: 'SCRUM',
    issueKey: 'SCRUM-1',
    eventType: 'update',
    fieldId: 'summary',
    toStatus: null,
    registered: true,
  };

  it('BLACK flag wins over everything on pitlane -> DENY', () => {
    const res = evaluate(
      { ...baseInput, lane: 'pitlane' },
      DEFAULT_POLICIES,
      { changesInWindow: 0 },
      { 'release-bot': { state: 'BLACK', reason: 'rogue' } }
    );
    assert.equal(res.verdict, 'BLACK');
    assert.equal(res.action, 'DENY');
    assert.ok(res.reasons.length > 0);
  });

  it('BLACK flag wins over everything on trackwatch -> REVERT', () => {
    const res = evaluate(
      { ...baseInput, lane: 'trackwatch' },
      DEFAULT_POLICIES,
      { changesInWindow: 0 },
      { 'release-bot': { state: 'BLACK', reason: 'rogue' } }
    );
    assert.equal(res.verdict, 'BLACK');
    assert.equal(res.action, 'REVERT');
  });

  it('an automatic suspension flags direct edits without undoing them, and still denies in Pit Lane', () => {
    const flags = { 'release-bot': { state: 'BLACK', by: 'pitwall-auto' } };
    const direct = evaluate({ ...baseInput, lane: 'trackwatch', fieldId: 'summary' }, DEFAULT_POLICIES, {}, flags);
    assert.deepEqual([direct.verdict, direct.action], ['BLACK', 'HOLD']);
    assert.equal(evaluate({ ...baseInput, lane: 'pitlane' }, DEFAULT_POLICIES, {}, flags).action, 'DENY');
  });

  it('unregistered agent in pitlane is forced YELLOW + HOLD', () => {
    const res = evaluate(
      { ...baseInput, lane: 'pitlane', agentKey: 'unknown-bot', registered: false },
      DEFAULT_POLICIES,
      { changesInWindow: 0 },
      {}
    );
    assert.equal(res.verdict, 'YELLOW');
    assert.equal(res.action, 'HOLD');
  });

  it('bulk_delete_guard flags delete as RED', () => {
    const res = evaluate(
      { ...baseInput, eventType: 'delete', fieldId: null },
      DEFAULT_POLICIES,
      { changesInWindow: 0 },
      {}
    );
    assert.equal(res.verdict, 'RED');
    assert.ok(res.policyIds.includes('no-agent-deletes'));
  });

  it('field_guard matches priority -> YELLOW + HOLD', () => {
    const res = evaluate(
      { ...baseInput, fieldId: 'priority' },
      DEFAULT_POLICIES,
      { changesInWindow: 0 },
      {}
    );
    assert.equal(res.verdict, 'YELLOW');
    assert.equal(res.action, 'HOLD');
    assert.ok(res.policyIds.includes('no-priority-edits'));
  });

  it('field_guard misses summary -> GREEN', () => {
    const res = evaluate(
      { ...baseInput, fieldId: 'summary' },
      DEFAULT_POLICIES,
      { changesInWindow: 0 },
      {}
    );
    assert.equal(res.verdict, 'GREEN');
    assert.equal(res.action, null);
    assert.deepEqual(res.policyIds, []);
  });

  it('project_scope allows all projects by default and flags outside explicit allowlist as RED', () => {
    const allowedDefault = evaluate(
      { ...baseInput, projectKey: 'FIN', issueKey: 'FIN-9' },
      DEFAULT_POLICIES,
      { changesInWindow: 0 },
      {}
    );
    assert.equal(allowedDefault.verdict, 'GREEN');

    const restricted = DEFAULT_POLICIES.map((p) =>
      p.id === 'project-scope' ? { ...p, match: { agents: ['*'], projects: ['SCRUM'] } } : p
    );
    const res = evaluate(
      { ...baseInput, projectKey: 'FIN', issueKey: 'FIN-9' },
      restricted,
      { changesInWindow: 0 },
      {}
    );
    assert.equal(res.verdict, 'RED');
    assert.ok(res.policyIds.includes('project-scope'));
  });

  it('blackFlagAll suspends every agent immediately', () => {
    const res = evaluate(
      { ...baseInput, lane: 'pitlane', blackFlagAll: true },
      DEFAULT_POLICIES,
      { changesInWindow: 0 },
      {}
    );
    assert.equal(res.verdict, 'BLACK');
    assert.equal(res.action, 'DENY');
  });

  it('transition_guard to Done -> YELLOW + HOLD (case-insensitive)', () => {
    const res = evaluate(
      { ...baseInput, fieldId: 'status', toStatus: 'done' },
      DEFAULT_POLICIES,
      { changesInWindow: 0 },
      {}
    );
    assert.equal(res.verdict, 'YELLOW');
    assert.equal(res.action, 'HOLD');
    assert.ok(res.policyIds.includes('done-needs-human'));
  });

  it('transition_guard to In Progress -> GREEN', () => {
    const res = evaluate(
      { ...baseInput, fieldId: 'status', toStatus: 'In Progress' },
      DEFAULT_POLICIES,
      { changesInWindow: 0 },
      {}
    );
    assert.equal(res.verdict, 'GREEN');
  });

  it('rate_limit: priorCount=5 (6th change) -> GREEN, priorCount=6 (7th) -> YELLOW, priorCount=12 (13th) -> BLACK', () => {
    const r6 = evaluate(baseInput, DEFAULT_POLICIES, { changesInWindow: 5 }, {});
    assert.equal(r6.verdict, 'GREEN');

    const r7 = evaluate(baseInput, DEFAULT_POLICIES, { changesInWindow: 6 }, {});
    assert.equal(r7.verdict, 'YELLOW');
    assert.ok(r7.policyIds.includes('rate-6-per-min'));

    const r13 = evaluate(baseInput, DEFAULT_POLICIES, { changesInWindow: 12 }, {});
    assert.equal(r13.verdict, 'BLACK');
    const undoing = DEFAULT_POLICIES.map((p) => ({ ...p, action: 'REVERT' }));
    for (const n of [6, 12]) assert.equal(evaluate(baseInput, undoing, { changesInWindow: n }, {}).action, 'HOLD');
  });

  it('disabled rules are ignored', () => {
    const disabled = DEFAULT_POLICIES.map((p) => ({ ...p, enabled: false }));
    const res = evaluate(
      { ...baseInput, fieldId: 'priority', projectKey: 'FIN' },
      disabled,
      { changesInWindow: 99 },
      {}
    );
    assert.equal(res.verdict, 'GREEN');
  });

  it('multi-rule match takes max severity and collects all reasons and policyIds', () => {
    const restricted = DEFAULT_POLICIES.map((p) =>
      p.id === 'project-scope' ? { ...p, match: { agents: ['*'], projects: ['SCRUM'] } } : p
    );
    const res = evaluate(
      { ...baseInput, fieldId: 'priority', projectKey: 'FIN' },
      restricted,
      { changesInWindow: 0 },
      {}
    );
    assert.equal(res.verdict, 'RED');
    assert.ok(res.policyIds.includes('no-priority-edits'));
    assert.ok(res.policyIds.includes('project-scope'));
    assert.equal(res.reasons.length, 2);
  });
});
