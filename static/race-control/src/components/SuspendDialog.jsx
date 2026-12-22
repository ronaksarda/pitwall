import React from 'react';
import { Stack, Text } from '@atlaskit/primitives';
import Button from '@atlaskit/button';
import Modal, { ModalBody, ModalFooter, ModalHeader, ModalTitle } from '@atlaskit/modal-dialog';

// Over limit is set by Pit Wall and only flags direct edits. Enforcing it makes it the admin's own suspension.
export function SuspendDialog({ agentName, isOverLimit, onConfirm, onClose }) {
  return (
    <Modal onClose={onClose}>
      <ModalHeader>
        <ModalTitle>{isOverLimit ? `Enforce the limit on ${agentName}?` : `Black-flag ${agentName}?`}</ModalTitle>
      </ModalHeader>
      <ModalBody>
        <Stack space="space.100">
          <Text>
            {isOverLimit
              ? 'This suspends the agent. From now on, each direct edit it makes is undone where possible, not only flagged. Its Pit Lane requests stay denied.'
              : 'From now on, its Pit Lane requests are denied, and each direct edit it makes is undone where possible.'}
          </Text>
          <Text>Nothing it did before is changed. Next, you can preview a Rewind of its earlier edits.</Text>
        </Stack>
      </ModalBody>
      <ModalFooter>
        <Button appearance="subtle" onClick={onClose}>Cancel</Button>
        <Button appearance="danger" onClick={onConfirm}>{isOverLimit ? 'Enforce' : 'Black flag'}</Button>
      </ModalFooter>
    </Modal>
  );
}
