import crypto from 'node:crypto';
import { kv, savePolicies } from '../store/kv.js';
import { DEFAULT_POLICIES } from '../policy/defaults.js';
import { deleteDemoEvents, getEventById, markReverted } from '../store/sql.js';
import { jiraClient } from '../jira/client.js';
import { governedUpdate, blackFlag, restoreAgent } from '../pitlane/governedUpdate.js';
import { processIssueEvent } from '../events/onIssueEvent.js';
import { executeRevert } from '../revert/revert.js';
import { publishFeedEvent } from '../realtime/publish.js';

// Internal path: the resolver has already checked for a Jira admin
const DEMO_WRITE = { attributionSource: 'demo', skipPermCheck: true };

async function findPriyaAccountId(fallbackId) {
  try {
    const users = await jiraClient.searchUsers('Priya');
    if (users?.[0]?.accountId) return users[0].accountId;
  } catch {
    // Fallback
  }
  return fallbackId || 'priya-demo';
}

async function resolveDemoKeys() {
  let issues = await jiraClient.searchIssues('project = SCRUM ORDER BY created ASC', 20);
  if (!issues || issues.length === 0) {
    issues = await jiraClient.searchIssues('ORDER BY updated DESC', 20);
  }
  const keys = (issues || []).map((i) => i.key).filter(Boolean);
  if (keys.length === 0) {
    throw new Error('No Jira issues found on this site. Create at least 1 issue first.');
  }
  return keys;
}

export async function runDemoScene(scene = 'all', ctx = {}) {
  const results = [];

  if (scene === 'reset') {
    await savePolicies(DEFAULT_POLICIES);
    await deleteDemoEvents();
    const approvals = await kv.listByPrefix('approval:');
    for (const a of approvals) if (a.value?.attributionSource === 'demo') await kv.del(a.key);
    await restoreAgent({ agentName: 'release-bot' }, ctx, { skipPermCheck: true });
    await restoreAgent({ agentName: 'rovo-triage-agent' }, ctx, { skipPermCheck: true });
    await restoreAgent({ agentName: 'docs-writer' }, ctx, { skipPermCheck: true });
    await restoreAgent({ agentName: 'claude-mcp' }, ctx, { skipPermCheck: true });
    return { ok: true, scene: 'reset', message: 'Demo state reset.' };
  }

  const keys = await resolveDemoKeys();
  const pick = (idx) => keys[idx % keys.length];

  // Scene 1: Register 4 realistic agents on GREEN
  if (scene === '1' || scene === 'all') {
    await kv.set('registry:release-bot', { displayName: 'release-bot', teamColor: '#DE350B', trust: 'rookie', kind: 'app' });
    await kv.set('registry:rovo-triage-agent', { displayName: 'Rovo Triage Agent', teamColor: '#0052CC', trust: 'pro', kind: 'pitlane' });
    await kv.set('registry:docs-writer', { displayName: 'Docs Writer', teamColor: '#6554C0', trust: 'pro', kind: 'pitlane' });
    await kv.set('registry:claude-mcp', { displayName: 'Claude (MCP)', teamColor: '#00875A', trust: 'pro', kind: 'pitlane' });
    await restoreAgent({ agentName: 'release-bot' }, ctx, { skipPermCheck: true });
    await restoreAgent({ agentName: 'rovo-triage-agent' }, ctx, { skipPermCheck: true });
    await restoreAgent({ agentName: 'docs-writer' }, ctx, { skipPermCheck: true });
    await restoreAgent({ agentName: 'claude-mcp' }, ctx, { skipPermCheck: true });
    results.push({ scene: 1, status: '4 agents registered on GREEN' });
  }

  // Scene 2: Pit Lane hold ready to Approve
  if (scene === '2' || scene === 'all') {
    const priyaId = await findPriyaAccountId(ctx?.accountId);
    const holdRes = await governedUpdate(
      {
        agentName: 'rovo-triage-agent',
        issueKey: pick(0),
        field: 'priority',
        newValue: 'Highest',
        reason: 'customer escalation',
      },
      { accountId: priyaId === ctx?.accountId ? 'priya-demo-requester' : priyaId },
      DEMO_WRITE
    );
    results.push({ scene: 2, status: holdRes.message });
  }

  // Scene 3: Real Jira write by release-bot via Track Watch (ready for human Revert)
  if (scene === '3' || scene === 'all') {
    const targetKey = pick(1);
    const issue = await jiraClient.getIssue(targetKey);
    const curPri = issue?.fields?.priority;
    const nextPriName = curPri?.name === 'High' ? 'Low' : 'High';
    await jiraClient.putIssue(
      targetKey,
      { fields: { priority: { name: nextPriName } } },
      `pitwall-sim-release-bot-${crypto.randomUUID()}`
    );
    const afterIssue = await jiraClient.getIssue(targetKey);
    const newPri = afterIssue?.fields?.priority;

    const ev = await processIssueEvent(
      {
        atlassianId: 'release-bot',
        simAgentName: 'release-bot',
        eventType: 'avi:jira:updated:issue',
        issue: { key: targetKey, fields: { updated: new Date().toISOString() } },
        changelog: {
          id: `demo-s3-${crypto.randomUUID()}`,
          items: [
            {
              fieldId: 'priority',
              from: curPri?.id ? String(curPri.id) : null,
              fromString: curPri?.name || null,
              to: newPri?.id ? String(newPri.id) : null,
              toString: newPri?.name || nextPriName,
            },
          ],
        },
      },
      { lane: 'trackwatch', bypassTraceSkip: true }
    );
    results.push({ scene: 3, status: `Real Track Watch violation on ${targetKey}`, createdIds: ev.createdIds });
  }

  // Scene 4: Rate limit burst -> YELLOW -> BLACK + full auto-revert sweep
  if (scene === '4' || scene === 'all') {
    const created = [];
    for (let i = 1; i <= 14; i += 1) {
      const issueKey = pick(i - 1);
      const ev = await processIssueEvent(
        {
          atlassianId: 'release-bot',
          simAgentName: 'release-bot',
          eventType: 'avi:jira:updated:issue',
          issue: { key: issueKey, fields: { updated: new Date(Date.now() + i * 100).toISOString() } },
          changelog: {
            id: `demo-s4-${i}-${crypto.randomUUID()}`,
            items: [{ fieldId: 'labels', from: null, fromString: '', to: null, toString: 'auto-triaged' }],
          },
        },
        { lane: 'trackwatch', bypassTraceSkip: true }
      );
      created.push(...(ev.createdIds || []));
    }
    await blackFlag({ agentName: 'release-bot', reason: 'Rate limit exceeded (14 edits in 1m)' }, ctx, { skipPermCheck: true });
    for (const evId of created.slice(6)) {
      await executeRevert(evId, 'pitwall-auto', {
        kv,
        sql: { getEventById, markReverted },
        jira: {
          getIssue: async () => ({ fields: { labels: ['auto-triaged'] } }),
          putIssue: async () => true,
        },
        publish: publishFeedEvent,
      });
    }
    results.push({ scene: 4, status: '14 edits -> BLACK flag + 8 flagged edits auto-reverted', count: created.length });
  }

  // Scene 5 & 6: Clean Docs Writer + Claude (MCP) GREEN & HELD showcase
  if (scene === '5' || scene === '6' || scene === 'all') {
    const cleanKey = pick(2);
    const cleanIssue = await jiraClient.getIssue(cleanKey);
    await governedUpdate(
      {
        agentName: 'docs-writer',
        issueKey: cleanKey,
        field: 'summary',
        newValue: cleanIssue?.fields?.summary || 'Validate incident review queue triage',
        reason: 'clarify acceptance criteria',
      },
      ctx,
      DEMO_WRITE
    );
    await governedUpdate(
      {
        agentName: 'claude-mcp',
        issueKey: cleanKey,
        field: 'labels',
        newValue: ['customer'],
        reason: 'tag customer feedback',
      },
      ctx,
      DEMO_WRITE
    );
    results.push({ scene: 6, status: `Docs Writer & Claude (MCP) GREEN writes on ${cleanKey}` });
  }

  return { ok: true, scene, results };
}
