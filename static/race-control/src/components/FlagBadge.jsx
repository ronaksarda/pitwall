import React from 'react';
import Lozenge from '@atlaskit/lozenge';
import { Inline } from '@atlaskit/primitives';
import CheckCircleIcon from '@atlaskit/icon/glyph/check-circle';
import WarningIcon from '@atlaskit/icon/glyph/warning';
import ErrorIcon from '@atlaskit/icon/glyph/error';

const FLAG_MAP = {
  GREEN: { appearance: 'success', label: 'OK', Icon: CheckCircleIcon },
  YELLOW: { appearance: 'moved', label: 'Needs review', Icon: WarningIcon },
  RED: { appearance: 'removed', label: 'Needs review', Icon: ErrorIcon },
  OVER: { appearance: 'moved', label: 'Over limit', Icon: WarningIcon, isBold: true },
  BLACK: { appearance: 'default', label: 'Suspended', Icon: ErrorIcon, isBold: true },
};

export function FlagBadge({ flag = 'GREEN', pulse = false }) {
  const cfg = FLAG_MAP[flag] || FLAG_MAP.GREEN;
  const Icon = cfg.Icon;
  return (
    <span className={pulse ? 'pw-flag-pulse' : undefined}>
      <Lozenge appearance={cfg.appearance} isBold={Boolean(cfg.isBold)}>
        <Inline space="space.050" alignBlock="center">
          <Icon label="" size="small" />
          <span>{cfg.label}</span>
        </Inline>
      </Lozenge>
    </span>
  );
}

const OUTCOME_LABEL = { held: 'Held', denied: 'Denied', blocked: 'Blocked', kept: 'Not undone', revert_failed: 'Auto-revert failed' };

export function OutcomeLozenge({ ev }) {
  if (ev.reverted) return <Lozenge appearance="success">Reverted</Lozenge>;
  const label = OUTCOME_LABEL[ev.outcome];
  return label ? <Lozenge appearance={ev.outcome === 'revert_failed' ? 'removed' : 'default'}>{label}</Lozenge> : null;
}

// A BLACK verdict comes from an admin's black flag or from the rate limit; the rule ids say which
export function flagOf(ev) {
  return ev.verdict === 'BLACK' && !String(ev.policy_ids).includes('black-flag') ? 'OVER' : ev.verdict;
}

// Where one logged change stands now. A flag that a person has dealt with no longer needs review.
export function ChangeStatus({ ev }) {
  if (ev.reverted || ['held', 'denied', 'blocked'].includes(ev.outcome)) return <OutcomeLozenge ev={ev} />;
  if (ev.lane === 'pitlane' && ev.verdict !== 'GREEN') return <Lozenge appearance="success">Approved</Lozenge>;
  return (
    <>
      <OutcomeLozenge ev={ev} />
      <FlagBadge flag={flagOf(ev)} />
    </>
  );
}

export function LaneLozenge({ lane }) {
  return <Lozenge appearance={lane === 'pitlane' ? 'inprogress' : 'default'}>{lane === 'pitlane' ? 'Pit Lane' : 'Direct'}</Lozenge>;
}

// Demo agents: their edits are real Jira writes, the agents are not
export function SimulatedLozenge({ show }) {
  return show ? <Lozenge appearance="new">Simulated</Lozenge> : null;
}
