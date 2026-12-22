import crypto from 'node:crypto';
import { Queue } from '@forge/events';
import { kv, getRegistryMap, resolveAgentKey, getFlag } from '../store/kv.js';
import { deleteDemoEvents, getEventById } from '../store/sql.js';
import { jiraClient } from '../jira/client.js';
import { governedUpdate } from '../pitlane/governedUpdate.js';
import { publishFeedEvent } from '../realtime/publish.js';
import { processIssueEvent } from '../events/onIssueEvent.js';
import { listReceipts } from '../revert/receipts.js';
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
const TITLES = [...BULK_TITLES, HOLD_TITLE, VIOLATION_TITLE].map((t) => `[Pit Wall demo] ${t}`);

// Track Watch skips our own traces, so each demo edit is logged once, by logEdit
const demoTrace = () => `pitwall-demo-${crypto.randomUUID()}`;

const standardType = (project) => (project.issueTypes || []).find((t) => !t.subtask && !t.hierarchyLevel);

async function usableProjects() {
  return (await jiraClient.searchProjects()).filter(standardType);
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

async function runBulkEdits(keys) {
  const edits = await Promise.all(
    keys.map(async (key) => {
      const { fields } = await jiraClient.getIssue(key);
      const summary = `${fields.summary} (auto-triaged)`;
      await jiraClient.putIssue(key, { fields: { summary, labels: ['auto-triaged'] } }, demoTrace());
      return {
        key,
        items: [
          { fieldId: 'summary', from: null, fromString: fields.summary, to: null, toString: summary },
          { fieldId: 'labels', from: null, fromString: (fields.labels || []).join(' '), to: null, toString: 'auto-triaged' },
        ],
      };
    })
  );
  // Changed again afterwards, so Rewind has something to keep
  await jiraClient.putIssue(keys[0], { fields: { summary: `${TITLES[0]} (reworded)` } }, demoTrace());
  for (const { key, items } of edits) await logEdit(BULK_EDITOR, key, items);
}

async function leaveViolation(key) {
  const { fields: before } = await jiraClient.getIssue(key);
  let field = 'priority';
  try {
    if (!before.priority) throw new Error('no priority on this issue');
    await jiraClient.putIssue(key, { fields: { priority: { name: before.priority.name === 'High' ? 'Low' : 'High' } } }, demoTrace());
  } catch (err) {
    // Some projects have no priority field: break the Done rule instead
    logError('demo priority edit', key, err);
    field = 'status';
    const done = (await jiraClient.getTransitions(key)).find((t) => t.to?.name === 'Done');
    if (!done) throw new Error(`${key} has neither an editable priority nor a Done status`);
    await jiraClient.postTransition(key, done.id, demoTrace());
  }
  const { fields: after } = await jiraClient.getIssue(key);
  const [id] = await logEdit(RULE_BREAKER, key, [
    { fieldId: field, from: before[field].id, fromString: before[field].name, to: after[field].id, toString: after[field].name },
  ]);
  return (await getEventById(id)).verdict !== 'GREEN';
}

function isRunning(run) {
  return ['queued', 'running'].includes(run?.state) && Date.now() - run.at < RUN_LIMIT_MS;
}

// Seeding takes many Jira calls, so it runs in the queue consumer. This only checks and starts it.
async function startDemo(projectId) {
  if (isRunning(await kv.get(RUN_KEY))) throw new Error('The demo is already being created.');
  if (await kv.get(ISSUES_KEY)) throw new Error('A demo is already on the board. Use Reset first.');
  const registry = await getRegistryMap();
  const taken = DEMO_AGENTS.find((name) => registry[resolveAgentKey(registry, name)]);
  if (taken) throw new Error(`The demo needs the agent name "${taken}", but a real agent is registered under it.`);
  const project = (await usableProjects()).find((p) => p.id === String(projectId));
  if (!project) throw new Error('Choose a project you can browse that has a standard issue type.');

  const run = { id: crypto.randomUUID(), state: 'queued', at: Date.now(), project: { id: project.id, key: project.key }, typeId: standardType(project).id };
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
    await runBulkEdits(keys.slice(0, BULK_TITLES.length));
    const [holdKey, violationKey] = keys.slice(BULK_TITLES.length);
    const violation = await leaveViolation(violationKey);
    // Unregistered, so it is held whatever the site's rules are. Requested by nobody real, so the admin can approve it
    const hold = await governedUpdate(
      { agentName: REQUESTER, issueKey: holdKey, field: 'summary', newValue: `${HOLD_TITLE} (EU accounts)`, reason: 'Narrow down the affected customers' },
      { accountId: 'pitwall-demo' },
      { attributionSource: 'demo', skipPermCheck: true }
    );
    const flagged = (await getFlag([BULK_EDITOR]))?.state === 'BLACK';
    return [
      `${keys.length} demo issues created.`,
      flagged
        ? `${BULK_EDITOR} went over the rate limit and is marked over its limit. Nothing was undone yet: press Rewind to preview that.`
        : `${BULK_EDITOR} was not marked over its limit: your rate limit rule is off or changed.`,
      hold.approvalId ? 'One hold is ready to approve.' : `No hold was created: ${hold.message}.`,
      violation ? `One change by ${RULE_BREAKER} is ready to revert.` : `The ${RULE_BREAKER} change breaks none of your rules.`,
    ].join(' ');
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

export async function runDemoScene(scene, projectId) {
  return { message: scene === 'reset' ? await resetDemo() : await startDemo(projectId) };
}
