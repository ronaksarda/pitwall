import api, { route } from '@forge/api';

async function parseJson(res) {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

export const jiraClient = {
  async getIssue(issueKey) {
    const res = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}`);
    if (!res.ok) throw new Error(`Jira getIssue ${issueKey} failed (${res.status})`);
    return parseJson(res);
  },

  async searchIssues(jql, maxResults = 20) {
    const res = await api.asApp().requestJira(
      route`/rest/api/3/search/jql?jql=${jql}&maxResults=${maxResults}&fields=key,summary,priority,labels,status`
    );
    if (!res.ok) return [];
    const data = await parseJson(res);
    return data?.issues || [];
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
      throw new Error(`Jira putIssue ${issueKey} failed (${res.status}): ${JSON.stringify(err)}`);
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
      throw new Error(`Jira transition ${issueKey} failed (${res.status}): ${JSON.stringify(err)}`);
    }
    return true;
  },

  async fetchUser(accountId) {
    const res = await api.asApp().requestJira(route`/rest/api/3/user?accountId=${accountId}`);
    if (!res.ok) return null;
    return parseJson(res);
  },

  async searchUsers(query) {
    const res = await api.asApp().requestJira(route`/rest/api/3/user/search?query=${query}&maxResults=5`);
    if (!res.ok) return [];
    return (await parseJson(res)) || [];
  },

  async searchSessions(issueKey) {
    const res = await api.asApp().requestJira(route`/rest/api/3/agents/sessions/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ issueKey }),
    });
    if (!res.ok) return [];
    const data = await parseJson(res);
    return data?.sessions || data?.values || [];
  },

  async checkPermission(permission, issueKey = null) {
    const q = issueKey
      ? route`/rest/api/3/mypermissions?issueKey=${issueKey}&permissions=${permission}`
      : route`/rest/api/3/mypermissions?permissions=${permission}`;
    const res = await api.asUser().requestJira(q);
    if (!res.ok) return false;
    const data = await parseJson(res);
    return Boolean(data?.permissions?.[permission]?.havePermission);
  },
};
