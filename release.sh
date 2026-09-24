#!/usr/bin/env bash
set -euo pipefail

# Every release phase is explicit, resumable, and bound to a frozen manifest.
# The helper refuses the retired `./release.sh <version>` one-shot route.
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec node "$ROOT/packages/plugin-types/tools/release-candidate.mjs" "$@"
