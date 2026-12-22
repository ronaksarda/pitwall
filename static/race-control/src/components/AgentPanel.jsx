import React, { useEffect, useState } from 'react';
import { Box, Stack, Inline, Text } from '@atlaskit/primitives';
import Heading from '@atlaskit/heading';
import Button, { ButtonGroup } from '@atlaskit/button';
import Lozenge from '@atlaskit/lozenge';
import { token } from '@atlaskit/tokens';
import { FlagBadge } from './FlagBadge';

function formatClock(ts) {
  if (!ts) return '--:--:--';
  return new Date(Number(ts)).toISOString().slice(11, 19);
}

export function AgentPanel({ agentKey, data, isAdmin, onBlackFlag, onRestore, onRevert, onGenerateReport, onClose }) {
  const [report, setReport] = useState(null);
  const [loadingReport, setLoadingReport] = useState(false);

  useEffect(() => {
    setReport(null);
  }, [agentKey]);

  const handleReport = async () => {
    setLoadingReport(true);
    try {
      const res = await onGenerateReport(agentKey);
      setReport(res?.report || 'No report returned.');
    } finally {
      setLoadingReport(false);
    }
  };

  if (!agentKey) return null;
  const flagState = data?.flag?.state || 'GREEN';
  const events = data?.events || [];
  const violations = events.filter((e) => e.verdict !== 'GREEN').length;

  return (
    <Box
      padding="space.200"
      style={{
        backgroundColor: token('elevation.surface.overlay'),
        border: `1px solid ${token('color.border')}`,
        borderRadius: token('border.radius', '4px'),
      }}
    >
      <Stack space="space.150">
        <Inline spread="space-between" alignBlock="center">
          <Inline space="space.100" alignBlock="center">
            <Heading size="small">{data?.registry?.displayName || agentKey}</Heading>
            <FlagBadge flag={flagState} />
          </Inline>
          <Button appearance="subtle" onClick={onClose}>Close</Button>
        </Inline>

        <Inline space="space.200">
          <Text size="small" className="pw-tabular">Changes: <strong>{events.length}</strong></Text>
          <Text size="small" className="pw-tabular">Violations: <strong>{violations}</strong></Text>
          <Text size="small">Trust: <strong>{data?.registry?.trust || 'unregistered'}</strong></Text>
        </Inline>

        <ButtonGroup>
          {isAdmin && (
            flagState === 'BLACK' ? (
              <Button appearance="primary" onClick={() => onRestore(agentKey)}>Restore agent</Button>
            ) : (
              <Button appearance="danger" onClick={() => onBlackFlag(agentKey)}>Black flag</Button>
            )
          )}
          <Button isDisabled={loadingReport} onClick={handleReport}>
            {loadingReport ? 'Generating...' : "Steward's report"}
          </Button>
        </ButtonGroup>

        {report && (
          <Box
            padding="space.100"
            style={{
              backgroundColor: token('color.background.neutral'),
              whiteSpace: 'pre-wrap',
              fontSize: '12px',
              borderRadius: '3px',
            }}
          >
            <Text>{report}</Text>
          </Box>
        )}

        <Heading size="xsmall">Last 20 changes</Heading>
        <Stack space="space.050">
          {events.map((ev) => (
            <Inline key={ev.id} spread="space-between" alignBlock="center">
              <Inline space="space.075" alignBlock="center">
                <Text size="small" className="pw-tabular" color="color.text.subtle">{formatClock(ev.ts)}</Text>
                <Text size="small" className="pw-tabular" weight="semibold">{ev.issue_key}</Text>
                <Text size="small">{ev.field_id}</Text>
                {Boolean(ev.reverted) && <Lozenge appearance="success">Reverted</Lozenge>}
              </Inline>
              <Inline space="space.050" alignBlock="center">
                {!ev.reverted && ev.verdict !== 'GREEN' && ev.lane === 'trackwatch' && onRevert && (
                  <Button appearance="subtle" spacing="compact" onClick={() => onRevert(ev)}>Revert</Button>
                )}
                <FlagBadge flag={ev.verdict} />
              </Inline>
            </Inline>
          ))}
        </Stack>
      </Stack>
    </Box>
  );
}
