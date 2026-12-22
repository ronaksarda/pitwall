# Pit Wall: Race Control for AI Agents in Jira

Jira now lets you assign work to AI agents. Pit Wall is the race control that keeps them on track.

## Two-Lane Governance
- **Pit Lane (governed)**: Agents call `governed-update` (via Race Engineer Rovo agent, Rovo Studio, or `rovo:mcp`). Pit Wall evaluates policy before writing: `APPLIED` (GREEN), `HELD_FOR_APPROVAL` (YELLOW, human-only Approve/Deny in Race Control), or `DENIED` (RED/BLACK).
- **Track Watch (passive)**: Forge product triggers + 4-signal attribution engine (`pitwall-*` trace routing, Agent Registry, `/user` `accountType`, optional Agent Sessions) log direct edits to Forge SQL (`agent_events`), auto-revert violations, and enforce `jira:workflowValidator` on transitions.

## Setup (Fresh Jira Site)
1. Install Pit Wall from the Distribution share link (requires Jira Site Admin).
2. Open **Apps -> Race Control**.
3. *(Optional)* Click **Seed demo** (Jira Admin) to register 4 agents (`Rovo Triage Agent`, `Docs Writer`, `Claude (MCP)`, `release-bot`), create a Pit Lane hold, make a real Track Watch violation ready to revert, and run a 14-edit rate-limit sweep.
4. *(Optional, for Rovo & MCP)* Ensure Rovo is enabled on the site; enable Pit Wall MCP tools under **Atlassian Administration -> Apps -> Sites -> Connected apps -> Pit Wall -> Tools**; connect Claude Code via:
   ```bash
   claude mcp add --transport http pitwall https://mcp.atlassian.com/forge/9c621f11-169a-4b80-bf7d-c70b8c90c297
   ```
   and add `pitwall-agent-gate` validator to your workflow `Done` transition.

## Modules Used (Runs on Atlassian, Zero Egress)
- `trigger` (`avi:jira:created:issue`, `updated`, `deleted`, `commented`, `avi:forge:installed:app`)
- `consumer` (`pitwall-revert` async queue via `@forge/events`)
- `jira:globalPage` (`race-control`, Custom UI + `@atlaskit/*` ADS tokens + `@forge/realtime`)
- `jira:issuePanel` (`agent-telemetry`, UI Kit with inline Approve/Deny/Revert)
- `jira:adminPage` (`stewards-room`, UI Kit with full policy CRUD, registry, and site toggles)
- `jira:workflowValidator` (`pitwall-agent-gate`)
- `rovo:agent` (`race-engineer`) + 7 `action` modules + `rovo:skill` (`incident-review`) + `rovo:mcp` (`pitwall-mcp`, 5 tools: `query-agent-activity`, `preflight-policy`, `governed-update`, `list-pending-approvals`, `explain-incident`)
- `sql` (MySQL/TiDB `agent_events`) + `llm` (`@forge/llm` `claude-sonnet-5-5` with deterministic template fallback)

## Honest Platform Limits
- Jira product triggers can lag up to 3 minutes; Race Control displays the last-event timing honestly.
- Jira has no pre-edit hook for direct UI/API edits; direct edits are detect-then-revert via Track Watch, while Pit Lane enforces pre-commit holds.

## Local Development & Tests
```bash
npm install
npm --prefix static/race-control install --legacy-peer-deps
npm run build:ui
npm test
forge lint
```
