import React, { useEffect, useState } from 'react';
import { invoke } from '@forge/bridge';
import { Stack, Inline, Text } from '@atlaskit/primitives';
import Heading from '@atlaskit/heading';
import Button, { ButtonGroup } from '@atlaskit/button';
import SectionMessage from '@atlaskit/section-message';
import Modal, { ModalBody, ModalFooter, ModalHeader, ModalTitle } from '@atlaskit/modal-dialog';

const WINDOWS = [[15, 'Last 15 minutes'], [60, 'Last hour'], [1440, 'Last 24 hours']];
const KEPT_GROUPS = [['changed', 'Kept: changed since'], ['cannot', 'Cannot be undone'], ['pitlane', 'Pit Lane changes, which stay']];
const LIST_LIMIT = 50;
const edits = (n) => `${n} edit${n === 1 ? '' : 's'}`;

export function RewindDialog({ agentKey, onStarted, onClose }) {
  const [sinceMinutes, setSinceMinutes] = useState(60);
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let current = true; // a slow answer for another time range must not replace this one
    setPreview(null);
    setError(null);
    invoke('previewRewind', { agentKey, sinceMinutes })
      .then((res) => current && setPreview(res))
      .catch((err) => current && setError(err?.message || 'Preview failed.'));
    return () => { current = false; };
  }, [agentKey, sinceMinutes]);

  const confirm = async () => {
    setBusy(true);
    try {
      onStarted(await invoke('confirmRewind', { previewId: preview.previewId }));
    } catch (err) {
      setError(err?.message || 'Rewind could not start.');
      setPreview(null);
      setBusy(false);
    }
  };

  const counts = preview?.counts;
  const stays = counts ? counts.changed + counts.cannot + counts.pitlane : 0;

  return (
    <Modal onClose={onClose} width="large">
      <ModalHeader>
        <ModalTitle>Rewind {agentKey}</ModalTitle>
      </ModalHeader>
      <ModalBody>
        <Stack space="space.150">
          <Inline><ButtonGroup>
            {WINDOWS.map(([minutes, label]) => (
              <Button key={minutes} aria-pressed={sinceMinutes === minutes} isSelected={sinceMinutes === minutes} isDisabled={busy} onClick={() => setSinceMinutes(minutes)}>
                {label}
              </Button>
            ))}
          </ButtonGroup></Inline>

          {error && <SectionMessage appearance="error" title="Rewind"><Text>{error}</Text></SectionMessage>}
          {!preview && !error && <Text>Comparing its edits with Jira...</Text>}

          {preview && (
            <>
              <div role="status">
                <Text weight="bold">{counts.undo} will be undone, {stays} kept. Nothing has been changed yet.</Text>
              </div>
              {preview.truncated && (
                <SectionMessage appearance="warning" title="Not everything is shown">
                  <Text>This covers the newest 300 direct edits and the newest 300 Pit Lane changes. Run Rewind again for older ones.</Text>
                </SectionMessage>
              )}
              {counts.hidden > 0 && (
                <Text color="color.text.subtle">{edits(counts.hidden)} on issues you cannot browse, or that were deleted, will not be touched.</Text>
              )}

              {preview.fields.length > 0 && (
                <Stack space="space.050">
                  <Heading size="xsmall">Will be undone ({counts.undo})</Heading>
                  {preview.fields.slice(0, LIST_LIMIT).map((f) => (
                    <div key={`${f.issueKey} ${f.field}`} className="pw-diff-row">
                      <strong className="pw-tabular">{f.issueKey}</strong>
                      <span>{f.field}</span>
                      <span className="pw-diff-from" title={f.now ?? ''}>{f.now || '(empty)'}</span>
                      <span aria-label="back to">→</span>
                      <span className="pw-diff-to" title={f.after ?? ''}>{f.after || '(empty)'}</span>
                      {f.edits > 1 && <span>{edits(f.edits)}</span>}
                    </div>
                  ))}
                  {preview.fields.length > LIST_LIMIT && <Text size="small">{preview.fields.length - LIST_LIMIT} more fields not listed here</Text>}
                </Stack>
              )}

              {KEPT_GROUPS.filter(([kind]) => counts[kind] > 0).map(([kind, title]) => (
                <Stack key={kind} space="space.050">
                  <Heading size="xsmall">{title} ({counts[kind]})</Heading>
                  {preview.kept.filter((k) => k.kind === kind).slice(0, LIST_LIMIT).map((k) => (
                    <Text key={k.eventId} size="small">{k.issueKey} {k.field}: {k.detail}</Text>
                  ))}
                  {counts[kind] > LIST_LIMIT && <Text size="small">{counts[kind] - LIST_LIMIT} more not listed here</Text>}
                </Stack>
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
        <Button appearance="warning" isDisabled={busy || !preview?.previewId} onClick={confirm}>
          {busy ? 'Starting...' : `Undo ${edits(counts?.undo ?? 0)}`}
        </Button>
      </ModalFooter>
    </Modal>
  );
}
