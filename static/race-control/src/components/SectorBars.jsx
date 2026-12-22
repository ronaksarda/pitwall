import React from 'react';
import Tooltip from '@atlaskit/tooltip';
import { Inline } from '@atlaskit/primitives';
import { token } from '@atlaskit/tokens';

function sectorBg(state) {
  if (state === 'RED') return token('color.background.danger.bold');
  if (state === 'YELLOW') return token('color.background.warning.bold');
  return token('color.background.success.bold');
}

export function SectorBars({ sectors = { s1: 'GREEN', s2: 'GREEN', s3: 'GREEN' } }) {
  const list = [
    { key: 'S1', name: 'Scope', state: sectors.s1 || 'GREEN' },
    { key: 'S2', name: 'Fields', state: sectors.s2 || 'GREEN' },
    { key: 'S3', name: 'Rate', state: sectors.s3 || 'GREEN' },
  ];

  return (
    <Inline space="space.050" alignBlock="center">
      {list.map((s) => (
        <Tooltip key={s.key} content={`${s.key} ${s.name}: ${s.state}`}>
          <span
            aria-label={`${s.key} ${s.name}: ${s.state}`}
            style={{
              width: '28px',
              height: '18px',
              borderRadius: '2px',
              border: `1px solid ${token('color.border')}`,
              backgroundColor: sectorBg(s.state),
              color: token('color.text.inverse'),
              fontSize: '10px',
              fontWeight: 700,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            {s.key}
          </span>
        </Tooltip>
      ))}
    </Inline>
  );
}
