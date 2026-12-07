# Set up the plugin-sdk Agent Mail inbox watch

The SDK conductor checks Agent Mail at session startup, before selecting work or editing a shared contract, before handing off, and after each task closes. During work, use the same mail-only loop as the AppOS Plugins Factory. The watcher sleeps 75 seconds between polls, peeks at up to 20 inbox entries, and exits with the first batch of IDs outside the triaged baseline. The conductor handles the alert and re-arms the watch.

## Verify the checkout and pilot

Read the SDK's local `AGENT_COORDINATION.md`, the shared coordination policy, and `README.md` in your installed `agent-hold` checkout before the first run. Use the canonical SDK checkout and the `BlueLake` pilot from the AppOS Agent Mail inventory. Keep one conductor per pilot identity. Linked worktrees share the same identity and watcher.

Set `canonical_repo` to the SDK checkout path and `agent_mail_root` to your installed Agent Mail directory. On the AppOS coordination host the Python executable is `/opt/homebrew/bin/python3`. Run the setup from the SDK checkout or one of its linked worktrees.

```sh
canonical_repo=/absolute/path/to/canonical/plugin-sdk
agent_mail_root=/absolute/path/to/installed/agent-mail
mail_python=/opt/homebrew/bin/python3
pilot_agent=BlueLake
pilot_startup="$agent_mail_root/scripts/start-pilot-session.py"

git -C "$canonical_repo" rev-parse --path-format=absolute --git-common-dir
git rev-parse --path-format=absolute --git-common-dir
"$mail_python" -B "$pilot_startup" --limit 20
```

Continue once both Git common directories match and the helper returns the canonical SDK path and `BlueLake`. The local launchd job provides the Agent Mail service. In a newly configured client, use `appos_agent_mail` → `health_check` and `whois` with `include_recent_commits: false`. If the pilot is still using its bootstrap profile, the assigned sole owner follows the first-use activation procedure in the installation's `CONFIGURATION.md` with the actual client and verified active model. The watcher always uses ordinary startup.

For a manual check, rerun ordinary startup or use `appos_agent_mail` → `fetch_inbox` with the same project and pilot, `limit: 20`, `include_bodies: false`, and `mark_read: false`. Read relevant bodies on demand and handle requested acknowledgments deliberately. The watcher leaves read and acknowledgment state as it finds them. The 20-message window can miss older mail after a burst, so consult the inbox's history when catching up on a backlog.

## Start the watch

Use the canonical checkout for the working directory so the watch survives linked-worktree cleanup. Keep the baseline and `holdctl` logs in the ignored, owner-only directory below. Continue once `git check-ignore` succeeds and the directory exists with mode `0700`.

```sh
watch_name=agent-mail-watch
watch_state="$canonical_repo/.flow/tmp/agent-mail-watch"
git -C "$canonical_repo" check-ignore -q -- .flow/tmp/agent-mail-watch/ &&
  (umask 077; mkdir -p "$watch_state" && chmod 700 "$watch_state")
```

After your startup inbox check, initialize `seen.json` on the first run. Enter only IDs you have triaged. Start with `[]` if you want the existing untriaged inbox to trigger the first alert. Preserve the file across sessions.

```sh
if [ ! -e "$watch_state/seen.json" ]; then
  (umask 077; set -C; printf '%s\n' '[]' > "$watch_state/seen.json")
fi

holdctl status --name "$watch_name" --state-dir "$watch_state"
```

Reuse a running hold. Start a hold with the following command on first setup or after handling the previous run's exit.

```sh
holdctl start --name "$watch_name" --state-dir "$watch_state" \
  --cwd "$canonical_repo" --stdin null -- \
  "$mail_python" -B "$canonical_repo/scripts/watch-agent-mail.py" \
  "$pilot_startup" "$watch_state/seen.json" \
  --project "$canonical_repo" --agent "$pilot_agent"
```

## Triage and re-arm

1. Check `holdctl status` during work and inspect the private log path it reports. `Agent Mail poll OK` confirms the helper returned a valid inbox. `MAIL new IDs:` lists the new IDs and the hold exits successfully. A failed, malformed, or timed-out fetch leaves the baseline intact and retries after the next 75-second sleep. The helper call times out after 90 seconds. If the log reports a poll failure, run ordinary startup to diagnose it. An invalid baseline or an unexpected project or pilot produces an error and stops the hold.
2. On a new-ID alert, fetch and triage the inbox using the manual check. Apply task and handoff decisions in the owning Flow workflow. Add the newly triaged IDs to the `seen.json` array while the hold is stopped, keeping the prior IDs.
3. Repeat `holdctl start` and check status. At session resume, run the startup inbox check and inspect the previous hold before starting a replacement. If it exited or was lost, triage any pending mail and re-arm using the same baseline.

For a delivery check, use an actual incoming message or have an authorized peer with an approved contact route send one agreed test message to `BlueLake@<canonical SDK path>`. Check for a new-ID exit and verify with ordinary startup that the message is still unread. After triage and re-arming, confirm that the same ID leaves the next hold running through a successful poll.
