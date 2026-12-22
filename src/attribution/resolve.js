import { logError } from '../log.js';

const SIM_TRACE_RE = /^pitwall-sim-([a-zA-Z0-9_-]+)-[a-f0-9-]+$/i;

/**
 * Resolve who caused a Jira event using 3 ordered signals.
 */
export async function resolveActor(event, deps) {
  const { kv, fetchUser, settings = {} } = deps;
  const trace = event?.webhookTraceValue || '';
  const actorId = event?.atlassianId || 'unknown';

  // Signal 1: Trace routing
  if (trace.startsWith('pitwall-revert-') || trace.startsWith('pitwall-pitlane-')) {
    return { skip: true, attribution_source: 'trace' };
  }
  if (trace.startsWith('pitwall-sim-')) {
    const match = trace.match(SIM_TRACE_RE);
    const agentName = match ? match[1] : trace.replace('pitwall-sim-', '').split('-')[0];
    return {
      skip: false,
      actor_id: actorId,
      actor_kind: 'app',
      agent_name: agentName || 'release-bot',
      on_behalf_of: null,
      attribution_source: 'demo',
    };
  }

  // Signal 2: Agent registry
  const reg = await kv.get(`registry:${actorId}`);
  if (reg) {
    return {
      skip: false,
      actor_id: actorId,
      actor_kind: reg.kind || 'app',
      agent_name: reg.displayName || actorId,
      on_behalf_of: null,
      attribution_source: 'registry',
    };
  }

  // Signal 3: Account type (24h cached with displayName)
  const cachedAcct = await kv.get(`acctType:${actorId}`);
  let acctType = typeof cachedAcct === 'string' ? cachedAcct : cachedAcct?.accountType;
  let userDisplayName = typeof cachedAcct === 'object' ? cachedAcct?.displayName : null;

  if (!acctType && actorId !== 'unknown') {
    try {
      const user = await fetchUser(actorId);
      if (!user) throw new Error('user lookup failed');
      acctType = user.accountType || 'atlassian';
      userDisplayName = user.displayName || null;
      await kv.set(`acctType:${actorId}`, { accountType: acctType, displayName: userDisplayName }, { ttl: 86400 });
    } catch (err) {
      logError('account type lookup', event?.issue?.key, err);
      acctType = 'atlassian';
    }
  }
  if (acctType === 'app') {
    return {
      skip: false,
      actor_id: actorId,
      actor_kind: 'app',
      agent_name: userDisplayName || actorId,
      on_behalf_of: null,
      attribution_source: 'accountType',
    };
  }

  // No signal: human
  if (!settings.logHumans) {
    return { skip: true, attribution_source: 'human' };
  }
  return {
    skip: false,
    actor_id: actorId,
    actor_kind: 'human',
    agent_name: userDisplayName || actorId,
    on_behalf_of: null,
    attribution_source: 'human',
  };
}
