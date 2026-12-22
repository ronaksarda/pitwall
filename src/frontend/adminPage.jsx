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
  Box,
  Label,
  xcss,
} from '@forge/react';
import { invoke, showFlag } from '@forge/bridge';
import { errorText } from './errors';

const FLAG_ONLY = { label: 'Flag it only', value: 'HOLD' };
const UNDO = { label: 'Undo it automatically', value: 'REVERT' };

// target: what the rule needs besides projects and agents, if anything
const RULE_TYPES = [
  { value: 'field_guard', label: 'Protect fields', target: 'Fields', example: 'priority, assignee' },
  { value: 'project_scope', label: 'Allowed projects' },
  { value: 'transition_guard', label: 'Guard status changes', target: 'Statuses', example: 'Done, Released' },
  { value: 'rate_limit', label: 'Rate limit', target: 'Edits per minute', example: '6' },
  { value: 'bulk_delete_guard', label: 'Flag deletes' },
];

const Field = ({ id, label, width, children }) => (
  <Box xcss={xcss({ width })}>
    <Label labelFor={id}>{label}</Label>
    {children}
  </Box>
);

const AdminPage = () => {
  const [policies, setPolicies] = useState([]);
  const [registry, setRegistry] = useState({});
  const [settings, setSettings] = useState({ blackFlagAll: false, logHumans: false, requireSecondPerson: true });
  const [agentKey, setAgentKey] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [allowedAccountId, setAllowedAccountId] = useState('');
  const [ruleId, setRuleId] = useState('');
  const [ruleName, setRuleName] = useState('');
  const [ruleType, setRuleType] = useState(RULE_TYPES[0]);
  const [ruleTarget, setRuleTarget] = useState(RULE_TYPES[0].example);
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
      if (sRes) setSettings(sRes);
    } catch (err) {
      setMsg({ type: 'error', text: errorText(err, 'Failed to load Stewards Room.') });
    }
  };

  useEffect(() => {
    load();
  }, []);

  // A flag stays in view wherever the page is scrolled. A replay result is long, so it waits to be closed
  useEffect(() => {
    if (msg) showFlag({ id: 'pitwall-message', type: msg.type, title: msg.title || (msg.type === 'error' ? 'Not done' : 'Done'), description: msg.text, isAutoDismiss: msg.type === 'success' && !msg.title });
  }, [msg]);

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

  // The old target means nothing to another type of rule
  const changeType = ({ value }) => {
    const type = RULE_TYPES.find((t) => t.value === value);
    setRuleType(type);
    setRuleTarget(type.example || '');
  };

  const buildPolicy = () => {
    const id = ruleId.trim().toLowerCase().replace(/[^a-z0-9-]/g, '-');
    const type = ruleType.value;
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
        title: 'Replay result',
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
      { key: 'type', content: RULE_TYPES.find((t) => t.value === p.type)?.label || p.type },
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
      { key: 'enabled', content: <Toggle label={`Enable ${p.name || p.id}`} isChecked={Boolean(p.enabled)} onChange={() => togglePolicy(p)} /> },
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
      <Stack space="space.150">
        <Heading as="h2">Site Controls & Attribution</Heading>
        {settings.blackFlagAll && (
          <SectionMessage appearance="error">
            <Text>All agents are suspended. Pit Lane requests are denied, and each direct edit by any app account is undone where possible.</Text>
          </SectionMessage>
        )}
        <Inline space="space.200" alignBlock="center">
          <Toggle
            id="blackFlagAll"
            isChecked={Boolean(settings.blackFlagAll)}
            onChange={() =>
              updateSetting(
                { blackFlagAll: !settings.blackFlagAll },
                !settings.blackFlagAll ? 'All agents are suspended.' : 'Black flag lifted for all agents.'
              )
            }
          />
          <Label labelFor="blackFlagAll">Black-flag all agents</Label>
        </Inline>
        <Text>While this is on, new direct edits by any app account, including Jira Automation and sync apps, are undone where possible. Earlier edits stay.</Text>
        <Inline space="space.200" alignBlock="center">
          <Toggle
            id="logHumans"
            isChecked={Boolean(settings.logHumans)}
            onChange={() => updateSetting({ logHumans: !settings.logHumans }, 'Updated human logging setting.')}
          />
          <Label labelFor="logHumans">Also log edits by people (never flagged or undone)</Label>
        </Inline>
        <Inline space="space.200" alignBlock="center">
          <Toggle
            id="requireSecondPerson"
            isChecked={Boolean(settings.requireSecondPerson)}
            onChange={() =>
              updateSetting(
                { requireSecondPerson: !settings.requireSecondPerson },
                !settings.requireSecondPerson ? 'A second person must approve.' : 'Jira admins may now approve changes they asked for themselves.'
              )
            }
          />
          <Label labelFor="requireSecondPerson">Require a second person to approve</Label>
        </Inline>
        <Text>While this is on, nobody can approve a change they asked for through an agent. While it is off, a Jira admin can, and the resolved entry says so. Turn it off if you are the only admin. Agents can never approve.</Text>
      </Stack>

      <Stack space="space.150">
        <Heading as="h2">Policies</Heading>
        <Text>Pit Lane holds or denies a request that breaks a rule. For direct edits, choose per rule: flag them, or undo each edit that breaks the rule. At twice a rate limit, an agent is marked Over limit: its Pit Lane requests are denied, and its direct edits are only flagged until an admin enforces it.</Text>
        <Inline space="space.150" alignBlock="end" shouldWrap>
          <Field id="ruleId" label="Rule ID" width="200px">
            <Textfield id="ruleId" placeholder="prod-lock" value={ruleId} onChange={(e) => setRuleId(e.target.value)} />
          </Field>
          <Field id="ruleName" label="Rule name" width="240px">
            <Textfield id="ruleName" value={ruleName} onChange={(e) => setRuleName(e.target.value)} />
          </Field>
          <Field id="ruleType" label="Rule type" width="220px">
            <Select id="ruleType" options={RULE_TYPES} value={ruleType} onChange={changeType} />
          </Field>
          {ruleType.target && (
            <Field id="ruleTarget" label={ruleType.target} width="260px">
              <Textfield id="ruleTarget" value={ruleTarget} onChange={(e) => setRuleTarget(e.target.value)} />
            </Field>
          )}
        </Inline>
        <Inline space="space.150" alignBlock="end" shouldWrap>
          <Field id="ruleProjects" label="Project keys (* for all)" width="200px">
            <Textfield id="ruleProjects" value={ruleProjects} onChange={(e) => setRuleProjects(e.target.value)} />
          </Field>
          <Field id="ruleAgents" label="Agent names (* for all)" width="240px">
            <Textfield id="ruleAgents" value={ruleAgents} onChange={(e) => setRuleAgents(e.target.value)} />
          </Field>
          <Field id="ruleAction" label="When a direct edit breaks the rule" width="280px">
            <Select id="ruleAction" options={[FLAG_ONLY, UNDO]} value={ruleAction} onChange={setRuleAction} />
          </Field>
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
        <Inline space="space.150" alignBlock="end" shouldWrap>
          <Field id="agentKey" label="Account ID or agent key" width="260px">
            <Textfield id="agentKey" value={agentKey} onChange={(e) => setAgentKey(e.target.value)} />
          </Field>
          <Field id="displayName" label="Display name" width="220px">
            <Textfield id="displayName" value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
          </Field>
          <Field id="allowedAccountId" label="Allowed caller account ID (optional)" width="280px">
            <Textfield id="allowedAccountId" value={allowedAccountId} onChange={(e) => setAllowedAccountId(e.target.value)} />
          </Field>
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
