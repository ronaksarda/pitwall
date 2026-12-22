import { jiraClient } from './client.js';
import { logError } from '../log.js';

export const FACT_FIELDS = ['summary', 'status', 'assignee', 'fixVersions', 'issuelinks'];
const MAX_LINKS = 500; // shortcut: 5 permission reads per call; past that links show as unknown, page them if sites need more

// shortcut: matches Jira's standard "Blocks" link type; a renamed or translated type is not recognised
function linkedKeys(fields, label) {
  return (fields.issuelinks || [])
    .map((l) => (l.outwardIssue && l.type?.outward?.toLowerCase() === label && l.outwardIssue.key)
      || (l.inwardIssue && l.type?.inward?.toLowerCase() === label && l.inwardIssue.key))
    .filter(Boolean);
}

function release({ name, released, releaseDate }) {
  const overdue = !released && releaseDate && releaseDate < new Date().toISOString().slice(0, 10);
  return { name, state: released ? 'released' : overdue ? 'overdue' : null, date: releaseDate || null };
}

/**
 * Facts about work items read with jiraClient.readIssues (as the viewer), those needing most care first.
 * Jira does not document whether it hides links to issues the viewer cannot browse, so linked keys are checked here.
 */
export async function describeIssues(issues) {
  const found = issues.map((i) => ({
    key: i.key,
    fields: i.fields,
    blocks: linkedKeys(i.fields, 'blocks'),
    blockedBy: linkedKeys(i.fields, 'is blocked by'),
  }));
  const links = [...new Set(found.flatMap((i) => [...i.blocks, ...i.blockedBy]))];
  let visible = links.length > MAX_LINKS ? null : new Set();
  if (visible && links.length > 0) {
    visible = await jiraClient.visibleIssueKeys(links).then((keys) => new Set(keys), (err) => {
      logError('linked issues', null, err);
      return null;
    });
  }
  return found
    .map(({ key, fields, ...linked }) => {
      const releases = (fields.fixVersions || []).map(release);
      const blocks = linked.blocks.filter((k) => visible?.has(k));
      return {
        issueKey: key,
        title: fields.summary,
        status: fields.status?.name ?? null,
        assignee: fields.assignee?.displayName ?? null,
        releases,
        blocks,
        blockedBy: linked.blockedBy.filter((k) => visible?.has(k)),
        linksKnown: Boolean(visible),
        // The preview states this rule on screen
        care: [
          fields.status?.statusCategory?.key === 'done' && 'Done',
          releases.some((r) => r.state || r.date) && 'in a released or dated release',
          blocks.length > 0 && 'blocks other work',
        ].filter(Boolean),
      };
    })
    .sort((a, b) => b.care.length - a.care.length);
}
