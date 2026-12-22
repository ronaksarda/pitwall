import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { invoke, realtime } from '@forge/bridge';
import { Box, Stack, Inline, Text } from '@atlaskit/primitives';
import Heading from '@atlaskit/heading';
import SectionMessage from '@atlaskit/section-message';
import Button, { ButtonGroup } from '@atlaskit/button';
import { token } from '@atlaskit/tokens';
import { FlagBanner } from './components/FlagBanner';
import { TimingTower } from './components/TimingTower';
import { TelemetryChart } from './components/TelemetryChart';
import { TelemetryFeed } from './components/TelemetryFeed';
import { ReviewQueue } from './components/ReviewQueue';
import { AgentPanel } from './components/AgentPanel';
import { RewindDialog } from './components/RewindDialog';
import { SuspendDialog } from './components/SuspendDialog';
import { errorText } from './errors';
import { SeedDialog } from './components/SeedDialog';
import { formatTime } from './time';

function formatAge(ts) {
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  return `${Math.floor(sec / 3600)}h`;
}

class PanelBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { err: null };
  }
  static getDerivedStateFromError(err) {
    return { err };
  }
  render() {
    if (this.state.err) {
      return (
        <SectionMessage appearance="error" title="Panel error">
          <Text>{errorText(this.state.err)}</Text>
        </SectionMessage>
      );
    }
    return this.props.children;
  }
}

export default function App() {
  const [tower, setTower] = useState([]);
  const [blackFlagAll, setBlackFlagAll] = useState(false);
  const [feed, setFeed] = useState([]);
  const [queue, setQueue] = useState({ held: [], violations: [], resolved: [] });
  const [receipt, setReceipt] = useState(null);
  const [dismissedReceipt, setDismissedReceipt] = useState(null);
  const [hasDemo, setHasDemo] = useState(false);
  const [demo, setDemo] = useState(null);
  const [dismissedDemo, setDismissedDemo] = useState(null);
  const [seedOpen, setSeedOpen] = useState(false);
  const [rewindAgent, setRewindAgent] = useState(null);
  const [suspendAgent, setSuspendAgent] = useState(null);
  const [live, setLive] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [busyDemo, setBusyDemo] = useState(false);
  const [selectedAgent, setSelectedAgent] = useState(null);
  const [agentData, setAgentData] = useState(null);
  const [toasts, setToasts] = useState([]);
  const [search, setSearch] = useState('');
  const [laneFilter, setLaneFilter] = useState('ALL');
  const [flaggedOnly, setFlaggedOnly] = useState(false);

  const pushToast = useCallback((title, description = '') => {
    const id = `${Date.now()}-${Math.random()}`;
    setToasts((prev) => [{ id, title, description }, ...prev].slice(0, 3));
    setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), 8000);
  }, []);

  const refresh = useCallback(async () => {
    try {
      const [tRes, fRes, qRes, pRes] = await Promise.all([
        invoke('getTower', { sinceMinutes: 1440 }),
        invoke('getFeed', { sinceMinutes: 1440, limit: 50 }),
        invoke('getQueue'),
        invoke('getPermissions'),
      ]);
      setTower(tRes?.rows || []);
      setBlackFlagAll(Boolean(tRes?.blackFlagAll));
      setReceipt(tRes?.receipt || null);
      setHasDemo(Boolean(tRes?.hasDemo));
      setDemo(tRes?.demo || null);
      setFeed(fRes?.events || []);
      setQueue(qRes || { held: [], violations: [], resolved: [] });
      setIsAdmin(Boolean(pRes?.isAdmin));
      setError(null);
    } catch (err) {
      setError(errorText(err, 'Could not load telemetry. Check Jira connection and retry.'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let subPromise = null;
    try {
      subPromise = realtime.subscribeGlobal('pitwall-feed', () => refresh());
      Promise.resolve(subPromise).then(() => setLive(true)).catch(() => {});
    } catch {
      // Fallback polling already active
    }
    return () => {
      setLive(false);
      if (subPromise && typeof subPromise.then === 'function') {
        subPromise.then((s) => s?.unsubscribe && s.unsubscribe()).catch(() => {});
      }
    };
  }, [refresh]);

  // Realtime does the work when it is connected; polling is then only a safety net
  useEffect(() => {
    refresh();
    const id = setInterval(refresh, live ? 30000 : 4000);
    return () => clearInterval(id);
  }, [refresh, live]);

  useEffect(() => {
    if (!selectedAgent) {
      setAgentData(null);
      return;
    }
    invoke('getAgent', { agentKey: selectedAgent }).then(setAgentData).catch(() => {});
  }, [selectedAgent, feed, receipt?.id]);

  const filteredFeed = useMemo(() => {
    const q = search.trim().toLowerCase();
    return feed.filter((ev) => {
      if (laneFilter !== 'ALL' && ev.lane !== laneFilter) return false;
      if (flaggedOnly && ev.verdict === 'GREEN') return false;
      if (q) {
        const hay = `${ev.issue_key || ''} ${ev.agent_name || ''} ${ev.actor_id || ''} ${ev.field_id || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [feed, search, laneFilter, flaggedOnly]);

  const handleDecide = async (approvalId, decision, reason) => {
    try {
      const res = await invoke('decide', { approvalId, decision, reason });
      pushToast(decision === 'approve' ? `Approved ${res?.proposal?.issueKey}` : `Denied ${res?.proposal?.issueKey}`, res?.note);
      await refresh();
    } catch (err) {
      pushToast('Action blocked', errorText(err, 'Permission check failed.'));
    }
  };

  const handleRevert = async (ev) => {
    try {
      const res = await invoke('revert', { eventId: ev.id });
      if (res?.status === 'REVERTED') {
        pushToast(`Reverted ${ev.issue_key} ${ev.field_id} to ${ev.from_str ?? ev.from_val ?? 'previous'}`);
      } else {
        pushToast('Manual revert needed', res?.message || 'Field changed since agent edit.');
      }
      await refresh();
    } catch (err) {
      pushToast('Revert failed', errorText(err, 'Permission check failed.'));
    }
  };

  const handleBlackFlag = async (agentKey) => {
    setSuspendAgent(null);
    try {
      await invoke('blackFlag', { agentName: agentKey, reason: 'Suspended from Race Control' });
      setRewindAgent(agentKey);
      await refresh();
    } catch (err) {
      pushToast('Not suspended', errorText(err));
    }
  };

  // Some agents are keyed by account id
  const nameOf = (agentKey) => tower.find((r) => r.agentKey === agentKey)?.displayName || agentKey;

  const handleRestore = async (agentKey) => {
    try {
      await invoke('restore', { agentName: agentKey });
      pushToast(`Restored ${nameOf(agentKey)}`);
      await refresh();
    } catch (err) {
      pushToast('Not restored', errorText(err));
    }
  };

  const handleToggleBlackFlagAll = async () => {
    try {
      const res = await invoke('blackFlagAll', { enabled: !blackFlagAll });
      setBlackFlagAll(Boolean(res?.blackFlagAll));
      pushToast(res?.blackFlagAll ? 'All agents are suspended' : 'Black flag lifted for all');
      await refresh();
    } catch (err) {
      pushToast('Admin required', errorText(err));
    }
  };

  const handleExportCsv = async () => {
    try {
      const res = await invoke('exportAudit', { sinceMinutes: 10080 });
      const rows = res?.events || feed;
      const header = ['id', 'ts', 'lane', 'agent', 'issue_key', 'field_id', 'from', 'to', 'verdict', 'outcome', 'reverted'];
      const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const csv = [
        header.join(','),
        ...rows.map((r) =>
          [
            r.id,
            new Date(Number(r.ts)).toISOString(),
            r.lane,
            r.agent_name || r.actor_id,
            r.issue_key,
            r.field_id,
            r.from_str ?? r.from_val ?? '',
            r.to_str ?? r.to_val ?? '',
            r.verdict,
            r.outcome,
            r.reverted ? '1' : '0',
          ]
            .map(esc)
            .join(',')
        ),
      ].join('\n');
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `pitwall-audit-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      URL.revokeObjectURL(url);
      pushToast(`Exported ${rows.length} audit row(s)`);
    } catch (err) {
      pushToast('Export failed', errorText(err));
    }
  };

  const handleRunDemo = async (projectId) => {
    try {
      const res = await invoke('runDemo', { scene: 'all', projectId });
      pushToast('Demo started', res?.message);
    } catch (err) {
      pushToast('Demo not started', errorText(err));
    }
    setSeedOpen(false);
    await refresh();
  };

  const handleRewindStarted = (res) => {
    pushToast(`Rewinding ${nameOf(rewindAgent)}`, `Undoing ${res.count} edit(s). A receipt appears here when it is done.`);
    setRewindAgent(null);
  };

  const handleResetDemo = async () => {
    setBusyDemo(true);
    try {
      const res = await invoke('runDemo', { scene: 'reset' });
      pushToast('Demo reset', res?.message);
    } catch (err) {
      pushToast('Reset failed', errorText(err, 'Could not reset demo.'));
    } finally {
      await refresh(); // also after a failure: some issues may exist and need Reset
      setBusyDemo(false);
    }
  };

  const hasBlack = blackFlagAll || tower.some((r) => r.flag === 'BLACK');
  const hasYellow = queue.held.length > 0 || tower.some((r) => r.flag === 'YELLOW' || r.flag === 'RED');
  const sessionFlag = hasBlack ? 'BLACK' : tower.some((r) => r.flag === 'OVER') ? 'OVER' : hasYellow ? 'YELLOW' : 'GREEN';
  const isEmpty = !loading && tower.length === 0 && feed.length === 0;
  const demoRunning = ['queued', 'running'].includes(demo?.state);
  const latestTs = feed[0]?.ts ? Number(feed[0].ts) : null;
  const showReceipt = receipt && receipt.id !== dismissedReceipt && Date.now() - receipt.at < 3600_000;
  // Once there is a receipt, the demo has told its story
  const showDemo = demo && isAdmin && demo.id !== dismissedDemo && !(demo.state === 'done' && showReceipt);

  return (
    <Box padding="space.200">
      <PanelBoundary>
        <FlagBanner
          sessionFlag={sessionFlag}
          agentCount={tower.length}
          heldCount={queue.held.length}
          violationCount={queue.violations.length}
          eventCount={tower.reduce((sum, r) => sum + r.changes, 0)}
          lastEventAge={latestTs ? formatAge(latestTs) : 'over 24h'}
          hasDemo={hasDemo}
          isEmpty={isEmpty}
          isAdmin={isAdmin}
          blackFlagAll={blackFlagAll}
          busyDemo={busyDemo}
          demoRunning={demoRunning}
          stopped={tower.filter((r) => ['BLACK', 'OVER'].includes(r.flag))}
          onEnforce={setSuspendAgent}
          onRewind={setRewindAgent}
          onToggleBlackFlagAll={handleToggleBlackFlagAll}
          onExportCsv={handleExportCsv}
          onRunDemo={() => setSeedOpen(true)}
          onResetDemo={handleResetDemo}
          onRefresh={refresh}
        />
      </PanelBoundary>

      {showDemo && (
        <Box paddingBlockEnd="space.200">
          <SectionMessage
            appearance={demo.state === 'failed' ? 'error' : 'information'}
            title={demoRunning ? `Creating the demo in ${demo.projectKey}` : demo.state === 'failed' ? 'The demo could not be created' : `The demo is ready in ${demo.projectKey}`}
          >
            <Text>{demoRunning ? 'Creating nine issues and running the agents on them. This can take a minute.' : demo.message}</Text>
            {!demoRunning && <Button appearance="subtle" onClick={() => setDismissedDemo(demo.id)}>Dismiss</Button>}
          </SectionMessage>
        </Box>
      )}

      {showReceipt && (
        <Box paddingBlockEnd="space.200">
          <SectionMessage appearance={receipt.keptCount ? 'warning' : 'success'} title={`${receipt.agentName}: ${receipt.summary}`}>
            <Text>
              Rewind by {receipt.by}, {formatTime(receipt.at)}.{receipt.workItems != null && ` It covered ${receipt.workItems} work item(s) with edits from ${formatTime(receipt.firstEdit)} to ${formatTime(receipt.lastEdit)}.`}
            </Text>
            <ButtonGroup>
              <Button appearance="subtle" onClick={() => setSelectedAgent(receipt.agentKey)}>See receipt</Button>
              <Button appearance="subtle" onClick={() => setDismissedReceipt(receipt.id)}>Dismiss</Button>
            </ButtonGroup>
          </SectionMessage>
        </Box>
      )}

      {error && (
        <Box paddingBlockEnd="space.200">
          <SectionMessage appearance="error" title="Could not load telemetry">
            <Text>{error}</Text>
          </SectionMessage>
        </Box>
      )}

      {isEmpty ? (
        <Box padding="space.400">
          <Stack space="space.200">
            <Heading size="medium">No agent edits in the last 24 hours</Heading>
            {isAdmin ? (
              <>
                <ol>
                  <li>Create the demo. It adds nine labelled issues to a project you choose.</li>
                  <li>Press Rewind on release-bot, check the preview, and undo its edits.</li>
                  <li>Set your own rules in Stewards' Room: Jira settings, then Apps.</li>
                </ol>
                <Inline>
                  <Button appearance="primary" isDisabled={busyDemo || demoRunning} onClick={() => setSeedOpen(true)}>
                    {demoRunning ? 'Creating demo...' : 'Create the demo'}
                  </Button>
                </Inline>
              </>
            ) : (
              <Text>Edits by app accounts, such as Jira Automation or an AI agent, appear here once they happen. A Jira admin can create a demo.</Text>
            )}
          </Stack>
        </Box>
      ) : (
        <Stack space="space.150">
          <Inline space="space.100" alignBlock="center" shouldWrap>
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter issue, agent, or field..."
              aria-label="Filter telemetry"
              style={{
                padding: '6px 10px',
                minWidth: '220px',
                border: `1px solid ${token('color.border.input', '#DFE1E6')}`,
                borderRadius: '4px',
                backgroundColor: token('color.background.input', 'transparent'),
                color: token('color.text'),
              }}
            />
            <ButtonGroup>
              <Button appearance={laneFilter === 'ALL' ? 'primary' : 'default'} onClick={() => setLaneFilter('ALL')}>All lanes</Button>
              <Button appearance={laneFilter === 'pitlane' ? 'primary' : 'default'} onClick={() => setLaneFilter('pitlane')}>Pit Lane</Button>
              <Button appearance={laneFilter === 'trackwatch' ? 'primary' : 'default'} onClick={() => setLaneFilter('trackwatch')}>Direct</Button>
            </ButtonGroup>
            <Button appearance={flaggedOnly ? 'warning' : 'default'} onClick={() => setFlaggedOnly((v) => !v)}>
              {flaggedOnly ? 'Flagged only: ON' : 'Flagged only'}
            </Button>
          </Inline>

          <div className="pw-cockpit-grid">
            <PanelBoundary>
              <TimingTower
                rows={tower}
                selectedAgent={selectedAgent}
                onSelectAgent={setSelectedAgent}
                loading={loading}
              />
            </PanelBoundary>

            <Stack space="space.150">
              <PanelBoundary>
                <TelemetryChart events={filteredFeed} />
              </PanelBoundary>
              <PanelBoundary>
                <TelemetryFeed
                  events={filteredFeed}
                  hasBlackFlag={hasBlack}
                  onSelectAgent={setSelectedAgent}
                  onRevert={handleRevert}
                />
              </PanelBoundary>
            </Stack>

            {selectedAgent && (
              <div className="pw-cockpit-full">
              <PanelBoundary>
                <AgentPanel
                  agentKey={selectedAgent}
                  totals={tower.find((r) => r.agentKey === selectedAgent)}
                  data={agentData}
                  isAdmin={isAdmin}
                  onBlackFlag={setSuspendAgent}
                  onRestore={handleRestore}
                  onRevert={handleRevert}
                  onGenerateReport={(key) => invoke('stewardReport', { agentKey: key })}
                  onRewind={setRewindAgent}
                  onClose={() => setSelectedAgent(null)}
                />
              </PanelBoundary>
              </div>
            )}

            <div className="pw-cockpit-full">
              <PanelBoundary>
                <ReviewQueue queue={queue} onDecide={handleDecide} onRevert={handleRevert} />
              </PanelBoundary>
            </div>
          </div>
        </Stack>
      )}

      {rewindAgent && <RewindDialog agentKey={rewindAgent} agentName={nameOf(rewindAgent)} onStarted={handleRewindStarted} onClose={() => setRewindAgent(null)} />}
      {suspendAgent && (
        <SuspendDialog
          agentName={nameOf(suspendAgent)}
          isOverLimit={tower.find((r) => r.agentKey === suspendAgent)?.flag === 'OVER'}
          onConfirm={() => handleBlackFlag(suspendAgent)}
          onClose={() => setSuspendAgent(null)}
        />
      )}
      {seedOpen && <SeedDialog onSeed={handleRunDemo} onClose={() => setSeedOpen(false)} />}

      {/* In the page flow at its end, on the left: buttons are on the right, and clicks pass through */}
      <div className="pw-toasts" role="status">
        {toasts.map((t) => (
          <div key={t.id} className="pw-toast">
            <strong>{t.title}</strong>
            {t.description && <div>{t.description}</div>}
          </div>
        ))}
      </div>
    </Box>
  );
}
