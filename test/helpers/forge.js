// In-memory stand-ins for the @forge/* packages, so the real backend modules can run under node --test.
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

export const state = {};

export function reset() {
  Object.assign(state, {
    kv: new Map(),
    db: new DatabaseSync(':memory:'),
    migrationError: null,
    migrations: [], // names that ran, as Forge records them
    sqlError: null,
    issues: {},
    statuses: { 1: 'To Do', 3: 'In Progress', 9: 'Done' },
    priorities: { 1: 'Highest', 2: 'High', 3: 'Medium', 4: 'Low' },
    projects: [{ id: '1', key: 'DEMO', name: 'Demo project', issueTypes: [{ id: '7', subtask: true }, { id: '8', subtask: false, hierarchyLevel: 0 }] }],
    linkTypes: [{ id: '10', name: 'Blocks', inward: 'is blocked by', outward: 'blocks' }],
    links: [], // bodies of created issue links
    rejectFields: [], // fields a PUT refuses, as when they are not on the edit screen
    noPriority: false, // new issues have no priority
    deadEnds: [], // status ids with no transition out
    createError: null, // status returned by bulk create
    deleteError: null, // status returned by issue delete
    afterWrite: null, // (issue) => void, what Jira automation changes on top of a write
    users: {},
    readError: null,
    userError: null, // thrown by every asUser call
    appCheck: null, // issue keys the app-side permission check allows; null: no answer (403)
    canEdit: true,
    isAdmin: true,
    visible: null, // null: the viewer can browse everything
    writes: [],
    requests: [],
    queue: [],
    published: [],
    publishError: null,
    chat: async () => ({ choices: [] }),
    models: [],
    logs: [],
    reported: null, // accounts sent in the last personal data report
    accountUpdates: [], // what Atlassian answers to it
    reportError: null,
  });
}
reset();

console.error = (...args) => state.logs.push(args.map(String).join(' '));

const reply = (status, body) => ({ ok: status < 400, status, text: async () => (body === undefined ? '' : JSON.stringify(body)) });
const idOf = (key) => 10000 + Object.keys(state.issues).indexOf(key);
const byName = (map, ref) => {
  const id = ref.id ?? Object.keys(map).find((k) => map[k] === ref.name);
  return { id: String(id), name: map[id] };
};

async function requestJira(asUser, url, opts = {}) {
  if (asUser && state.userError) throw state.userError;
  const body = opts.body ? JSON.parse(opts.body) : null;
  state.requests.push({ asUser, url, body });
  const [path, query = ''] = url.replace('/rest/api/3/', '').split('?');
  const params = new URLSearchParams(query);
  if (path === 'mypermissions') {
    const name = params.get('permissions');
    return reply(200, { permissions: { [name]: { havePermission: name === 'ADMINISTER' ? state.isAdmin : state.canEdit } } });
  }
  if (path === 'permissions/check') {
    if (!state.appCheck) return reply(403);
    const [{ permissions, issues }] = body.projectPermissions;
    const allowed = state.appCheck.map(idOf);
    return reply(200, { projectPermissions: [{ permission: permissions[0], issues: issues.filter((i) => allowed.includes(i)) }] });
  }
  if (path === 'issue/bulkfetch') {
    const keys = body.issueIdsOrKeys.filter((k) => !asUser || !state.visible || state.visible.includes(k));
    return reply(200, { issues: keys.filter((key) => state.issues[key] || !body.fields.includes('status')).map((key) => ({ id: String(idOf(key)), key, fields: state.issues[key] })) });
  }
  if (path === 'project/search') return reply(200, { values: state.projects });
  if (path === 'issue/bulk') {
    if (state.createError) return reply(state.createError);
    const issues = body.issueUpdates.map(({ fields }, i) => {
      const key = `DEMO-${i + 1}`;
      state.issues[key] = { summary: fields.summary, labels: [], priority: state.noPriority ? null : { id: '3', name: 'Medium' }, status: { id: '1', name: 'To Do' } };
      return { id: String(idOf(key)), key };
    });
    return reply(201, { issues, errors: [] });
  }
  if (path === 'issueLinkType') return reply(200, { issueLinkTypes: state.linkTypes });
  if (path === 'issueLink') {
    state.links.push(body);
    return reply(201);
  }
  if (path === 'user') {
    const user = state.users[params.get('accountId')];
    return user ? reply(200, user) : reply(500);
  }
  if (path.startsWith('status/')) {
    const name = state.statuses[path.slice(7)];
    return name ? reply(200, { id: path.slice(7), name }) : reply(404);
  }
  const m = path.match(/^issue\/([^/]+)(\/transitions)?$/);
  const issue = m && state.issues[m[1]];
  if (!issue) return reply(m ? 404 : 200, m ? undefined : {});
  if (opts.method === 'DELETE') {
    if (state.deleteError) return reply(state.deleteError);
    delete state.issues[m[1]];
    return reply(204);
  }
  if (m[2] && !body && state.deadEnds.includes(issue.status.id)) return reply(200, { transitions: [] });
  if (m[2] && !body) {
    return reply(200, { transitions: Object.entries(state.statuses).map(([id, name]) => ({ id: `t${id}`, to: { id, name } })) });
  }
  if (!body) return state.readError ? reply(state.readError) : reply(200, { key: m[1], fields: issue });
  if (Object.keys(body.fields || {}).some((f) => state.rejectFields.includes(f))) return reply(400, { errors: {} });
  const trace = opts.headers['X-Atlassian-Webhook-Trace'];
  state.writes.push({ key: m[1], body, trace });
  if (m[2]) {
    const id = body.transition.id.slice(1);
    issue.status = { id, name: state.statuses[id] };
  } else {
    Object.assign(issue, body.fields);
    if (body.fields.priority) issue.priority = byName(state.priorities, body.fields.priority);
  }
  state.afterWrite?.(issue);
  return reply(204);
}

class Query {
  where(_k, cond) { this.prefix = cond.prefix; return this; }
  cursor(c) { this.start = Number(c); return this; }
  limit(n) { this.n = n; return this; }
  async getMany() {
    const all = [...state.kv].filter(([k]) => k.startsWith(this.prefix)).sort();
    const start = this.start || 0;
    const end = start + this.n;
    return {
      results: all.slice(start, end).map(([key, value]) => ({ key, value: structuredClone(value) })),
      nextCursor: end < all.length ? String(end) : undefined,
    };
  }
}

const prepare = (query) => {
  let params = [];
  return {
    bindParams(...p) { params = p; return this; },
    async execute() {
      if (state.sqlError) throw state.sqlError;
      const stmt = state.db.prepare(query);
      return { rows: /^\s*SELECT/i.test(query) ? stmt.all(...params).map((r) => ({ ...r })) : (stmt.run(...params), []) };
    },
  };
};
const migrationRunner = {
  queue: new Map(),
  enqueue(name, ddl) { if (!this.queue.has(name)) this.queue.set(name, ddl); return this; },
  async run() {
    if (state.migrationError) throw state.migrationError;
    for (const [name, ddl] of this.queue) {
      if (state.migrations.includes(name)) continue;
      // SQLite has neither inline indexes nor ADD COLUMN IF NOT EXISTS
      state.db.exec(ddl.replace(/,\s*INDEX \w+ \([^)]*\)/g, '').replace('ADD COLUMN IF NOT EXISTS', 'ADD COLUMN'));
      state.migrations.push(name);
    }
  },
};

class Resolver {
  defs = {};
  define(name, fn) { this.defs[name] = fn; return this; }
  getDefinitions() { return (name, payload = {}, accountId = 'viewer') => this.defs[name]({ payload, context: { accountId } }); }
}

globalThis.__forge = {
  '@forge/api': {
    default: {
      asApp: () => ({ requestJira: (url, o) => requestJira(false, url, o) }),
      asUser: () => ({ requestJira: (url, o) => requestJira(true, url, o) }),
    },
    privacy: { reportPersonalData: async (accounts) => { state.reported = accounts; if (state.reportError) throw state.reportError; return state.accountUpdates; } },
    route: (s, ...v) => String.raw({ raw: s }, ...v.map(encodeURIComponent)),
  },
  '@forge/kvs': {
    kvs: {
      get: async (k) => structuredClone(state.kv.get(k)),
      set: async (k, v) => { state.kv.set(k, structuredClone(v)); },
      delete: async (k) => { state.kv.delete(k); },
      query: () => new Query(),
    },
    WhereConditions: { beginsWith: (prefix) => ({ prefix }) },
  },
  '@forge/sql': { sql: { prepare }, migrationRunner },
  '@forge/events': { Queue: class { async push(x) { state.queue.push(x.body); } } },
  '@forge/realtime': {
    publishGlobal: async (_c, p) => {
      if (state.publishError) throw state.publishError;
      state.published.push(JSON.parse(p));
    },
  },
  '@forge/llm': { chat: (...a) => state.chat(...a), list: async () => ({ models: state.models }) },
  '@forge/resolver': { default: Resolver },
};

registerHooks({
  resolve: (spec, ctx, next) => (globalThis.__forge[spec] ? { url: `forge-fake:${spec}`, shortCircuit: true } : next(spec, ctx)),
  load(url, ctx, next) {
    if (!url.startsWith('forge-fake:')) return next(url, ctx);
    const spec = url.slice('forge-fake:'.length);
    const source = Object.keys(globalThis.__forge[spec])
      .map((n) => `export ${n === 'default' ? 'default' : `const ${n} =`} globalThis.__forge['${spec}'].${n};`)
      .join('\n');
    return { format: 'module', source, shortCircuit: true };
  },
});
