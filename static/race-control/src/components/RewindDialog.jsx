import React, { useEffect, useState } from 'react';
import { invoke } from '@forge/bridge';
import { errorText } from '../errors';
import { Stack, Inline, Text } from '@atlaskit/primitives';
import Button, { ButtonGroup } from '@atlaskit/button';
import SectionMessage from '@atlaskit/section-message';
import Modal, { ModalBody, ModalFooter, ModalHeader, ModalTitle } from '@atlaskit/modal-dialog';
import { WorkItemFacts } from './WorkItemFacts';

const WINDOWS = [[15, 'Last 15 minutes'], [60, 'Last hour'], [1440, 'Last 24 hours']];
const KIND_LABEL = { changed: 'kept', cannot: 'cannot be undone', pitlane: 'Pit Lane change, stays' };
const edits = (n) => `${n} edit${n === 1 ? '' : 's'}`;

function WorkItem({ item, fields, kept, included, isDisabled, onToggle }) {
  return (
    <div className="pw-work-item">
      <Inline space="space.100" alignBlock="center" shouldWrap>
        {fields.length > 0 ? (
          <label>
            <input type="checkbox" checked={included} disabled={isDisabled} onChange={onToggle} />{' '}
            <strong className="pw-tabular">{item.issueKey}</strong>
          </label>
        ) : <strong className="pw-tabular">{item.issueKey}</strong>}
        {item.care.length > 0 && <Text size="small" weight="semibold">Take care: {item.care.join(', ')}</Text>}
        {!included && <Text size="small">Left out</Text>}
      </Inline>
      <WorkItemFacts facts={item} />
      {fields.map((f) => (
        <div key={f.field} className="pw-diff-row">
          <span>{f.field}</span>
          <span className="pw-diff-from" title={f.now ?? ''}>{f.now || '(empty)'}</span>
          <span role="img" aria-label="back to">→</span>
          <span className="pw-diff-to" title={f.after ?? ''}>{f.after || '(empty)'}</span>
          {f.edits > 1 && <span>{edits(f.edits)}</span>}
        </div>
      ))}
      {kept.map((k) => (
        <Text key={k.eventId} size="small">{k.field}, {KIND_LABEL[k.kind]}: {k.detail}</Text>
      ))}
    </div>
  );
}

export function RewindDialog({ agentKey, agentName, onStarted, onClose }) {
  const [range, setRange] = useState({ sinceMinutes: 60, before: null });
  const [preview, setPreview] = useState(null);
  const [leftOut, setLeftOut] = useState([]);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let current = true; // a slow answer for another time range must not replace this one
    setPreview(null);
    setLeftOut([]);
    setError(null);
    invoke('previewRewind', { agentKey, ...range })
      .then((res) => current && setPreview(res))
      .catch((err) => current && setError(errorText(err, 'Preview failed.')));
    return () => { current = false; };
  }, [agentKey, range]);

  const confirm = async () => {
    setBusy(true);
    try {
      onStarted(await invoke('confirmRewind', { previewId: preview.previewId, leftOut }));
    } catch (err) {
      setError(errorText(err, 'Rewind could not start.'));
      setPreview(null);
      setBusy(false);
    }
  };

  const toggle = (key) => setLeftOut((prev) => (prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]));

  const counts = preview?.counts;
  const never = preview ? preview.never.reduce((sum, n) => sum + n.count, 0) : 0;
  const excluded = preview ? preview.fields.filter((f) => leftOut.includes(f.issueKey)).reduce((sum, f) => sum + f.edits, 0) : 0;
  const undo = counts ? counts.undo - excluded : 0;
  const stays = counts ? counts.changed + counts.cannot + counts.pitlane + never + excluded : 0;

  return (
    <Modal onClose={onClose} width="large">
      <ModalHeader>
        <ModalTitle>Rewind {agentName}</ModalTitle>
      </ModalHeader>
      <ModalBody>
        <Stack space="space.150">
          <Inline><ButtonGroup>
            {WINDOWS.map(([minutes, label]) => (
              <Button
                key={minutes}
                aria-pressed={range.sinceMinutes === minutes}
                isSelected={range.sinceMinutes === minutes}
                isDisabled={busy}
                onClick={() => setRange({ sinceMinutes: minutes, before: null })}
              >
                {label}
              </Button>
            ))}
          </ButtonGroup></Inline>

          {error && <SectionMessage appearance="error" title="Rewind"><Text>{error}</Text></SectionMessage>}
          {!preview && !error && <Text>Comparing its edits with Jira...</Text>}

          {preview && (
            <>
              <div role="status">
                <Text weight="bold">{undo} will be undone, {stays} kept. Nothing has been changed yet.</Text>
              </div>
              {(preview.older || range.before) && (
                <Inline space="space.100" alignBlock="center" shouldWrap>
                  <Text>{range.before ? 'You are looking at older edits.' : 'This page covers the newest 300 edits that could be undone.'}</Text>
                  {preview.older && (
                    <Button spacing="compact" isDisabled={busy} onClick={() => setRange((r) => ({ ...r, before: preview.older }))}>Show older edits</Button>
                  )}
                  {range.before && (
                    <Button spacing="compact" isDisabled={busy} onClick={() => setRange((r) => ({ ...r, before: null }))}>Back to the newest</Button>
                  )}
                </Inline>
              )}
              {never > 0 && (
                <Text>
                  {edits(never)} of a kind that cannot be undone: {preview.never.map((n) => `${n.count} ${n.field === 'issue' ? 'issue created or deleted' : n.field}`).join(', ')}.
                </Text>
              )}
              {preview.morePitlane && <Text>Only the newest 300 Pit Lane changes are listed.</Text>}
              {counts.hidden > 0 && (
                <Text>{edits(counts.hidden)} on work items you cannot browse, or that were deleted, will not be touched.</Text>
              )}
              {preview.items.length > 0 && (
                <Text size="small" color="color.text.subtle">
                  Listed first: work items that are Done, are in a released or dated release, or block other work. The more of these apply, the higher the work item. Untick one to leave it out.
                </Text>
              )}

              {preview.items.map((item) => (
                <WorkItem
                  key={item.issueKey}
                  item={item}
                  fields={preview.fields.filter((f) => f.issueKey === item.issueKey)}
                  kept={preview.kept.filter((k) => k.issueKey === item.issueKey)}
                  included={!leftOut.includes(item.issueKey)}
                  isDisabled={busy}
                  onToggle={() => toggle(item.issueKey)}
                />
              ))}

              <Text size="small" color="color.text.subtle">
                Each field is checked again just before it is undone, and left alone if it changed. Edits logged after this preview are not touched.
                A status change also needs a transition back in the workflow.
              </Text>
            </>
          )}
        </Stack>
      </ModalBody>
      <ModalFooter>
        <Button appearance="subtle" onClick={onClose}>Cancel</Button>
        <Button appearance="warning" isDisabled={busy || undo === 0} onClick={confirm}>
          {busy ? 'Starting...' : `Undo ${edits(undo)}`}
        </Button>
      </ModalFooter>
    </Modal>
  );
}
