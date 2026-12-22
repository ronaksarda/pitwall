# Pit Wall: Race Control for AI Agents in Jira

Approval gates only stop agents that use them. Pit Wall also records direct edits made by app accounts, flags the ones that break your rules, and lets you undo them.

[Watch the demo, 2:41](https://youtu.be/ezKAZAD1juo)

## Two lanes
- **Pit Lane (before the write)**: agents call `governed-update` through the Race Engineer Rovo agent or the `rovo:mcp` tools. Pit Wall checks the rules first, then applies the change, holds it for a person, or denies it. After a write it reads the field back and says so if Jira holds something other than what was asked for. A held or denied answer names the rule, the reason and the next step the agent may take. An agent can follow up a held request with `check-approval` and read the decision and the reviewer's reason. By default nobody can approve a change they asked for through an agent. On a site with one admin, turn off **Require a second person to approve** in Stewards' Room: a Jira admin can then approve their own requests, and the resolved entry says so. Agents can never approve.
- **Direct edits (after the write)**: Jira issue events are attributed with three signals (Pit Wall's own trace, the Agent Registry, the Jira account type), checked against the rules and logged. For each rule an admin chooses whether a direct edit that breaks it is flagged (the default) or undone automatically.

**Stopping an agent.** Neither state undoes what the agent did before.
- *Over limit (automatic):* set when an agent's direct edits go over twice the rate limit. Its Pit Lane requests are denied. Its direct edits still land and are flagged, and only a rule set to auto-undo can undo one. An admin can press **Enforce** to suspend it.
- *Suspended (black flag, by an admin):* Pit Lane requests are denied, and each new direct edit is undone where possible. If an agent keeps making the same change, Pit Wall stops after undoing that field three times in ten minutes and leaves it for review.
- Where the workflow validator is installed, it also stops registered agents in either state from making that transition.

**Rewind.** A Jira admin picks an agent and the last 15 minutes, hour or 24 hours. The preview changes nothing in Jira. It lists, per work item and field, what will be undone, what is kept because it changed since, and what cannot be undone and why. Each work item shows its title, status, assignee, release and blocking links, as far as you may see them. Work items that are Done, in a released or dated release, or blocking others come first. Untick any you want to leave out. A field the agent edited several times goes back to the value before the first of those edits. Confirming undoes only the edits in the preview, and checks each field again just before writing. A receipt says how many work items were involved, when the edits were made, how many were undone, kept or left out and why, and how long the undo took. Pit Lane changes stay, because they passed the rules or a person approved them.

**Trusted automation.** Rules cover all agents unless you name some. In the Agent Registry an admin can exempt an agent, such as Jira Automation, from the rate limit. Other rules still apply to it. In Pit Lane the exemption works only for a name bound to an account.

**Rule replay.** In Stewards' Room, try a rule on already logged changes before you turn it on. It says how many it would have flagged and, with auto-undo on, how many of those it could have undone. It changes nothing.

## Five-minute test (no Rovo needed)
You need to be a Jira admin, in a project where apps can create, edit and delete issues.

1. Open **Apps -> Race Control**, click **Create the demo** (**Seed demo** if agent edits are already listed) and choose a project. It creates nine issues titled `[Pit Wall demo] ...` there and edits only those. It assigns some to you and links some with "Blocks". The agents are labelled **Simulated**; the issues and edits are real, so Jira may send you notifications. Wait for "The demo is ready". The message says what each agent did, and what was skipped because the project does not allow it.
2. `release-bot` has wrongly moved open bugs to Done, lowered priorities, and changed some labels and a title. With the default rules it is now marked **Over limit**, and nothing is undone yet. In the banner, click **Rewind release-bot**. The preview shows which of the changed issues are yours and which block other work. One title is kept, because it was edited again afterwards.
3. Click the **Undo** button and wait for the receipt, which counts what was undone and what was kept. Open a demo issue and check its history.
4. In **Review Queue -> Held**, approve the hold, or deny it with a reason. In **Needs review**, revert the change by `docs-writer`.
5. Open **Stewards' Room**: Jira settings (gear icon) -> **Apps**, then **Stewards' Room** under **Apps** in the left sidebar. Click **Replay** on a rule, and switch **Auto-undo direct edits** on or off.
6. Back in Race Control, click **Reset demo** and confirm. It deletes the demo issues and demo records, and leaves your rules and real approvals alone.

If your rate limit rule is changed or off, the demo says that `release-bot` was not marked over its limit. Rewind works on it either way.

## Setup
1. [Install Pit Wall](https://developer.atlassian.com/console/install/9c621f11-169a-4b80-bf7d-c70b8c90c297?signature=AYABeEeMLZm%2Fz1egL4UC1nhHgQsAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBbLb5dlVjDY8onxd441Yj1QAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDGZRigUoTBvDCUbptQIBEIA7oDvmEZyP15pYuNd1MiMB0X04C%2BaXN4wq%2BpkVlkiLTcX2OA5tUoQ2zjAzKq6r7JFqEDiyhWg%2FdeLleswAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgGkfvuMFneQRM0sXymrFWHoAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQM9LvZ8Hw4%2B6Gx0dyVAgEQgDuLQglQ6d%2F%2BCqDoJUVDFGlhwP9VNLj8XFxp%2BJGrgfWMyYIqFYXo6yZK1dPhjZiBT6nGvlujkN6JVW8GWgAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAUHBlOtwXCmWtVi9OLwYBiMAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAykMVXWKRFqmLhGEP8CARCAO%2Bu7pFpplw1Fp%2BVKCrdlx%2FzS77QxiqMVtDEoLzu%2BAQIubqr3TsVXVqnBkiDipkC6W4NOzI0ENZiiSUmrAgAAAAAMAAAQAAAAAAAAAAAAAAAAADKh8r3yR6bLm0jwFm9DI8n%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADL2b5ytm6NbSfVwsvjlH3PIay%2FxtQujmrhNzpwX7DFkGTK9WvR1PPdFpqN%2Bdoxht3xh48%2B3lydKbdWv4X2eAC9HDyE%3D&product=jira). You need to be a Jira site admin.
2. *(Optional)* Add the `pitwall-agent-gate` validator to your workflow's `Done` transition. It blocks registered agents that have no recent approval, and blocks those that are over limit or suspended even if they have one.
3. *(Optional, Rovo and MCP)* Enable Rovo on the site, then enable the Pit Wall tools under **Atlassian Administration -> Apps -> Sites -> Connected apps -> Pit Wall -> Tools**, and connect a client:
   ```bash
   claude mcp add --transport http pitwall https://mcp.atlassian.com/forge/9c621f11-169a-4b80-bf7d-c70b8c90c297
   ```

## Limits
- **Only edits by app accounts and registered agents are detected.** An assistant that writes as a user looks like that user. Pit Wall cannot tell those edits from the person's own, and never flags, blocks or undoes a person's edits, unless that account is registered as an agent.
- **Agent names in Pit Lane are self-declared**, unless an admin binds the name to one Atlassian account in Stewards' Room. A rate-limit breach under an unbound name is denied, but does not mark the agent Over limit.
- **Two app accounts can have the same display name.** Each then gets its own row, with the end of its account id, and is rewound and suspended separately. Pit Wall refuses to rewind, suspend or restore by the shared name alone.
- **Direct edits are caught after they land.** Jira has no hook that runs before them, and its events can arrive minutes late.
- **Not everything can be undone.** Description edits, comments and deletions cannot, nor can a status change with no transition back, a field whose old value Jira did not report, or a change that Jira logged in several parts, which can happen with fix versions.
- **Blocking links are read from Jira's "Blocks" link type.** It is recognised by its name, or by its two descriptions ("blocks" and "is blocked by"). If both were changed or translated, blocking links are not shown.
- **Rewind works on 300 direct edits at a time.** Use **Show older edits** for the rest. An older edit waits until the newer ones on the same field are undone. Work items you cannot browse are counted, not touched. It only knows edits Pit Wall has logged.
- **An automatic undo gives up on a loop.** If an agent, such as an automation rule, makes the same field change again each time, Pit Wall undoes that field on that work item 3 times in 10 minutes. After that it leaves the change in **Needs review** and says why.
- **Black-flag all** covers every app account, including Jira Automation and sync apps: each new direct edit is undone where possible. The same three-undo limit applies. Earlier edits stay.
- The workflow validator allows the transition if Pit Wall itself fails, so it cannot freeze your workflow.
- People see changes only on issues they can browse. Rows about deleted issues are shown to Jira admins only.

## Modules
- `trigger` (issue created, updated, deleted, commented; app installed) and `consumer` (`pitwall-revert` queue)
- `jira:globalPage` (Race Control), `jira:issuePanel`, `jira:adminPage` (Stewards' Room), `jira:workflowValidator`
- `rovo:agent` (Race Engineer), 8 `action` modules, `rovo:skill` (`incident-review`)
- `rovo:mcp` with 6 tools: `query-agent-activity`, `preflight-policy`, `governed-update`, `list-pending-approvals`, `check-approval`, `explain-incident`
- `sql` (audit log) and `llm` (steward's report, with a fixed template if the model is unavailable)

The manifest declares no external egress. What Pit Wall stores, and for how long, is in [PRIVACY.md](PRIVACY.md).

## Development
```bash
npm install
npm --prefix static/race-control install --legacy-peer-deps
npm run build:ui
npm test
forge lint
```
The tests run the real backend modules against in-memory stand-ins for Forge and Jira (`test/helpers/forge.js`), not against a live site.
