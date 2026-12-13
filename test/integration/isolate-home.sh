#!/bin/bash

# Isolate CLI state (SQLite DBs and caches) during integration tests so a
# developer's ~/.devcompass directory is never modified or read.
if [ -z "${DEVCOMPASS_HOME:-}" ]; then
  DEVCOMPASS_HOME="$(mktemp -d "${TMPDIR:-/tmp}/devcompass-integration-XXXXXX")"
  export DEVCOMPASS_HOME
  trap 'rm -rf "$DEVCOMPASS_HOME"' EXIT
fi
