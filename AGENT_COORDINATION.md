<!-- BEGIN APPOS AGENT COORDINATION -->
## AppOS development coordination

- Role: sdk
- Canonical project key: /Users/d/Documents/GitHub/AppOS/plugin-sdk
- Initial pilot identity: BlueLake
- MCP server: appos_agent_mail
- Shared inventory: /Users/d/infra/agent-mail/inventory.json
- Shared policy: /Users/d/infra/agent-mail/templates/AGENTS.coordination.md
- Configuration and operations: /Users/d/infra/agent-mail/CONFIGURATION.md

Read the shared policy before starting a coordination task. Retain this repository
as the project key while editing its worktrees. Use the existing owning Flow task.
One active session may use the named pilot identity; concurrent workers require distinct identities.

### Inbox watch

Follow [the SDK Agent Mail watch guide](docs/AGENT-MAIL-WATCH-SETUP.md) at session startup.
For its commands, set `canonical_repo` to `/Users/d/Documents/GitHub/AppOS/plugin-sdk`
and `agent_mail_root` to `/Users/d/infra/agent-mail`. The installed `agent-hold`
runbook is at `/Users/d/Documents/GitHub/_system/agent-hold/README.md`.

The BlueLake conductor owns the single durable watch. Check the inbox at startup,
before selecting work or editing shared contracts, before handoff, and after each
task closes. Check the hold during work. On a new-ID exit, triage the mail, update
the private baseline, and re-arm the watch.
<!-- END APPOS AGENT COORDINATION -->
