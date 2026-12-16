#!/usr/bin/env bash
# Convenience wrapper: bash tests/sync/run.sh [S01 S07 ...]  (see run.js)
exec node "$(cd "$(dirname "$0")" && pwd)/run.js" "$@"
