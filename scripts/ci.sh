#!/usr/bin/env bash
# OGE local CI: typecheck → tests (real PG, oge_test) → secret scan → license list (offline).
# Network checks (pnpm audit) only with OGE_NETWORK=1 (spec §16.3: network tests explicitly opt-in).
set -euo pipefail
cd "$(dirname "$0")/.."
BIN="$PWD/node_modules/.bin"; for t in tsc vitest; do [ -x "$BIN/$t" ] || { echo "missing $BIN/$t (run pnpm install)"; exit 1; }; done   # never a silent no-op (pnpm exec in a worktree exits 0 without running)
echo "== typecheck"; "$BIN/tsc" --noEmit
echo "== tests"; "$BIN/vitest" run
echo "== secret scan (tracked files)"
if git ls-files -z | xargs -0 grep -nIE '(apify_api_[A-Za-z0-9]{10,}|wh_[0-9a-f]{40,}|sk-ant-[A-Za-z0-9_-]{20,}|shp(at|ss|ca|pa)_[A-Za-z0-9]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|AKIA[0-9A-Z]{16})' ; then echo "SECRET-LIKE STRING FOUND"; exit 1; fi
# Unlicense (OSI-approved public-domain dedication) allowed 2026-11-28: fast-sha256 via standardwebhooks via @anthropic-ai/sdk.
echo "== licenses (prod deps)"; pnpm -s licenses list --prod --json | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));const ok=new Set(["MIT","ISC","BSD-2-Clause","BSD-3-Clause","Apache-2.0","0BSD","BlueOak-1.0.0","Unlicense"]);let bad=[];for(const[l,ps]of Object.entries(d))if(!ok.has(l))bad.push(l+": "+ps.map(p=>p.name).join(","));console.log(Object.keys(d).join(", "));if(bad.length){console.log("REVIEW LICENSES:\n"+bad.join("\n"));process.exit(1)}'
echo "== licenses (native pixi deps + model hashes)"; python3 -I scripts/native-licenses.py
if [ "${OGE_NETWORK:-0}" = "1" ]; then echo "== pnpm audit (network)"; pnpm audit --prod; fi
echo "CI OK"
