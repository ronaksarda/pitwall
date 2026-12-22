import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { shortcutKey } from '../static/race-control/src/shortcuts.js';
import { formatTime, localizeTimes } from '../static/race-control/src/time.js';
import { errorText } from '../static/race-control/src/errors.js';
import { errorText as errorTextUiKit } from '../src/frontend/errors.js';

describe('error text', () => {
  it('drops the words Forge adds, and falls back when there is no message', () => {
    for (const text of [errorText, errorTextUiKit]) {
      assert.equal(text(new Error('There was an error invoking the function - Choose a project.')), 'Choose a project.');
      assert.equal(text(new Error('Choose a project.'), 'Failed.'), 'Choose a project.');
      assert.equal(text(undefined, 'Failed.'), 'Failed.');
    }
  });
});

describe('shortcuts', () => {
  const doc = (dialog) => ({ querySelector: () => dialog });
  const press = (over = {}, dialog = null) => shortcutKey({ key: 'A', target: { tagName: 'BODY' }, ...over }, doc(dialog));

  it('fire on the page, but not while typing, with a modifier, or with a dialog open', () => {
    assert.equal(press(), 'a');
    for (const tagName of ['INPUT', 'TEXTAREA', 'SELECT']) assert.equal(press({ target: { tagName } }), null);
    assert.equal(press({ target: { tagName: 'DIV', isContentEditable: true } }), null);
    assert.equal(press({ ctrlKey: true }), null);
    assert.equal(press({}, {}), null);
  });
});

describe('times', () => {
  it('are local, and also inside a report', () => {
    const now = Date.now();
    assert.equal(formatTime(now), new Date(now).toLocaleTimeString());
    assert.equal(formatTime(null), '-');
    assert.equal(localizeTimes(`at ${new Date(now).toISOString()}.`), `at ${formatTime(now)}.`);
  });
});
