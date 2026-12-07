"""Wait for inbox IDs that the AppOS conductor has yet to triage."""

import argparse
import json
from pathlib import Path
import subprocess
import sys
import time


POLL_INTERVAL = 75
POLL_TIMEOUT = 90
INBOX_LIMIT = 20


def message_ids(values):
    if not isinstance(values, list) or any(type(value) is not int or value < 1 for value in values):
        raise ValueError("Expected a list of positive message IDs")
    return set(values)


def read_inbox(startup, project, agent):
    result = subprocess.run(
        [sys.executable, "-B", startup, "--limit", str(INBOX_LIMIT)],
        capture_output=True, encoding="utf-8", check=True, timeout=POLL_TIMEOUT,
    )
    payload = json.loads(result.stdout)
    inbox = payload["inbox"]
    if not isinstance(inbox, list) or len(inbox) > INBOX_LIMIT:
        raise ValueError("Expected a bounded inbox list")
    if (payload["project_key"], payload["agent_name"]) != (project, agent):
        return None
    return message_ids([message["id"] for message in inbox])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("startup", type=Path, help="Path to the installed start-pilot-session.py")
    parser.add_argument("baseline", type=Path, help="JSON array of triaged message IDs")
    parser.add_argument("--project", required=True, help="Canonical Agent Mail project key")
    parser.add_argument("--agent", required=True, help="Pilot identity from the inventory")
    args = parser.parse_args()

    try:
        seen = message_ids(json.loads(args.baseline.read_text(encoding="utf-8")))
    except (OSError, ValueError):
        sys.exit("Cannot read the Agent Mail baseline as a JSON array of positive message IDs")

    reported_failure = False
    reported_success = False
    while True:
        time.sleep(POLL_INTERVAL)
        try:
            ids = read_inbox(args.startup, args.project, args.agent)
        except (OSError, subprocess.SubprocessError, KeyError, TypeError, ValueError):
            if not reported_failure:
                print("Agent Mail poll failed. Retrying. Use ordinary startup to diagnose.", flush=True)
                reported_failure = True
            continue

        if ids is None:
            sys.exit("Agent Mail startup resolved an unexpected project or identity")
        new_ids = ids - seen
        if new_ids:
            print("MAIL new IDs:", *sorted(new_ids), flush=True)
            return
        if not reported_success:
            print("Agent Mail poll OK", flush=True)
            reported_success = True


if __name__ == "__main__":
    main()
