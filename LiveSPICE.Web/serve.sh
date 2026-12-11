#!/usr/bin/env bash
# Serves the built app at http://localhost:8080
cd "$(dirname "$0")/bin/Release/net8.0/browser-wasm/AppBundle" && exec python3 -m http.server "${1:-8080}"
