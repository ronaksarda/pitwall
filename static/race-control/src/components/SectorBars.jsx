import React from 'react';
import Tooltip from '@atlaskit/tooltip';
import { Inline } from '@atlaskit/primitives';
import { token } from '@atlaskit/tokens';

function sectorBg(state) {
  if (state === 'RED') return token('color.background.danger.bold');
  if (state === 'YELLOW') return token('color.background.warning.bold');
  return token('color.background.success.bold');
}

const describe = (s) => `${s.name} rules: ${s.state === 'GREEN' ? 'none broken' : 'broken'} in the latest changes`;

export function SectorBars({ sectors = {} }) {
  const list = [
    { name: 'Scope', state: sectors.scope || 'GREEN' },
    { name: 'Fields', state: sectors.fields || 'GREEN' },
    { name: 'Rate', state: sectors.rate || 'GREEN' },
  ];

  return (
    <Inline space="space.050" alignBlock="center">
      {list.map((s) => (
        <Tooltip key={s.name} content={describe(s)}>
          <span
            role="img"
            aria-label={describe(s)}
            style={{
              width: '40px',
              height: '18px',
              borderRadius: '2px',
              border: `1px solid ${token('color.border')}`,
              backgroundColor: sectorBg(s.state),
              color: token(s.state === 'YELLOW' ? 'color.text.warning.inverse' : 'color.text.inverse'),
              fontSize: '10px',
              fontWeight: 700,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            {s.name}
          </span>
        </Tooltip>
      ))}
    </Inline>
  );
}
