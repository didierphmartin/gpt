#!/usr/bin/env bash
# Start the Python backend on port 3002 for development (PHP: Apache /gpt/backend, Node: 3001).
# Docker does not use this file: compose.yaml starts uvicorn itself.
#
# Listens on this machine only. BACKEND_HOST=0.0.0.0 ./run.sh opens it to the network, and automatic sign-in
# (/auth/local-session) is then forced off: it trusts the Host and Sec-Fetch-Site headers, which any other
# machine can forge, so with it on every machine on the network would get the admin's session.
cd "$(dirname "$0")"
source .venv/bin/activate
BACKEND_HOST="${BACKEND_HOST:-127.0.0.1}"
case "$BACKEND_HOST" in
    127.0.0.1|localhost|::1) ;;
    *) export GPT_AUTO_SIGNIN=0 ;;
esac
exec uvicorn main:app --host "$BACKEND_HOST" --port "${PORT:-3002}" --reload
