import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { state, reset } from './helpers/forge.js';

const sqlStore = await import('../src/store/sql.js');
const { governedUpdate, decideApproval, blackFlag, restoreAgent, listPendingApprovals } = await import('../src/pitlane/governedUpdate.js');
const { executeRevert } = await import('../src/revert/revert.js');
const { kv, getAllFlags, savePolicies } = await import('../src/store/kv.js');
const { jiraClient } = await import('../src/jira/client.js');
const { isBlocks } = await import('../src/jira/facts.js');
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
const preview = (agentKey, sinceMinutes = 60, who = 'boss') => app.resolver('previewRewind', { agentKey, sinceMinutes }, who);
const confirm = (previewId, who = 'boss', leftOut = []) => app.resolver('confirmRewind', { previewId, leftOut }, who);
const NOTHING = { undo: 0, changed: 0, cannot: 0, pitlane: 0, hidden: 0 };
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
  it('held and denied rows are refused by revert and rewind', async () => {
    const held = await update('priority', 'Highest');
    assert.equal(rows()[0].outcome, 'held');
    assert.equal((await revert(held.eventId)).status, 'NOT_APPLIED');
    await decideApproval({ approvalId: held.approvalId, decision: 'deny' }, approver);
    assert.equal(rows()[0].outcome, 'denied');
    assert.deepEqual((await preview('bot')).counts, NOTHING);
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
    assert.deepEqual((await preview('Priya')).counts, NOTHING);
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
    assert.equal((await getAllFlags()).bot.by, 'pitwall-auto');
    await event(); // later edits of an automatically suspended agent are flagged, not undone
    assert.equal(rows().at(-1).verdict, 'BLACK');
    assert.deepEqual([state.queue, state.writes], [[], []]);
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
    state.chat = async (req) => {
      assert.equal(req.model, 'new');
      assert.deepEqual(JSON.parse(req.messages[1].content).totals, { edits: 1, flagged: 0, undone: 0 });
      return chat();
    };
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

// Direct edits by one agent: every step really changes the issue and is logged with a rising changelog id
let changelog = 1000;
const FIELDS = { summary: (v) => [null, v], labels: (v) => [null, v], priority: (v) => [v, state.priorities[v]], status: (v) => [v, state.statuses[v]] };
async function chain(field, values, issueKey = 'PW-1') {
  const issue = state.issues[issueKey];
  const live = (v) => (field === 'labels' ? v.split(' ') : field === 'summary' ? v : { id: v, name: FIELDS[field](v)[1] });
  for (let i = 1; i < values.length; i += 1) {
    const [from, fromString] = FIELDS[field](values[i - 1]);
    const [to, toString] = FIELDS[field](values[i]);
    issue[field] = live(values[i]);
    changelog += 1;
    await agentEdit({ issue: { key: issueKey }, changelog: { id: String(changelog), items: [{ fieldId: field, from, to, fromString, toString }] } });
  }
}

describe('suspending', () => {
  it('by an admin undoes nothing from before, and undoes a later direct edit', async () => {
    await chain('summary', ['Old', 'Before']);
    await app.resolver('blackFlag', { agentName: 'AutoBot' }, 'boss');
    await drain();
    assert.equal(state.issues['PW-1'].summary, 'Before');
    await chain('labels', ['a', 'b']);
    await drain();
    assert.deepEqual(state.issues['PW-1'].labels, ['a']);
    const [row] = (await app.resolver('getTower')).rows;
    assert.equal(row.flag, 'BLACK');
  });

  it('a rate limit never undoes, whatever its action, and other auto-undo rules still work after it', async () => {
    await savePolicies([
      { id: 'rate', type: 'rate_limit', enabled: true, limit: 1, windowMinutes: 1, action: 'REVERT' },
      { id: 'prio', type: 'field_guard', enabled: true, fields: ['priority'], action: 'REVERT' },
    ]);
    await chain('summary', ['Old', '1', '2', '3', '4']);
    assert.equal(state.queue.length, 0);
    assert.equal((await app.resolver('getTower')).rows[0].flag, 'OVER');
    await chain('priority', ['3', '1']);
    assert.deepEqual(state.queue.map((q) => q.eventId), [rows().at(-1).id]);
    assert.equal((await update('summary', 'x')).status !== 'DENIED', true); // another agent is not affected
  });
});

describe('Rewind', () => {
  it('previews without writing, then undoes exactly that and leaves a receipt', async () => {
    for (const key of ['PW-2', 'PW-3']) state.issues[key] = structuredClone(state.issues['PW-1']);
    await chain('summary', ['Old', 'New']);
    await chain('summary', ['Old', 'New'], 'PW-2');
    state.issues['PW-2'].summary = 'By a person';
    await agentEdit({}, { fieldId: 'description' });
    const asBot = { agentName: 'AutoBot', issueKey: 'PW-3' };
    await update('summary', 'Clean', asBot);
    const held = await update('priority', 'Highest', asBot);
    await decideApproval({ approvalId: held.approvalId, decision: 'approve' }, approver);
    state.users.boss = { displayName: 'Boss' };
    const before = structuredClone([rows(), state.issues, state.writes, state.queue]);

    const seen = await preview('AutoBot');
    assert.deepEqual(structuredClone([rows(), state.issues, state.writes, state.queue]), before);
    assert.deepEqual(seen.counts, { undo: 1, changed: 1, cannot: 0, pitlane: 2, hidden: 0 });
    assert.deepEqual(seen.fields, [{ issueKey: 'PW-1', field: 'summary', edits: 1, now: 'New', after: 'Old' }]);
    assert.deepEqual(seen.never, [{ field: 'description', count: 1 }]);

    await confirm(seen.previewId);
    await assert.rejects(confirm(seen.previewId), /already/);
    await drain();
    const { receipt } = await app.resolver('getAgent', { agentKey: 'AutoBot' });
    assert.deepEqual([receipt.reverted, receipt.by], [1, 'Boss']);
    assert.match(receipt.summary, /^1 undone, 4 kept: /);
    assert.deepEqual(receipt.kept.map((k) => `${k.issueKey} ${k.reason}`).sort(), [
      'PW-2 changed since', 'PW-3 approved by a person', 'PW-3 passed policy in Pit Lane',
    ]);
    assert.match(receipt.summary, /1 cannot be undone/);
    assert.deepEqual([receipt.workItems, receipt.leftOut], [3, 0]);
    assert.ok(receipt.firstEdit <= receipt.lastEdit && receipt.durationMs >= 0);
    assert.equal(state.issues['PW-1'].summary, 'Old');
    assert.equal(state.issues['PW-2'].summary, 'By a person');
    assert.equal(state.issues['PW-3'].priority.name, 'Highest');

    state.visible = ['PW-2'];
    const banner = (await app.resolver('getTower')).receipt;
    assert.deepEqual(banner.kept.map((k) => k.issueKey), ['PW-2']);
    assert.match(banner.summary, /4 kept/);
  });

  it('takes a field edited several times back to the value before the first edit', async () => {
    await noGuards();
    await chain('summary', ['Old', 'A', 'B', 'A', 'C']);
    await chain('priority', ['3', '1', '2']);
    await chain('status', ['1', '3', '9']);
    state.db.exec('UPDATE agent_events SET ts = 1 + (SELECT MAX(ts) FROM agent_events)'); // same instant: the changelog ids decide
    const seen = await preview('AutoBot');
    assert.deepEqual(seen.counts, { ...NOTHING, undo: 8 });
    assert.deepEqual(seen.fields.find((f) => f.field === 'summary'), { issueKey: 'PW-1', field: 'summary', edits: 4, now: 'C', after: 'Old' });
    await confirm(seen.previewId);
    await drain();
    const { summary, priority, status } = state.issues['PW-1'];
    assert.deepEqual([summary, priority.name, status.name], ['Old', 'Medium', 'To Do']);
    assert.equal((await app.resolver('getTower')).receipt.summary, '8 undone');
  });

  it('stops at a value someone else set, and never reaches past it', async () => {
    await chain('summary', ['Old', 'A']);
    state.issues['PW-1'].summary = 'Human';
    await chain('summary', ['Human', 'B']);
    const seen = await preview('AutoBot');
    assert.deepEqual(seen.counts, { ...NOTHING, undo: 1, changed: 1 });
    await confirm(seen.previewId);
    await drain();
    assert.equal(state.issues['PW-1'].summary, 'Human');
    // Set back by a person to what an older edit had written: still theirs
    await chain('labels', ['a', 'b', 'c']);
    state.issues['PW-1'].labels = ['b'];
    assert.deepEqual((await preview('AutoBot')).counts, { ...NOTHING, changed: 3 });
  });

  it('leaves alone what arrives or changes between preview and confirm', async () => {
    state.issues['PW-2'] = structuredClone(state.issues['PW-1']);
    state.issues['PW-3'] = structuredClone(state.issues['PW-1']);
    for (const key of ['PW-1', 'PW-2', 'PW-3']) await chain('summary', ['Old', 'A', 'B'], key);
    const seen = await preview('AutoBot');
    assert.equal(seen.counts.undo, 6);
    await chain('labels', ['a', 'late'], 'PW-1'); // new edit, other field
    await chain('summary', ['B', 'C'], 'PW-2'); // new edit, same field
    state.issues['PW-3'].summary = 'A'; // a person went back one step
    await confirm(seen.previewId);
    await drain();
    assert.deepEqual([state.issues['PW-1'].summary, state.issues['PW-1'].labels], ['Old', ['late']]);
    assert.equal(state.issues['PW-2'].summary, 'C');
    assert.equal(state.issues['PW-3'].summary, 'A');
    assert.equal((await app.resolver('getTower')).receipt.summary, '2 undone, 4 kept: changed since');
  });

  it('is for admins, and only for the preview they made themselves', async () => {
    await chain('summary', ['Old', 'New']);
    const { previewId } = await preview('AutoBot');
    await assert.rejects(confirm(previewId, 'someone'), /expired/);
    state.isAdmin = false;
    await assert.rejects(preview('AutoBot'), /Administrator/);
    await assert.rejects(confirm(previewId), /Administrator/);
    assert.equal(state.queue.length, 0);
    state.isAdmin = true;
    await assert.rejects(preview('AutoBot', 9999), /15 minutes/);
  });

  it('counts issues the viewer cannot browse, and leaves them out', async () => {
    state.issues['SEC-1'] = structuredClone(state.issues['PW-1']);
    await chain('summary', ['Old', 'New']);
    await chain('summary', ['Old', 'New'], 'SEC-1');
    state.visible = ['PW-1'];
    const seen = await preview('AutoBot');
    assert.deepEqual(seen.counts, { ...NOTHING, undo: 1, hidden: 1 });
    assert.ok(!JSON.stringify(seen).includes('SEC-1'));
    await confirm(seen.previewId);
    await drain();
    assert.equal(state.issues['SEC-1'].summary, 'New');
  });

  it('predicts a status change with no way back', async () => {
    await noGuards();
    await chain('status', ['1', '3']);
    delete state.statuses[1];
    const seen = await preview('AutoBot');
    assert.deepEqual(seen.counts, { ...NOTHING, cannot: 1 });
    assert.equal(seen.previewId, null);
  });

  const insert = (id, ts, over = {}) => sqlStore.insertEvent({ id, ts, actor_id: 'bot', actor_kind: 'app', agent_name: 'bot', lane: 'trackwatch', issue_key: 'PW-1', project_key: 'PW', event_type: 'update', field_id: 'labels', from_str: 'a', to_str: 'z', verdict: 'GREEN', ...over });

  it('pages back past 300 edits that stay, and only counts what can never be undone', async () => {
    const now = Date.now();
    state.issues['PW-2'] = { ...structuredClone(state.issues['PW-1']), summary: 'New' };
    await insert('old', now - 5000, { issue_key: 'PW-2', field_id: 'summary', from_str: 'Old', to_str: 'New' });
    await insert('under', now - 6000, { to_str: 'a', from_str: 'before' }); // matches Jira now, but newer edits of the field stay
    for (let i = 0; i < 300; i += 1) await insert(`e${i}`, now - 1000);
    for (let i = 0; i < 310; i += 1) await insert(`c${i}`, now, { field_id: 'comment', from_str: null, to_str: null });
    const first = await preview('bot');
    assert.deepEqual([first.counts.undo, first.counts.changed, first.never], [0, 300, [{ field: 'comment', count: 310 }]]);
    const second = await app.resolver('previewRewind', { agentKey: 'bot', sinceMinutes: 60, before: first.older }, 'boss');
    assert.deepEqual([second.counts.undo, second.counts.changed, second.older, second.never], [1, 1, null, []]);
    await confirm(second.previewId);
    await drain();
    assert.equal(state.issues['PW-2'].summary, 'Old');
    assert.deepEqual(state.issues['PW-1'].labels, ['a']);
  });

  it('leaves out the work items the admin unticks, and refuses any other id', async () => {
    state.issues['PW-2'] = structuredClone(state.issues['PW-1']);
    await chain('summary', ['Old', 'A', 'B']);
    await chain('summary', ['Old', 'A'], 'PW-2');
    const { previewId } = await preview('AutoBot');
    await assert.rejects(confirm(previewId, 'boss', ['SEC-9']), /not in this preview/);
    await assert.rejects(confirm(previewId, 'boss', 'PW-1'), /not in this preview/);
    await assert.rejects(confirm(previewId, 'boss', ['PW-1', 'PW-2']), /Nothing/);
    assert.equal(state.queue.length, 0);
    await confirm(previewId, 'boss', ['PW-1']);
    await drain();
    assert.deepEqual([state.issues['PW-1'].summary, state.issues['PW-2'].summary], ['B', 'Old']);
    const { receipt } = await app.resolver('getTower');
    assert.equal(receipt.summary, '1 undone, 2 kept: left out by the admin');
    assert.deepEqual([receipt.leftOut, receipt.workItems], [2, 2]);
  });
});

describe('work item facts', () => {
  const link = (key, over = {}) => ({ type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' }, ...over, [over.side || 'outwardIssue']: { key, fields: { summary: `secret title of ${key}` } } });

  it('show release, state and links the viewer may see, items needing care first', async () => {
    state.issues['PW-2'] = {
      ...structuredClone(state.issues['PW-1']),
      status: { id: '9', name: 'Done', statusCategory: { key: 'done' } },
      assignee: { accountId: 'u', displayName: 'Priya' },
      fixVersions: [{ id: '1', name: '1.0', released: true, releaseDate: '2026-01-01' }, { id: '2', name: '1.1', released: false, releaseDate: '2020-01-01' }, { id: '3', name: 'later', released: false }],
      issuelinks: [link('PW-1'), link('SEC-1'), link('PW-1', { side: 'inwardIssue' }), { type: { inward: 'relates to', outward: 'relates to' }, outwardIssue: { key: 'PW-1' } }],
    };
    state.issues['SEC-1'] = structuredClone(state.issues['PW-1']);
    await chain('labels', ['a', 'b'], 'PW-2');
    await chain('summary', ['Old', 'New']);
    state.visible = ['PW-1', 'PW-2'];
    const seen = await preview('AutoBot');
    assert.ok(!JSON.stringify(seen).includes('SEC-1') && !JSON.stringify(seen).includes('secret'));
    assert.deepEqual(seen.items.map((i) => i.issueKey), ['PW-2', 'PW-1']);
    assert.deepEqual(seen.items[0], {
      issueKey: 'PW-2', title: 'Old', status: 'Done', assignee: 'Priya',
      releases: [{ name: '1.0', state: 'released', date: '2026-01-01' }, { name: '1.1', state: 'overdue', date: '2020-01-01' }, { name: 'later', state: null, date: null }],
      blocks: ['PW-1'], blockedBy: ['PW-1'], linksKnown: true,
      care: ['Done', 'in a released or dated release', 'blocks other work'],
    });
    assert.deepEqual(seen.items[1].care, []);

    await update('priority', 'Highest', { issueKey: 'PW-2' });
    const [held] = (await app.resolver('getQueue')).held;
    assert.deepEqual(held.facts, seen.items[0]);
  });
});

describe('two apps with one display name', () => {
  const twin = (n) => `app-twin-${n}`;
  const editBy = (n, issueKey, to = 'New') => {
    state.users[twin(n)] = { accountType: 'app', displayName: 'Sync' };
    state.issues[issueKey] ??= { ...structuredClone(state.issues['PW-1']), summary: to };
    return onIssueEvent(edit({ atlassianId: twin(n), issue: { key: issueKey } }, { fieldId: 'summary', to: null, fromString: 'Old', toString: to }));
  };
  const suspend = (agentName) => app.resolver('blackFlag', { agentName }, 'boss');

  beforeEach(async () => {
    await editBy(1, 'PW-11');
    await editBy(2, 'PW-12');
  });

  it('get a row each, and Rewind and Enforce refuse the shared name', async () => {
    const { rows: tower } = await app.resolver('getTower');
    assert.deepEqual(tower.map((r) => r.agentKey).sort(), [twin(1), twin(2)]);
    assert.ok(tower.every((r) => /^Sync \(/.test(r.displayName) && r.changes === 1));
    assert.notEqual(tower[0].displayName, tower[1].displayName);
    await assert.rejects(preview('Sync'), /2 accounts/);
    await assert.rejects(suspend('Sync'), /2 accounts/);
    await assert.rejects(app.resolver('restore', { agentName: 'Sync' }, 'boss'), /2 accounts/);
    assert.deepEqual(await getAllFlags(), {});
  });

  it('are rewound and suspended apart by account id', async () => {
    const seen = await preview(twin(2));
    assert.deepEqual(seen.fields.map((f) => f.issueKey), ['PW-12']);
    await suspend(twin(2));
    const flags = Object.fromEntries((await app.resolver('getTower')).rows.map((r) => [r.agentKey, r.flag]));
    assert.deepEqual([flags[twin(1)], flags[twin(2)]], ['GREEN', 'BLACK']);
    assert.deepEqual((await app.resolver('getAgent', { agentKey: twin(1) })).events.map((e) => e.issue_key), ['PW-11']);
    await editBy(1, 'PW-13');
    assert.equal(state.queue.length, 0);
    await editBy(2, 'PW-14');
    assert.equal(state.queue.length, 1);
  });

  it('do not use up each other\'s rate limit', async () => {
    for (let i = 0; i < 7; i += 1) {
      await editBy(1, `PW-2${i}`);
      await editBy(2, `PW-3${i}`);
    }
    assert.deepEqual(await getAllFlags(), {});
  });
});

describe('the Blocks link type', () => {
  it('is known by its name or by both descriptions', () => {
    const type = { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' };
    assert.ok(isBlocks(type) && isBlocks({ ...type, name: 'Dependency' }) && isBlocks({ ...type, outward: 'holds up' }));
    assert.ok(!isBlocks({ ...type, name: 'Dependency', outward: 'holds up' }));
    assert.ok(!isBlocks({ name: 'Relates', inward: 'relates to', outward: 'relates to' }) && !isBlocks(undefined));
  });
});

describe('a Rewind delivered again midway', () => {
  const start = async () => {
    for (const key of ['PW-2', 'PW-3']) state.issues[key] = structuredClone(state.issues['PW-1']);
    for (const key of ['PW-1', 'PW-2', 'PW-3']) await chain('summary', ['Old', 'New'], key);
    await confirm((await preview('AutoBot')).previewId);
    return state.queue.shift();
  };
  const receiptAfter = async (job) => {
    await revertConsumer({ body: job });
    return (await app.resolver('getTower')).receipt.summary;
  };

  it('counts what it already undid, but not what someone else undid', async () => {
    const job = await start();
    const byIssue = Object.fromEntries(rows().map((r) => [r.issue_key, r.id]));
    await revert(byIssue['PW-3']);
    const plan = structuredClone(state.kv.get(`rewind:${job.previewId}`));
    // The first delivery got as far as PW-1
    state.kv.set(`rewind:${job.previewId}`, { ...plan, undo: plan.undo.filter((u) => u.issueKey === 'PW-1') });
    await revertConsumer({ body: job });
    assert.equal(state.issues['PW-1'].summary, 'Old');
    for (const k of [...state.kv.keys()]) if (k.startsWith('receipt:')) state.kv.delete(k);
    state.kv.set(`rewind:${job.previewId}`, plan);
    assert.equal(await receiptAfter(job), '2 undone');
  });

  it('finishes an edit it was cut off on, whether or not Jira had taken it', async () => {
    const job = await start();
    const byIssue = Object.fromEntries(rows().map((r) => [r.issue_key, r.id]));
    for (const key of ['PW-1', 'PW-2']) state.kv.set(`revert:ev:${byIssue[key]}`, { at: Date.now(), by: 'boss', rewindId: job.previewId });
    state.issues['PW-1'].summary = 'Old'; // written, not yet logged
    assert.equal(await receiptAfter(job), '3 undone');
    assert.deepEqual(['PW-1', 'PW-2', 'PW-3'].map((k) => state.issues[k].summary), ['Old', 'Old', 'Old']);
    assert.ok(rows().every((r) => r.reverted));
  });
});

describe('an automation rule that re-applies its edit', () => {
  const reapply = async () => {
    state.issues['PW-1'].labels = ['z'];
    const [id] = await agentEdit({}, { fieldId: 'labels', to: null, fromString: 'a', toString: 'z' });
    await drain();
    return rows().find((r) => r.id === id);
  };

  it('is undone 3 times in 10 minutes, then left for review with the reason', async () => {
    await agentEdit();
    await blackFlag({ agentName: 'AutoBot' }, { accountId: 'boss' });
    for (let i = 0; i < 3; i += 1) assert.equal((await reapply()).reverted, 1);
    const fourth = await reapply();
    assert.deepEqual([fourth.reverted, fourth.outcome, fourth.to_str], [0, 'kept', 'z']);
    assert.match(fourth.reasons, /3 times in 10 minutes/);
    assert.deepEqual(state.issues['PW-1'].labels, ['z']);
    assert.ok((await app.resolver('getQueue')).violations.some((v) => v.id === fourth.id));

    // Another field is not affected, and old undos do not count
    state.issues['PW-1'].summary = 'New';
    const [other] = await agentEdit({}, { fieldId: 'summary', to: null, fromString: 'Old', toString: 'New' });
    await drain();
    assert.equal(rows().find((r) => r.id === other).reverted, 1);
    state.db.exec("UPDATE agent_events SET reverted_at = reverted_at - 660000 WHERE reverted = 1");
    assert.equal((await reapply()).reverted, 1);
    // An admin can still undo what was left
    state.issues['PW-1'].labels = ['z'];
    assert.equal((await app.resolver('revert', { eventId: fourth.id }, 'boss')).status, 'REVERTED');
  });
});

describe('undo outcome', () => {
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
  const run = (scene, projectId = '1') => app.resolver('runDemo', { scene, projectId }, 'admin');
  const demo = async () => (await app.resolver('getTower')).demo;
  const seed = async () => { await run('all'); await drain(); };

  it('offers software projects before service desks', async () => {
    const [project] = state.projects;
    state.projects = [{ ...project, id: '2', key: 'DESK', projectTypeKey: 'service_desk' }, { ...project, projectTypeKey: 'software' }];
    assert.deepEqual((await app.resolver('demoProjects')).projects.map((p) => p.key), ['DEMO', 'DESK']);
  });

  it('seeds in the queue: real writes, a suspension, nothing undone until the admin presses Rewind', async () => {
    const untouched = structuredClone(state.issues['PW-1']);
    assert.deepEqual((await app.resolver('demoProjects')).projects, [{ id: '1', key: 'DEMO', name: 'Demo project' }]);
    await run('all');
    assert.deepEqual([state.queue.map((q) => q.type), state.issues['DEMO-1'], (await demo()).state], [['demo'], undefined, 'queued']);
    await assert.rejects(run('all'), /already/);
    await drain();
    assert.equal((await demo()).state, 'done');
    assert.match((await demo()).message, /over its limit/);
    assert.equal(rows().filter((r) => r.agent_name === 'release-bot').length, 14);
    assert.ok(rows().every((r) => r.attribution_source === 'demo'));
    // Real consequences: bugs closed and lowered, some of them the admin's own or blocking other work
    const botEdits = rows().filter((r) => r.agent_name === 'release-bot');
    const count = (field) => botEdits.filter((r) => r.field_id === field).length;
    assert.deepEqual([count('status'), count('priority'), count('labels'), count('summary')], [4, 4, 5, 1]);
    assert.match((await demo()).message, /14 edits on 7 issues: 4 moved to Done, 4 priority changes, 5 label edits, 1 title edit\./);
    assert.doesNotMatch((await demo()).message, /Skipped/);
    assert.deepEqual([state.issues['DEMO-2'].status.name, state.issues['DEMO-2'].priority.name], ['Done', 'Low']);
    assert.equal(state.issues['DEMO-2'].assignee.accountId, 'admin');
    assert.equal(state.links.length, 3);
    for (const w of state.writes) {
      assert.equal((await onIssueEvent(edit({ webhookTraceValue: w.trace, issue: { key: w.key } }))).skipped, true);
    }

    const seen = await preview('release-bot');
    assert.deepEqual(seen.counts, { ...NOTHING, undo: 13, changed: 1 });
    await confirm(seen.previewId);
    await drain();
    const { receipt, rows: tower, hasDemo } = await app.resolver('getTower');
    assert.equal(receipt.summary, '13 undone, 1 kept: changed since');
    assert.ok(hasDemo && tower.every((r) => r.simulated));
    assert.deepEqual([state.issues['DEMO-2'].status.name, state.issues['DEMO-2'].priority.name], ['To Do', 'Medium']);
    assert.deepEqual(state.issues['DEMO-4'].labels, []);
    assert.deepEqual(state.issues['PW-1'], untouched);

    const { held, violations } = await app.resolver('getQueue');
    assert.equal(held.length, 1);
    await app.resolver('decide', { approvalId: held[0].id, decision: 'approve' }, 'admin');
    const manual = violations.find((v) => v.agent_name !== 'release-bot');
    assert.equal((await app.resolver('revert', { eventId: manual.id }, 'admin')).status, 'REVERTED');
    await assert.rejects(run('all'), /Reset/);
  });

  for (const [name, setup, skipped] of [
    ['no Done status', () => { delete state.statuses[9]; }, /Skipped[^.]*: moving bugs to Done \(no such status can be reached\)\./],
    ['no way back from Done', () => { state.deadEnds = ['9']; }, /moving bugs to Done \(the workflow has no way back\)\. DEMO-9 stays Done/],
    ['a priority field without a value', () => { state.noPriority = true; }, /: changing priorities\./],
    ['no priority field', () => { state.rejectFields = ['priority']; }, /: changing priorities\./],
    ['no link type', () => { state.linkTypes = []; }, /: blocking links\./],
    ['not assignable', () => { state.rejectFields = ['assignee']; }, /: assigning issues to you\./],
    ['none of these', () => {
      delete state.statuses[9];
      state.linkTypes = [];
      state.rejectFields = ['assignee', 'priority'];
    }, /assigning issues to you, blocking links, moving bugs to Done \(.*\), changing priorities\./],
  ]) {
    it(`goes on with ${name}, says so, and everything the agent did can be undone`, async () => {
      setup();
      await seed();
      const { state: end, message } = await demo();
      assert.equal(end, 'done', message);
      assert.match(message, skipped);
      assert.match(message, /14 edits.*over its limit/);
      const seen = await preview('release-bot');
      assert.deepEqual(seen.counts, { ...NOTHING, undo: 13, changed: 1 });
      await confirm(seen.previewId);
      await drain();
      assert.equal((await app.resolver('getTower')).receipt.summary, '13 undone, 1 kept: changed since');
    });
  }

  it('does not promise that nothing was undone when a rule undoes by itself', async () => {
    await savePolicies(DEFAULT_POLICIES.map((p) => (p.type === 'transition_guard' ? { ...p, action: 'REVERT' } : p)));
    await seed();
    assert.match((await demo()).message, /undone automatically/);
    assert.doesNotMatch((await demo()).message, /Nothing was undone/);
  });

  it('ignores auto-undo rules that the demo edits do not break', async () => {
    await savePolicies([...DEFAULT_POLICIES, { id: 'closed', type: 'project_scope', enabled: true, match: { projects: ['*'] }, action: 'REVERT' }]);
    await seed();
    assert.match((await demo()).message, /Nothing was undone/);
  });

  it('is for admins, in a project they can open', async () => {
    await assert.rejects(run('all', '99'), /project/i);
    state.isAdmin = false;
    await assert.rejects(run('all'), /Administrator/);
    await assert.rejects(app.resolver('demoProjects'), /Administrator/);
    assert.equal(state.queue.length, 0);
  });

  it('reset removes only demo records', async () => {
    const real = await update('priority', 'Highest');
    await savePolicies([{ id: 'custom', type: 'field_guard', enabled: true, fields: ['priority'], action: 'HOLD' }]);
    await seed();
    await run('reset');
    assert.deepEqual(Object.keys(state.issues), ['PW-1']);
    assert.deepEqual(rows().map((r) => r.id), [real.eventId]);
    assert.deepEqual((await listPendingApprovals()).map((a) => a.id), [real.approvalId]);
    assert.equal((await app.resolver('getPolicies')).policies[0].id, 'custom');
    assert.deepEqual(await getAllFlags(), {});
    const tower = await app.resolver('getTower');
    assert.deepEqual([tower.receipt, tower.hasDemo, tower.demo], [null, false, null]);
  });

  it('a failed seed says why, and a partly failed one can be reset', async () => {
    state.createError = 400;
    await seed();
    assert.deepEqual([(await demo()).state, state.queue], ['failed', []]);
    assert.match((await demo()).message, /DEMO.*400/);
    state.createError = null;
    state.readError = 500; // issues get created, then the edits fail
    await seed();
    assert.match((await demo()).message, /part way.*500/);
    assert.ok(state.issues['DEMO-1']);
    state.readError = null;
    state.deleteError = 403;
    await assert.rejects(run('reset'), /Could not delete DEMO-1/);
    assert.equal((await app.resolver('getTower')).hasDemo, true);
    state.deleteError = null;
    await run('reset');
    assert.equal(state.issues['DEMO-1'], undefined);
    await seed();
    assert.equal((await demo()).state, 'done');
  });

  it('reset is refused while a seed runs, and a seed reset after stalling never starts', async () => {
    await run('all');
    const [job] = state.queue;
    await assert.rejects(run('reset'), /still/);
    state.afterWrite = () => { state.duringSeed ??= run('reset').then(() => 'reset ran', (e) => e.message); };
    await drain();
    assert.match(await state.duringSeed, /still/);
    state.afterWrite = null;
    await revertConsumer({ body: job }); // delivered twice
    assert.equal(rows().filter((r) => r.agent_name === 'release-bot').length, 14);
    await run('reset');

    await run('all');
    const stalled = state.kv.get('demo:run');
    state.kv.set('demo:run', { ...stalled, at: Date.now() - 3600_000 });
    assert.equal((await demo()).state, 'failed');
    await run('reset');
    await drain();
    assert.deepEqual(Object.keys(state.issues), ['PW-1']);
  });

  it('refuses to run over a real agent with the same name', async () => {
    state.kv.set('registry:x', { displayName: 'release-bot' });
    await assert.rejects(run('all'), /release-bot/);
    assert.equal(state.queue.length, 0);
  });
});

describe('approving a change you asked for yourself', () => {
  const decide = (approvalId, who, decision = 'approve') => app.resolver('decide', { approvalId, decision }, who);
  const heldFor = async (who) => (await app.resolver('getQueue', {}, who)).held[0];
  const allowSelf = () => app.resolver('saveSettings', { requireSecondPerson: false }, 'requester');

  it('is blocked by default, and the queue says so to the requester only', async () => {
    const { approvalId } = await update('priority', 'Highest');
    assert.equal((await app.resolver('getSettings')).requireSecondPerson, true);
    assert.deepEqual([(await heldFor('requester')).needsOther, (await heldFor('approver')).needsOther], [true, false]);
    await assert.rejects(decide(approvalId, 'requester'), /someone else/i);
    assert.equal(state.writes.length, 0);
    assert.match((await app.aCheckApproval({ approvalId }, actionCtx)).summary, /someone else must approve/);
    assert.ok(!JSON.stringify(await app.resolver('getQueue', {}, 'approver')).includes('"requestedBy"'));
    await decide(approvalId, 'approver');
    const [done] = (await app.resolver('getQueue')).resolved;
    assert.deepEqual([done.status, done.selfApproved], ['approved', false]);
  });

  it('can always be denied by the requester', async () => {
    const { approvalId } = await update('priority', 'Highest');
    const res = await decide(approvalId, 'requester', 'deny');
    assert.deepEqual([res.status, res.requestedBy, res.decidedBy], ['denied', undefined, undefined]);
  });

  it('works for a Jira admin once the setting is off, and is recorded', async () => {
    await allowSelf();
    const { approvalId } = await update('priority', 'Highest');
    assert.equal((await heldFor('requester')).needsOther, false);
    assert.equal((await decide(approvalId, 'requester')).selfApproved, true);
    assert.equal(state.issues['PW-1'].priority.name, 'Highest');
    assert.equal((await app.resolver('getQueue')).resolved[0].selfApproved, true);
    assert.equal(state.kv.get(`approval:${approvalId}`).decidedBy, 'requester');
    assert.match(rows()[0].reasons, /Approved by the person who asked/);
  });

  it('stays blocked for others when the setting is off, and only an admin can change it', async () => {
    await allowSelf();
    const { approvalId } = await update('priority', 'Highest');
    state.isAdmin = false;
    assert.equal((await heldFor('requester')).needsOther, true);
    await assert.rejects(decide(approvalId, 'requester'), /someone else/i);
    await assert.rejects(app.resolver('saveSettings', { requireSecondPerson: true }), /Administrator/);
    assert.equal((await app.resolver('getSettings')).requireSecondPerson, false);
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
    assert.deepEqual(counts, { checked: 3, flagged: 2, undoable: 2, overLimit: 0, held: 1, denied: 0 });
    state.visible = ['PW-1'];
    const undo = await replay({ ...guard, action: 'REVERT' });
    assert.deepEqual([undo.flagged, undo.undoable], [2, 2]); // undone edits count as flagged too
    assert.ok(undo.samples.length === 2 && undo.samples.every((r) => r.issueKey === 'PW-1'));
    assert.deepEqual(rows(), before);
    assert.equal(state.queue.length, 0);
    state.isAdmin = false;
    await assert.rejects(replay(guard), /Administrator/);
  });

  it('replays a rate limit over its own window, including what follows the suspension', async () => {
    for (let i = 0; i < 4; i += 1) await agentEdit();
    const rate = { type: 'rate_limit', limit: 1, windowMinutes: 1, action: 'REVERT' };
    const res = await replay(rate);
    assert.deepEqual([res.flagged, res.overLimit, res.undoable], [3, 1, 0]);
    // One edit every ten minutes, and one more a day later: suspended agents stay suspended until an admin acts
    const ids = rows().map((r) => r.id);
    ids.forEach((id, i) => state.db.exec(`UPDATE agent_events SET ts = ts - ${(i === 3 ? 0 : 86400_000 + (3 - i) * 600_000)} WHERE id = '${id}'`));
    assert.equal((await replay(rate)).flagged, 0);
    assert.deepEqual([(await replay({ ...rate, windowMinutes: 60 })).flagged], [3]);
  });

  it('does not promise to undo what cannot be undone', async () => {
    await agentEdit({}, { fieldId: 'description' });
    const res = await replay({ type: 'field_guard', fields: ['description'], action: 'REVERT' });
    assert.deepEqual([res.flagged, res.undoable], [1, 0]);
  });
});

describe('agent deletions', () => {
  it('are flagged, not queued for an undo Jira cannot do', async () => {
    await agentEdit({ eventType: 'avi:jira:deleted:issue', issue: { key: 'GONE-1' }, changelog: undefined });
    assert.equal(rows()[0].verdict, 'RED');
    assert.equal(state.queue.length, 0);
  });
});

describe('SQL migrations', () => {
  const V1 = `CREATE TABLE agent_events (id VARCHAR(36) PRIMARY KEY, ts BIGINT NOT NULL, actor_id VARCHAR(128) NOT NULL, actor_kind VARCHAR(32) NOT NULL,
    agent_name VARCHAR(255), on_behalf_of VARCHAR(128), attribution_source VARCHAR(32), lane VARCHAR(16) NOT NULL, issue_key VARCHAR(64) NOT NULL,
    project_key VARCHAR(32) NOT NULL, event_type VARCHAR(64) NOT NULL, field_id VARCHAR(128), changelog_id VARCHAR(64), from_val TEXT, to_val TEXT,
    from_str TEXT, to_str TEXT, verdict VARCHAR(16) NOT NULL, policy_ids TEXT, reasons TEXT, reverted TINYINT DEFAULT 0, reverted_by VARCHAR(128), reverted_at BIGINT)`;
  const names = ['v001_agent_events', 'v002_outcome', 'v003_idx_changelog'];
  const indexed = () => state.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_changelog'").all().length;

  it('a fresh install runs all three once', async () => {
    assert.deepEqual(state.migrations, names);
    await sqlStore.runMigrations();
    assert.deepEqual([state.migrations, indexed()], [names, 1]);
  });

  it('an installed v001 with rows gets the column and the index, and keeps its rows', async () => {
    reset();
    state.db.exec(V1);
    state.migrations = [names[0]];
    state.db.exec(`INSERT INTO agent_events (id, ts, actor_id, actor_kind, lane, issue_key, project_key, event_type, verdict) VALUES ('old', ${Date.now()}, 'a', 'app', 'trackwatch', 'PW-1', 'PW', 'update', 'YELLOW')`);
    const upgraded = await import('../src/store/sql.js?upgraded'); // a new instance: the install event does not fire on upgrade
    const [row] = await upgraded.listEvents();
    assert.deepEqual([row.id, row.outcome, state.migrations, indexed()], ['old', 'applied', names, 1]);
  });
});

describe('one changelog with several items for one field', () => {
  const versions = (...items) => ({ changelog: { id: '77', items: items.map(([from, to]) => ({ fieldId: 'fixVersions', from, to, fromString: from && `v${from}`, toString: to && `v${to}` })) } });

  it('logs and guards every item, and undoes none of them', async () => {
    state.issues['PW-1'].fixVersions = [{ id: '2' }];
    const event = versions([null, '2'], ['1', null]); // A replaced by B, as one item per version
    const ids = await agentEdit(event);
    assert.equal(ids.length, 2);
    assert.equal((await agentEdit(event)).length, 0); // still one log entry per item when delivered twice
    for (const id of ids) assert.match((await revert(id)).message, /several parts/);
    const seen = await preview('AutoBot');
    assert.deepEqual(seen.counts, { ...NOTHING, cannot: 2 });
    assert.match(seen.kept[0].detail, /several parts/);
    assert.deepEqual([state.issues['PW-1'].fixVersions, state.writes], [[{ id: '2' }], []]);
  });

  it('a single item is undone, once', async () => {
    state.issues['PW-1'].fixVersions = [{ id: '2' }];
    const [id] = await agentEdit(versions(['1', '2']));
    assert.equal((await revert(id)).status, 'REVERTED');
    assert.deepEqual(state.issues['PW-1'].fixVersions, [{ id: '1' }]);
    state.issues['PW-1'].fixVersions = [{ id: '2' }];
    assert.equal((await revert(id)).status, 'ALREADY_REVERTED');
    state.kv.clear(); // a lost guard still leaves the log's own record
    assert.equal((await revert(id)).status, 'ALREADY_REVERTED');
    assert.equal(state.writes.length, 1);
  });
});

describe('Over limit', () => {
  const tooMany = async () => {
    await savePolicies([{ id: 'rate', type: 'rate_limit', enabled: true, limit: 1, windowMinutes: 1, action: 'HOLD' }]);
    await chain('summary', ['Old', '1', '2', '3']);
  };
  const enforce = () => app.resolver('blackFlag', { agentName: 'AutoBot' }, 'boss');

  it('becomes an admin suspension only when an admin enforces it', async () => {
    await tooMany();
    assert.equal((await app.resolver('getAgent', { agentKey: 'AutoBot' })).state, 'OVER');
    state.isAdmin = false;
    await assert.rejects(enforce(), /Administrator/);
    state.isAdmin = true;
    await chain('labels', ['a', 'b']);
    assert.equal(state.queue.length, 0);
    assert.match(rows().at(-1).policy_ids, /over-limit/);
    await enforce();
    assert.equal((await app.resolver('getAgent', { agentKey: 'AutoBot' })).state, 'BLACK');
    await chain('labels', ['b', 'c']);
    await drain();
    assert.deepEqual(state.issues['PW-1'].labels, ['b']);
    // a breach noticed late may not turn it back into Over limit
    await blackFlag({ agentName: 'AutoBot', reason: 'late' }, { accountId: 'pitwall-auto' }, { skipPermCheck: true });
    assert.equal((await app.resolver('getAgent', { agentKey: 'AutoBot' })).state, 'BLACK');
  });

  it('never reaches an exempt agent, but its name alone earns nothing in Pit Lane', async () => {
    const rate = { id: 'rate', type: 'rate_limit', enabled: true, limit: 1, windowMinutes: 1, action: 'HOLD', match: { agents: ['*'], projects: ['*'], exemptAgents: ['app-1', 'bot'] } };
    await savePolicies([rate]);
    await chain('summary', ['Old', '1', '2', '3', '4']);
    assert.ok(rows().every((r) => r.verdict === 'GREEN'));
    assert.deepEqual(await getAllFlags(), {});
    for (const v of ['a', 'b']) await update('labels', v);
    assert.equal(rows().at(-1).outcome, 'held');
    state.kv.set('registry:bot', { displayName: 'Rovo Triage Agent', allowedAccountId: 'requester' });
    assert.equal((await update('labels', 'c')).status, 'APPLIED');
  });
});

describe('answers an agent can act on', () => {
  it('name the rule, the reason and the next step', async () => {
    const held = await app.aGovernedUpdate({ agentName: 'bot', issueKey: 'PW-1', field: 'priority', newValue: 'Highest', reason: 'r' }, actionCtx);
    assert.deepEqual(held.rules, [{ id: 'no-priority-edits', reason: 'Field "priority" is guarded by no-priority-edits' }]);
    assert.equal(held.nextStep.code, 'wait_for_approval');
    const ask = (over = {}) => app.aPreflight({ agentName: 'bot', issueKey: 'PW-1', field: 'priority', newValue: 'Low', ...over }, actionCtx);
    assert.equal((await ask()).nextStep.code, 'submit_and_wait');
    assert.deepEqual([(await ask({ field: 'summary' })).nextStep.code, (await ask({ field: 'summary' })).rules], ['proceed', []]);
    await blackFlag({ agentName: 'bot' }, ctx);
    const denied = await update('summary', 'x');
    assert.deepEqual([denied.status, denied.rules[0].id, denied.nextStep.code], ['DENIED', 'black-flag', 'ask_admin']);
    state.canEdit = false;
    assert.equal((await update('labels', 'x')).nextStep.code, 'ask_admin');
  });

  it('a breach under an unproven name says to wait', async () => {
    await savePolicies([{ id: 'r', type: 'rate_limit', enabled: true, limit: 1, windowMinutes: 1, action: 'HOLD' }]);
    for (const v of ['a', 'b']) await update('summary', v);
    assert.equal((await update('summary', 'c')).nextStep.code, 'wait_and_retry');
  });
});
