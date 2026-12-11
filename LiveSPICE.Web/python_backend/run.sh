#!/usr/bin/env bash
# Builds the native engine (ProcessWav) if needed and starts the Python backend.
#   ./run.sh [--port 8080] [--host 127.0.0.1]
set -euo pipefail
cd "$(dirname "$0")"
export PATH="$HOME/dotnet:$PATH" DOTNET_CLI_TELEMETRY_OPTOUT=1
dotnet build ../../ProcessWav -c Release -v q --nologo | tail -1
exec python3 server.py "$@"
