# Pit Wall

**See what your bots and AI agents changed in Jira, undo it safely, and make the next one ask first.**

[Watch the demo (2:41)](https://youtu.be/ezKAZAD1juo) · [Install on your Jira site](https://developer.atlassian.com/console/install/9c621f11-169a-4b80-bf7d-c70b8c90c297?signature=AYABeEeMLZm%2Fz1egL4UC1nhHgQsAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBbLb5dlVjDY8onxd441Yj1QAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDGZRigUoTBvDCUbptQIBEIA7oDvmEZyP15pYuNd1MiMB0X04C%2BaXN4wq%2BpkVlkiLTcX2OA5tUoQ2zjAzKq6r7JFqEDiyhWg%2FdeLleswAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgGkfvuMFneQRM0sXymrFWHoAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQM9LvZ8Hw4%2B6Gx0dyVAgEQgDuLQglQ6d%2F%2BCqDoJUVDFGlhwP9VNLj8XFxp%2BJGrgfWMyYIqFYXo6yZK1dPhjZiBT6nGvlujkN6JVW8GWgAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAUHBlOtwXCmWtVi9OLwYBiMAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAykMVXWKRFqmLhGEP8CARCAO%2Bu7pFpplw1Fp%2BVKCrdlx%2FzS77QxiqMVtDEoLzu%2BAQIubqr3TsVXVqnBkiDipkC6W4NOzI0ENZiiSUmrAgAAAAAMAAAQAAAAAAAAAAAAAAAAADKh8r3yR6bLm0jwFm9DI8n%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADL2b5ytm6NbSfVwsvjlH3PIay%2FxtQujmrhNzpwX7DFkGTK9WvR1PPdFpqN%2Bdoxht3xh48%2B3lydKbdWv4X2eAC9HDyE%3D&product=jira) · [Codegeist 2026 entry](https://devpost.com/software/pit-wall-ysahue)

![Rewind preview for a Jira Automation rule: 13 edits will be undone, 1 kept](docs/images/rewind-preview.png)

When you build a bulk rule in Jira Automation, Jira warns you that its changes "can't be undone". Bots, sync apps and AI agents carry the same risk. We set up a rule to go wrong on test issues. It made 14 bad edits in about two seconds, and then we fixed one of them by hand. Pit Wall undid 13 and kept the human fix.

## What it does

- **Checks changes before they land.** Agents that use Pit Wall's tools have each change applied, held for a person, or refused with a reason.
- **Catches bots that never ask.** Direct edits by app accounts, including Automation for Jira, are logged and checked against the same rules.
- **Rewinds one agent.** Pick an agent and a time, look at the preview, and put the old values back.
- **Keeps people's work.** If someone changed a field after the agent did, it stays as they left it.
- **Tells the agent why.** A refused agent can read the reviewer's reason and try the allowed way.
- **Tries rules on past changes.** See what a rule would have flagged before you turn it on.

![A reviewer denies a priority change and tells the agent what to do instead](docs/images/deny-with-reason.png)

## Try it in five minutes

You need to be a Jira site admin. You don't need Rovo for this.

1. [Install Pit Wall](https://developer.atlassian.com/console/install/9c621f11-169a-4b80-bf7d-c70b8c90c297?signature=AYABeEeMLZm%2Fz1egL4UC1nhHgQsAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBbLb5dlVjDY8onxd441Yj1QAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDGZRigUoTBvDCUbptQIBEIA7oDvmEZyP15pYuNd1MiMB0X04C%2BaXN4wq%2BpkVlkiLTcX2OA5tUoQ2zjAzKq6r7JFqEDiyhWg%2FdeLleswAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgGkfvuMFneQRM0sXymrFWHoAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQM9LvZ8Hw4%2B6Gx0dyVAgEQgDuLQglQ6d%2F%2BCqDoJUVDFGlhwP9VNLj8XFxp%2BJGrgfWMyYIqFYXo6yZK1dPhjZiBT6nGvlujkN6JVW8GWgAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAUHBlOtwXCmWtVi9OLwYBiMAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAykMVXWKRFqmLhGEP8CARCAO%2Bu7pFpplw1Fp%2BVKCrdlx%2FzS77QxiqMVtDEoLzu%2BAQIubqr3TsVXVqnBkiDipkC6W4NOzI0ENZiiSUmrAgAAAAAMAAAQAAAAAAAAAAAAAAAAADKh8r3yR6bLm0jwFm9DI8n%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADL2b5ytm6NbSfVwsvjlH3PIay%2FxtQujmrhNzpwX7DFkGTK9WvR1PPdFpqN%2Bdoxht3xh48%2B3lydKbdWv4X2eAC9HDyE%3D&product=jira), then open **Apps > Race Control** in Jira.
2. Click **Create the demo** and choose a project where apps can create, edit and delete issues. It makes nine test issues and edits only those. The agents are simulated, but the edits are real, so Jira may send you notifications.
3. When the demo is ready, click **Rewind release-bot**. With the default setup, 13 edits can be undone and 1 is kept, because it was edited again afterwards. Nothing changes until you confirm.
4. Confirm, wait for the receipt, then check the history of a demo issue.
5. In **Review Queue**, approve the held change, or deny it with a reason.
6. Click **Reset demo**. It deletes the demo issues and demo records, and leaves everything else alone.

To try it with a real bot, let any Jira Automation rule change a few test issues. It shows up as **Automation for Jira**.

Rules are in **Jira settings > Apps > Stewards' Room**.

## How it works

```mermaid
flowchart LR
    A[Agent that asks first] --> B{Your rules}
    B -->|allowed| J[(Jira)]
    B -->|needs a person| R[Review Queue]
    R -->|approved| J
    R -->|denied, with a reason| A
    B -->|refused, with a reason| A
    D[Bot that edits directly] --> J
    J -->|issue events| L[Change log and rule check]
    L --> W[Rewind preview]
    W -->|admin confirms| J
```

It is built on Atlassian Forge and declares no outside servers.

| Part | Built with |
|---|---|
| Race Control, issue panel, Stewards' Room | Jira global page, issue panel and admin page, in React |
| Catching direct edits | Jira issue events |
| Change log | Forge SQL |
| Rules, approvals and receipts | Forge key-value storage |
| Undo | Forge queue. Each field is read again just before it is written |
| Race Engineer | Rovo agent with 8 actions and the `incident-review` skill |
| Tools for outside agents | 6 tools through `rovo:mcp` |
| Optional gate on a status change | Jira workflow validator |

## Limits

- Direct edits are caught after they land, because Jira tells apps about an edit only once it is made.
- Descriptions, comments and deletions can't be undone.
- An agent that uses a person's account looks like that person, unless an admin registers the account as an agent.

We have not yet tested the workflow validator, a user who is not a Jira admin, or an outside MCP client on a live site.

[Details and edge cases](docs/details.md) · [What it stores, and for how long](PRIVACY.md)

## Optional setup

**Workflow gate.** Add the `pitwall-agent-gate` validator to your workflow's Done transition. It stops registered agents that have no recent approval.

**Rovo and MCP.** Turn on Rovo, then enable the tools in **Atlassian Administration > Apps > Sites > Connected apps > Pit Wall > Tools**. To connect Claude Code:

```bash
claude mcp add --transport http pitwall https://mcp.atlassian.com/forge/9c621f11-169a-4b80-bf7d-c70b8c90c297
```

## Development

```bash
npm install
npm --prefix static/race-control install --legacy-peer-deps
npm run build:ui
npm test
forge lint
```

The tests run the real backend code against stand-ins for Forge and Jira, not a live site.

| Folder | What is in it |
|---|---|
| `src` | Backend: events, rules, undo, approvals, Rovo and MCP tools |
| `static/race-control` | The React pages |
| `prompts`, `skills` | Instructions the Rovo agent runs on |
| `test` | Automated tests |

[MIT license](LICENSE)
