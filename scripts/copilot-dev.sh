#!/usr/bin/env bash
# Runs the Copilot bridge on the host for the dev app (localhost/gpt).
# Binds 127.0.0.1 only: GET /auth/token returns the raw token with no caller
# check, so the bridge must be reachable by the app alone.
# COPILOT_PYTHON: a Python with microsoft-copilot-sdk, fastapi, uvicorn installed.
# COPILOT_STATE: state folder (default ~/Documents/synergyAI/copilot).
# The app offers Copilot on the individual edition only. For the dev app (hosted edition) set
# COPILOT_DEV_SHARED_SIGNIN=1 in backend/.env: every dev user then shares this bridge's ONE sign-in.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
state="${COPILOT_STATE:-$HOME/Documents/synergyAI/copilot}"
mkdir -p "$state"
exec "${COPILOT_PYTHON:-python3}" "$here/frontend/assets/py/copilot_bridge.py" \
  --serve --host 127.0.0.1 --port 8792 --state "$state" --auth
