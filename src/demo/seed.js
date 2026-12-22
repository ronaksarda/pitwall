import crypto from 'node:crypto';
import { Queue } from '@forge/events';
import { kv, getPolicies, getRegistryMap, getSettings, resolveAgentKey, getFlag } from '../store/kv.js';
import { deleteDemoEvents, getEventById } from '../store/sql.js';
import { jiraClient } from '../jira/client.js';
import { isBlocks } from '../jira/facts.js';
import { governedUpdate } from '../pitlane/governedUpdate.js';
import { publishFeedEvent } from '../realtime/publish.js';
import { processIssueEvent } from '../events/onIssueEvent.js';
import { listReceipts } from '../revert/receipts.js';
import { extractLiveFieldValue, pickTransition } from '../revert/revert.js';
import { logError } from '../log.js';

const ISSUES_KEY = 'demo:issues';
const RUN_KEY = 'demo:run';
const RUN_LIMIT_MS = 16 * 60_000; // Forge stops the consumer after 15 minutes
const BULK_EDITOR = 'release-bot';
const RULE_BREAKER = 'docs-writer';
const REQUESTER = 'triage-agent';
const DEMO_AGENTS = [BULK_EDITOR, RULE_BREAKER, REQUESTER];

const BULK_TITLES = [
  'Checkout button overlaps footer on small screens',
  'Export to CSV drops the last row',
  'Password reset email arrives twice',
  'Search ignores accented characters',
  'Session expires while a form is open',
  'Invoice PDF shows the wrong time zone',
  'Notifications page loads slowly for large teams',
];
const HOLD_TITLE = 'Customers cannot update their billing address';
const VIOLATION_TITLE = 'Document the new onboarding steps';
const demoTitle = (t) => `[Pit Wall demo] ${t}`;
const TITLES = [...BULK_TITLES, HOLD_TITLE, VIOLATION_TITLE].map(demoTitle);

// Track Watch skips our own traces, so each demo edit is logged once, by logEdit
const demoTrace = () => `pitwall-demo-${crypto.randomUUID()}`;

const standardType = (project) => (project.issueTypes || []).find((t) => !t.subtask && !t.hierarchyLevel);

// Software projects first, so the default is never a service desk when there is a choice
const softwareFirst = (a, b) => (b.projectTypeKey === 'software') - (a.projectTypeKey === 'software');

async function usableProjects() {
  return (await jiraClient.searchProjects()).filter(standardType).sort(softwareFirst);
}

export async function demoProjects() {
  return { projects: (await usableProjects()).map(({ id, key, name }) => ({ id, key, name })) };
}

async function createDemoIssues({ project, typeId }) {
  let keys;
  try {
    keys = await jiraClient.createIssues(
      TITLES.map((summary) => ({ fields: { project: { id: project.id }, issuetype: { id: typeId }, summary } })),
      demoTrace()
    );
  } catch (err) {
    throw new Error(`Could not create demo issues in ${project.key}: ${err.message}. Try another project.`);
  }
  // Recorded before anything else, so Reset can always find them
  if (keys.length > 0) await kv.set(ISSUES_KEY, keys);
  if (keys.length === TITLES.length) return keys;
  throw new Error(`Jira created only ${keys.length} of ${TITLES.length} demo issues in ${project.key}. Use Reset to delete them.`);
}

// Real write first, then one log entry through the same path a Jira event takes
async function logEdit(agent, issueKey, items) {
  const { createdIds } = await processIssueEvent(
    {
      atlassianId: agent,
      simAgentName: agent,
      eventType: 'avi:jira:updated:issue',
      issue: { key: issueKey },
      changelog: { id: `demo-${crypto.randomUUID()}`, items },
    },
    { bypassTraceSkip: true }
  );
  return createdIds;
}

// What release-bot does to each bulk issue: closes bugs, lowers priorities, and some harmless edits.
// 14 edits, two more than the default rate limit allows in a minute
const BULK_PLAN = [
  ['summary', 'labels'],
  ['status', 'priority'],
  ['status', 'priority'],
  ['status', 'labels'],
  ['status', 'labels'],
  ['priority', 'labels'],
  ['priority', 'labels'],
];
const ASSIGNED = [1, 2, 3, 5];
// Both ends are closed by release-bot, or held, so whichever way Jira points the link, a changed issue blocks another
const LINKED = [[1, 2], [3, 4], [1, BULK_TITLES.length]];
const FIELD_LABEL = { summary: ['title edit', 'title edits'], labels: ['label edit', 'label edits'], status: ['moved to Done', 'moved to Done'], priority: ['priority change', 'priority changes'] };
const SKIPPED_LABEL = { summary: 'editing titles', labels: 'editing labels', priority: 'changing priorities' };

async function findDone(key) {
  const transitions = await jiraClient.getTransitions(key);
  return transitions.find((t) => t.to?.name?.toLowerCase() === 'done') || transitions.find((t) => t.to?.statusCategory?.key === 'done');
}

const WRITES = {
  summary: (key, before) => jiraClient.putIssue(key, { fields: { summary: `${before.summary} (auto-triaged)` } }, demoTrace()),
  labels: (key) => jiraClient.putIssue(key, { fields: { labels: ['auto-triaged'] } }, demoTrace()),
  priority: async (key, before) => {
    if (!before.priority) throw new Error('no priority to go back to');
    await jiraClient.putIssue(key, { fields: { priority: { name: before.priority.name === 'Low' ? 'High' : 'Low' } } }, demoTrace());
  },
  status: async (key) => {
    const done = await findDone(key);
    if (!done) throw new Error('no transition to Done');
    await jiraClient.postTransition(key, done.id, demoTrace());
  },
};

// A changelog item with what Jira really holds before and after, or null when this project does not allow the change
async function changeField(key, field) {
  const { fields: before } = await jiraClient.getIssue(key);
  try {
    await WRITES[field](key, before);
  } catch (err) {
    logError(`demo ${field} edit`, key, err);
    return null;
  }
  const { fields: after } = await jiraClient.getIssue(key);
  const [from, to] = [before, after].map((f) => extractLiveFieldValue(field, f));
  if (from === to) return null;
  if (['summary', 'labels'].includes(field)) return { fieldId: field, from: null, fromString: from, to: null, toString: to };
  return { fieldId: field, from, fromString: before[field]?.name ?? null, to, toString: after[field]?.name ?? null };
}

// Tries Done and back on an issue release-bot does not touch. Returns what is wrong, or null when Done can be undone.
async function whyNotDone(key) {
  const { fields: before } = await jiraClient.getIssue(key);
  if (!(await changeField(key, 'status'))) return { why: 'no such status can be reached' };
  try {
    const back = pickTransition({ toStatusId: before.status.id }, await jiraClient.getTransitions(key));
    if (!back) throw new Error('no transition back from Done');
    await jiraClient.postTransition(key, back.id, demoTrace());
    return null;
  } catch (err) {
    logError('demo way back from Done', key, err);
    return { why: 'the workflow has no way back', stuck: key };
  }
}

// Work the admin cares about: some of it theirs, some of it blocking other work. Returns what this project does not allow.
async function setScene(keys, accountId) {
  const skipped = [];
  const attempt = async (label, work) => {
    try {
      await work();
    } catch (err) {
      logError(`demo ${label}`, null, err);
      skipped.push(label);
    }
  };
  await attempt('assigning issues to you', () =>
    Promise.all(ASSIGNED.map((i) => jiraClient.putIssue(keys[i], { fields: { assignee: { accountId } } }, demoTrace()))));
  await attempt('blocking links', async () => {
    const type = (await jiraClient.getLinkTypes()).find(isBlocks);
    if (!type) throw new Error('no Blocks link type');
    for (const [a, b] of LINKED) await jiraClient.linkIssues(type.id, keys[a], keys[b], demoTrace());
  });
  return skipped;
}

async function runBulkEdits(keys, canClose) {
  const failed = new Set();
  const edits = await Promise.all(
    keys.map(async (key, i) => {
      const items = [];
      const change = async (field) => {
        const item = await changeField(key, field);
        if (item) items.push(item);
        else failed.add(field);
      };
      for (const field of BULK_PLAN[i]) if (field !== 'status' || canClose) await change(field);
      // Stand-ins for what this project does not allow, so the agent still goes over the default rate limit
      for (const field of ['summary', 'labels']) if (items.length < 2 && !BULK_PLAN[i].includes(field)) await change(field);
      return { key, items };
    })
  );
  // Changed again afterwards, so Rewind has something to keep
  await jiraClient.putIssue(keys[0], { fields: { summary: `${TITLES[0]} (reworded)` } }, demoTrace());
  const counts = {};
  const ids = [];
  for (const { key, items } of edits) {
    if (items.length > 0) ids.push(...(await logEdit(BULK_EDITOR, key, items)));
    for (const { fieldId } of items) counts[fieldId] = (counts[fieldId] || 0) + 1;
  }
  const brokenRules = new Set((await Promise.all(ids.map(getEventById))).flatMap((e) => JSON.parse(e.policy_ids || '[]')));
  return { counts, failed, brokenRules };
}

// Whether the change breaks a rule, or null when neither change is possible here
async function leaveViolation(key, canClose) {
  const item = (await changeField(key, 'priority')) || (canClose && (await changeField(key, 'status')));
  if (!item) return null;
  const [id] = await logEdit(RULE_BREAKER, key, [item]);
  return (await getEventById(id)).verdict !== 'GREEN';
}

function isRunning(run) {
  return ['queued', 'running'].includes(run?.state) && Date.now() - run.at < RUN_LIMIT_MS;
}

// Seeding takes many Jira calls, so it runs in the queue consumer. This only checks and starts it.
async function startDemo(projectId, accountId) {
  if (isRunning(await kv.get(RUN_KEY))) throw new Error('The demo is already being created.');
  if (await kv.get(ISSUES_KEY)) throw new Error('A demo is already on the board. Use Reset first.');
  const registry = await getRegistryMap();
  const taken = DEMO_AGENTS.find((name) => registry[resolveAgentKey(registry, name)]);
  if (taken) throw new Error(`The demo needs the agent name "${taken}", but a real agent is registered under it.`);
  const project = (await usableProjects()).find((p) => p.id === String(projectId));
  if (!project) throw new Error('Choose a project you can browse that has a standard issue type.');

  const run = { id: crypto.randomUUID(), state: 'queued', at: Date.now(), by: accountId, project: { id: project.id, key: project.key }, typeId: standardType(project).id };
  await kv.set(RUN_KEY, run);
  await new Queue({ key: 'pitwall-revert' }).push({ body: { type: 'demo', runId: run.id } });
  return `Creating the demo in ${project.key}.`;
}

export async function runDemo(runId) {
  const run = await kv.get(RUN_KEY);
  // Delivered twice, or reset before it started
  if (run?.id !== runId || run.state !== 'queued') return;
  await kv.set(RUN_KEY, { ...run, state: 'running', at: Date.now() });
  let end;
  try {
    end = { state: 'done', message: await seedDemo(run) };
  } catch (err) {
    logError('demo seed', null, err);
    end = { state: 'failed', message: err.message };
  }
  await kv.set(RUN_KEY, { ...run, ...end, at: Date.now() });
  await publishFeedEvent({ type: 'demo' });
}

async function seedDemo(run) {
  const keys = await createDemoIssues(run);
  try {
    const bulkKeys = keys.slice(0, BULK_TITLES.length);
    const [holdKey, violationKey] = keys.slice(BULK_TITLES.length);
    const skipped = await setScene(keys, run.by);
    const notDone = await whyNotDone(violationKey);
    const { counts, failed, brokenRules } = await runBulkEdits(bulkKeys, !notDone);
    const violation = await leaveViolation(violationKey, !notDone);
    if (notDone || failed.has('status')) skipped.push(`moving ${notDone ? '' : 'some '}bugs to Done${notDone ? ` (${notDone.why})` : ''}`);
    for (const [field, label] of Object.entries(SKIPPED_LABEL)) if (failed.has(field)) skipped.push(label);
    // Unregistered, so it is held whatever the site's rules are. Requested by nobody real, so the admin can approve it
    const hold = await governedUpdate(
      { agentName: REQUESTER, issueKey: holdKey, field: 'summary', newValue: demoTitle(`${HOLD_TITLE} (EU accounts)`), reason: 'Narrow down the affected customers' },
      { accountId: 'pitwall-demo' },
      { attributionSource: 'demo', skipPermCheck: true }
    );
    const [flag, policies, settings] = await Promise.all([getFlag([BULK_EDITOR]), getPolicies(), getSettings()]);
    const undoesItself = settings.blackFlagAll || policies.some((p) => p.action === 'REVERT' && p.type !== 'rate_limit' && brokenRules.has(p.id));
    const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
    const did = ['status', 'priority', 'labels', 'summary'].filter((f) => counts[f]).map((f) => `${counts[f]} ${FIELD_LABEL[f][counts[f] === 1 ? 0 : 1]}`);
    return [
      `${keys.length} demo issues created.`,
      `${BULK_EDITOR} made ${total} edits on ${bulkKeys.length} issues: ${did.join(', ')}.`,
      flag?.state === 'BLACK'
        ? 'It went over the rate limit and is marked over its limit.'
        : 'It was not marked over its limit: your rate limit rule is off or changed, or it could make too few edits here.',
      undoesItself
        ? 'Edits that your settings say to undo are being undone automatically. Press Rewind to preview undoing the rest.'
        : 'Nothing was undone yet: press Rewind to preview that.',
      hold.approvalId ? 'One hold is ready to approve.' : `No hold was created: ${hold.message}.`,
      violation === null
        ? `No change by ${RULE_BREAKER}: this project allows neither of the changes it tries.`
        : violation ? `One change by ${RULE_BREAKER} is ready to revert.` : `The ${RULE_BREAKER} change breaks none of your rules.`,
      skipped.length > 0 && `Skipped, because this project does not allow it: ${skipped.join(', ')}.`,
      notDone?.stuck && `${notDone.stuck} stays Done.`,
    ].filter(Boolean).join(' ');
  } catch (err) {
    throw new Error(`The demo stopped part way: ${err.message}. Use Reset to delete its issues.`);
  }
}

async function resetDemo() {
  if (isRunning(await kv.get(RUN_KEY))) throw new Error('The demo is still being created. Try Reset when it has finished.');
  await kv.del(RUN_KEY); // a stalled run that starts after this finds no record and stops
  const keys = (await kv.get(ISSUES_KEY)) || [];
  const left = [];
  await Promise.all(
    keys.map((key) =>
      jiraClient.deleteIssue(key, demoTrace()).catch((err) => {
        logError('demo reset', key, err);
        left.push(key);
      })
    )
  );
  await deleteDemoEvents();
  const approvals = await kv.listByPrefix('approval:');
  for (const a of approvals) if (a.value?.attributionSource === 'demo') await kv.del(a.key);
  if (keys.length > 0) {
    // Seeding refused these names if a real agent had them; one registered since then keeps its records
    const registry = await getRegistryMap();
    const names = DEMO_AGENTS.filter((name) => !registry[resolveAgentKey(registry, name)]);
    for (const name of names) await kv.del(`flag:${name}`);
    for (const r of await listReceipts()) if (names.includes(r.agentKey)) await kv.del(`receipt:${r.id}`);
  }
  if (left.length > 0) {
    await kv.set(ISSUES_KEY, left);
    throw new Error(`Could not delete ${left.sort().join(', ')}. Delete them in Jira or try Reset again.`);
  }
  await kv.del(ISSUES_KEY);
  return `${keys.length} demo issue(s) and all demo records deleted.`;
}

export async function demoStatus() {
  const [issues, run] = await Promise.all([kv.get(ISSUES_KEY), kv.get(RUN_KEY)]);
  const stalled = ['queued', 'running'].includes(run?.state) && !isRunning(run);
  return {
    hasDemo: Boolean(issues),
    demo: run
      ? {
          id: run.id,
          projectKey: run.project.key,
          state: stalled ? 'failed' : run.state,
          message: stalled ? 'It stopped without finishing. Use Reset if demo issues were created, then try again.' : run.message,
        }
      : null,
  };
}

export async function runDemoScene(scene, projectId, accountId) {
  return { message: scene === 'reset' ? await resetDemo() : await startDemo(projectId, accountId) };
}
