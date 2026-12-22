import React, { useEffect, useState } from 'react';
import { invoke } from '@forge/bridge';
import { errorText } from '../errors';
import { Stack, Text } from '@atlaskit/primitives';
import Button from '@atlaskit/button';
import Modal, { ModalBody, ModalFooter, ModalHeader, ModalTitle } from '@atlaskit/modal-dialog';

export function SeedDialog({ onSeed, onClose }) {
  const [projects, setProjects] = useState(null);
  const [projectId, setProjectId] = useState('');
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    invoke('demoProjects')
      .then((res) => {
        setProjects(res.projects);
        setProjectId(res.projects[0]?.id || '');
      })
      .catch((err) => setError(errorText(err, 'Could not list projects.')));
  }, []);

  const project = projects?.find((p) => p.id === projectId);
  const seed = async () => {
    setBusy(true);
    await onSeed(projectId);
  };

  return (
    <Modal onClose={onClose}>
      <ModalHeader>
        <ModalTitle>{project ? `Create the demo in ${project.name} (${project.key})?` : 'Create the demo'}</ModalTitle>
      </ModalHeader>
      <ModalBody>
        <Stack space="space.150">
          {error && <Text color="color.text.danger">{error}</Text>}
          {!projects && !error && <Text>Loading your projects...</Text>}
          {projects?.length === 0 && <Text>No project you can browse has a standard issue type.</Text>}
          {projects?.length > 0 && (
            <div>
              <label htmlFor="pw-demo-project">Project</label>
              <select id="pw-demo-project" className="pw-textarea" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
                {projects.map((p) => <option key={p.id} value={p.id}>{p.name} ({p.key})</option>)}
              </select>
            </div>
          )}
          <Text>
            This creates nine real issues titled "[Pit Wall demo] ..." and edits only those. Some are assigned
            to you, so Jira may notify you, and automation rules in the project may react to them. Reset demo deletes them.
          </Text>
        </Stack>
      </ModalBody>
      <ModalFooter>
        <Button appearance="subtle" onClick={onClose}>Cancel</Button>
        <Button appearance="primary" isDisabled={busy || !project} onClick={seed}>Create nine issues</Button>
      </ModalFooter>
    </Modal>
  );
}
