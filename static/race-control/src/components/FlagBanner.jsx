import React, { useState } from 'react';
import { Box, Stack, Inline, Text } from '@atlaskit/primitives';
import Heading from '@atlaskit/heading';
import Button, { ButtonGroup } from '@atlaskit/button';
import SectionMessage from '@atlaskit/section-message';
import Modal, { ModalBody, ModalFooter, ModalHeader, ModalTitle } from '@atlaskit/modal-dialog';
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
  isEmpty,
  demoRunning,
  stopped,
  onRewind,
  onEnforce,
  onToggleBlackFlagAll,
  onExportCsv,
  onRunDemo,
  onResetDemo,
  onRefresh,
}) {
  const [confirmAll, setConfirmAll] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);

  return (
    <Box paddingBlockEnd="space.150">
      <Stack space="space.100">
        <Inline spread="space-between" alignBlock="center" shouldWrap>
          <Inline space="space.150" alignBlock="center">
            <Heading size="large">Race Control</Heading>
          </Inline>

          <ButtonGroup>
            <Button onClick={onRefresh}>Refresh</Button>
            <Button onClick={onExportCsv}>Export CSV</Button>
            {isAdmin && (
              <Button
                appearance={blackFlagAll ? 'primary' : 'danger'}
                onClick={() => (blackFlagAll ? onToggleBlackFlagAll() : setConfirmAll(true))}
              >
                {blackFlagAll ? 'Lift black flag for all' : 'Black-flag all'}
              </Button>
            )}
            {isAdmin && !isEmpty && (demoRunning || !hasDemo) && (
              <Button appearance="subtle" isDisabled={busyDemo || demoRunning} onClick={onRunDemo}>
                {demoRunning ? 'Creating demo...' : 'Seed demo'}
              </Button>
            )}
            {isAdmin && !demoRunning && hasDemo && (
              <Button appearance="subtle" isDisabled={busyDemo} onClick={() => setConfirmReset(true)}>
                {busyDemo ? 'Resetting...' : 'Reset demo'}
              </Button>
            )}
          </ButtonGroup>
        </Inline>

        <div className="pw-telemetry-strip" data-flag={sessionFlag}>
          <div className="pw-strip-cell">
            <span className="pw-strip-label">STATUS</span>
            <Inline space="space.075" alignBlock="center" shouldWrap>
              <FlagBadge flag={sessionFlag} />
              <Text size="small" color="color.text.subtle" className="pw-tabular">
                {eventCount === 0 ? 'No edits yet' : `Last edit ${lastEventAge} ago`}
              </Text>
            </Inline>
          </div>
          <div className="pw-strip-cell">
            <span className="pw-strip-label">AGENTS (24H)</span>
            <Text weight="bold" className="pw-tabular">{agentCount}</Text>
          </div>
          <div className="pw-strip-cell">
            <span className="pw-strip-label">PIT LANE</span>
            <Text weight="bold" className="pw-tabular">{heldCount} held</Text>
          </div>
          <div className="pw-strip-cell">
            <span className="pw-strip-label">NEEDS REVIEW</span>
            <Text weight="bold" className="pw-tabular">{violationCount}</Text>
          </div>
          <div className="pw-strip-cell">
            <span className="pw-strip-label">EDITS (24H)</span>
            <Text weight="bold" className="pw-tabular">{eventCount}</Text>
          </div>
        </div>

        {blackFlagAll && (
          <SectionMessage appearance="error" title="All agents are suspended">
            <Text>Pit Lane requests are denied, and each direct edit by an agent is undone where possible. Earlier edits stay.</Text>
          </SectionMessage>
        )}
        {!blackFlagAll && [['OVER', 'warning', 'Over limit'], ['BLACK', 'error', 'Suspended']].map(([state, appearance, label]) => {
          const agents = stopped.filter((a) => a.flag === state);
          return agents.length > 0 && (
            <SectionMessage key={state} appearance={appearance} title={`${label}: ${agents.map((a) => a.displayName).join(', ')}`}>
              <Stack space="space.100">
                {agents.map((a) => (
                  <Inline key={a.agentKey} space="space.100" alignBlock="center" shouldWrap>
                    <Text>
                      <strong>{a.displayName}</strong>: {a.flagReason}. Its Pit Lane requests are denied. {state === 'OVER'
                        ? 'Its direct edits still land and are only flagged. Enforce it to have new ones undone.'
                        : 'Each new direct edit is undone where possible. Edits from before stay.'}
                    </Text>
                    {isAdmin && <Button spacing="compact" onClick={() => onRewind(a.agentKey)}>Rewind {a.displayName}</Button>}
                    {isAdmin && state === 'OVER' && <Button spacing="compact" onClick={() => onEnforce(a.agentKey)}>Enforce</Button>}
                  </Inline>
                ))}
              </Stack>
            </SectionMessage>
          );
        })}
      </Stack>
      {confirmAll && (
        <Modal onClose={() => setConfirmAll(false)}>
          <ModalHeader>
            <ModalTitle>Black-flag all agents?</ModalTitle>
          </ModalHeader>
          <ModalBody>
            <Text>
              Until you lift it, every agent's Pit Lane requests are denied, and each direct edit by any app account is
              undone where possible. That includes Jira Automation and sync apps. Earlier edits stay.
            </Text>
          </ModalBody>
          <ModalFooter>
            <Button appearance="subtle" onClick={() => setConfirmAll(false)}>Cancel</Button>
            <Button appearance="danger" onClick={() => { setConfirmAll(false); onToggleBlackFlagAll(); }}>Black-flag all</Button>
          </ModalFooter>
        </Modal>
      )}
      {confirmReset && (
        <Modal onClose={() => setConfirmReset(false)}>
          <ModalHeader>
            <ModalTitle>Delete the demo?</ModalTitle>
          </ModalHeader>
          <ModalBody>
            <Text>
              This deletes the issues the demo created in Jira, with anything people added to them since, and the demo
              records in Pit Wall. It cannot be undone. Your rules, real approvals and other issues stay.
            </Text>
          </ModalBody>
          <ModalFooter>
            <Button appearance="subtle" onClick={() => setConfirmReset(false)}>Cancel</Button>
            <Button appearance="danger" onClick={() => { setConfirmReset(false); onResetDemo(); }}>Delete demo issues</Button>
          </ModalFooter>
        </Modal>
      )}
    </Box>
  );
}
