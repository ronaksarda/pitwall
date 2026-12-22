import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Heading,
  Text,
  Stack,
  Inline,
  DynamicTable,
  Lozenge,
  Toggle,
  SectionMessage,
  Textfield,
  Button,
  Select,
} from '@forge/react';
import { invoke } from '@forge/bridge';

const AdminPage = () => {
  const [policies, setPolicies] = useState([]);
  const [registry, setRegistry] = useState({});
  const [settings, setSettings] = useState({ blackFlagAll: false, logHumans: false, enableSessionsSignal: true });
  const [agentKey, setAgentKey] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [trust, setTrust] = useState({ label: 'rookie', value: 'rookie' });
  const [ruleId, setRuleId] = useState('');
  const [ruleName, setRuleName] = useState('');
  const [ruleType, setRuleType] = useState({ label: 'field_guard', value: 'field_guard' });
  const [ruleTarget, setRuleTarget] = useState('priority, assignee');
  const [ruleProjects, setRuleProjects] = useState('*');
  const [msg, setMsg] = useState(null);

  const load = async () => {
    try {
      const [pRes, rRes, sRes] = await Promise.all([
        invoke('getPolicies'),
        invoke('getRegistry'),
        invoke('getSettings'),
      ]);
      setPolicies(pRes?.policies || []);
      setRegistry(rRes?.registry || {});
      setSettings(sRes || { blackFlagAll: false, logHumans: false, enableSessionsSignal: true });
    } catch (err) {
      setMsg({ type: 'error', text: err?.message || 'Failed to load Stewards Room.' });
    }
  };

  useEffect(() => {
    load();
  }, []);

  const togglePolicy = async (p) => {
    try {
      const res = await invoke('savePolicy', { id: p.id, enabled: !p.enabled });
      setPolicies(res?.policies || []);
      setMsg({ type: 'success', text: `Policy "${p.name || p.id}" ${!p.enabled ? 'enabled' : 'disabled'}.` });
    } catch (err) {
      setMsg({ type: 'error', text: err?.message || 'Permission required to edit policies.' });
    }
  };

  const addPolicy = async () => {
    const id = ruleId.trim().toLowerCase().replace(/[^a-z0-9-]/g, '-');
    if (!id) return;
    const type = ruleType?.value || 'field_guard';
    const projects = ruleProjects.split(',').map((s) => s.trim()).filter(Boolean);
    const items = ruleTarget.split(',').map((s) => s.trim()).filter(Boolean);
    const policy = {
      id,
      name: ruleName.trim() || id,
      type,
      enabled: true,
      match: { agents: ['*'], projects: projects.length ? projects : ['*'] },
      action: type === 'project_scope' || type === 'bulk_delete_guard' ? 'REVERT' : 'HOLD',
      severity: type === 'project_scope' || type === 'bulk_delete_guard' ? 'RED' : 'YELLOW',
      ...(type === 'field_guard' ? { fields: items } : {}),
      ...(type === 'transition_guard' ? { statuses: items } : {}),
      ...(type === 'rate_limit' ? { limit: parseInt(ruleTarget, 10) || 6, windowMinutes: 1 } : {}),
    };
    try {
      const res = await invoke('savePolicy', policy);
      setPolicies(res?.policies || []);
      setRuleId('');
      setRuleName('');
      setMsg({ type: 'success', text: `Saved policy "${policy.name}".` });
    } catch (err) {
      setMsg({ type: 'error', text: err?.message || 'Failed to save policy.' });
    }
  };

  const removePolicy = async (id) => {
    try {
      const res = await invoke('deletePolicy', { id });
      setPolicies(res?.policies || []);
      setMsg({ type: 'success', text: `Deleted policy "${id}".` });
    } catch (err) {
      setMsg({ type: 'error', text: err?.message || 'Failed to delete policy.' });
    }
  };

  const updateSetting = async (patch, label) => {
    try {
      const res = await invoke('saveSettings', patch);
      setSettings(res);
      setMsg({ type: 'warning', text: label });
    } catch (err) {
      setMsg({ type: 'error', text: err?.message || 'Admin permission required.' });
    }
  };

  const addAgent = async () => {
    if (!agentKey.trim()) return;
    try {
      const res = await invoke('saveRegistry', {
        agentKey: agentKey.trim(),
        displayName: displayName.trim() || agentKey.trim(),
        trust: trust?.value || 'rookie',
      });
      setRegistry(res?.registry || {});
      setAgentKey('');
      setDisplayName('');
      setMsg({ type: 'success', text: 'Agent registered.' });
    } catch (err) {
      setMsg({ type: 'error', text: err?.message || 'Failed to register agent.' });
    }
  };

  const removeAgent = async (key) => {
    try {
      const res = await invoke('deleteRegistry', { agentKey: key });
      setRegistry(res?.registry || {});
      setMsg({ type: 'success', text: `Removed ${key} from registry.` });
    } catch (err) {
      setMsg({ type: 'error', text: err?.message || 'Failed to remove agent.' });
    }
  };

  const policyRows = policies.map((p) => ({
    key: p.id,
    cells: [
      { key: 'name', content: p.name || p.id },
      { key: 'type', content: p.type },
      { key: 'scope', content: (p.match?.projects || ['*']).join(', ') },
      { key: 'severity', content: <Lozenge appearance={p.severity === 'RED' ? 'removed' : 'moved'}>{p.severity}</Lozenge> },
      { key: 'action', content: p.action },
      { key: 'enabled', content: <Toggle isChecked={Boolean(p.enabled)} onChange={() => togglePolicy(p)} /> },
      { key: 'del', content: <Button appearance="subtle" spacing="compact" onClick={() => removePolicy(p.id)}>Delete</Button> },
    ],
  }));

  const regRows = Object.entries(registry).map(([k, v]) => ({
    key: k,
    cells: [
      { key: 'id', content: k },
      { key: 'name', content: v.displayName || k },
      { key: 'trust', content: <Lozenge>{v.trust || 'rookie'}</Lozenge> },
      { key: 'actions', content: <Button appearance="subtle" spacing="compact" onClick={() => removeAgent(k)}>Remove</Button> },
    ],
  }));

  return (
    <Stack space="space.300">
      <Heading as="h1">Stewards' Room</Heading>
      {msg && (
        <SectionMessage appearance={msg.type === 'error' ? 'error' : msg.type === 'warning' ? 'warning' : 'confirmation'}>
          <Text>{msg.text}</Text>
        </SectionMessage>
      )}

      <Stack space="space.150">
        <Heading as="h2">Site Controls & Attribution</Heading>
        {settings.blackFlagAll && (
          <SectionMessage appearance="error">
            <Text>Site-wide Red Flag is active: all agents are suspended across Pit Lane and Track Watch.</Text>
          </SectionMessage>
        )}
        <Inline space="space.200" alignBlock="center">
          <Toggle
            isChecked={Boolean(settings.blackFlagAll)}
            onChange={() =>
              updateSetting(
                { blackFlagAll: !settings.blackFlagAll },
                !settings.blackFlagAll ? 'RED FLAG: All agents suspended.' : 'All agents restored.'
              )
            }
          />
          <Text weight="bold">Black-flag all agents</Text>
        </Inline>
        <Inline space="space.200" alignBlock="center">
          <Toggle
            isChecked={Boolean(settings.enableSessionsSignal)}
            onChange={() =>
              updateSetting({ enableSessionsSignal: !settings.enableSessionsSignal }, 'Updated Rovo sessions signal.')
            }
          />
          <Text>Enable Rovo Agent Sessions attribution signal</Text>
        </Inline>
        <Inline space="space.200" alignBlock="center">
          <Toggle
            isChecked={Boolean(settings.logHumans)}
            onChange={() => updateSetting({ logHumans: !settings.logHumans }, 'Updated human logging setting.')}
          />
          <Text>Log human edits in Telemetry Feed</Text>
        </Inline>
      </Stack>

      <Stack space="space.150">
        <Heading as="h2">Policies</Heading>
        <Inline space="space.100" alignBlock="end">
          <Textfield name="ruleId" placeholder="Rule ID (e.g. prod-lock)" value={ruleId} onChange={(e) => setRuleId(e.target.value)} />
          <Textfield name="ruleName" placeholder="Rule name" value={ruleName} onChange={(e) => setRuleName(e.target.value)} />
          <Select
            options={[
              { label: 'field_guard', value: 'field_guard' },
              { label: 'project_scope', value: 'project_scope' },
              { label: 'transition_guard', value: 'transition_guard' },
              { label: 'rate_limit', value: 'rate_limit' },
              { label: 'bulk_delete_guard', value: 'bulk_delete_guard' },
            ]}
            value={ruleType}
            onChange={setRuleType}
          />
          <Textfield name="ruleProjects" placeholder="Projects (* or SCRUM,FIN)" value={ruleProjects} onChange={(e) => setRuleProjects(e.target.value)} />
          <Textfield name="ruleTarget" placeholder="Fields / Statuses / Rate N" value={ruleTarget} onChange={(e) => setRuleTarget(e.target.value)} />
          <Button appearance="primary" onClick={addPolicy}>Add / Update rule</Button>
        </Inline>
        <DynamicTable
          head={{
            cells: [
              { key: 'name', content: 'Rule' },
              { key: 'type', content: 'Type' },
              { key: 'scope', content: 'Projects' },
              { key: 'severity', content: 'Flag' },
              { key: 'action', content: 'Action' },
              { key: 'enabled', content: 'Enabled' },
              { key: 'del', content: '' },
            ],
          }}
          rows={policyRows}
        />
      </Stack>

      <Stack space="space.150">
        <Heading as="h2">Agent Registry</Heading>
        <Inline space="space.100" alignBlock="end">
          <Textfield name="agentKey" placeholder="AccountId or agent slug" value={agentKey} onChange={(e) => setAgentKey(e.target.value)} />
          <Textfield name="displayName" placeholder="Display name" value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
          <Select
            options={[
              { label: 'rookie', value: 'rookie' },
              { label: 'pro', value: 'pro' },
              { label: 'champion', value: 'champion' },
            ]}
            value={trust}
            onChange={setTrust}
          />
          <Button appearance="primary" onClick={addAgent}>Register agent</Button>
        </Inline>
        <DynamicTable
          head={{
            cells: [
              { key: 'id', content: 'Key / AccountId' },
              { key: 'name', content: 'Display Name' },
              { key: 'trust', content: 'Trust' },
              { key: 'actions', content: '' },
            ],
          }}
          rows={regRows}
        />
      </Stack>
    </Stack>
  );
};

ForgeReconciler.render(<AdminPage />);
