import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { state, reset } from './helpers/forge.js';

const sqlStore = await import('../src/store/sql.js');
const { governedUpdate, decideApproval, blackFlag, restoreAgent, listPendingApprovals } = await import('../src/pitlane/governedUpdate.js');
const { executeRevert } = await import('../src/revert/revert.js');
const { kv, getAllFlags, savePolicies } = await import('../src/store/kv.js');
const { jiraClient } = await import('../src/jira/client.js');
const { agentGate } = await import('../src/validator/agentTransition.js');
const { processIssueEvent, onIssueEvent } = await import('../src/events/onIssueEvent.js');
const { revertConsumer } = await import('../src/events/revertConsumer.js');
const { generateStewardReport } = await import('../src/llm/stewardReport.js');
const { DEFAULT_POLICIES } = await import('../src/policy/defaults.js');
const app = await import('../src/index.js');

const ctx = { accountId: 'requester' };
const actionCtx = { principal: { accountId: 'requester' } };
const approver = { accountId: 'approver' };
const deps = { kv, sql: sqlStore, jira: jiraClient, publish: async () => {} };
const rows = () => state.db.prepare('SELECT * FROM agent_events ORDER BY ts').all();
const revert = (id) => executeRevert(id, 'human', deps);
const consent = () => Object.assign(new Error('Authentication Required'), { name: 'NEEDS_AUTHENTICATION_ERR' });

beforeEach(async () => {
  reset();
  await sqlStore.runMigrations();
  state.kv.set('registry:bot', { displayName: 'Rovo Triage Agent' });
  state.issues['PW-1'] = {
    summary: 'Old',
    priority: { id: '3', name: 'Medium' },
    status: { id: '1', name: 'To Do' },
    labels: ['a'],
    fixVersions: [],
    assignee: null,
    duedate: null,
  };
});

const update = (field, newValue, extra = {}) =>
  governedUpdate({ agentName: 'bot', issueKey: 'PW-1', field, newValue, reason: 'r', ...extra }, ctx);
const noGuards = () => savePolicies(DEFAULT_POLICIES.map((p) => (p.type === 'field_guard' ? { ...p, enabled: false } : p)));
const edit = (over = {}, item = {}) => ({
  atlassianId: 'app-1',
  eventType: 'avi:jira:updated:issue',
  issue: { key: 'PW-1', fields: {} },
  changelog: { id: `c${Math.random()}`, items: [{ fieldId: 'duedate', from: null, to: '2026-01-01', fromString: null, toString: '2026-01-01', ...item }] },
  ...over,
});

describe('1: applied rows hold what Jira holds and can be reverted', () => {
  for (const [field, value, live] of [
    ['priority', 'Highest', (i) => i.priority.name === 'Medium'],
    ['status', 'In Progress', (i) => i.status.name === 'To Do'],
    ['labels', 'x, y', (i) => i.labels.join() === 'a'],
    ['summary', 'New', (i) => i.summary === 'Old'],
  ]) {
    it(`direct ${field}`, async () => {
      await noGuards();
      const res = await update(field, value);
      assert.equal(res.status, 'APPLIED');
      assert.equal((await revert(res.eventId)).status, 'REVERTED');
      assert.ok(live(state.issues['PW-1']));
    });
  }

  it('approved hold', async () => {
    const held = await update('priority', 'Highest');
    await decideApproval({ approvalId: held.approvalId, decision: 'approve' }, approver);
    assert.equal(rows()[0].to_val, '1');
    assert.equal((await revert(held.eventId)).status, 'REVERTED');
  });

  it('a Track Watch summary change can be reverted (Jira changelog has no ids for it)', async () => {
    state.users['app-1'] = { accountType: 'app', displayName: 'AutoBot' };
    state.issues['PW-1'].summary = 'New';
    const { createdIds } = await onIssueEvent(edit({}, { fieldId: 'summary', from: null, to: null, fromString: 'Old', toString: 'New' }));
    assert.equal((await revert(createdIds[0])).status, 'REVERTED');
  });

  it('writes nothing when the current value cannot be read', async () => {
    state.readError = 500;
    await assert.rejects(update('summary', 'New'));
    assert.equal(state.writes.length, 0);
  });
});

describe('2: outcome', () => {
  it('held and denied rows are refused by revert and sweep', async () => {
    const held = await update('priority', 'Highest');
    assert.equal(rows()[0].outcome, 'held');
    assert.equal((await revert(held.eventId)).status, 'NOT_APPLIED');
    await decideApproval({ approvalId: held.approvalId, decision: 'deny' }, approver);
    assert.equal(rows()[0].outcome, 'denied');
    await revertConsumer({ body: { type: 'sweep', agentName: 'bot' } });
    assert.equal(rows()[0].outcome, 'denied');
    assert.equal(await sqlStore.getLatestFlaggedEventByIssue('PW-1'), null);
    assert.equal(state.writes.length, 0);
  });

  it('approve marks the row applied; policy denial marks it denied', async () => {
    const held = await update('priority', 'Highest');
    await decideApproval({ approvalId: held.approvalId, decision: 'approve' }, approver);
    assert.equal(rows()[0].outcome, 'applied');
    await blackFlag({ agentName: 'bot' }, ctx);
    const denied = await update('summary', 'x');
    assert.equal(denied.status, 'DENIED');
    assert.equal((await sqlStore.getEventById(denied.eventId)).outcome, 'denied');
  });
});

describe('3: stale holds', () => {
  it('refuses when the field changed since the hold', async () => {
    const held = await update('priority', 'Highest');
    state.issues['PW-1'].priority = { id: '9', name: 'Human choice' };
    await assert.rejects(decideApproval({ approvalId: held.approvalId, decision: 'approve' }, approver), /changed since/);
    assert.equal(state.writes.length, 0);
    assert.equal((await listPendingApprovals()).length, 1);
  });

  it('refuses when the value was unreadable at hold time', async () => {
    state.readError = 500;
    const held = await update('priority', 'Highest');
    state.readError = null;
    await assert.rejects(decideApproval({ approvalId: held.approvalId, decision: 'approve' }, approver), /could not be read/);
    assert.equal(state.writes.length, 0);
  });

  it('checks permission before returning a decided approval', async () => {
    const held = await update('priority', 'Highest');
    await decideApproval({ approvalId: held.approvalId, decision: 'deny' }, approver);
    state.canEdit = false;
    await assert.rejects(decideApproval({ approvalId: held.approvalId, decision: 'deny' }, approver), /Edit permission/);
  });
});

describe('4: description', () => {
  it('stores no snapshot and is manual', async () => {
    state.users['app-1'] = { accountType: 'app', displayName: 'AutoBot' };
    const { createdIds } = await onIssueEvent(
      edit({ issue: { key: 'PW-1', fields: { description: { type: 'doc' } } } }, { fieldId: 'description' })
    );
    assert.equal(state.kv.has('adf:PW-1'), false);
    assert.equal((await revert(createdIds[0])).status, 'manual');
  });
});

describe('5 and 6: permission and inputs', () => {
  const input = { agentName: 'bot', issueKey: 'PW-1', field: 'summary', newValue: 'New', reason: 'r' };

  it('applies for a caller with permission, using principal.accountId', async () => {
    assert.equal((await app.aGovernedUpdate(input, actionCtx)).status, 'APPLIED');
    assert.equal(rows()[0].on_behalf_of, 'requester');
  });

  it('denies when accountId is missing, permission is missing or the check errors', async () => {
    assert.equal((await app.aGovernedUpdate({ ...input, context: actionCtx }, {})).status, 'DENIED');
    state.canEdit = false;
    assert.equal((await app.aGovernedUpdate(input, actionCtx)).status, 'DENIED');
    state.userError = new Error('boom');
    assert.match((await app.aGovernedUpdate(input, actionCtx)).error, /boom/);
    assert.equal(state.writes.length, 0);
  });

  it('without user consent (external MCP) the app-side check decides, for the calling account', async () => {
    state.userError = consent();
    state.appCheck = [];
    assert.equal((await app.aGovernedUpdate(input, actionCtx)).status, 'DENIED');
    state.appCheck = ['PW-1'];
    assert.equal((await app.aGovernedUpdate(input, actionCtx)).status, 'APPLIED');
    assert.equal(state.requests.find((r) => r.url.endsWith('permissions/check')).body.accountId, 'requester');
  });

  it('lets the missing-consent error propagate when neither path answers', async () => {
    state.userError = consent();
    await assert.rejects(app.aGovernedUpdate(input, actionCtx), { name: 'NEEDS_AUTHENTICATION_ERR' });
    await assert.rejects(app.aBlackFlag({ agentName: 'bot', reason: 'r' }, actionCtx), { name: 'NEEDS_AUTHENTICATION_ERR' });
    assert.equal(state.writes.length, 0);
  });

  it('ignores undeclared inputs', async () => {
    state.canEdit = false;
    const res = await app.aGovernedUpdate({ ...input, skipUserPermCheck: true, skipPermCheck: true, attributionSource: 'demo' }, actionCtx);
    assert.equal(res.status, 'DENIED');
    state.canEdit = true;
    await app.aGovernedUpdate({ ...input, attributionSource: 'demo' }, actionCtx);
    assert.equal(rows()[0].attribution_source, 'pitlane');
    state.isAdmin = false;
    assert.match((await app.aBlackFlag({ agentName: 'bot', reason: 'r', skipPermCheck: true }, actionCtx)).error, /Administrator/);
  });
});

describe('7: display names', () => {
  it('counts as registered, and is denied when flagged by either name', async () => {
    const viaName = { agentName: 'rovo triage agent' };
    assert.equal((await app.aPreflight({ ...viaName, issueKey: 'PW-1', field: 'summary', newValue: 'x' })).verdict, 'GREEN');
    await blackFlag({ agentName: 'Rovo Triage Agent' }, ctx);
    assert.equal((await getAllFlags()).bot.state, 'BLACK');
    assert.equal((await update('summary', 'x', viaName)).status, 'DENIED');
    await restoreAgent({ agentName: 'bot' }, ctx);
    assert.equal((await update('summary', 'y', viaName)).status, 'APPLIED');
  });

  it('honours, and can lift, a flag stored under the display name', async () => {
    state.kv.set('flag:Rovo Triage Agent', { state: 'BLACK' });
    assert.equal((await update('summary', 'x')).status, 'DENIED');
    await restoreAgent({ agentName: 'bot' }, ctx);
    assert.equal((await update('summary', 'y')).status, 'APPLIED');
  });
});

describe('9: visibility', () => {
  const call = app.resolver;
  const actionReads = async () =>
    JSON.stringify([await app.aQueryActivity({}, actionCtx), await app.aListApprovals({}, actionCtx), await app.aExplainIncident({}, actionCtx)]);
  const everyRead = async () =>
    JSON.stringify([
      await call('getTower'), await call('getFeed'), await call('getQueue'), await call('exportAudit'),
      await call('getAgent', { agentKey: 'bot' }), await call('stewardReport'),
    ]) + (await actionReads());

  beforeEach(async () => {
    state.issues['SEC-1'] = structuredClone(state.issues['PW-1']);
    for (const issueKey of ['PW-1', 'SEC-1']) {
      await update('summary', 'New', { issueKey });
      await update('priority', 'Highest', { issueKey });
    }
  });

  it('hides issues the viewer cannot browse, but keeps tower counts', async () => {
    state.visible = ['PW-1'];
    const out = await everyRead();
    assert.ok(!out.includes('SEC-1'));
    assert.ok(out.includes('PW-1'));
    assert.equal((await call('getTower')).rows[0].changes, 4);
    assert.ok(state.requests.filter((r) => r.url.includes('bulkfetch')).every((r) => r.asUser));
  });

  it('fails closed on error, and lets missing consent propagate', async () => {
    state.userError = new Error('boom');
    const out = await everyRead();
    assert.ok(!/PW-1|SEC-1/.test(out));
    state.userError = consent();
    await assert.rejects(call('getFeed'), { name: 'NEEDS_AUTHENTICATION_ERR' });
    await assert.rejects(app.aQueryActivity({}, actionCtx), { name: 'NEEDS_AUTHENTICATION_ERR' });
  });

  it('action calls without consent use the app-side check for the caller', async () => {
    state.userError = consent();
    state.appCheck = ['PW-1'];
    const out = await actionReads();
    assert.ok(out.includes('PW-1') && !out.includes('SEC-1'));
  });

  it('asks in chunks of 100 and does not broadcast issue keys', async () => {
    await jiraClient.visibleIssueKeys(Array.from({ length: 150 }, (_, i) => `PW-${i}`));
    assert.deepEqual(state.requests.slice(-2).map((r) => r.body.issueIdsOrKeys.length), [100, 50]);
    assert.ok(state.published.length > 0 && !JSON.stringify(state.published).includes('PW-1'));
  });
});

describe('Track Watch events', () => {
  beforeEach(() => { state.users['app-1'] = { accountType: 'app', displayName: 'AutoBot' }; });

  it('logs an event delivered twice once, keeping every item of one changelog', async () => {
    const event = edit();
    event.changelog.items.push({ fieldId: 'labels', from: null, to: null, fromString: '', toString: 'x' });
    assert.equal((await onIssueEvent(event)).createdIds.length, 2);
    assert.equal((await onIssueEvent(event)).createdIds.length, 0);
    assert.equal(rows().length, 2);
  });

  it('reverts a change whose strings are null but whose from/to hold the value', async () => {
    state.issues['PW-1'].labels = ['x', 'y'];
    const { createdIds } = await onIssueEvent(edit({}, { fieldId: 'labels', from: 'a b', to: 'x y', fromString: null, toString: null }));
    assert.equal((await revert(createdIds[0])).status, 'REVERTED');
    assert.deepEqual(state.issues['PW-1'].labels, ['a', 'b']);
  });

  it('never blanks a field when the prior value is missing', async () => {
    state.issues['PW-1'].summary = 'New';
    const { createdIds } = await onIssueEvent(edit({}, { fieldId: 'summary', from: null, to: 'New', fromString: null, toString: null }));
    assert.equal((await revert(createdIds[0])).status, 'manual');
    assert.equal(state.writes.length, 0);
  });

  it('stores null, not a function, when toString is missing', async () => {
    const event = edit();
    event.changelog.items = [{ fieldId: 'status', from: '1', to: '3' }];
    await onIssueEvent(event);
    assert.equal(rows()[0].to_str, null);
  });
});

describe('10: listing', () => {
  it('follows the cursor', async () => {
    for (let i = 0; i < 230; i += 1) state.kv.set(`flag:a${i}`, { state: 'BLACK' });
    assert.equal(Object.keys(await getAllFlags()).length, 230);
  });
});

describe('11, 14, 15: agentGate', () => {
  const gate = (accountId = 'bot', to = { id: '9' }) => agentGate({ issue: { key: 'PW-1' }, user: { accountId }, transition: { to } });

  it('a guard naming Done fires on an id-only payload; other statuses pass', async () => {
    assert.equal((await gate()).result, false);
    assert.equal(rows()[0].outcome, 'blocked');
    assert.equal(rows()[0].to_str, 'Done');
    assert.equal((await gate('bot', { id: '3' })).result, true);
  });

  it('uses the name without a lookup when it is there', async () => {
    assert.equal((await gate('bot', { id: '9', name: 'Done' })).result, false);
    assert.equal(state.requests.length, 0);
  });

  it('blocks an agent flagged by display name, even if the status lookup fails', async () => {
    state.kv.set('flag:Rovo Triage Agent', { state: 'BLACK' });
    assert.equal((await gate('bot', { id: '404' })).result, false);
  });

  it('an approval counts only for a short window', async () => {
    const approval = (decidedAt) =>
      state.kv.set('approval:1', { status: 'approved', decidedAt, proposal: { issueKey: 'PW-1', field: 'status', newValue: 'Done' } });
    approval(Date.now());
    assert.equal((await gate()).result, true);
    approval(Date.now() - 3600_000);
    assert.equal((await gate()).result, false);
  });

  it('never blocks a human, even with Black Flag All on', async () => {
    state.kv.set('settings', { blackFlagAll: true });
    assert.equal((await gate('human-1')).result, true);
    assert.equal((await gate('bot', { id: '3' })).result, false);
  });

  it('allows and logs on internal error', async () => {
    state.sqlError = new Error('db down');
    assert.equal((await gate()).result, true);
    assert.match(state.logs.join(), /PW-1.*db down/);
  });
});

describe('15: humans in Track Watch', () => {
  it('are logged GREEN without evaluation, revert or flag', async () => {
    state.users.h1 = { accountType: 'atlassian', displayName: 'Priya' };
    state.kv.set('settings', { logHumans: true, blackFlagAll: true });
    for (let i = 0; i < 15; i += 1) await onIssueEvent(edit({ atlassianId: 'h1' }, { fieldId: 'priority' }));
    assert.ok(rows().every((r) => r.verdict === 'GREEN' && r.actor_kind === 'human'));
    assert.equal(rows().length, 15);
    await revertConsumer({ body: { type: 'sweep', agentName: 'Priya' } });
    assert.ok(rows().every((r) => r.outcome === 'applied'));
    assert.deepEqual([state.queue, await getAllFlags(), state.writes], [[], {}, []]);
  });
});

describe('12: rate limit', () => {
  const event = () => processIssueEvent({ ...edit({ atlassianId: 'bot' }), simAgentName: 'bot' }, { bypassTraceSkip: true });

  it('sets the black flag once when the limit reaches BLACK, and restore gives a clean window', async () => {
    for (let i = 0; i < 12; i += 1) await event();
    assert.deepEqual(await getAllFlags(), {});
    for (let i = 0; i < 3; i += 1) await event();
    assert.equal((await getAllFlags()).bot.state, 'BLACK');
    assert.equal(state.queue.filter((q) => q.type === 'sweep').length, 1);
    await new Promise((r) => setTimeout(r, 5));
    await restoreAgent({ agentName: 'bot' }, ctx);
    await event();
    assert.equal((await getAllFlags()).bot.state, 'GREEN');
  });

  it('counts over windowMinutes', async () => {
    await savePolicies([{ id: 'r', type: 'rate_limit', enabled: true, limit: 1, windowMinutes: 10, action: 'HOLD' }]);
    await event();
    state.db.exec(`UPDATE agent_events SET ts = ts - ${5 * 60_000}`);
    assert.equal((await update('summary', 'x')).status, 'HELD_FOR_APPROVAL');
    state.db.exec(`UPDATE agent_events SET ts = ts - ${20 * 60_000}`);
    assert.equal((await update('summary', 'y')).status, 'APPLIED');
  });

  it('Pit Lane BLACK only denies, unless the agent is bound to the calling account', async () => {
    await savePolicies([{ id: 'r', type: 'rate_limit', enabled: true, limit: 1, windowMinutes: 1, action: 'HOLD' }]);
    const burst = async (tag) => { for (const v of 'abc') await update('summary', tag + v); };
    await burst('x');
    assert.equal(rows().at(-1).outcome, 'denied');
    assert.deepEqual([await getAllFlags(), state.queue], [{}, []]);
    await event(); // the real agent's first direct edit is not judged by what others sent in its name
    assert.equal(rows().filter((r) => r.lane === 'trackwatch')[0].verdict, 'GREEN');
    state.kv.set('registry:bot', { displayName: 'Rovo Triage Agent', allowedAccountId: 'requester' });
    await burst('y');
    assert.equal((await getAllFlags()).bot.state, 'BLACK');
  });
});

describe('13: failures are visible', () => {
  it('a failed or refused auto-revert marks the row and can still be retried', async () => {
    state.users['app-1'] = { accountType: 'app', displayName: 'AutoBot' };
    const { createdIds } = await onIssueEvent(edit());
    state.readError = 503;
    await revertConsumer({ body: { eventId: createdIds[0] } });
    assert.equal(rows()[0].outcome, 'revert_failed');
    assert.match(state.logs.join(), /PW-1.*503/);
    state.readError = null;
    await sqlStore.setOutcome(createdIds[0], 'applied');
    await revertConsumer({ body: { eventId: createdIds[0] } }); // live value differs
    assert.equal(rows()[0].outcome, 'kept');
    state.issues['PW-1'].duedate = '2026-01-01';
    assert.equal((await revert(createdIds[0])).status, 'REVERTED');
  });

  it('keeps field contents out of the loggable Jira error', async () => {
    const err = await jiraClient.putIssue('NOPE-1', { fields: {} }).catch((e) => e);
    assert.equal(err.safeMessage, 'Jira putIssue NOPE-1 failed (404)');
  });

  it('logs publish and attribution failures, and does not cache a failed user lookup', async () => {
    state.publishError = new Error('rt down');
    await onIssueEvent(edit({ atlassianId: 'nobody' }));
    assert.equal(state.kv.has('acctType:nobody'), false);
    assert.match(state.logs.join(), /PW-1/);
    await update('summary', 'x');
    assert.match(state.logs.join(), /rt down/);
  });

  it('logs a failed migration and retries it', async () => {
    const fresh = await import('../src/store/sql.js?fresh');
    reset();
    state.migrationError = new Error('ddl failed');
    await assert.rejects(fresh.listEvents());
    assert.match(state.logs.join(), /ddl failed/);
    state.migrationError = null;
    assert.deepEqual(await fresh.listEvents(), []);
  });
});

describe('14: Pit Lane status ids', () => {
  it('a status id cannot slip past a guard that names Done', async () => {
    assert.equal((await update('status', '9')).status, 'HELD_FOR_APPROVAL');
  });
});

describe('17: steward report', () => {
  it('accepts string and array content, and logs a failure', async () => {
    await update('summary', 'x');
    const reply = (content) => { state.chat = async () => ({ choices: [{ message: { content } }] }); };
    reply('plain');
    state.models = [{ model: 'old', class: 'sonnet', status: 'deprecated' }, { model: 'new', class: 'sonnet', status: 'active' }];
    const { chat } = state;
    state.chat = async (req) => { assert.equal(req.model, 'new'); return chat(); };
    assert.equal((await generateStewardReport()).report, 'plain');
    reply([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]);
    assert.equal((await generateStewardReport()).report, 'ab');
    state.chat = async () => { throw new Error('llm down'); };
    assert.equal((await generateStewardReport()).source, 'template');
    assert.match(state.logs.join(), /llm down/);
  });
});

const drain = async () => { while (state.queue.length) await revertConsumer({ body: state.queue.shift() }); };
const agentEdit = async (over, item) => {
  state.users['app-1'] = { accountType: 'app', displayName: 'AutoBot' };
  return (await onIssueEvent(edit(over, item))).createdIds;
};

describe('deleted issues', () => {
  it('are shown to Jira admins only', async () => {
    await agentEdit({ eventType: 'avi:jira:deleted:issue', issue: { key: 'GONE-1' }, changelog: undefined });
    state.visible = [];
    assert.equal((await app.resolver('getFeed')).events.length, 1);
    state.isAdmin = false;
    assert.equal((await app.resolver('getFeed')).events.length, 0);
    state.isAdmin = true;
    state.userError = consent();
    state.appCheck = [];
    assert.equal((await app.aQueryActivity({}, actionCtx)).events.length, 0);
  });
});

describe('undo receipt', () => {
  it('undoes direct edits only, counts them and says why the rest was kept', async () => {
    for (const key of ['PW-2', 'PW-3']) state.issues[key] = structuredClone(state.issues['PW-1']);
    state.issues['PW-1'].duedate = '2026-01-01';
    await agentEdit();
    await agentEdit({ issue: { key: 'PW-2' } });
    await agentEdit({}, { fieldId: 'description' });
    const asBot = { agentName: 'AutoBot', issueKey: 'PW-3' };
    await update('summary', 'Clean', asBot);
    const held = await update('priority', 'Highest', asBot);
    await decideApproval({ approvalId: held.approvalId, decision: 'approve' }, approver);
    state.users.boss = { displayName: 'Boss' };
    await blackFlag({ agentName: 'AutoBot' }, { accountId: 'boss' });
    await drain();

    const { receipt } = await app.resolver('getAgent', { agentKey: 'AutoBot' });
    assert.equal(receipt.reverted, 1);
    assert.equal(receipt.by, 'Boss');
    assert.match(receipt.summary, /^1 undone, 4 kept: /);
    assert.deepEqual(receipt.kept.map((k) => `${k.issueKey} ${k.reason}`).sort(), [
      'PW-1 cannot be undone', 'PW-2 changed since', 'PW-3 approved by a person', 'PW-3 passed policy in Pit Lane',
    ]);
    assert.equal(state.issues['PW-1'].duedate, null);
    assert.equal(state.issues['PW-3'].priority.name, 'Highest');
    assert.equal(state.issues['PW-3'].summary, 'Clean');

    state.visible = ['PW-1'];
    const seen = (await app.resolver('getTower')).receipt;
    assert.deepEqual(seen.kept.map((k) => k.issueKey), ['PW-1']);
    assert.match(seen.summary, /4 kept/);
  });

  it('sweeps every row, not only the first page', async () => {
    for (let i = 0; i < 510; i += 1) {
      await sqlStore.insertEvent({ id: `e${i}`, ts: Date.now(), actor_id: 'bot', actor_kind: 'app', agent_name: 'bot', lane: 'trackwatch', issue_key: 'PW-1', project_key: 'PW', event_type: 'update', field_id: 'description', verdict: 'GREEN' });
    }
    await blackFlag({ agentName: 'bot' }, ctx);
    await drain();
    assert.equal((await app.resolver('getTower')).receipt.keptCount, 510);
  });

  it('a late failure cannot overwrite a revert that already happened', async () => {
    const { eventId } = await update('summary', 'x');
    await sqlStore.markReverted(eventId, 'h', 1);
    await sqlStore.setOutcome(eventId, 'revert_failed');
    assert.equal(rows()[0].outcome, 'applied');
  });
});

describe('approving for a suspended agent', () => {
  it('is refused under a black flag or Black Flag All, but can be denied', async () => {
    const { approvalId } = await update('priority', 'Highest');
    const decide = (decision) => decideApproval({ approvalId, decision }, approver);
    await blackFlag({ agentName: 'bot' }, ctx);
    await assert.rejects(decide('approve'), /suspended/);
    await restoreAgent({ agentName: 'bot' }, ctx);
    state.kv.set('settings', { blackFlagAll: true });
    await assert.rejects(decide('approve'), /suspended/);
    assert.equal(state.writes.length, 0);
    assert.equal((await decide('deny')).status, 'denied');
  });
});

describe('what Jira holds differs from the request', () => {
  it('is reported for a direct write and for an approval, and logged without contents', async () => {
    state.afterWrite = (issue) => { issue.summary = 'Rewritten'; issue.priority = { id: '3', name: 'Medium' }; };
    const res = await update('summary', 'Wanted');
    assert.equal(res.status, 'APPLIED_DIFFERENT');
    assert.match(res.message, /Rewritten/);
    assert.equal(rows()[0].outcome, 'applied');
    assert.match(rows()[0].reasons, /differs/);
    const held = await update('priority', 'Highest');
    const decided = await decideApproval({ approvalId: held.approvalId, decision: 'approve' }, approver);
    assert.match(decided.note, /Medium/);
    assert.match((await sqlStore.getEventById(held.eventId)).reasons, /differs/);
    assert.match(state.logs.join(), /PW-1/);
    assert.ok(!/Rewritten|Wanted/.test(state.logs.join()));
  });

  it('is not claimed when only the spelling differs', async () => {
    await noGuards();
    for (const [field, value] of [['priority', 'highest'], ['priority', '3'], ['labels', 'b, a'], ['status', 'in progress'], ['summary', ' Trimmed ']]) {
      state.afterWrite = (issue) => { issue.summary = issue.summary.trim(); };
      assert.equal((await update(field, field === 'priority' ? { [value === '3' ? 'id' : 'name']: value === '3' ? '3' : 'Highest' } : value)).status, 'APPLIED', field);
    }
  });

  it('says so when the result could not be read back', async () => {
    state.afterWrite = () => { state.readError = 500; };
    assert.equal((await update('summary', 'x')).status, 'APPLIED_UNVERIFIED');
  });
});

describe('demo', () => {
  const run = (scene) => app.resolver('runDemo', { scene }, 'admin');

  it('makes real writes on its own issues, logs each once, and the real sweep undoes them', async () => {
    const untouched = structuredClone(state.issues['PW-1']);
    const { message } = await run('all');
    assert.match(message, /black-flagged/);
    assert.equal(rows().filter((r) => r.agent_name === 'release-bot').length, 14);
    assert.ok(rows().every((r) => r.attribution_source === 'demo'));
    assert.deepEqual(state.queue.map((q) => q.type), ['sweep']);
    for (const w of state.writes) {
      assert.equal((await onIssueEvent(edit({ webhookTraceValue: w.trace, issue: { key: w.key } }))).skipped, true);
    }
    await drain();
    const { receipt, rows: tower, hasDemo } = await app.resolver('getTower');
    assert.equal(receipt.summary, '13 undone, 1 kept: changed since');
    assert.ok(rows().every((r) => r.outcome !== 'revert_failed'));
    assert.ok(hasDemo && tower.every((r) => r.simulated));
    assert.deepEqual(state.issues['DEMO-2'].labels, []);
    assert.deepEqual(state.issues['PW-1'], untouched);

    const { held, violations } = await app.resolver('getQueue');
    assert.equal(held.length, 1);
    await app.resolver('decide', { approvalId: held[0].id, decision: 'approve' }, 'admin');
    const manual = violations.find((v) => v.agent_name !== 'release-bot');
    assert.equal((await app.resolver('revert', { eventId: manual.id }, 'admin')).status, 'REVERTED');
    await assert.rejects(run('all'), /Reset/);
  });

  it('reset removes only demo records', async () => {
    const real = await update('priority', 'Highest');
    await savePolicies([{ id: 'custom', type: 'field_guard', enabled: true, fields: ['priority'], action: 'HOLD' }]);
    await run('all');
    await drain();
    await run('reset');
    assert.deepEqual(Object.keys(state.issues), ['PW-1']);
    assert.deepEqual(rows().map((r) => r.id), [real.eventId]);
    assert.deepEqual((await listPendingApprovals()).map((a) => a.id), [real.approvalId]);
    assert.equal((await app.resolver('getPolicies')).policies[0].id, 'custom');
    assert.deepEqual(await getAllFlags(), {});
    const tower = await app.resolver('getTower');
    assert.deepEqual([tower.receipt, tower.hasDemo], [null, false]);
  });

  it('says when issues cannot be created or deleted, and keeps the ones left on record', async () => {
    state.createError = 400;
    await assert.rejects(run('all'), /Could not create demo issues.*400/);
    state.createError = null;
    await run('all');
    state.deleteError = 403;
    await assert.rejects(run('reset'), /Could not delete DEMO-1/);
    assert.equal((await app.resolver('getTower')).hasDemo, true);
    state.deleteError = null;
    await run('reset');
    assert.equal(state.issues['DEMO-1'], undefined);
  });

  it('refuses to run over a real agent with the same name', async () => {
    state.kv.set('registry:x', { displayName: 'release-bot' });
    await assert.rejects(run('all'), /release-bot/);
    assert.equal(state.issues['DEMO-1'], undefined);
  });
});

describe('approval status for agents', () => {
  const check = (approvalId, context = actionCtx) => app.aCheckApproval({ approvalId }, context);

  it('returns the decision and reason to the requester', async () => {
    const { approvalId } = await update('priority', 'Highest');
    assert.equal((await check(approvalId)).status, 'pending');
    await app.resolver('decide', { approvalId, decision: 'deny', reason: 'Not urgent' }, 'approver');
    state.visible = [];
    const res = await check(approvalId);
    assert.deepEqual([res.status, res.reason], ['denied', 'Not urgent']);
  });

  it('hides it from others unless they can browse the issue', async () => {
    const { approvalId } = await update('priority', 'Highest');
    const other = { principal: { accountId: 'other' } };
    assert.equal((await check(approvalId, other)).status, 'pending');
    state.visible = [];
    assert.equal((await check(approvalId, other)).status, 'NOT_FOUND');
    assert.deepEqual(await check(approvalId, other), await check('nope', other));
    assert.deepEqual(await check(approvalId, {}), await check('nope', {}));
  });
});

describe('agent bound to an account', () => {
  const register = (over) => app.resolver('saveRegistry', { agentKey: 'bot', displayName: 'Rovo Triage Agent', ...over });

  it('denies another caller without blaming the bound agent', async () => {
    await register({ allowedAccountId: ' someone ' });
    for (let i = 0; i < 14; i += 1) assert.equal((await update('summary', `x${i}`)).status, 'DENIED');
    assert.match((await app.aPreflight({ agentName: 'bot', issueKey: 'PW-1', field: 'summary' }, actionCtx)).summary, /would be denied/);
    assert.equal(state.writes.length, 0);
    assert.ok(rows().every((r) => r.agent_name === 'requester' && r.outcome === 'denied'));
    assert.deepEqual(await getAllFlags(), {});
    await register({}); // saving the name again keeps the binding
    assert.equal((await update('summary', 'y')).status, 'DENIED');
  });

  it('allows the bound caller, who may not share a cached answer', async () => {
    await register({ allowedAccountId: 'requester' });
    assert.equal((await update('summary', 'y')).status, 'APPLIED');
    const other = await governedUpdate({ agentName: 'bot', issueKey: 'PW-1', field: 'summary', newValue: 'y' }, { accountId: 'other' });
    assert.equal(other.status, 'DENIED');
  });
});

describe('auto-undo per rule', () => {
  const rule = (action) => savePolicies([{ id: 'r', type: 'field_guard', enabled: true, fields: ['duedate'], severity: 'YELLOW', action }]);

  it('REVERT undoes a direct edit and still holds in Pit Lane; HOLD only flags', async () => {
    state.issues['PW-1'].duedate = '2026-01-01';
    await rule('HOLD');
    await agentEdit();
    assert.equal(state.queue.length, 0);
    await rule('REVERT');
    await agentEdit();
    await drain();
    assert.equal(state.issues['PW-1'].duedate, null);
    assert.equal((await update('duedate', '2026-02-02')).status, 'HELD_FOR_APPROVAL');
  });

  it('deleting the last policy does not bring the defaults back', async () => {
    await rule('HOLD');
    await app.resolver('deletePolicy', { id: 'r' });
    assert.deepEqual((await app.resolver('getPolicies')).policies, []);
  });
});

describe('rule replay', () => {
  const replay = (rule) => app.resolver('replayRule', { rule: { id: 'r', enabled: true, ...rule } });

  it('says what a rule would have done, changes nothing, and lists only visible issues', async () => {
    state.issues['SEC-1'] = structuredClone(state.issues['PW-1']);
    await agentEdit();
    await agentEdit({ issue: { key: 'SEC-1' } });
    await update('duedate', '2026-03-03');
    const before = rows();
    const guard = { type: 'field_guard', fields: ['duedate'], severity: 'YELLOW' };
    const { samples, ...counts } = await replay({ ...guard, action: 'HOLD' });
    assert.deepEqual(counts, { checked: 3, flagged: 2, undone: 0, held: 1, denied: 0 });
    state.visible = ['PW-1'];
    const undo = await replay({ ...guard, action: 'REVERT' });
    assert.equal(undo.undone, 2);
    assert.ok(undo.samples.length === 2 && undo.samples.every((r) => r.issueKey === 'PW-1'));
    assert.deepEqual(rows(), before);
    assert.equal(state.queue.length, 0);
    state.isAdmin = false;
    await assert.rejects(replay(guard), /Administrator/);
  });

  it('replays a rate limit over its own window', async () => {
    for (let i = 0; i < 4; i += 1) await agentEdit();
    const rate = { type: 'rate_limit', limit: 1, windowMinutes: 1, action: 'HOLD' };
    const res = await replay(rate);
    assert.deepEqual([res.flagged, res.undone], [1, 2]);
    state.db.exec("UPDATE agent_events SET ts = ts - 600000 * (SELECT COUNT(*) FROM agent_events b WHERE b.id < agent_events.id)");
    assert.deepEqual([(await replay(rate)).flagged, (await replay({ ...rate, windowMinutes: 60 })).undone], [0, 2]);
  });
});

describe('agent deletions', () => {
  it('are flagged, not queued for an undo Jira cannot do', async () => {
    await agentEdit({ eventType: 'avi:jira:deleted:issue', issue: { key: 'GONE-1' }, changelog: undefined });
    assert.equal(rows()[0].verdict, 'RED');
    assert.equal(state.queue.length, 0);
  });
});
