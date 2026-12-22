import ResolverPkg from '@forge/resolver';
import {
  kv,
  getPolicies,
  savePolicies,
  getAllFlags,
  getRegistryMap,
  getSettings,
  saveSettings,
  resolveAgentKey,
  agentNames,
  getFlag,
  pickFlag,
} from '../store/kv.js';
import { listEvents, towerStats, getEventById, markReverted, NOT_APPLIED } from '../store/sql.js';
import { sharedNames, agentScope } from '../store/agents.js';
import { jiraClient, filterVisible } from '../jira/client.js';
import { publishFeedEvent } from '../realtime/publish.js';
import { executeRevert } from '../revert/revert.js';
import {
  decideApproval,
  needsOtherApprover,
  blackFlag as doBlackFlag,
  restoreAgent,
  listAllApprovals,
} from '../pitlane/governedUpdate.js';
import { generateStewardReport } from '../llm/stewardReport.js';
import { replayRule } from '../policy/replay.js';
import { runDemoScene, demoProjects, demoStatus } from '../demo/seed.js';
import { previewRewind, confirmRewind } from '../revert/rewind.js';
import { agentState } from '../policy/evaluate.js';
import { FACT_FIELDS, describeIssues } from '../jira/facts.js';
import { logError } from '../log.js';
import { latestReceipt } from '../revert/receipts.js';

const Resolver = ResolverPkg?.default || ResolverPkg;
const resolver = new Resolver();

function buildSectors(mine, policies = []) {
  const byType = (t) => new Set(policies.filter((p) => p.type === t).map((p) => p.id));
  const scopeIds = byType('project_scope');
  const fieldIds = new Set([...byType('field_guard'), ...byType('transition_guard'), ...byType('bulk_delete_guard')]);
  const rateIds = byType('rate_limit');

  const hit = (set) =>
    mine.some((e) => {
      try {
        const ids = JSON.parse(e.policy_ids || '[]');
        return ids.some((id) => set.has(id));
      } catch {
        return false;
      }
    });

  return {
    scope: hit(scopeIds) ? 'RED' : 'GREEN',
    fields: hit(fieldIds) ? 'YELLOW' : 'GREEN',
    rate: hit(rateIds) ? 'RED' : 'GREEN',
  };
}

const eventKey = (e) => e.issue_key;

resolver.define('getTower', async ({ payload }) => {
  const sinceMinutes = Math.min(Math.max(Number(payload?.sinceMinutes) || 1440, 1), 10080);
  const registry = await getRegistryMap();
  const shared = await sharedNames(registry);
  const [stats, flags, events, settings, policies] = await Promise.all([
    towerStats(sinceMinutes, [...shared.keys()]),
    getAllFlags(),
    listEvents({ sinceMinutes, limit: 50 }),
    getSettings(),
    getPolicies(),
  ]);

  const [visible, receipt, demo] = await Promise.all([filterVisible(events, eventKey), latestReceipt(), demoStatus()]);

  const keyOf = (e) => (e.lane === 'trackwatch' && shared.has(e.agent_name) ? e.actor_id : e.agent_name || e.actor_id);
  const rows = stats.map((s) => {
    const key = s.agent_key;
    const reg = registry[resolveAgentKey(registry, key)] || registry[s.actor_id] || {};
    const flag = pickFlag(flags, [...agentNames(registry, key), s.actor_id]) || { state: 'GREEN' };
    const latest = visible.find((e) => keyOf(e) === key);
    const state = agentState(flag, settings.blackFlagAll);
    return {
      agentKey: key,
      displayName: shared.get(s.shown_name)?.has(key) ? `${s.shown_name} (account ...${key.slice(-4)})` : reg.displayName || key,
      teamColor: reg.teamColor || '#0052CC',
      simulated: Boolean(s.simulated),
      flag: state !== 'GREEN' ? state : Number(s.open_items) > 0 ? 'YELLOW' : 'GREEN',
      flagReason: flag.reason || null,
      changes: Number(s.total_changes || 0),
      violations: Number(s.violations || 0),
      lastTs: Number(s.last_ts || 0),
      lastAction: latest ? `${latest.issue_key} ${latest.field_id}` : 'No activity',
      sectors: buildSectors(events.filter((e) => keyOf(e) === key), policies),
    };
  });

  if (receipt) receipt.agentName = registry[receipt.agentKey]?.displayName || rows.find((r) => r.agentKey === receipt.agentKey)?.displayName || receipt.agentKey;
  return { rows, blackFlagAll: settings.blackFlagAll, receipt, ...demo };
});

resolver.define('getFeed', async ({ payload }) => {
  const limit = Math.min(Math.max(Number(payload?.limit) || 50, 1), 50);
  const events = await listEvents({
    sinceMinutes: payload?.sinceMinutes || 1440,
    issueKey: payload?.issueKey || null,
    projectKey: payload?.projectKey || null,
    lane: payload?.lane || null,
    verdict: payload?.verdict || null,
    agent: payload?.agent || null,
    limit,
  });
  return { events: await filterVisible(events, eventKey) };
});

resolver.define('exportAudit', async ({ payload }) => {
  const events = await listEvents({
    sinceMinutes: payload?.sinceMinutes || 10080,
    agent: payload?.agent || null,
    verdict: payload?.verdict || null,
    limit: 500,
    maxLimit: 500,
  });
  return { events: await filterVisible(events, eventKey) };
});

// The browser gets no account ids, only what they mean
const forBrowser = ({ requestedBy, decidedBy, ...approval }) => ({
  ...approval,
  selfApproved: approval.status === 'approved' && decidedBy === requestedBy,
});

resolver.define('getQueue', async ({ context }) => {
  const [approvals, events] = await Promise.all([
    listAllApprovals().then((all) => filterVisible(all, (a) => a.proposal?.issueKey)),
    listEvents({ sinceMinutes: 1440, limit: 50 }).then((all) => filterVisible(all, eventKey)),
  ]);
  const pending = approvals.filter((a) => a.status === 'pending');
  // shortcut: facts for the newest 100 held work items, page the queue if one ever gets longer
  const keys = [...new Set(pending.map((a) => a.proposal.issueKey))].slice(0, 100);
  const facts = keys.length === 0 ? [] : await jiraClient.readIssues(keys, FACT_FIELDS).then(describeIssues).catch((err) => {
    logError('queue facts', null, err);
    return [];
  });
  const held = await Promise.all(pending.map(async (a) => ({
    ...forBrowser(a),
    needsOther: await needsOtherApprover(a, context?.accountId),
    facts: facts.find((f) => f.issueKey === a.proposal.issueKey) || null,
  })));
  const violations = events.filter(
    (e) => ['YELLOW', 'RED', 'BLACK'].includes(e.verdict) && !e.reverted && !NOT_APPLIED.includes(e.outcome) && e.lane === 'trackwatch'
  );
  const resolved = [
    ...approvals.filter((a) => a.status !== 'pending').map(forBrowser),
    ...events.filter((e) => e.reverted),
  ].slice(0, 50);

  return { held, violations, resolved };
});

resolver.define('decide', async ({ payload, context }) => {
  return forBrowser(await decideApproval(
    { approvalId: payload?.approvalId, decision: payload?.decision, reason: payload?.reason },
    { accountId: context?.accountId }
  ));
});

resolver.define('revert', async ({ payload, context }) => {
  const eventId = payload?.eventId;
  const row = await getEventById(eventId);
  if (!row) throw new Error('Event not found');
  const canEdit = await jiraClient.checkPermission('EDIT_ISSUES', row.issue_key);
  if (!canEdit) {
    throw new Error(`You need Edit permission on ${row.issue_key} to revert this. Ask a project admin.`);
  }
  return executeRevert(eventId, context?.accountId || 'human', {
    kv,
    sql: { getEventById, markReverted },
    jira: jiraClient,
    publish: publishFeedEvent,
  });
});

resolver.define('blackFlag', async ({ payload, context }) => {
  return doBlackFlag({ agentName: payload?.agentName, reason: payload?.reason }, { accountId: context?.accountId });
});

resolver.define('restore', async ({ payload, context }) => {
  return restoreAgent({ agentName: payload?.agentName }, { accountId: context?.accountId });
});

resolver.define('blackFlagAll', async ({ payload }) => {
  const isAdmin = await jiraClient.checkPermission('ADMINISTER');
  if (!isAdmin) throw new Error('Jira Administrator permission required.');
  const next = await saveSettings({ blackFlagAll: Boolean(payload?.enabled) });
  await publishFeedEvent({ type: 'black_flag_all', enabled: next.blackFlagAll });
  return { blackFlagAll: next.blackFlagAll };
});

resolver.define('getSettings', async () => {
  return getSettings();
});

resolver.define('saveSettings', async ({ payload }) => {
  const isAdmin = await jiraClient.checkPermission('ADMINISTER');
  if (!isAdmin) throw new Error('Jira Administrator permission required.');
  return saveSettings({
    ...(payload?.logHumans !== undefined ? { logHumans: Boolean(payload.logHumans) } : {}),
    ...(payload?.blackFlagAll !== undefined ? { blackFlagAll: Boolean(payload.blackFlagAll) } : {}),
    ...(payload?.requireSecondPerson !== undefined ? { requireSecondPerson: Boolean(payload.requireSecondPerson) } : {}),
  });
});

resolver.define('getAgent', async ({ payload }) => {
  const agentKey = payload?.agentKey;
  const registry = await getRegistryMap();
  const names = await agentScope(registry, agentKey).catch(() => agentNames(registry, agentKey)); // only a view, so a shared name may show all
  const [events, flag, receipt] = await Promise.all([
    listEvents({ agent: names, sinceMinutes: 1440, limit: 20 }).then((all) => filterVisible(all, eventKey)),
    getFlag(agentNames(registry, agentKey)),
    latestReceipt(names[0]),
  ]);
  return { agentKey, flag: flag || { state: 'GREEN' }, state: agentState(flag), registry: registry[names[0]] || null, events, receipt };
});

resolver.define('stewardReport', async ({ payload }) => {
  const registry = await getRegistryMap();
  const key = payload?.agentKey;
  const agentName = key ? await agentScope(registry, key).catch(() => agentNames(registry, key)) : null;
  return generateStewardReport({ agentName, sinceMinutes: 1440 });
});

resolver.define('getPolicies', async () => {
  return { policies: await getPolicies() };
});

resolver.define('savePolicy', async ({ payload }) => {
  const isAdmin = await jiraClient.checkPermission('ADMINISTER');
  if (!isAdmin) throw new Error('Jira Administrator permission required.');
  if (!payload?.id) throw new Error('Policy id required');
  const policies = await getPolicies();
  const updated = policies.map((p) => (p.id === payload.id ? { ...p, ...payload } : p));
  if (!policies.some((p) => p.id === payload.id)) {
    updated.push(payload);
  }
  return { policies: await savePolicies(updated) };
});

resolver.define('deletePolicy', async ({ payload }) => {
  const isAdmin = await jiraClient.checkPermission('ADMINISTER');
  if (!isAdmin) throw new Error('Jira Administrator permission required.');
  const policies = await getPolicies();
  const filtered = policies.filter((p) => p.id !== payload?.id);
  return { policies: await savePolicies(filtered) };
});

resolver.define('replayRule', async ({ payload }) => {
  const isAdmin = await jiraClient.checkPermission('ADMINISTER');
  if (!isAdmin) throw new Error('Jira Administrator permission required.');
  if (!payload?.rule?.type) throw new Error('Rule required');
  // shortcut: latest 500 changes of the last 7 days, page through them if admins need a longer look back
  const rows = await listEvents({ sinceMinutes: 10080, limit: 500, maxLimit: 500 });
  const { hits, ...counts } = replayRule(payload.rule, rows);
  const samples = (await filterVisible(hits, (h) => h.issueKey)).slice(-5).reverse();
  return { ...counts, samples };
});

resolver.define('getRegistry', async () => {
  return { registry: await getRegistryMap() };
});

resolver.define('saveRegistry', async ({ payload }) => {
  const isAdmin = await jiraClient.checkPermission('ADMINISTER');
  if (!isAdmin) throw new Error('Jira Administrator permission required.');
  if (!payload?.agentKey) throw new Error('agentKey required');
  const allowedAccountId = String(payload.allowedAccountId || '').trim();
  const existing = await kv.get(`registry:${payload.agentKey}`);
  await kv.set(`registry:${payload.agentKey}`, {
    ...existing, // leaving the account out keeps the binding; removing the agent clears it
    displayName: payload.displayName || payload.agentKey,
    teamColor: payload.teamColor || '#0052CC',
    kind: payload.kind || 'app',
    ...(allowedAccountId ? { allowedAccountId } : {}),
  });
  return { registry: await getRegistryMap() };
});

resolver.define('deleteRegistry', async ({ payload }) => {
  const isAdmin = await jiraClient.checkPermission('ADMINISTER');
  if (!isAdmin) throw new Error('Jira Administrator permission required.');
  if (!payload?.agentKey) throw new Error('agentKey required');
  await kv.del(`registry:${payload.agentKey}`);
  return { registry: await getRegistryMap() };
});

resolver.define('runDemo', async ({ payload, context }) => {
  const isAdmin = await jiraClient.checkPermission('ADMINISTER');
  if (!isAdmin) throw new Error('Jira Administrator permission required to run the demo.');
  return runDemoScene(payload?.scene, payload?.projectId, context?.accountId);
});

resolver.define('demoProjects', async () => {
  const isAdmin = await jiraClient.checkPermission('ADMINISTER');
  if (!isAdmin) throw new Error('Jira Administrator permission required.');
  return demoProjects();
});

resolver.define('previewRewind', async ({ payload, context }) => {
  const isAdmin = await jiraClient.checkPermission('ADMINISTER');
  if (!isAdmin) throw new Error('Jira Administrator permission required.');
  return previewRewind({ agentKey: payload?.agentKey, sinceMinutes: payload?.sinceMinutes, before: payload?.before }, { accountId: context?.accountId });
});

resolver.define('confirmRewind', async ({ payload, context }) => {
  const isAdmin = await jiraClient.checkPermission('ADMINISTER');
  if (!isAdmin) throw new Error('Jira Administrator permission required.');
  return confirmRewind({ previewId: payload?.previewId, leftOut: payload?.leftOut }, { accountId: context?.accountId });
});

resolver.define('getPermissions', async () => {
  const isAdmin = await jiraClient.checkPermission('ADMINISTER');
  return { isAdmin };
});

export const resolverHandler = resolver.getDefinitions();
