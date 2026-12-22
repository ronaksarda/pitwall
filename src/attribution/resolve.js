const SIM_TRACE_RE = /^pitwall-sim-([a-zA-Z0-9_-]+)-[a-f0-9-]+$/i;

/**
 * Resolve who caused a Jira event using 4 ordered signals.
 */
export async function resolveActor(event, deps) {
  const { kv, fetchUser, searchSessions, settings = {} } = deps;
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
      acctType = user?.accountType || 'atlassian';
      userDisplayName = user?.displayName || null;
      await kv.set(`acctType:${actorId}`, { accountType: acctType, displayName: userDisplayName }, { ttl: 86400 });
    } catch {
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

  // Signal 4: Agent sessions API (optional, fail-safe)
  const issueKey = event?.issue?.key;
  if (settings.enableSessionsSignal && issueKey && typeof searchSessions === 'function') {
    try {
      const sessions = await searchSessions(issueKey);
      const active = Array.isArray(sessions) ? sessions.find((s) => s?.state === 'ACTIVE' || s?.agentName) : null;
      if (active) {
        return {
          skip: false,
          actor_id: actorId,
          actor_kind: 'agent_on_behalf',
          agent_name: active.agentName || active.agentId || 'Rovo Agent',
          on_behalf_of: active.startedByAccountId || actorId,
          attribution_source: 'sessions',
        };
      }
    } catch {
      // Fall through cleanly
    }
  }

  // Signal 5: Human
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
