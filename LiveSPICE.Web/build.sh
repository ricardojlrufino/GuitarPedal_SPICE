#!/usr/bin/env bash
# Builds the WebAssembly app and bundles the example circuits. Output: bin/Release/net8.0/browser-wasm/AppBundle
set -euo pipefail
cd "$(dirname "$0")"
export PATH="$HOME/dotnet:$PATH" DOTNET_CLI_TELEMETRY_OPTOUT=1
dotnet publish -c Release
OUT=bin/Release/net8.0/browser-wasm/AppBundle
rm -rf "$OUT/circuits"; mkdir -p "$OUT/circuits"
python3 - "$OUT/circuits" <<'PY'
import json, os, shutil, sys
dest = sys.argv[1]; root = os.path.abspath('..'); index = []
for group in ('Examples', 'Circuits'):
    d = os.path.join(root, 'Tests', group)
    for f in sorted(os.listdir(d)):
        if f.endswith('.schx'):
            shutil.copy(os.path.join(d, f), os.path.join(dest, group + '__' + f))
            index.append({'group': 'Exemplos' if group == 'Examples' else 'Testes do motor',
                          'name': f[:-5], 'file': 'circuits/' + group + '__' + f})
json.dump(index, open(os.path.join(dest, 'index.json'), 'w'), ensure_ascii=False, indent=1)
print(len(index), 'circuits')
PY
echo "Built: $OUT   (serve with ./serve.sh)"
