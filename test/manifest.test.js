import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// forge deploy rejects a longer description, and no other local check notices
const MAX_DESCRIPTION = 255;

describe('manifest', () => {
  it('keeps every description within the Forge limit', () => {
    const text = readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8');
    const found = [...text.matchAll(/^( *)(?:- )?description: *(.*(?:\r?\n\1 +\S.*)*)/gm)].map((m) => m[2].replace(/\s+/g, ' ').trim());
    assert.ok(found.length > 20);
    assert.deepEqual(found.filter((d) => d.length > MAX_DESCRIPTION), []);
  });
});
