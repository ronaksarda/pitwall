# Pit Wall: Race Control for AI Agents in Jira

Approval gates only stop agents that use them. Pit Wall also catches agents that edit Jira directly, and undoes it.

## Two lanes
- **Pit Lane (before the write)**: agents call `governed-update` through the Race Engineer Rovo agent or the `rovo:mcp` tools. Pit Wall checks the rules first, then applies the change, holds it for a person, or denies it. After a write it reads the field back and says so if Jira holds something other than what was asked for. An agent can follow up a held request with `check-approval` and read the decision and the reviewer's reason.
- **Track Watch (after the write)**: Jira issue events are attributed with three signals (Pit Wall's own trace, the Agent Registry, the Jira account type), checked against the rules and logged. For each rule an admin chooses whether a direct edit that breaks it is flagged (the default) or undone automatically.

**Black flag.** An admin can suspend an agent, and an agent whose direct edits reach twice the rate limit is suspended automatically. Its Pit Lane writes are then denied and its direct edits from the last 60 minutes are undone. A field that has changed since is left alone. The undo receipt says how many edits were undone, how many were kept, and why. Pit Lane changes stay, because they passed the rules or a person approved them.

**Rule replay.** In Stewards' Room, try a rule on already logged changes before you turn it on. It changes nothing.

## Five-minute test (no Rovo needed)
You need to be a Jira admin, in a project where apps can create, edit and delete issues.

1. Open **Apps -> Race Control** and click **Seed demo**. It creates nine issues titled `[Pit Wall demo] ...` in one of your projects and edits only those. The agents are labelled **Simulated**; the issues and edits are real.
2. `release-bot` bulk-edits seven issues, goes over the rate limit and is black-flagged. Wait for the receipt banner. With the default rate limit it should read `13 undone, 1 kept: changed since`, because one summary was edited again before the sweep. Open a demo issue and check its history.
3. In **Review Queue -> Held**, approve the hold, or deny it with a reason.
4. In **Review Queue -> Violations**, revert the change by `docs-writer`.
5. In **Stewards' Room** (the app's admin page), click **Replay** on a rule, and switch **Auto-undo direct edits** on or off.
6. Back in Race Control, click **Reset demo**. It deletes the demo issues and demo records, and leaves your rules and real approvals alone.

If your rate limit rule is changed or off, the demo says that `release-bot` was not flagged.

## Setup
1. Install Pit Wall from the Distribution share link (requires a Jira site admin).
2. *(Optional)* Add the `pitwall-agent-gate` validator to your workflow's `Done` transition. It blocks registered agents that have no recent approval.
3. *(Optional, Rovo and MCP)* Enable Rovo on the site, then enable the Pit Wall tools under **Atlassian Administration -> Apps -> Sites -> Connected apps -> Pit Wall -> Tools**, and connect a client:
   ```bash
   claude mcp add --transport http pitwall https://mcp.atlassian.com/forge/9c621f11-169a-4b80-bf7d-c70b8c90c297
   ```

## Limits
- **An assistant that writes as a user looks like that user.** Pit Wall cannot tell those edits from the person's own, and never flags, blocks or undoes a person's edits.
- **Agent names in Pit Lane are self-declared**, unless an admin binds the name to one Atlassian account in Stewards' Room. A rate-limit breach under an unbound name is denied, but does not suspend the agent.
- **Direct edits are caught after they land.** Jira has no hook that runs before them, and its events can arrive minutes late.
- **Not everything can be undone.** Description edits, comments and deletions cannot, nor can a status change with no transition back or a field whose old value Jira did not report.
- Black Flag All suspends every agent from then on, but does not sweep earlier edits.
- The workflow validator allows the transition if Pit Wall itself fails, so it cannot freeze your workflow.
- People see changes only on issues they can browse. Rows about deleted issues are shown to Jira admins only.

## Modules
- `trigger` (issue created, updated, deleted, commented; app installed) and `consumer` (`pitwall-revert` queue)
- `jira:globalPage` (Race Control), `jira:issuePanel`, `jira:adminPage` (Stewards' Room), `jira:workflowValidator`
- `rovo:agent` (Race Engineer), 8 `action` modules, `rovo:skill` (`incident-review`)
- `rovo:mcp` with 6 tools: `query-agent-activity`, `preflight-policy`, `governed-update`, `list-pending-approvals`, `check-approval`, `explain-incident`
- `sql` (audit log) and `llm` (steward's report, with a fixed template if the model is unavailable)

The manifest declares no external egress.

## Development
```bash
npm install
npm --prefix static/race-control install --legacy-peer-deps
npm run build:ui
npm test
forge lint
```
The tests run the real backend modules against in-memory stand-ins for Forge and Jira (`test/helpers/forge.js`), not against a live site.
