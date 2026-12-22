import React, { useEffect, useState } from 'react';
import { Box, Stack, Inline, Text } from '@atlaskit/primitives';
import Heading from '@atlaskit/heading';
import { token } from '@atlaskit/tokens';
import { FlagBadge, SimulatedLozenge } from './FlagBadge';
import { SectorBars } from './SectorBars';

function formatAgo(ts, now) {
  if (!ts) return '-';
  const sec = Math.max(0, Math.floor((now - ts) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  return `${Math.floor(min / 60)}h`;
}

export function TimingTower({ rows = [], selectedAgent, onSelectAgent, loading }) {
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  return (
    <Box
      padding="space.150"
      style={{
        backgroundColor: token('elevation.surface'),
        border: `1px solid ${token('color.border')}`,
        borderRadius: token('border.radius', '4px'),
      }}
    >
      <Stack space="space.075">
        <Inline spread="space-between" alignBlock="center">
          <Heading size="small">Timing Tower</Heading>
          <Text size="small" color="color.text.subtle" className="pw-tabular">
            {rows.length} active
          </Text>
        </Inline>

        <div className="pw-tower-grid pw-tower-header">
          <span>POS</span>
          <span>AGENT</span>
          <span>SECTORS</span>
          <span>CHG</span>
          <span>VIO</span>
          <span>FLAG</span>
        </div>

        {loading && rows.length === 0 ? (
          <Stack space="space.075">
            <div className="pw-skeleton" />
            <div className="pw-skeleton" />
            <div className="pw-skeleton" />
          </Stack>
        ) : rows.length === 0 ? (
          <Box padding="space.150">
            <Text color="color.text.subtle">No agents on track in the last 24h.</Text>
          </Box>
        ) : (
          <div>
            {rows.map((r, idx) => {
              const isSelected = selectedAgent === r.agentKey;
              const isBlack = r.flag === 'BLACK';
              return (
                <div
                  key={r.agentKey}
                  role="button"
                  tabIndex={0}
                  data-flag={r.flag}
                  className="pw-tower-grid pw-tower-row"
                  onClick={() => onSelectAgent(r.agentKey)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onSelectAgent(r.agentKey);
                    }
                  }}
                  style={{
                    backgroundColor: isSelected
                      ? token('color.background.selected')
                      : token('elevation.surface'),
                    outline: isSelected ? `1px solid ${token('color.border.selected')}` : 'none',
                  }}
                >
                  <Text className="pw-tabular" weight="bold">
                    {isBlack ? 'DSQ' : `P${idx + 1}`}
                  </Text>
                  <Stack space="space.025">
                    <Inline space="space.075" alignBlock="center">
                      <Text weight="semibold">{r.displayName}</Text>
                      <SimulatedLozenge show={r.simulated} />
                    </Inline>
                    <Text size="small" color="color.text.subtle" className="pw-tabular">
                      {r.lastAction} · {formatAgo(r.lastTs, now)}
                    </Text>
                  </Stack>
                  <SectorBars sectors={r.sectors} />
                  <Text className="pw-tabular" weight="semibold">{r.changes}</Text>
                  <Text
                    className="pw-tabular"
                    weight="bold"
                    color={r.violations > 0 ? 'color.text.danger' : 'color.text.subtle'}
                  >
                    {r.violations}
                  </Text>
                  <FlagBadge flag={r.flag} />
                </div>
              );
            })}
          </div>
        )}
      </Stack>
    </Box>
  );
}
