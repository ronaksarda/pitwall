import crypto from 'node:crypto';
import { Queue } from '@forge/events';
import { resolveActor } from '../attribution/resolve.js';
import { evaluate, AUTO } from '../policy/evaluate.js';
import { kv, getPolicies, getRegistryMap, getSettings, agentNames, getFlag } from '../store/kv.js';
import { insertEvent, countByWindow, loggedChangelogIds, runMigrations } from '../store/sql.js';
import { blackFlag, isRateLimitBlack } from '../pitlane/governedUpdate.js';
import { jiraClient } from '../jira/client.js';
import { publishFeedEvent } from '../realtime/publish.js';

const revertQueue = new Queue({ key: 'pitwall-revert' });

export async function onInstalled() {
  await runMigrations();
}

export async function processIssueEvent(event, { lane = 'trackwatch', bypassTraceSkip = false } = {}) {
  const settings = await getSettings();
  const actor = bypassTraceSkip
    ? {
        skip: false,
        actor_id: event.atlassianId || 'pitwall-sim',
        actor_kind: 'app',
        agent_name: event.simAgentName || 'release-bot',
        on_behalf_of: null,
        attribution_source: 'demo',
      }
    : await resolveActor(event, {
        kv,
        fetchUser: jiraClient.fetchUser,
        settings,
      });

  if (actor.skip) return { skipped: true };

  const issueKey = event?.issue?.key;
  if (!issueKey) return { skipped: true };
  const projectKey = issueKey.split('-')[0];
  const updatedStr = event?.issue?.fields?.updated;
  const ts = updatedStr ? Date.parse(updatedStr) || Date.now() : Date.now();

  const policies = await getPolicies();
  const registry = await getRegistryMap();
  const agentKey = actor.agent_name || actor.actor_id;

  // Auto-register newly discovered app actors so admins see them in Stewards' Room
  if (actor.actor_kind === 'app' && !registry[actor.actor_id] && !registry[agentKey] && actor.attribution_source === 'accountType') {
    // Also in this copy, or its name could resolve to another app that has the same one
    registry[actor.actor_id] = {
      displayName: actor.agent_name || actor.actor_id,
      teamColor: '#0052CC',
      kind: 'app',
      autoRegistered: true,
    };
    await kv.set(`registry:${actor.actor_id}`, registry[actor.actor_id]);
  }

  const registered = Boolean(registry[agentKey] || registry[actor.actor_id]);

  const items = Array.isArray(event?.changelog?.items) && event.changelog.items.length > 0
    ? event.changelog.items
    : [{ fieldId: event?.comment ? 'comment' : 'issue', from: null, to: null, fromString: null, toString: null }];

  const eventType = event?.eventType?.includes('deleted') ? 'delete' : 'update';
  const isHuman = actor.actor_kind === 'human';
  const names = agentNames(registry, registry[actor.actor_id] ? actor.actor_id : agentKey);
  if (!names.includes(actor.actor_id)) names.push(actor.actor_id);
  const flag = isHuman ? null : await getFlag(names);
  const byWindow = isHuman ? {} : await countByWindow(policies, [actor.actor_id], ts, { restoredAt: flag?.since, lane: 'trackwatch' });

  // shortcut: two copies delivered at the same instant can both pass, add a unique key if that is ever seen
  // A field with several items gets a number per item: each is logged, and planRevert knows it is only a part
  const fieldIds = items.map((it) => it.fieldId || it.field || 'issue');
  const changelogIds = fieldIds.map((f, i) => {
    if (!event?.changelog?.id) return null;
    return `${event.changelog.id}:${f}${fieldIds.filter((x) => x === f).length > 1 ? `:${i}` : ''}`;
  });
  const logged = await loggedChangelogIds(changelogIds.filter(Boolean));
  const createdIds = [];
  let rateLimitReason = null;

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const fieldId = fieldIds[i];
    if (logged.has(changelogIds[i])) continue;
    // A missing key would return the inherited Object.prototype.toString function
    const toStr = Object.hasOwn(item, 'toString') ? item.toString : null;
    const toStatus = fieldId === 'status' ? toStr : null;

    // Humans are logged, never judged: no policy, flag or revert applies to them
    const evalRes = isHuman ? { verdict: 'GREEN', action: null, policyIds: [], reasons: [] } : evaluate(
      {
        lane,
        agentKey,
        actorId: names[0],
        projectKey,
        issueKey,
        eventType,
        fieldId,
        toStatus,
        registered,
        blackFlagAll: settings.blackFlagAll,
      },
      policies,
      { byWindow, changesInWindow: i },
      { [agentKey]: flag }
    );

    const row = {
      id: crypto.randomUUID(),
      ts,
      actor_id: actor.actor_id,
      actor_kind: actor.actor_kind,
      agent_name: actor.agent_name,
      on_behalf_of: actor.on_behalf_of,
      attribution_source: actor.attribution_source,
      lane,
      issue_key: issueKey,
      project_key: projectKey,
      event_type: eventType,
      field_id: fieldId,
      changelog_id: changelogIds[i],
      from_val: item.from ?? null,
      to_val: item.to ?? null,
      from_str: item.fromString ?? null,
      to_str: toStr ?? null,
      verdict: evalRes.verdict,
      policy_ids: evalRes.policyIds,
      reasons: evalRes.reasons,
      outcome: 'applied',
      reverted: 0,
    };

    await insertEvent(row);
    createdIds.push(row.id);

    if (isRateLimitBlack(evalRes)) rateLimitReason = evalRes.reasons.join('; ');
    if (evalRes.action === 'REVERT') {
      await revertQueue.push({ body: { type: 'revert', eventId: row.id, issueKey, by: AUTO } });
    }
    await publishFeedEvent({ id: row.id, verdict: evalRes.verdict, issueKey });
  }

  // Marks the agent Over limit and alerts, undoes nothing
  if (rateLimitReason) {
    await blackFlag({ agentName: names[0], reason: rateLimitReason }, { accountId: AUTO }, { skipPermCheck: true });
  }

  return { skipped: false, createdIds };
}

export async function onIssueEvent(event) {
  return processIssueEvent(event);
}
