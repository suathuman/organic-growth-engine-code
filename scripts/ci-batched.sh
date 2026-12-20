#!/usr/bin/env bash
# OGE batched CI (2026-12-01): the SAME checks as scripts/ci.sh, run in resource-bounded batches so a low-disk / high-swap Mac
# can still produce a complete verification. It is not a substitute for ci.sh: it covers every test file, and it ends with
# "CI-BATCHED OK" only if every batch passed. Each batch: free-disk check first (abort below the reserve), one vitest process,
# files sequential (vitest.config fileParallelism:false), JSON results kept as evidence on the SSD.
# Low disk WAITS / PAUSES instead of aborting (see guard/watchdog below).
# Usage: OGE_INTERNAL_RESERVE_GB=<n> bash scripts/ci-batched.sh [evidence-dir]
set -euo pipefail
cd "$(dirname "$0")/.."
RESERVE_GB="${OGE_INTERNAL_RESERVE_GB:-5}"
OUT="${1:-evidence/runs/$(date +%Y-%m-%d)-ci-batched}"; mkdir -p "$OUT"
LOG="$OUT/batches.tsv"; printf 'batch\tfiles\tpassed\tfailed\tskipped\tfree_gib_before\tseconds\tstatus\n' > "$LOG"
free_gib() { df -k / | awk 'NR==2{printf "%.2f", $4/1048576}'; }
lt() { awk -v a="$1" -v b="$2" 'BEGIN{exit !(a < b)}'; }
# Low disk never aborts the run (user, 2026-12-02: "don't stop for the same problem"); it WAITS. The thresholds are not lowered:
# a batch starts only with >= RESERVE_GB free, and a running batch is PAUSED (SIGSTOP) below PAUSE_GB and resumed above RESUME_GB, so
# vitest never pushes the internal disk (swap) towards zero. Waiting is bounded (WAIT_MAX_S, default 4 h); only then does it abort.
PAUSE_GB="${OGE_CI_PAUSE_GB:-0.8}"; RESUME_GB="${OGE_CI_RESUME_GB:-1.5}"; WAIT_MAX_S="${OGE_CI_WAIT_MAX_S:-14400}"
# OGE_CI_LOWMEM=1: memory-light run (ONE worker, 1.5 GiB heap) so a run adds as little swap as possible. It does NOT lower any disk
# reserve: the storage guardian's internal floor (2 GiB, infrastructure/storage/guardian.ts) still applies. Recorded in the evidence (lowmem.txt).
LOWMEM_ARGS=""
if [ "${OGE_CI_LOWMEM:-0}" = "1" ]; then LOWMEM_ARGS="--maxWorkers=1"; OGE_CI_HEAP_MB="${OGE_CI_HEAP_MB:-1536}"; fi
guard() {
  local f w=0 need; need=$(awk -v r="$RESERVE_GB" 'BEGIN{printf "%.2f", r+0.3}'); f=$(free_gib)   # +0.3 GiB: vitest re-checks the reserve at setup
  while lt "$f" "$need"; do
    [ $w -ge "$WAIT_MAX_S" ] && { echo "ABORT: internal disk ${f} GiB < reserve ${RESERVE_GB} GiB for ${w}s before batch $1" >&2; printf '%s\t-\t-\t-\t-\t%s\t-\tABORTED_DISK\n' "$1" "$f" >> "$LOG"; exit 3; }
    [ $((w % 300)) -eq 0 ] && echo "   WAIT: free ${f} GiB < reserve ${RESERVE_GB} GiB before batch $1 (${w}s)" >&2
    sleep 30; w=$((w+30)); f=$(free_gib)
  done
  echo "$f"
}
vitest_pids() { pgrep -f "node_modules/.*vitest/(vitest\.mjs|dist/workers)" || true; }   # vitest only: never a shell whose text mentions vitest
watchdog() {   # pauses/resumes the running vitest on internal-disk pressure; logs every transition
  local paused=0 f
  while kill -0 "$1" 2>/dev/null; do
    f=$(free_gib)
    if [ $paused -eq 0 ] && lt "$f" "$PAUSE_GB"; then vitest_pids | xargs -r kill -STOP 2>/dev/null; paused=1; echo "$(date '+%T') PAUSE free=${f}GiB" >> "$OUT/watchdog.log"; fi
    if [ $paused -eq 1 ] && ! lt "$f" "$RESUME_GB"; then vitest_pids | xargs -r kill -CONT 2>/dev/null; paused=0; echo "$(date '+%T') RESUME free=${f}GiB" >> "$OUT/watchdog.log"; fi
    sleep 5
  done
  [ $paused -eq 1 ] && vitest_pids | xargs -r kill -CONT 2>/dev/null; true
}
export NODE_OPTIONS="${NODE_OPTIONS:-} --max-old-space-size=${OGE_CI_HEAP_MB:-3072}"   # bound vitest heap growth (less swap)
echo "== reserve ${RESERVE_GB} GiB · free $(free_gib) GiB · evidence $OUT"
[ -n "$LOWMEM_ARGS" ] && { echo "LOWMEM: reserve=${RESERVE_GB} GiB (unchanged), workers=1, heap=${OGE_CI_HEAP_MB} MB, pause<${PAUSE_GB} GiB; free at start $(free_gib) GiB" > "$OUT/lowmem.txt"; echo "== LOWMEM mode (see $OUT/lowmem.txt)"; }
BIN="$PWD/node_modules/.bin"; for t in tsc vitest; do [ -x "$BIN/$t" ] || { echo "missing $BIN/$t (run pnpm install)"; exit 1; }; done   # never a silent no-op (pnpm exec in a worktree exits 0 without running)
echo "== typecheck"; "$BIN/tsc" --noEmit

# batches: small, fast groups first; heavy e2e/acceptance files alone
INTEG=(); while IFS= read -r x; do INTEG+=("$x"); done < <(ls tests/integration/*.test.ts | sort)   # bash 3.2 (macOS): no mapfile
batches=("unit:tests/unit tests/property" "security:tests/security")
chunk=8; n=0
for ((i=0; i<${#INTEG[@]}; i+=chunk)); do n=$((n+1)); batches+=("integration-$n:${INTEG[*]:i:chunk}"); done
for f in tests/e2e/*.test.ts; do batches+=("e2e-$(basename "$f" .test.ts):$f"); done
# targeted run with the same wait/pause protection: OGE_CI_FILES="tests/a.test.ts tests/b.test.ts" (no scans; not a full CI)
if [ -n "${OGE_CI_FILES:-}" ]; then batches=("subset:$OGE_CI_FILES"); fi

FAILED=0
for b in "${batches[@]}"; do
  name="${b%%:*}"; files="${b#*:}"
  before=$(guard "$name"); t0=$(date +%s)
  echo "== batch $name (free ${before} GiB)"
  set +e
  for try in 1 2; do   # a batch that was paused by the watchdog may time out: it is re-run ONCE and both logs are kept
    p0=$(grep -c PAUSE "$OUT/watchdog.log" 2>/dev/null || true)
    # shellcheck disable=SC2086
    OGE_INTERNAL_RESERVE_GB="$RESERVE_GB" "$BIN/vitest" run $files $LOWMEM_ARGS --reporter=dot --reporter=json --outputFile.json="$OUT/$name.json" > "$OUT/$name.log" 2>&1 &
    vp=$!; watchdog $vp & wd=$!; wait $vp; rc=$?; wait $wd 2>/dev/null
    p1=$(grep -c PAUSE "$OUT/watchdog.log" 2>/dev/null || true)
    if [ $rc -ne 0 ] && [ "$p1" != "$p0" ] && [ $try -eq 1 ]; then cp "$OUT/$name.log" "$OUT/$name.paused-try1.log"; echo "   re-run $name (was paused during try 1)"; guard "$name" >/dev/null; continue; fi
    break
  done
  set -e
  read -r p f s nfiles < <(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(j.numPassedTests,j.numFailedTests,j.numPendingTests+(j.numTodoTests||0),j.numTotalTestSuites)' "$OUT/$name.json" 2>/dev/null || echo "0 0 0 0")
  st=$([ $rc -eq 0 ] && echo OK || echo FAIL); [ $rc -eq 0 ] || FAILED=1
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$name" "$nfiles" "$p" "$f" "$s" "$before" "$(( $(date +%s) - t0 ))" "$st" >> "$LOG"
  echo "   $st passed=$p failed=$f skipped=$s"
  [ $rc -eq 0 ] || tail -40 "$OUT/$name.log"
done

if [ -n "${OGE_CI_FILES:-}" ]; then column -t -s $'\t' "$LOG"; [ $FAILED -eq 0 ] && { echo "SUBSET OK"; exit 0; } || { echo "SUBSET FAILED"; exit 1; }; fi
echo "== secret scan (tracked files)"
if git ls-files -z | xargs -0 grep -nIE '(apify_api_[A-Za-z0-9]{10,}|wh_[0-9a-f]{40,}|sk-ant-[A-Za-z0-9_-]{20,}|shp(at|ss|ca|pa)_[A-Za-z0-9]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|AKIA[0-9A-Z]{16})' ; then echo "SECRET-LIKE STRING FOUND"; exit 1; fi
echo "== licenses (prod deps)"; pnpm -s licenses list --prod --json | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));const ok=new Set(["MIT","ISC","BSD-2-Clause","BSD-3-Clause","Apache-2.0","0BSD","BlueOak-1.0.0","Unlicense"]);let bad=[];for(const[l,ps]of Object.entries(d))if(!ok.has(l))bad.push(l+": "+ps.map(p=>p.name).join(","));if(bad.length){console.log("REVIEW LICENSES:\n"+bad.join("\n"));process.exit(1)}'
echo "== licenses (native pixi deps + model hashes)"; python3 -I scripts/native-licenses.py
column -t -s $'\t' "$LOG"
awk -F'\t' 'NR>1{p+=$3;f+=$4;s+=$5} END{printf "TOTAL passed=%d failed=%d skipped=%d\n",p,f,s}' "$LOG" | tee "$OUT/total.txt"
git rev-parse HEAD > "$OUT/commit.txt"
[ $FAILED -eq 0 ] && echo "CI-BATCHED OK" || { echo "CI-BATCHED FAILED"; exit 1; }
