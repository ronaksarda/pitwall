import React from 'react';
import { Box, Inline, Text } from '@atlaskit/primitives';
import Heading from '@atlaskit/heading';
import { token } from '@atlaskit/tokens';

export function TelemetryChart({ events = [] }) {
  const bins = 24;
  const now = Date.now();
  const windowMs = 60 * 60_000; // last 60 minutes in 2.5m bins
  const binMs = windowMs / bins;

  const counts = Array.from({ length: bins }, () => ({ ok: 0, flagged: 0 }));
  for (const ev of events) {
    const ts = Number(ev.ts || 0);
    const age = now - ts;
    if (age >= 0 && age <= windowMs) {
      const idx = Math.min(bins - 1, Math.max(0, bins - 1 - Math.floor(age / binMs)));
      if (ev.verdict === 'GREEN') counts[idx].ok += 1;
      else counts[idx].flagged += 1;
    }
  }

  // If no events in last 60m, bucket all 24h events across 24 hourly bins
  const use24h = counts.every((c) => c.ok === 0 && c.flagged === 0) && events.length > 0;
  if (use24h) {
    const hourMs = 60 * 60_000;
    for (const ev of events) {
      const age = now - Number(ev.ts || 0);
      if (age >= 0 && age <= 24 * hourMs) {
        const idx = Math.min(bins - 1, Math.max(0, bins - 1 - Math.floor(age / hourMs)));
        if (ev.verdict === 'GREEN') counts[idx].ok += 1;
        else counts[idx].flagged += 1;
      }
    }
  }

  const maxTotal = Math.max(1, ...counts.map((c) => c.ok + c.flagged));
  const svgW = 480;
  const svgH = 72;
  const barW = 14;
  const gap = (svgW - bins * barW) / (bins - 1);

  return (
    <Box
      padding="space.150"
      style={{
        backgroundColor: token('elevation.surface'),
        border: `1px solid ${token('color.border')}`,
        borderRadius: token('border.radius', '4px'),
      }}
    >
      <Inline spread="space-between" alignBlock="center">
        <Heading size="xsmall">
          {use24h ? 'Agent edits per hour (last 24h)' : 'Agent edits per 2.5m bin (last 60m)'}
        </Heading>
        <Text size="small" color="color.text.subtle" className="pw-tabular">
          Peak {maxTotal}
        </Text>
      </Inline>
      <svg
        width="100%"
        height={svgH}
        viewBox={`0 0 ${svgW} ${svgH}`}
        preserveAspectRatio="none"
        role="img"
        aria-label="Agent edit telemetry rate chart"
        style={{ marginTop: '6px', display: 'block' }}
      >
        <line x1="0" y1={svgH / 2} x2={svgW} y2={svgH / 2} stroke="var(--ds-border)" strokeDasharray="3 3" />
        <line x1="0" y1={svgH - 1} x2={svgW} y2={svgH - 1} stroke="var(--ds-border)" />
        {counts.map((c, i) => {
          const total = c.ok + c.flagged;
          const x = i * (barW + gap);
          const okH = (c.ok / maxTotal) * (svgH - 8);
          const flH = (c.flagged / maxTotal) * (svgH - 8);
          return (
            <g key={i}>
              <title>{`Bin ${i + 1}: ${c.ok} clean, ${c.flagged} flagged`}</title>
              {total === 0 ? (
                <rect x={x} y={svgH - 3} width={barW} height={2} rx="1" fill="var(--ds-background-neutral)" />
              ) : (
                <>
                  {c.ok > 0 && (
                    <rect
                      x={x}
                      y={svgH - 2 - okH - flH}
                      width={barW}
                      height={okH}
                      rx="1"
                      fill="var(--ds-background-success-bold)"
                    />
                  )}
                  {c.flagged > 0 && (
                    <rect
                      x={x}
                      y={svgH - 2 - flH}
                      width={barW}
                      height={flH}
                      rx="1"
                      fill="var(--ds-background-danger-bold)"
                    />
                  )}
                </>
              )}
            </g>
          );
        })}
      </svg>
    </Box>
  );
}
