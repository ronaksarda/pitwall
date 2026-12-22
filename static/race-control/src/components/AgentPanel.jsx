import React, { useEffect, useState } from 'react';
import { Box, Stack, Inline, Text } from '@atlaskit/primitives';
import Heading from '@atlaskit/heading';
import Button, { ButtonGroup } from '@atlaskit/button';
import Modal, { ModalBody, ModalFooter, ModalHeader, ModalTitle } from '@atlaskit/modal-dialog';
import { token } from '@atlaskit/tokens';
import { FlagBadge, OutcomeLozenge, SimulatedLozenge } from './FlagBadge';

function formatClock(ts) {
  if (!ts) return '--:--:--';
  return new Date(Number(ts)).toISOString().slice(11, 19);
}

export function AgentPanel({ agentKey, totals, data, isAdmin, onBlackFlag, onRestore, onRevert, onGenerateReport, onClose }) {
  const [report, setReport] = useState(null);
  const [loadingReport, setLoadingReport] = useState(false);
  const [confirmFlag, setConfirmFlag] = useState(false);

  useEffect(() => {
    setReport(null);
    setConfirmFlag(false);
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
  const receipt = data?.receipt;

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
          <Text size="small" className="pw-tabular">Changes (24h): <strong>{totals?.changes ?? 0}</strong></Text>
          <Text size="small" className="pw-tabular">Violations (24h): <strong>{totals?.violations ?? 0}</strong></Text>
        </Inline>

        <ButtonGroup>
          {isAdmin && (
            flagState === 'BLACK' ? (
              <Button appearance="primary" onClick={() => onRestore(agentKey)}>Restore agent</Button>
            ) : (
              <Button appearance="danger" onClick={() => setConfirmFlag(true)}>Black flag</Button>
            )
          )}
          <Button isDisabled={loadingReport} onClick={handleReport}>
            {loadingReport ? 'Generating...' : "Steward's report"}
          </Button>
        </ButtonGroup>

        {receipt && (
          <Stack space="space.050">
            <Heading size="xsmall">Last undo receipt</Heading>
            <Text weight="semibold">{receipt.summary}</Text>
            <Text size="small" color="color.text.subtle">
              {new Date(receipt.at).toLocaleString()} · triggered by {receipt.by}
            </Text>
            {receipt.kept.slice(0, 20).map((k, i) => (
              <Text key={i} size="small">{k.issueKey} {k.field}: {k.reason}</Text>
            ))}
            {receipt.keptCount > Math.min(receipt.kept.length, 20) && (
              <Text size="small" color="color.text.subtle">
                {receipt.keptCount - Math.min(receipt.kept.length, 20)} more not listed here
              </Text>
            )}
          </Stack>
        )}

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

        <Heading size="xsmall">Latest changes (up to 20)</Heading>
        <Stack space="space.050">
          {events.map((ev) => (
            <Inline key={ev.id} spread="space-between" alignBlock="center">
              <Inline space="space.075" alignBlock="center">
                <Text size="small" className="pw-tabular" color="color.text.subtle">{formatClock(ev.ts)}</Text>
                <Text size="small" className="pw-tabular" weight="semibold">{ev.issue_key}</Text>
                <Text size="small">{ev.field_id}</Text>
                <SimulatedLozenge show={ev.attribution_source === 'demo'} />
                <OutcomeLozenge ev={ev} />
              </Inline>
              <Inline space="space.050" alignBlock="center">
                {!ev.reverted && !['held', 'denied', 'blocked'].includes(ev.outcome) && ev.verdict !== 'GREEN' && ev.lane === 'trackwatch' && onRevert && (
                  <Button appearance="subtle" spacing="compact" onClick={() => onRevert(ev)}>Revert</Button>
                )}
                <FlagBadge flag={ev.verdict} />
              </Inline>
            </Inline>
          ))}
        </Stack>
      </Stack>
      {confirmFlag && (
        <Modal onClose={() => setConfirmFlag(false)}>
          <ModalHeader>
            <ModalTitle>Black-flag {agentKey}?</ModalTitle>
          </ModalHeader>
          <ModalBody>
            <Text>
              Its Pit Lane writes will be denied, and the direct edits it made in the last 60 minutes will be undone.
              Fields changed since, deletions, descriptions and comments stay as they are. Pit Lane changes stay too:
              they passed policy or a person approved them.
            </Text>
          </ModalBody>
          <ModalFooter>
            <Button appearance="subtle" onClick={() => setConfirmFlag(false)}>Cancel</Button>
            <Button appearance="danger" onClick={() => { setConfirmFlag(false); onBlackFlag(agentKey); }}>Black flag</Button>
          </ModalFooter>
        </Modal>
      )}
    </Box>
  );
}
