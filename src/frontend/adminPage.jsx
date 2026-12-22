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
import { errorText } from './errors';

const FLAG_ONLY = { label: 'Direct edits: flag only', value: 'HOLD' };
const UNDO = { label: 'Direct edits: undo automatically', value: 'REVERT' };

const AdminPage = () => {
  const [policies, setPolicies] = useState([]);
  const [registry, setRegistry] = useState({});
  const [settings, setSettings] = useState({ blackFlagAll: false, logHumans: false });
  const [agentKey, setAgentKey] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [allowedAccountId, setAllowedAccountId] = useState('');
  const [ruleId, setRuleId] = useState('');
  const [ruleName, setRuleName] = useState('');
  const [ruleType, setRuleType] = useState({ label: 'field_guard', value: 'field_guard' });
  const [ruleTarget, setRuleTarget] = useState('priority, assignee');
  const [ruleAction, setRuleAction] = useState(FLAG_ONLY);
  const [ruleProjects, setRuleProjects] = useState('*');
  const [ruleAgents, setRuleAgents] = useState('*');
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
      setSettings(sRes || { blackFlagAll: false, logHumans: false });
    } catch (err) {
      setMsg({ type: 'error', text: errorText(err, 'Failed to load Stewards Room.') });
    }
  };

  useEffect(() => {
    load();
  }, []);

  const toggleUndo = async (p) => {
    const action = p.action === 'REVERT' ? 'HOLD' : 'REVERT';
    try {
      const res = await invoke('savePolicy', { id: p.id, action });
      setPolicies(res?.policies || []);
      setMsg({ type: 'success', text: `Direct edits that break "${p.name || p.id}" are now ${action === 'REVERT' ? 'undone automatically' : 'flagged only'}.` });
    } catch (err) {
      setMsg({ type: 'error', text: errorText(err, 'Permission required to edit policies.') });
    }
  };

  const togglePolicy = async (p) => {
    try {
      const res = await invoke('savePolicy', { id: p.id, enabled: !p.enabled });
      setPolicies(res?.policies || []);
      setMsg({ type: 'success', text: `Policy "${p.name || p.id}" ${!p.enabled ? 'enabled' : 'disabled'}.` });
    } catch (err) {
      setMsg({ type: 'error', text: errorText(err, 'Permission required to edit policies.') });
    }
  };

  const buildPolicy = () => {
    const id = ruleId.trim().toLowerCase().replace(/[^a-z0-9-]/g, '-');
    const type = ruleType?.value || 'field_guard';
    const list = (text) => text.split(',').map((s) => s.trim()).filter(Boolean);
    const projects = list(ruleProjects);
    const agents = list(ruleAgents);
    const items = list(ruleTarget);
    // Saving a rule again under the same id must not drop its exemptions
    const exemptAgents = policies.find((p) => p.id === id)?.match?.exemptAgents;
    return {
      id,
      name: ruleName.trim() || id,
      type,
      enabled: true,
      match: { agents: agents.length ? agents : ['*'], projects: projects.length ? projects : ['*'], ...(exemptAgents ? { exemptAgents } : {}) },
      action: ['bulk_delete_guard', 'rate_limit'].includes(type) ? 'HOLD' : ruleAction.value, // a deletion cannot be undone, a rate limit must not undo in bulk
      severity: type === 'project_scope' || type === 'bulk_delete_guard' ? 'RED' : 'YELLOW',
      ...(type === 'field_guard' ? { fields: items } : {}),
      ...(type === 'transition_guard' ? { statuses: items } : {}),
      ...(type === 'rate_limit' ? { limit: parseInt(ruleTarget, 10) || 6, windowMinutes: 1 } : {}),
    };
  };

  const replay = async (rule) => {
    try {
      const r = await invoke('replayRule', { rule });
      const examples = r.samples.map((x) => `${x.issueKey} ${x.field} by ${x.agent} (${x.effect})`).join('; ');
      setMsg({
        type: 'success',
        text: `Replay of "${rule.name || rule.id || 'new rule'}" over the latest ${r.checked} logged agent changes (7 days, 500 at most). Direct edits: it would have flagged ${r.flagged}. ${rule.type === 'rate_limit' ? `It would have put ${r.overLimit} agent(s) over the limit; a rate limit never undoes edits.` : `With auto-undo on, up to ${r.undoable} of those would also have been undone; an edit that was changed again is left alone.`} Pit Lane: ${r.held} held, ${r.denied} denied. ${examples ? `Examples: ${examples}. ` : ''}Nothing was changed.`,
      });
    } catch (err) {
      setMsg({ type: 'error', text: errorText(err, 'Replay failed.') });
    }
  };

  const addPolicy = async () => {
    const policy = buildPolicy();
    if (!policy.id) return;
    try {
      const res = await invoke('savePolicy', policy);
      setPolicies(res?.policies || []);
      setRuleId('');
      setRuleName('');
      setMsg({ type: 'success', text: `Saved policy "${policy.name}".` });
    } catch (err) {
      setMsg({ type: 'error', text: errorText(err, 'Failed to save policy.') });
    }
  };

  const removePolicy = async (id) => {
    try {
      const res = await invoke('deletePolicy', { id });
      setPolicies(res?.policies || []);
      setMsg({ type: 'success', text: `Deleted policy "${id}".` });
    } catch (err) {
      setMsg({ type: 'error', text: errorText(err, 'Failed to delete policy.') });
    }
  };

  const updateSetting = async (patch, label) => {
    try {
      const res = await invoke('saveSettings', patch);
      setSettings(res);
      setMsg({ type: 'warning', text: label });
    } catch (err) {
      setMsg({ type: 'error', text: errorText(err, 'Admin permission required.') });
    }
  };

  const addAgent = async () => {
    if (!agentKey.trim()) return;
    try {
      const res = await invoke('saveRegistry', {
        agentKey: agentKey.trim(),
        displayName: displayName.trim() || agentKey.trim(),
        allowedAccountId: allowedAccountId.trim(),
      });
      setRegistry(res?.registry || {});
      setAgentKey('');
      setDisplayName('');
      setAllowedAccountId('');
      setMsg({ type: 'success', text: 'Agent registered.' });
    } catch (err) {
      setMsg({ type: 'error', text: errorText(err, 'Failed to register agent.') });
    }
  };

  const removeAgent = async (key) => {
    try {
      const res = await invoke('deleteRegistry', { agentKey: key });
      setRegistry(res?.registry || {});
      setMsg({ type: 'success', text: `Removed ${key} from registry.` });
    } catch (err) {
      setMsg({ type: 'error', text: errorText(err, 'Failed to remove agent.') });
    }
  };

  const rateRules = policies.filter((p) => p.type === 'rate_limit');
  const isExempt = (key) => rateRules.length > 0 && rateRules.every((p) => p.match?.exemptAgents?.includes(key));

  const toggleExempt = async (key) => {
    const exempt = !isExempt(key);
    const name = registry[key]?.displayName || key;
    try {
      let res;
      for (const p of rateRules) {
        const others = (p.match?.exemptAgents || []).filter((k) => k !== key);
        res = await invoke('savePolicy', { id: p.id, match: { ...p.match, exemptAgents: exempt ? [...others, key] : others } });
      }
      setPolicies(res?.policies || []);
      setMsg({
        type: 'success',
        text: exempt
          ? `${name} is exempt from every rate limit. Other rules still apply. If it is Over limit now, restore it in Race Control.`
          : `Rate limits apply to ${name} again.`,
      });
    } catch (err) {
      setMsg({ type: 'error', text: errorText(err, 'Permission required to edit policies.') });
    }
  };

  const agentsOf = ({ match }) => {
    const nameOf = (key) => registry[key]?.displayName || key;
    const who = !match?.agents?.length || match.agents.includes('*') ? 'All' : match.agents.map(nameOf).join(', ');
    return match?.exemptAgents?.length ? `${who}, except ${match.exemptAgents.map(nameOf).join(', ')}` : who;
  };

  const policyRows = policies.map((p) => ({
    key: p.id,
    cells: [
      { key: 'name', content: p.name || p.id },
      { key: 'type', content: p.type },
      { key: 'agents', content: agentsOf(p) },
      { key: 'scope', content: (p.match?.projects || ['*']).join(', ') },
      { key: 'severity', content: <Lozenge appearance={p.severity === 'RED' ? 'removed' : 'moved'}>{p.severity === 'RED' ? 'High' : 'Normal'}</Lozenge> },
      {
        key: 'action',
        content: p.type === 'bulk_delete_guard'
          ? 'Cannot be undone'
          : p.type === 'rate_limit'
          ? 'Marks the agent Over limit, undoes nothing'
          : <Toggle label={`Undo direct edits that break ${p.name || p.id}`} isChecked={p.action === 'REVERT'} onChange={() => toggleUndo(p)} />,
      },
      { key: 'enabled', content: <Toggle isChecked={Boolean(p.enabled)} onChange={() => togglePolicy(p)} /> },
      { key: 'replay', content: <Button appearance="subtle" spacing="compact" onClick={() => replay(p)}>Replay</Button> },
      { key: 'del', content: <Button appearance="subtle" spacing="compact" onClick={() => removePolicy(p.id)}>Delete</Button> },
    ],
  }));

  const regRows = Object.entries(registry).map(([k, v]) => ({
    key: k,
    cells: [
      { key: 'id', content: k },
      { key: 'name', content: v.displayName || k },
      { key: 'account', content: v.allowedAccountId || 'Any caller: name is self-declared' },
      {
        key: 'exempt',
        content: rateRules.length === 0
          ? 'No rate limit rule'
          : <Toggle label={`Exempt ${v.displayName || k} from the rate limit`} isChecked={isExempt(k)} onChange={() => toggleExempt(k)} />,
      },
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
            <Text>All agents are suspended. Pit Lane requests are denied, and each direct edit by any app account is undone where possible.</Text>
          </SectionMessage>
        )}
        <Inline space="space.200" alignBlock="center">
          <Toggle
            isChecked={Boolean(settings.blackFlagAll)}
            onChange={() =>
              updateSetting(
                { blackFlagAll: !settings.blackFlagAll },
                !settings.blackFlagAll ? 'All agents are suspended.' : 'Black flag lifted for all agents.'
              )
            }
          />
          <Text weight="bold">Black-flag all agents</Text>
        </Inline>
        <Text>While this is on, new direct edits by any app account, including Jira Automation and sync apps, are undone where possible. Earlier edits stay.</Text>
        <Inline space="space.200" alignBlock="center">
          <Toggle
            isChecked={Boolean(settings.logHumans)}
            onChange={() => updateSetting({ logHumans: !settings.logHumans }, 'Updated human logging setting.')}
          />
          <Text>Also log edits by people (never flagged or undone)</Text>
        </Inline>
      </Stack>

      <Stack space="space.150">
        <Heading as="h2">Policies</Heading>
        <Text>Pit Lane holds or denies a request that breaks a rule. For direct edits, choose per rule: flag them, or undo each edit that breaks the rule. At twice a rate limit, an agent is marked Over limit: its Pit Lane requests are denied, and its direct edits are only flagged until an admin enforces it.</Text>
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
          <Textfield name="ruleAgents" placeholder="Agents (* or display names)" value={ruleAgents} onChange={(e) => setRuleAgents(e.target.value)} />
          <Textfield name="ruleTarget" placeholder="Fields / Statuses / Rate N" value={ruleTarget} onChange={(e) => setRuleTarget(e.target.value)} />
          <Select options={[FLAG_ONLY, UNDO]} value={ruleAction} onChange={setRuleAction} />
          <Button onClick={() => replay(buildPolicy())}>Replay</Button>
          <Button appearance="primary" onClick={addPolicy}>Add / Update rule</Button>
        </Inline>
        <DynamicTable
          head={{
            cells: [
              { key: 'name', content: 'Rule' },
              { key: 'type', content: 'Type' },
              { key: 'agents', content: 'Agents' },
              { key: 'scope', content: 'Projects' },
              { key: 'severity', content: 'Severity' },
              { key: 'action', content: 'Auto-undo direct edits' },
              { key: 'enabled', content: 'Enabled' },
              { key: 'replay', content: 'Try on past changes' },
              { key: 'del', content: '' },
            ],
          }}
          rows={policyRows}
        />
      </Stack>

      <Stack space="space.150">
        <Heading as="h2">Agent Registry</Heading>
        <Text>
          In Pit Lane, an agent states its own name. Set the Atlassian account that may use a name, and any other caller is denied.
          To clear it, remove the agent and register it again.
        </Text>
        <Text>
          Exempt automation you trust to make many edits, such as Jira Automation. An app appears here after its first logged edit.
          In Pit Lane the exemption works only for a name bound to an account.
        </Text>
        <Inline space="space.100" alignBlock="end">
          <Textfield name="agentKey" placeholder="AccountId or agent slug" value={agentKey} onChange={(e) => setAgentKey(e.target.value)} />
          <Textfield name="displayName" placeholder="Display name" value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
          <Textfield name="allowedAccountId" placeholder="Allowed caller accountId (optional)" value={allowedAccountId} onChange={(e) => setAllowedAccountId(e.target.value)} />
          <Button appearance="primary" onClick={addAgent}>Register agent</Button>
        </Inline>
        <DynamicTable
          head={{
            cells: [
              { key: 'id', content: 'Key / AccountId' },
              { key: 'name', content: 'Display Name' },
              { key: 'account', content: 'Allowed caller account' },
              { key: 'exempt', content: 'Exempt from the rate limit' },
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
