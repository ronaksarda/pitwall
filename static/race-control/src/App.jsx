import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { invoke, realtime } from '@forge/bridge';
import { Box, Stack, Inline, Text } from '@atlaskit/primitives';
import EmptyState from '@atlaskit/empty-state';
import SectionMessage from '@atlaskit/section-message';
import Button, { ButtonGroup } from '@atlaskit/button';
import { FlagGroup, AutoDismissFlag } from '@atlaskit/flag';
import { token } from '@atlaskit/tokens';
import { FlagBanner } from './components/FlagBanner';
import { TimingTower } from './components/TimingTower';
import { TelemetryChart } from './components/TelemetryChart';
import { TelemetryFeed } from './components/TelemetryFeed';
import { ReviewQueue } from './components/ReviewQueue';
import { AgentPanel } from './components/AgentPanel';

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
          <Text>{this.state.err.message}</Text>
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
      setFeed(fRes?.events || []);
      setQueue(qRes || { held: [], violations: [], resolved: [] });
      setIsAdmin(Boolean(pRes?.isAdmin));
      setError(null);
    } catch (err) {
      setError(err?.message || 'Could not load telemetry. Check Jira connection and retry.');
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
      pushToast('Action blocked', err?.message || 'Permission check failed.');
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
      pushToast('Revert failed', err?.message || 'Permission check failed.');
    }
  };

  const handleBlackFlag = async (agentKey) => {
    try {
      await invoke('blackFlag', { agentName: agentKey, reason: 'Suspended from Race Control' });
      pushToast(`Black-flagged ${agentKey}`);
      await refresh();
    } catch (err) {
      pushToast('Admin required', err?.message);
    }
  };

  const handleRestore = async (agentKey) => {
    try {
      await invoke('restore', { agentName: agentKey });
      pushToast(`Restored ${agentKey} to Green`);
      await refresh();
    } catch (err) {
      pushToast('Admin required', err?.message);
    }
  };

  const handleToggleBlackFlagAll = async () => {
    try {
      const res = await invoke('blackFlagAll', { enabled: !blackFlagAll });
      setBlackFlagAll(Boolean(res?.blackFlagAll));
      pushToast(res?.blackFlagAll ? 'Red Flag active: all agents suspended' : 'Red Flag lifted');
      await refresh();
    } catch (err) {
      pushToast('Admin required', err?.message);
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
      pushToast('Export failed', err?.message);
    }
  };

  const handleRunDemo = async () => {
    setBusyDemo(true);
    try {
      const res = await invoke('runDemo', { scene: 'all' });
      pushToast('Demo running', res?.message);
    } catch (err) {
      pushToast('Demo failed', err?.message);
    } finally {
      await refresh(); // also after a failure: some issues may exist and need Reset
      setBusyDemo(false);
    }
  };

  const handleResetDemo = async () => {
    setBusyDemo(true);
    try {
      const res = await invoke('runDemo', { scene: 'reset' });
      pushToast('Demo reset', res?.message);
    } catch (err) {
      pushToast('Reset failed', err?.message || 'Could not reset demo.');
    } finally {
      await refresh(); // also after a failure: some issues may exist and need Reset
      setBusyDemo(false);
    }
  };

  const hasBlack = blackFlagAll || tower.some((r) => r.flag === 'BLACK');
  const hasYellow = queue.held.length > 0 || tower.some((r) => r.flag === 'YELLOW' || r.flag === 'RED');
  const sessionFlag = hasBlack ? 'BLACK' : hasYellow ? 'YELLOW' : 'GREEN';
  const latestTs = feed[0]?.ts ? Number(feed[0].ts) : null;
  const showReceipt = receipt && receipt.id !== dismissedReceipt && Date.now() - receipt.at < 3600_000;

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
          isAdmin={isAdmin}
          blackFlagAll={blackFlagAll}
          busyDemo={busyDemo}
          onToggleBlackFlagAll={handleToggleBlackFlagAll}
          onExportCsv={handleExportCsv}
          onRunDemo={handleRunDemo}
          onResetDemo={handleResetDemo}
          onRefresh={refresh}
        />
      </PanelBoundary>

      {showReceipt && (
        <Box paddingBlockEnd="space.200">
          <SectionMessage appearance={receipt.keptCount ? 'warning' : 'success'} title={`${receipt.agentKey}: ${receipt.summary}`}>
            <Text>
              Black-flag sweep of direct edits from the last 60 minutes, {new Date(receipt.at).toLocaleTimeString()}, triggered by {receipt.by}.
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

      {!loading && tower.length === 0 && feed.length === 0 ? (
        <EmptyState
          header="Track is clear. No agent activity in the last 24h."
          description="Connect Rovo, Jira Automation, or MCP to start capturing live agent telemetry."
          primaryAction={
            isAdmin ? (
              <Button appearance="subtle" isDisabled={busyDemo} onClick={handleRunDemo}>
                {busyDemo ? 'Seeding...' : 'Seed demo'}
              </Button>
            ) : null
          }
        />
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
              <Button appearance={laneFilter === 'trackwatch' ? 'primary' : 'default'} onClick={() => setLaneFilter('trackwatch')}>Track Watch</Button>
            </ButtonGroup>
            <Button appearance={flaggedOnly ? 'warning' : 'default'} onClick={() => setFlaggedOnly((v) => !v)}>
              {flaggedOnly ? 'Flagged only: ON' : 'Flagged only'}
            </Button>
          </Inline>

          <div className={`pw-cockpit-grid${selectedAgent ? ' has-agent' : ''}`}>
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
              <PanelBoundary>
                <AgentPanel
                  agentKey={selectedAgent}
                  totals={tower.find((r) => r.agentKey === selectedAgent)}
                  data={agentData}
                  isAdmin={isAdmin}
                  onBlackFlag={handleBlackFlag}
                  onRestore={handleRestore}
                  onRevert={handleRevert}
                  onGenerateReport={(key) => invoke('stewardReport', { agentKey: key })}
                  onClose={() => setSelectedAgent(null)}
                />
              </PanelBoundary>
            )}

            <div className="pw-cockpit-full">
              <PanelBoundary>
                <ReviewQueue queue={queue} onDecide={handleDecide} onRevert={handleRevert} />
              </PanelBoundary>
            </div>
          </div>
        </Stack>
      )}

      <FlagGroup onDismissed={(id) => setToasts((prev) => prev.filter((t) => t.id !== id))}>
        {toasts.map((t) => (
          <AutoDismissFlag key={t.id} id={t.id} title={t.title} description={t.description} />
        ))}
      </FlagGroup>
    </Box>
  );
}
