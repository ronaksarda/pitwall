import React from 'react';
import { Text } from '@atlaskit/primitives';

const describeRelease = (r) => [r.name, [r.state, r.date].filter(Boolean).join(' ')].filter(Boolean).join(', ');

// What Jira says about a work item, read as the person looking at it
export function WorkItemFacts({ facts }) {
  if (!facts) return <Text size="small" color="color.text.subtle">Work item details could not be read.</Text>;
  const { title, status, assignee, releases, blocks, blockedBy, linksKnown } = facts;
  const parts = [
    `Status: ${status || 'unknown'}`,
    `Assignee: ${assignee || 'nobody'}`,
    releases.length > 0 && `Release: ${releases.map(describeRelease).join('; ')}`,
    blocks.length > 0 && `Blocks ${blocks.join(', ')}`,
    blockedBy.length > 0 && `Is blocked by ${blockedBy.join(', ')}`,
    !linksKnown && 'Links could not be read',
  ].filter(Boolean);
  return (
    <div>
      <div className="pw-ellipsis" title={title}>{title}</div>
      <Text size="small" color="color.text.subtle">{parts.join(' | ')}</Text>
    </div>
  );
}
