# How Pit Wall behaves, in detail

The [README](../README.md) has the short version.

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

## Known limits and edge cases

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
