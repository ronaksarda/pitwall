import React, { useEffect, useState } from 'react';
import { Box, Stack, Inline, Text } from '@atlaskit/primitives';
import Heading from '@atlaskit/heading';
import Tabs, { Tab, TabList, TabPanel } from '@atlaskit/tabs';
import Button, { ButtonGroup } from '@atlaskit/button';
import Lozenge from '@atlaskit/lozenge';
import Modal, { ModalBody, ModalFooter, ModalHeader, ModalTitle } from '@atlaskit/modal-dialog';
import { token } from '@atlaskit/tokens';
import { FlagBadge, flagOf, OutcomeLozenge, SimulatedLozenge } from './FlagBadge';
import { WorkItemFacts } from './WorkItemFacts';
import { formatTime } from '../time';
import { shortcutKey } from '../shortcuts';

export function ReviewQueue({ queue = { held: [], violations: [], resolved: [] }, onDecide, onRevert }) {
  const [tabIndex, setTabIndex] = useState(0);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [confirmEvent, setConfirmEvent] = useState(null);
  const [approveItem, setApproveItem] = useState(null);
  const [denyItem, setDenyItem] = useState(null);
  const [denyReason, setDenyReason] = useState('');
  const [busy, setBusy] = useState(false);

  const activeList =
    tabIndex === 0 ? queue.held : tabIndex === 1 ? queue.violations : queue.resolved;

  useEffect(() => {
    setSelectedIdx(0);
  }, [tabIndex]);

  useEffect(() => {
    const onKey = (e) => {
      const key = shortcutKey(e);
      const item = activeList[selectedIdx];
      if (key === 'j') setSelectedIdx((i) => Math.min(i + 1, Math.max(0, activeList.length - 1)));
      else if (key === 'k') setSelectedIdx((i) => Math.max(0, i - 1));
      else if (!item) return;
      else if (key === 'a' && tabIndex === 0 && !item.needsOther) setApproveItem(item);
      else if (key === 'd' && tabIndex === 0) setDenyItem(item);
      else if (key === 'r' && tabIndex === 1) setConfirmEvent(item);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [activeList, selectedIdx, tabIndex]);

  const confirmRevert = async () => {
    if (!confirmEvent) return;
    setBusy(true);
    try {
      await onRevert(confirmEvent);
      setConfirmEvent(null);
    } finally {
      setBusy(false);
    }
  };

  const confirmApprove = async () => {
    setBusy(true);
    try {
      await onDecide(approveItem.id, 'approve');
      setApproveItem(null);
    } finally {
      setBusy(false);
    }
  };

  const confirmDeny = async () => {
    setBusy(true);
    try {
      await onDecide(denyItem.id, 'deny', denyReason);
      setDenyItem(null);
      setDenyReason('');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Box
      padding="space.150"
      style={{
        backgroundColor: token('elevation.surface'),
        border: `1px solid ${token('color.border')}`,
        borderRadius: token('border.radius', '4px'),
      }}
    >
      <Stack space="space.100">
        <Inline spread="space-between" alignBlock="center" shouldWrap>
          <Heading size="small">Review Queue</Heading>
          <Inline space="space.100" alignBlock="center">
            <Text size="small" color="color.text.subtle">
              <span className="pw-kbd">J</span>/<span className="pw-kbd">K</span> select ·{' '}
              <span className="pw-kbd">A</span> approve · <span className="pw-kbd">D</span> deny ·{' '}
              <span className="pw-kbd">R</span> revert
            </Text>
          </Inline>
        </Inline>

        <Tabs id="review-queue-tabs" selected={tabIndex} onChange={setTabIndex}>
          <TabList>
            <Tab>Held ({queue.held.length})</Tab>
            <Tab>Needs review ({queue.violations.length})</Tab>
            <Tab>Resolved ({queue.resolved.length})</Tab>
          </TabList>

          <TabPanel>
            <Box paddingBlockStart="space.100" style={{ width: '100%' }}>
              {queue.held.length === 0 ? (
                <Text color="color.text.subtle">No Pit Lane holds waiting for review.</Text>
              ) : (
                <Stack space="space.075">
                  {queue.held.map((item, idx) => (
                    <Box
                      key={item.id}
                      padding="space.100"
                      style={{
                        border: `1px solid ${token('color.border')}`,
                        backgroundColor:
                          idx === selectedIdx ? token('color.background.selected') : token('elevation.surface'),
                      }}
                    >
                      <Inline spread="space-between" alignBlock="center" shouldWrap>
                        <Stack space="space.050">
                          <WorkItemFacts facts={item.facts} />
                          <Inline space="space.100" alignBlock="center" shouldWrap>
                            <FlagBadge flag={item.verdict || 'YELLOW'} />
                            <SimulatedLozenge show={item.attributionSource === 'demo'} />
                            <Text className="pw-tabular" weight="bold">{item.proposal?.issueKey}</Text>
                            <Text weight="medium">{item.proposal?.field}</Text>
                            <span className="pw-diff-from pw-tabular">
                              {item.proposal?.fromStr ?? item.proposal?.fromVal ?? '(empty)'}
                            </span>
                            <Text>-&gt;</Text>
                            <span className="pw-diff-to pw-tabular">{String(item.proposal?.newValue)}</span>
                          </Inline>
                          <Text size="small" color="color.text.subtle">
                            {item.proposal?.agentName} · "{item.proposal?.reason}" · {formatTime(item.createdAt)}
                          </Text>
                          {item.needsOther && <Text size="small">You asked for this through an agent, so someone else must approve it. Jira admins can change this in Stewards' Room.</Text>}
                        </Stack>
                        <ButtonGroup>
                          {!item.needsOther && (
                            <Button className="pw-row-btn" appearance="primary" onClick={() => setApproveItem(item)}>
                              Approve
                            </Button>
                          )}
                          <Button className="pw-row-btn" appearance="subtle" onClick={() => setDenyItem(item)}>
                            Deny
                          </Button>
                        </ButtonGroup>
                      </Inline>
                    </Box>
                  ))}
                </Stack>
              )}
            </Box>
          </TabPanel>

          <TabPanel>
            <Box paddingBlockStart="space.100" style={{ width: '100%' }}>
              {queue.violations.length === 0 ? (
                <Text color="color.text.subtle">No direct edits need review.</Text>
              ) : (
                <Stack space="space.075">
                  {queue.violations.map((ev, idx) => (
                    <Box
                      key={ev.id}
                      padding="space.100"
                      style={{
                        border: `1px solid ${token('color.border')}`,
                        backgroundColor:
                          idx === selectedIdx ? token('color.background.selected') : token('elevation.surface'),
                      }}
                    >
                      <Inline spread="space-between" alignBlock="center" shouldWrap>
                        <Stack space="space.050">
                          <Inline space="space.100" alignBlock="center" shouldWrap>
                            <FlagBadge flag={flagOf(ev)} />
                            <SimulatedLozenge show={ev.attribution_source === 'demo'} />
                            <Text className="pw-tabular" weight="bold">{ev.issue_key}</Text>
                            <Text weight="medium">{ev.field_id}</Text>
                            <span className="pw-diff-from pw-tabular">
                              {ev.from_str ?? ev.from_val ?? '(empty)'}
                            </span>
                            <Text>-&gt;</Text>
                            <span className="pw-diff-to pw-tabular">{ev.to_str ?? ev.to_val ?? '(empty)'}</span>
                            <OutcomeLozenge ev={ev} />
                          </Inline>
                          <Text size="small" color="color.text.subtle">
                            {ev.agent_name || ev.actor_id} · {formatTime(ev.ts)}
                          </Text>
                          <Text size="small">{JSON.parse(ev.reasons || '[]').join('. ')}</Text>
                        </Stack>
                        <Button className="pw-row-btn" appearance="warning" onClick={() => setConfirmEvent(ev)}>
                          Revert
                        </Button>
                      </Inline>
                    </Box>
                  ))}
                </Stack>
              )}
            </Box>
          </TabPanel>

          <TabPanel>
            <Box paddingBlockStart="space.100" style={{ width: '100%' }}>
              {queue.resolved.length === 0 ? (
                <Text color="color.text.subtle">No resolved items yet.</Text>
              ) : (
                <Stack space="space.075">
                  {queue.resolved.slice(0, 20).map((r) => (
                    <Inline key={r.id} space="space.100" alignBlock="center" shouldWrap>
                      <Lozenge appearance={r.status === 'denied' ? 'removed' : 'success'}>
                        {r.status || 'reverted'}
                      </Lozenge>
                      <Text className="pw-tabular" weight="semibold">{r.proposal?.issueKey || r.issue_key}</Text>
                      <Text>{r.proposal?.field || r.field_id}</Text>
                      {r.selfApproved && <Text size="small">Approved by the person who asked for it</Text>}
                      {(r.decisionReason || r.note) && <Text size="small">"{r.decisionReason || r.note}"</Text>}
                      <Text color="color.text.subtle">{r.proposal?.agentName || r.agent_name}</Text>
                      <Text size="small" color="color.text.subtle" className="pw-tabular">
                        {formatTime(r.decidedAt || r.reverted_at || r.ts)}
                      </Text>
                    </Inline>
                  ))}
                </Stack>
              )}
            </Box>
          </TabPanel>
        </Tabs>
      </Stack>

      {approveItem && (
        <Modal onClose={() => setApproveItem(null)}>
          <ModalHeader>
            <ModalTitle>Approve this change to {approveItem.proposal?.issueKey}?</ModalTitle>
          </ModalHeader>
          <ModalBody>
            <Stack space="space.100">
              <Text>
                {approveItem.proposal?.field}: {approveItem.proposal?.fromStr ?? approveItem.proposal?.fromVal ?? '(empty)'} to {String(approveItem.proposal?.newValue)}
              </Text>
              <WorkItemFacts facts={approveItem.facts} />
              <Text>Requested by {approveItem.proposal?.agentName}: "{approveItem.proposal?.reason}"</Text>
              <Text color="color.text.subtle">Pit Wall writes it to Jira now, unless the field has changed since the request.</Text>
            </Stack>
          </ModalBody>
          <ModalFooter>
            <Button appearance="subtle" onClick={() => setApproveItem(null)}>Cancel</Button>
            <Button appearance="primary" isDisabled={busy} onClick={confirmApprove}>{busy ? 'Approving...' : 'Approve'}</Button>
          </ModalFooter>
        </Modal>
      )}

      {denyItem && (
        <Modal onClose={() => setDenyItem(null)}>
          <ModalHeader>
            <ModalTitle>Deny this change to {denyItem.proposal?.issueKey}?</ModalTitle>
          </ModalHeader>
          <ModalBody>
            <label htmlFor="pw-deny-reason">Reason (optional, the agent can read it)</label>
            <textarea
              id="pw-deny-reason"
              className="pw-textarea"
              rows={3}
              maxLength={500}
              value={denyReason}
              onChange={(e) => setDenyReason(e.target.value)}
            />
          </ModalBody>
          <ModalFooter>
            <Button appearance="subtle" onClick={() => setDenyItem(null)}>Cancel</Button>
            <Button appearance="danger" isDisabled={busy} onClick={confirmDeny}>{busy ? 'Denying...' : 'Deny'}</Button>
          </ModalFooter>
        </Modal>
      )}

      {confirmEvent && (
        <Modal onClose={() => setConfirmEvent(null)}>
          <ModalHeader>
            <ModalTitle>Revert agent change on {confirmEvent.issue_key}?</ModalTitle>
          </ModalHeader>
          <ModalBody>
            <Stack space="space.100">
              <Text>Field: <strong>{confirmEvent.field_id}</strong></Text>
              <Text className="pw-tabular">
                Restore: {confirmEvent.to_str ?? confirmEvent.to_val ?? '(empty)'} to {confirmEvent.from_str ?? confirmEvent.from_val ?? '(empty)'}
              </Text>
              <Text color="color.text.subtle">
                Pit Wall leaves the field alone if it has changed since the agent's edit.
              </Text>
            </Stack>
          </ModalBody>
          <ModalFooter>
            <Button appearance="subtle" onClick={() => setConfirmEvent(null)}>Cancel</Button>
            <Button appearance="warning" isDisabled={busy} onClick={confirmRevert}>
              {busy ? 'Reverting...' : 'Confirm revert'}
            </Button>
          </ModalFooter>
        </Modal>
      )}
    </Box>
  );
}
