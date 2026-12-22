import { agentNames } from './kv.js';
import { directActors } from './sql.js';

// Display names that more than one app account edits Jira under: Map of name to a Set of account ids
export async function sharedNames(registry) {
  const byName = new Map();
  const add = (name, id) => byName.set(name, (byName.get(name) || new Set()).add(id));
  for (const { agent_name: name, actor_id: id } of await directActors()) if (name) add(name, id);
  // Auto-registered agents are keyed by account id, and may not have edited lately
  for (const [id, entry] of Object.entries(registry)) if (entry?.autoRegistered) add(entry.displayName, id);
  return new Map([...byName].filter(([, ids]) => ids.size > 1));
}

// What to match one agent's rows by. A shared name says nothing about which account is meant, so only an account id will do.
export async function agentScope(registry, agent) {
  const names = agentNames(registry, agent);
  const shared = await sharedNames(registry);
  const name = names.find((n) => shared.has(n));
  if (!name) return names;
  if (shared.get(name).has(agent)) return [agent];
  throw new Error(`"${name}" is the name of ${shared.get(name).size} accounts, so this could hit the wrong one. Pick the agent in the list of agents, where each account has its own row.`);
}
