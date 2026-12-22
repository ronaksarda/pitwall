import crypto from 'node:crypto';
import { Queue } from '@forge/events';
import { resolveActor } from '../attribution/resolve.js';
import { evaluate } from '../policy/evaluate.js';
import { kv, getPolicies, getAllFlags, getRegistryMap, getSettings } from '../store/kv.js';
import { insertEvent, countByActorSince, runMigrations } from '../store/sql.js';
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
        searchSessions: jiraClient.searchSessions,
        settings,
      });

  if (actor.skip) return { skipped: true };

  const issueKey = event?.issue?.key;
  if (!issueKey) return { skipped: true };
  const projectKey = issueKey.split('-')[0];
  const updatedStr = event?.issue?.fields?.updated;
  const ts = updatedStr ? Date.parse(updatedStr) || Date.now() : Date.now();

  // Keep baseline ADF description on created or first sighting (never overwrite post-violation)
  if (event?.issue?.fields?.description) {
    const existingAdf = await kv.get(`adf:${issueKey}`);
    if (!existingAdf || event?.eventType?.includes('created')) {
      await kv.set(`adf:${issueKey}`, event.issue.fields.description, { ttl: 86400 * 7 });
    }
  }

  const policies = await getPolicies();
  const flags = await getAllFlags();
  const registry = await getRegistryMap();
  const agentKey = actor.agent_name || actor.actor_id;

  // Auto-register newly discovered app actors so admins see them in Stewards' Room
  if (actor.actor_kind === 'app' && !registry[actor.actor_id] && !registry[agentKey] && actor.attribution_source === 'accountType') {
    await kv.set(`registry:${actor.actor_id}`, {
      displayName: actor.agent_name || actor.actor_id,
      teamColor: '#0052CC',
      trust: 'rookie',
      kind: 'app',
      autoRegistered: true,
    });
  }

  const registered = Boolean(registry[agentKey] || registry[actor.actor_id]);

  const items = Array.isArray(event?.changelog?.items) && event.changelog.items.length > 0
    ? event.changelog.items
    : [{ fieldId: event?.comment ? 'comment' : 'issue', from: null, to: null, fromString: null, toString: null }];

  const eventType = event?.eventType?.includes('deleted') ? 'delete' : 'update';
  const priorCount = await countByActorSince(agentKey, ts - 60_000);
  const createdIds = [];

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const fieldId = item.fieldId || item.field || 'issue';
    const toStatus = fieldId === 'status' ? (item.toString || null) : null;

    const evalRes = evaluate(
      {
        lane,
        agentKey,
        actorId: actor.actor_id,
        projectKey,
        issueKey,
        eventType,
        fieldId,
        toStatus,
        registered,
        blackFlagAll: settings.blackFlagAll,
      },
      policies,
      { changesInWindow: priorCount + i },
      flags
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
      changelog_id: event?.changelog?.id ? `${event.changelog.id}:${fieldId}` : null,
      from_val: item.from ?? null,
      to_val: item.to ?? null,
      from_str: item.fromString ?? null,
      to_str: item.toString ?? null,
      verdict: evalRes.verdict,
      policy_ids: evalRes.policyIds,
      reasons: evalRes.reasons,
      reverted: 0,
    };

    await insertEvent(row);
    createdIds.push(row.id);

    if (evalRes.action === 'REVERT' || evalRes.verdict === 'BLACK') {
      await revertQueue.push({ body: { type: 'revert', eventId: row.id, by: 'pitwall-auto' } });
    }
    await publishFeedEvent({ id: row.id, verdict: evalRes.verdict, issueKey });
  }

  return { skipped: false, createdIds };
}

export async function onIssueEvent(event) {
  return processIssueEvent(event);
}
