import api, { route } from '@forge/api';
import { logError } from '../log.js';

async function parseJson(res) {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

// The body can echo field values, so only safeMessage may be logged.
function jiraError(op, issueKey, res, body) {
  const safeMessage = `Jira ${op}${issueKey ? ` ${issueKey}` : ''} failed (${res.status})`;
  return Object.assign(new Error(`${safeMessage}: ${JSON.stringify(body)}`), { safeMessage });
}

export function isMissingConsent(err) {
  return err?.name === 'NEEDS_AUTHENTICATION_ERR';
}

// Jira leaves out issues the caller cannot browse.
async function bulkFetch(client, issueKeys, fields = ['summary']) {
  const issues = [];
  for (let i = 0; i < issueKeys.length; i += 100) {
    const res = await client.requestJira(route`/rest/api/3/issue/bulkfetch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ issueIdsOrKeys: issueKeys.slice(i, i + 100), fields }),
    });
    if (!res.ok) throw new Error(`Jira bulkfetch failed (${res.status})`);
    issues.push(...((await parseJson(res))?.issues || []));
  }
  return issues;
}

// The only place that knows the app-side permission endpoint. Unverified as app: throws when Jira gives no answer.
async function keysAllowedForAccount(accountId, permission, issueKeys) {
  const issues = await bulkFetch(api.asApp(), issueKeys);
  if (issues.length === 0) return [];
  const res = await api.asApp().requestJira(route`/rest/api/3/permissions/check`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      accountId,
      globalPermissions: [],
      projectPermissions: [{ permissions: [permission], issues: issues.map((i) => Number(i.id)) }],
    }),
  });
  if (!res.ok) throw new Error(`Jira permissions/check failed (${res.status})`);
  const data = await parseJson(res);
  const granted = (data?.projectPermissions || []).find((p) => p.permission === permission)?.issues || [];
  return issues.filter((i) => granted.map(String).includes(String(i.id))).map((i) => i.key);
}

// Ask as the user. External MCP calls may have no user consent: then ask as the app about that account.
// With no answer from either, the consent error propagates, so the caller never proceeds.
async function asUserOrApp(accountId, askAsUser, askAsApp) {
  try {
    return await askAsUser();
  } catch (err) {
    if (!isMissingConsent(err) || !accountId) throw err;
    try {
      return await askAsApp();
    } catch (appErr) {
      logError('app-side permission check', null, appErr);
      throw err;
    }
  }
}

export const jiraClient = {
  async getIssue(issueKey) {
    const res = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}`);
    if (!res.ok) throw new Error(`Jira getIssue ${issueKey} failed (${res.status})`);
    return parseJson(res);
  },

  // As the user, so the demo lands in a project the admin can open
  async searchProjects() {
    const res = await api.asUser().requestJira(route`/rest/api/3/project/search?maxResults=100&expand=issueTypes`);
    if (!res.ok) throw new Error(`Jira project search failed (${res.status})`);
    return (await parseJson(res))?.values || [];
  },

  async createIssues(issueUpdates, trace) {
    const res = await api.asApp().requestJira(route`/rest/api/3/issue/bulk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Atlassian-Webhook-Trace': trace },
      body: JSON.stringify({ issueUpdates }),
    });
    const data = await parseJson(res);
    if (!res.ok) throw jiraError('createIssues', null, res, data);
    return (data?.issues || []).map((i) => i.key);
  },

  async deleteIssue(issueKey, trace) {
    const res = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}`, {
      method: 'DELETE',
      headers: { 'X-Atlassian-Webhook-Trace': trace },
    });
    if (!res.ok && res.status !== 404) throw jiraError('deleteIssue', issueKey, res, await parseJson(res));
  },

  async putIssue(issueKey, body, trace) {
    const headers = { 'Content-Type': 'application/json' };
    if (trace) headers['X-Atlassian-Webhook-Trace'] = trace;
    const res = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const err = await parseJson(res);
      throw jiraError('putIssue', issueKey, res, err);
    }
    return true;
  },

  async getTransitions(issueKey) {
    const res = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}/transitions`);
    if (!res.ok) throw new Error(`Jira getTransitions ${issueKey} failed (${res.status})`);
    const data = await parseJson(res);
    return data?.transitions || [];
  },

  async postTransition(issueKey, transitionId, trace) {
    const headers = { 'Content-Type': 'application/json' };
    if (trace) headers['X-Atlassian-Webhook-Trace'] = trace;
    const res = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}/transitions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ transition: { id: String(transitionId) } }),
    });
    if (!res.ok) {
      const err = await parseJson(res);
      throw jiraError('transition', issueKey, res, err);
    }
    return true;
  },

  async getLinkTypes() {
    const res = await api.asApp().requestJira(route`/rest/api/3/issueLinkType`);
    if (!res.ok) throw new Error(`Jira link types failed (${res.status})`);
    return (await parseJson(res))?.issueLinkTypes || [];
  },

  async linkIssues(typeId, inwardKey, outwardKey, trace) {
    const res = await api.asApp().requestJira(route`/rest/api/3/issueLink`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Atlassian-Webhook-Trace': trace },
      body: JSON.stringify({ type: { id: typeId }, inwardIssue: { key: inwardKey }, outwardIssue: { key: outwardKey } }),
    });
    if (!res.ok) throw jiraError('linkIssues', inwardKey, res, await parseJson(res));
  },

  async getStatusName(statusId) {
    const res = await api.asApp().requestJira(route`/rest/api/3/status/${statusId}`);
    if (!res.ok) throw new Error(`Jira getStatusName ${statusId} failed (${res.status})`);
    return (await parseJson(res))?.name || '';
  },

  async fetchUser(accountId) {
    const res = await api.asApp().requestJira(route`/rest/api/3/user?accountId=${accountId}`);
    if (!res.ok) return null;
    return parseJson(res);
  },

  // Pass accountId (from the Forge principal) for action calls, which may run without user consent.
  async checkPermission(permission, issueKey = null, accountId = null) {
    const q = issueKey
      ? route`/rest/api/3/mypermissions?issueKey=${issueKey}&permissions=${permission}`
      : route`/rest/api/3/mypermissions?permissions=${permission}`;
    return asUserOrApp(
      issueKey && accountId,
      async () => {
        const res = await api.asUser().requestJira(q);
        if (!res.ok) return false;
        const data = await parseJson(res);
        return Boolean(data?.permissions?.[permission]?.havePermission);
      },
      async () => (await keysAllowedForAccount(accountId, permission, [issueKey])).includes(issueKey)
    );
  },

  // As the user: issues they cannot browse are left out
  async readIssues(issueKeys, fields) {
    return bulkFetch(api.asUser(), issueKeys, fields);
  },

  async visibleIssueKeys(issueKeys, accountId = null) {
    return asUserOrApp(
      accountId,
      async () => (await bulkFetch(api.asUser(), issueKeys)).map((i) => i.key),
      () => keysAllowedForAccount(accountId, 'BROWSE_PROJECTS', issueKeys)
    );
  },
};

// Keep only the rows whose issue the viewer can browse. Any failure hides them all.
// Nobody can browse a deleted issue, so Jira admins see its deletion row, which holds no field values.
export async function filterVisible(rows, keyOf, accountId = null) {
  const keys = [...new Set(rows.map(keyOf).filter(Boolean))];
  if (keys.length === 0) return [];
  try {
    const visible = new Set(await jiraClient.visibleIssueKeys(keys, accountId));
    const hiddenDelete = (r) => r.event_type === 'delete' && !visible.has(keyOf(r));
    const isAdmin = rows.some(hiddenDelete) && (await jiraClient.checkPermission('ADMINISTER').catch((err) => {
      logError('admin check', null, err);
      return false;
    }));
    return rows.filter((r) => visible.has(keyOf(r)) || (isAdmin && hiddenDelete(r)));
  } catch (err) {
    if (isMissingConsent(err)) throw err;
    logError('visibility check', null, err);
    return [];
  }
}
