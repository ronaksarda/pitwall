import React from 'react';
import Lozenge from '@atlaskit/lozenge';
import { Inline } from '@atlaskit/primitives';
import CheckCircleIcon from '@atlaskit/icon/glyph/check-circle';
import WarningIcon from '@atlaskit/icon/glyph/warning';
import ErrorIcon from '@atlaskit/icon/glyph/error';
import InfoIcon from '@atlaskit/icon/glyph/info';

const FLAG_MAP = {
  GREEN: { appearance: 'success', label: 'Green', Icon: CheckCircleIcon },
  YELLOW: { appearance: 'moved', label: 'Yellow', Icon: WarningIcon },
  RED: { appearance: 'removed', label: 'Red', Icon: ErrorIcon },
  BLACK: { appearance: 'default', label: 'Black', Icon: ErrorIcon, isBold: true },
  BLUE: { appearance: 'inprogress', label: 'Blue', Icon: InfoIcon },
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

// Demo agents: their edits are real Jira writes, the agents are not
export function SimulatedLozenge({ show }) {
  return show ? <Lozenge appearance="new">Simulated</Lozenge> : null;
}
