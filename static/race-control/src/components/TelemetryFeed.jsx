import React from 'react';
import { Box, Stack, Inline, Text } from '@atlaskit/primitives';
import Heading from '@atlaskit/heading';
import Lozenge from '@atlaskit/lozenge';
import Button from '@atlaskit/button';
import Tooltip from '@atlaskit/tooltip';
import { token } from '@atlaskit/tokens';
import { FlagBadge, OutcomeLozenge, SimulatedLozenge } from './FlagBadge';

function formatClock(ts) {
  if (!ts) return '--:--:--';
  return new Date(Number(ts)).toISOString().slice(11, 19);
}

export function TelemetryFeed({ events = [], hasBlackFlag = false, onSelectAgent, onRevert }) {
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
          <Heading size="small">Telemetry Feed</Heading>
          <Text size="small" color="color.text.subtle" className="pw-tabular">
            Showing {events.length}
          </Text>
        </Inline>

        <div
          aria-live={hasBlackFlag ? 'assertive' : 'polite'}
          style={{ minHeight: '280px', maxHeight: '400px', overflowY: 'auto' }}
        >
          {events.length === 0 ? (
            <Text color="color.text.subtle">No telemetry events match the current filter.</Text>
          ) : (
            <div>
              {events.map((ev) => {
                const fromTxt = String(ev.from_str ?? ev.from_val ?? '(empty)');
                const toTxt = String(ev.to_str ?? ev.to_val ?? '(empty)');
                const canRevert = !ev.reverted && !['held', 'denied', 'blocked'].includes(ev.outcome) && ev.verdict !== 'GREEN' && ev.lane === 'trackwatch';
                return (
                  <div
                    key={ev.id}
                    className="pw-feed-row-grid"
                    style={{
                      backgroundColor:
                        ev.verdict === 'BLACK' || ev.verdict === 'RED'
                          ? token('color.background.danger')
                          : ev.verdict === 'YELLOW'
                            ? token('color.background.warning')
                            : 'transparent',
                    }}
                  >
                    <Text size="small" className="pw-tabular" color="color.text.subtle">
                      {formatClock(ev.ts)}
                    </Text>
                    <Lozenge appearance={ev.lane === 'pitlane' ? 'inprogress' : 'default'}>
                      {ev.lane === 'pitlane' ? 'PIT' : 'TRK'}
                    </Lozenge>
                    <Button
                      appearance="subtle-link"
                      spacing="none"
                      onClick={() => onSelectAgent && onSelectAgent(ev.agent_name || ev.actor_id)}
                    >
                      {ev.agent_name || ev.actor_id}
                    </Button>
                    <Text className="pw-tabular" weight="semibold">
                      {ev.issue_key}
                    </Text>
                    <Inline space="space.075" alignBlock="center">
                      <Text size="small" color="color.text.subtle">{ev.field_id}</Text>
                      <Tooltip content={fromTxt}>
                        <span className="pw-diff-from pw-tabular">{fromTxt}</span>
                      </Tooltip>
                      <Text size="small">→</Text>
                      <Tooltip content={toTxt}>
                        <span className="pw-diff-to pw-tabular">{toTxt}</span>
                      </Tooltip>
                    </Inline>
                    <Inline space="space.075" alignBlock="center">
                      <SimulatedLozenge show={ev.attribution_source === 'demo'} />
                      <OutcomeLozenge ev={ev} />
                      {canRevert && onRevert && (
                        <Button appearance="subtle" spacing="compact" onClick={() => onRevert(ev)}>
                          Revert
                        </Button>
                      )}
                      <FlagBadge flag={ev.verdict} />
                    </Inline>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </Stack>
    </Box>
  );
}
