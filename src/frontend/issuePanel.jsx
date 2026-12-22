import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Text,
  Stack,
  Inline,
  Lozenge,
  Button,
  Textfield,
  SectionMessage,
  Spinner,
  useProductContext,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import { errorText } from './errors';

const VERDICT_APPEARANCE = {
  GREEN: 'success',
  YELLOW: 'moved',
  RED: 'removed',
  BLACK: 'default',
};
const VERDICT_LABEL = { GREEN: 'OK', YELLOW: 'Needs review', RED: 'Needs review', BLACK: 'Suspended' };
// A BLACK verdict comes from an admin's black flag or from the rate limit; the rule ids say which
const labelOf = (ev) => (ev.verdict === 'BLACK' && !String(ev.policy_ids).includes('black-flag') ? 'Over limit' : VERDICT_LABEL[ev.verdict]);

const OUTCOME_LABEL = { held: 'Held', denied: 'Denied', blocked: 'Blocked', kept: 'Not undone', revert_failed: 'Auto-revert failed' };

const isWritten = (ev) => !ev.reverted && !['held', 'denied', 'blocked'].includes(ev.outcome);
const isApproved = (ev) => isWritten(ev) && ev.lane === 'pitlane' && ev.verdict !== 'GREEN';
const isSettled = (ev) => !isWritten(ev) || isApproved(ev);

function formatAgo(ts) {
  if (!ts) return '';
  const sec = Math.max(0, Math.floor((Date.now() - Number(ts)) / 1000));
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  return `${Math.floor(min / 60)}h ago`;
}

const IssuePanel = () => {
  const ctx = useProductContext();
  const issueKey = ctx?.extension?.issue?.key;
  const [events, setEvents] = useState(null);
  const [holds, setHolds] = useState([]);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [denying, setDenying] = useState(null);
  const [denyReason, setDenyReason] = useState('');
  const [busyId, setBusyId] = useState(null);
  const [showAll, setShowAll] = useState(false);

  const load = async () => {
    if (!issueKey) return;
    try {
      const [fRes, qRes] = await Promise.all([
        invoke('getFeed', { issueKey, limit: 20 }),
        invoke('getQueue'),
      ]);
      setEvents(fRes?.events || []);
      setHolds((qRes?.held || []).filter((h) => h?.proposal?.issueKey === issueKey));
      setError(null);
    } catch (err) {
      setEvents([]);
      setError(errorText(err, 'Could not load Pit Wall telemetry.'));
    }
  };

  useEffect(() => {
    load();
  }, [issueKey]);

  const handleRevert = async (eventId) => {
    setBusyId(eventId);
    setNotice(null);
    try {
      const res = await invoke('revert', { eventId });
      await load();
      if (res?.status === 'REVERTED') setNotice(`Reverted ${res.field} on ${res.issueKey}.`);
      else setError(res?.message || `Not reverted: ${res?.status}`);
    } catch (err) {
      setError(errorText(err, 'Revert failed.'));
    } finally {
      setBusyId(null);
    }
  };

  const handleDecide = async (approvalId, decision, reason) => {
    setBusyId(approvalId);
    setNotice(null);
    try {
      const res = await invoke('decide', { approvalId, decision, reason });
      setDenying(null);
      setDenyReason('');
      await load();
      setNotice(res?.note || (decision === 'approve' ? 'Approved and written to Jira.' : 'Denied.'));
    } catch (err) {
      setError(errorText(err, 'Approval action failed.'));
    } finally {
      setBusyId(null);
    }
  };

  if (events === null && !error) {
    return (
      <Inline space="space.100" alignBlock="center">
        <Spinner size="small" />
        <Text>Loading Pit Wall telemetry...</Text>
      </Inline>
    );
  }

  const list = showAll ? (events || []) : (events || []).slice(0, 5);

  return (
    <Stack space="space.150">
      <Text weight="bold">Pit Wall · {(events || []).length} agent change(s)</Text>
      {error && (
        <SectionMessage appearance="error">
          <Text>{error}</Text>
        </SectionMessage>
      )}

      {notice && (
        <SectionMessage appearance="information">
          <Text>{notice}</Text>
        </SectionMessage>
      )}

      {holds.map((h) => (
        <SectionMessage key={h.id} appearance="warning" title={`Pit Lane Hold: ${h.proposal?.field}`}>
          <Stack space="space.075">
            <Text>
              {h.proposal?.agentName} requests {h.proposal?.fromStr ?? '(empty)'} to {String(h.proposal?.newValue)} ("{h.proposal?.reason}")
            </Text>
            {h.needsOther && <Text>You asked for this through an agent, so someone else must approve it. Jira admins can change this in Stewards' Room.</Text>}
            <Inline space="space.100">
              {!h.needsOther && (
                <Button appearance="primary" spacing="compact" isDisabled={busyId === h.id} onClick={() => handleDecide(h.id, 'approve')}>
                  Approve
                </Button>
              )}
              <Button appearance="subtle" spacing="compact" isDisabled={busyId === h.id} onClick={() => setDenying(denying === h.id ? null : h.id)}>
                Deny
              </Button>
            </Inline>
            {denying === h.id && (
              <Inline space="space.100" alignBlock="center">
                <Textfield
                  aria-label="Reason for denying (optional, the agent can read it)"
                  placeholder="Reason (optional, the agent can read it)"
                  maxLength={500}
                  value={denyReason}
                  onChange={(e) => setDenyReason(e.target.value)}
                />
                <Button appearance="danger" spacing="compact" isDisabled={busyId === h.id} onClick={() => handleDecide(h.id, 'deny', denyReason)}>
                  Confirm deny
                </Button>
              </Inline>
            )}
          </Stack>
        </SectionMessage>
      ))}

      {(events || []).length === 0 ? (
        <Text>Track is clear. No agent changes recorded on {issueKey}.</Text>
      ) : (
        list.map((ev) => (
          <Inline key={ev.id} space="space.100" spread="space-between" alignBlock="center">
            <Stack space="space.025">
              <Inline space="space.075" alignBlock="center">
                {!isSettled(ev) && <Lozenge appearance={VERDICT_APPEARANCE[ev.verdict]}>{labelOf(ev)}</Lozenge>}
                {isApproved(ev) && <Lozenge appearance="success">Approved</Lozenge>}
                <Lozenge appearance={ev.lane === 'pitlane' ? 'inprogress' : 'default'}>
                  {ev.lane === 'pitlane' ? 'Pit Lane' : 'Direct'}
                </Lozenge>
                <Text weight="medium">{ev.agent_name || ev.actor_id}</Text>
                {ev.attribution_source === 'demo' && <Lozenge appearance="new">Simulated</Lozenge>}
                <Text>{ev.field_id}</Text>
                <Text>{formatAgo(ev.ts)}</Text>
                {Boolean(ev.reverted) && <Lozenge appearance="success">Reverted</Lozenge>}
                {!ev.reverted && OUTCOME_LABEL[ev.outcome] && (
                  <Lozenge appearance={ev.outcome === 'revert_failed' ? 'removed' : 'default'}>{OUTCOME_LABEL[ev.outcome]}</Lozenge>
                )}
              </Inline>
              <Text>
                {ev.from_str ?? ev.from_val ?? '(empty)'} to {ev.to_str ?? ev.to_val ?? '(empty)'}
              </Text>
            </Stack>
            {isWritten(ev) && ev.verdict !== 'GREEN' && (
              <Button
                appearance="subtle"
                spacing="compact"
                isDisabled={busyId === ev.id}
                onClick={() => handleRevert(ev.id)}
              >
                {busyId === ev.id ? 'Reverting...' : 'Revert'}
              </Button>
            )}
          </Inline>
        ))
      )}

      {(events || []).length > 5 && (
        <Button appearance="subtle" spacing="compact" onClick={() => setShowAll((v) => !v)}>
          {showAll ? 'Show fewer' : `Show all ${(events || []).length} changes`}
        </Button>
      )}
    </Stack>
  );
};

ForgeReconciler.render(<IssuePanel />);
