import React from 'react';
import { Box, Stack, Inline, Text } from '@atlaskit/primitives';
import Heading from '@atlaskit/heading';
import Button, { ButtonGroup } from '@atlaskit/button';
import SectionMessage from '@atlaskit/section-message';
import { FlagBadge } from './FlagBadge';

export function FlagBanner({
  sessionFlag,
  agentCount,
  heldCount,
  violationCount,
  eventCount,
  lastEventAge,
  isAdmin,
  blackFlagAll,
  busyDemo,
  hasDemo,
  onToggleBlackFlagAll,
  onExportCsv,
  onRunDemo,
  onResetDemo,
  onRefresh,
}) {
  const sessionLabel =
    sessionFlag === 'BLACK' || sessionFlag === 'RED'
      ? 'Red Flag'
      : sessionFlag === 'YELLOW'
        ? 'Safety Car'
        : 'Green';

  return (
    <Box paddingBlockEnd="space.150">
      <Stack space="space.100">
        <Inline spread="space-between" alignBlock="center" shouldWrap>
          <Inline space="space.150" alignBlock="center">
            <Heading size="large">Race Control</Heading>
            <FlagBadge flag={sessionFlag} />
          </Inline>

          <ButtonGroup>
            <Button onClick={onRefresh}>Refresh</Button>
            <Button onClick={onExportCsv}>Export CSV</Button>
            {isAdmin && (
              <Button
                appearance={blackFlagAll ? 'primary' : 'danger'}
                onClick={onToggleBlackFlagAll}
              >
                {blackFlagAll ? 'Lift Red Flag' : 'Black Flag All'}
              </Button>
            )}
            {isAdmin && !hasDemo && (
              <Button appearance="subtle" isDisabled={busyDemo} onClick={onRunDemo}>
                {busyDemo ? 'Seeding...' : 'Seed demo'}
              </Button>
            )}
            {isAdmin && hasDemo && (
              <Button appearance="subtle" isDisabled={busyDemo} onClick={onResetDemo}>
                {busyDemo ? 'Resetting...' : 'Reset demo'}
              </Button>
            )}
          </ButtonGroup>
        </Inline>

        <div className="pw-telemetry-strip" data-flag={sessionFlag}>
          <div className="pw-strip-cell">
            <span className="pw-strip-label">SESSION</span>
            <Inline space="space.075" alignBlock="center">
              <span className="pw-live-dot" aria-hidden="true" />
              <Text weight="bold">{sessionLabel}</Text>
              <Text size="small" color="color.text.subtle" className="pw-tabular">
                {eventCount === 0 ? 'IDLE' : `LAST ${lastEventAge} ago`}
              </Text>
            </Inline>
          </div>
          <div className="pw-strip-cell">
            <span className="pw-strip-label">ON TRACK</span>
            <Text weight="bold" className="pw-tabular">{agentCount} agent(s)</Text>
          </div>
          <div className="pw-strip-cell">
            <span className="pw-strip-label">PIT LANE</span>
            <Text weight="bold" className="pw-tabular">{heldCount} held</Text>
          </div>
          <div className="pw-strip-cell">
            <span className="pw-strip-label">VIOLATIONS</span>
            <Text weight="bold" className="pw-tabular">{violationCount} open</Text>
          </div>
          <div className="pw-strip-cell">
            <span className="pw-strip-label">EVENTS (24H)</span>
            <Text weight="bold" className="pw-tabular">{eventCount}</Text>
          </div>
        </div>

        {(sessionFlag === 'RED' || sessionFlag === 'BLACK') && (
          <SectionMessage
            appearance="error"
            title={blackFlagAll ? 'Site-wide Red Flag active' : 'Red Flag: Suspended agent detected'}
          >
            <Text>
              Suspended agents are denied Pit Lane writes. Their direct edits are undone after they land, where Jira allows it.
            </Text>
          </SectionMessage>
        )}
      </Stack>
    </Box>
  );
}
