import { jiraClient } from './client.js';
import { logError } from '../log.js';

export const FACT_FIELDS = ['summary', 'status', 'assignee', 'fixVersions', 'issuelinks'];
const MAX_LINKS = 500; // shortcut: 5 permission reads per call; past that links show as unknown, page them if sites need more

// shortcut: Jira gives link types no stable id, so the standard "Blocks" type is known by its name or by both
// descriptions; with the name and a description changed or translated it is not recognised
export function isBlocks(type) {
  const is = (field, text) => type?.[field]?.toLowerCase() === text;
  return is('name', 'blocks') || (is('outward', 'blocks') && is('inward', 'is blocked by'));
}

const linkedKeys = (fields, side) =>
  (fields.issuelinks || []).filter((l) => isBlocks(l.type) && l[side]).map((l) => l[side].key);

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
    blocks: linkedKeys(i.fields, 'outwardIssue'),
    blockedBy: linkedKeys(i.fields, 'inwardIssue'),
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
