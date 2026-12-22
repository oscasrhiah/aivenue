#!/bin/bash
# The whole acceptance of one build on Ubuntu, in one go and without a question:
#   bash accept.sh           in the folder of the acceptance package (release.txt, *.bundle, SHA256SUMS.txt, scripts/)
# As a normal user, in a terminal of the desktop session (X11), with Aivenue closed. Nothing of the user's is touched:
# every hub and app started here has a data folder of its own under results/. Each part runs even if an earlier one
# failed; results/summary.txt says what passed, and results-<date>.tar.gz is what to send back.
#   ONLY="verify stop crash attention" runs some parts only (after a whole run: the others use what "verify" built).
set -u
HERE=$(dirname "$(readlink -f "$0")"); cd "$HERE" || exit 1
# shellcheck disable=SC1091
. ./release.txt   # VERSION, COMMIT, BRANCH, CONTROL
ONLY=${ONLY:-verify stop crash attention}
OUT=$HERE/results; V=$OUT/verify; T=$HERE/scripts
mkdir -p "$OUT"; SUM=$OUT/summary.txt; [ "$ONLY" = "verify stop crash attention" ] && : > "$SUM"
say() { echo "$*" | tee -a "$SUM"; }
on() { case " $ONLY " in *" $1 "*) return 0;; *) return 1;; esac; }
# One part: its PASS / FAIL lines go into the summary, everything it printed into results/<part>.log.
part() {
  local name=$1; shift
  echo; echo "=== $name"
  "$@" 2>&1 | tee "$OUT/$name.log"; local code=${PIPESTATUS[0]}
  say "--- $name: $([ "$code" = 0 ] && echo passed || echo "FAILED (exit $code)")"
  grep -E '^ *(PASS|FAIL|SKIP) ' "$OUT/$name.log" >> "$SUM"
}

# What is missing on this computer is said before anything starts.
missing=
for c in git node npm python3 xprop dbus-monitor tar sha256sum pgrep; do command -v "$c" > /dev/null || missing="$missing $c"; done
[ -n "$missing" ] && { echo "Missing on this computer:$missing"; echo "(xprop: sudo apt install x11-utils; dbus-monitor: sudo apt install dbus)"; exit 2; }
[ "$(node -p 'Number(process.versions.node.split(".")[0]) >= 24')" = true ] || { echo "Node $(node -v) is too old: 24 or newer is needed on PATH"; exit 2; }
[ "${XDG_SESSION_TYPE:-}" = x11 ] || { echo "This session is ${XDG_SESSION_TYPE:-unknown}: log in with \"Ubuntu on Xorg\" (X11)"; exit 2; }
pgrep -x aivenue > /dev/null && { echo "Aivenue is running: close it first"; exit 2; }
unset ELECTRON_RUN_AS_NODE
say "Aivenue $VERSION ($COMMIT), $(date '+%Y-%m-%d %H:%M'), $(lsb_release -ds 2>/dev/null), git $(git --version | cut -d' ' -f3), Node $(node -v)"

if on verify; then
  if sha256sum -c SHA256SUMS.txt > "$OUT/sha256.log" 2>&1; then say "PASS  the package is whole"; else say "FAIL  the package is not whole (results/sha256.log)"; fi
  # Types, every test twice, the package, its window; the tests only Linux can run must have run.
  part verify env BRANCH="$BRANCH" bash "$T/ubuntu-verify.sh" "$HERE"/*.bundle "$COMMIT" "$VERSION" "$V"
  part linux-only node "$T/linux-only-check.mjs" "$V/results/test-npm.log"
fi
[ -f "$V/src/packages/desktop/dist/standalone.cjs" ] || { say "FAIL  nothing was built, the other parts cannot run"; ONLY=; }
if on stop; then
  part stop node "$T/stop-check.mjs" "$V/src" "$OUT/stop"
  # The same on the version before: it must show the fault here, or the check above proves nothing.
  if [ ! -d "$V/old" ]; then
    git clone -q -b "$CONTROL" "$HERE"/*.bundle "$V/old" 2> "$OUT/old-build.log" && (cd "$V/old" && npm ci && node scripts/build.mjs --hub-only) >> "$OUT/old-build.log" 2>&1 || say "FAIL  $CONTROL could not be built for the comparison (results/old-build.log)"
  fi
  part stop-control node "$T/stop-check.mjs" "$V/old" "$OUT/stop-control" --control
fi
on crash && part crash node "$T/crash-check.mjs" "$V/src" "$OUT/crash"
on attention && part attention python3 "$T/attention-check.py" "$(ls -d "$V"/app/*/ | head -n 1)" "$T" "$OUT/attention"

F=$HERE/results-$(date +%Y%m%d-%H%M).tar.gz
tar -czf "$F" --exclude=node_modules --exclude=src --exclude=old --exclude=app --exclude='*.tar.gz' -C "$HERE" results
echo; echo "================ $SUM"; cat "$SUM"; echo
if grep -q FAIL "$SUM"; then echo "Not everything passed. Send back $F"; exit 1; fi
echo "Everything passed. Send back $F, and go on with the list in 驗收清單.md"
