# Privacy

Pit Wall runs entirely on Atlassian Forge. Everything it stores stays in Forge storage, separately for each Jira site. It has no servers of its own and sends nothing outside Atlassian's platform.

**What it stores**
- A log of changes made by agents and apps: the issue key, the field, the old and new value, the time, the account id and the display name. For an assignee change, that includes the people involved.
- Rules, agent names, approval requests, reasons typed by reviewers, and Rewind receipts, with the account id of the person who acted.
- Edits made by people, only if a Jira admin turns on "Also log edits by people". It is off by default.

**What it is used for**
To show what agents changed, to check the rules, to hold requests for approval, and to undo changes. It is not used for anything else, and it is not sold or shared.

**AI**
The steward's report sends the logged changes of one agent to a language model through Atlassian's Forge LLM service. If the model is not available, Pit Wall writes the report from a fixed template.

**Logs**
When something fails, Pit Wall writes the issue key and an error message to its app log, not field values. We use these logs only to fix problems. A site admin can turn off our access to them in Atlassian Administration.

**How long it is kept**
Rewind receipts are deleted after 30 days. The log is kept until the app is uninstalled, when Atlassian deletes the app's storage under its own schedule.

**Closed and renamed accounts**
Once a week Pit Wall reports to Atlassian which account ids it holds. If an account was closed, its id and name are removed from the records. If it was renamed, the name is refreshed.

**Questions**
Open an issue in this repository. Please do not post personal data there.
