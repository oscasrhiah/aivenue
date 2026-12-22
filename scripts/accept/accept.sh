#!/bin/bash
# The whole acceptance of one build on Ubuntu, in one go and without a question:
#   bash accept.sh           in the folder of the acceptance package (release.txt, *.bundle, *.vsix, SHA256SUMS.txt, scripts/)
# As a normal user, in a terminal of the desktop session (X11), with Aivenue closed. Nothing of the user's is touched:
# every hub and app started here has a data folder of its own under results/. Each part runs even if an earlier one
# failed; results/summary.txt says what passed, and results-<date>.tar.gz is what to send back.
#   ONLY="verify stop crash attention vscode" runs some parts only (after a whole run: the others use what "verify" built). What
#   a part said before is replaced; the end judges all parts, those of earlier runs too.
set -u
HERE=$(dirname "$(readlink -f "$0")"); cd "$HERE" || exit 1
# shellcheck disable=SC1091
. ./release.txt   # VERSION, COMMIT, BRANCH, CONTROL
ALL="start package verify linux-only stop stop-control crash attention vscode"
ONLY=${ONLY:-verify stop crash attention vscode}
OUT=$HERE/results; V=$OUT/verify; T=$HERE/scripts
mkdir -p "$OUT/parts"; SUM=$OUT/summary.txt; [ "$ONLY" = "verify stop crash attention vscode" ] && rm -f "$OUT"/parts/*
# What a part says, in a file of its own: running it again replaces only that.
begin() { P=$OUT/parts/$1.txt; : > "$P"; }
say() { echo "$*" | tee -a "$P"; }
on() { case " $ONLY " in *" $1 "*) return 0;; *) return 1;; esac; }
# One part: everything it printed goes into results/<part>.log, its PASS / FAIL lines into the summary.
part() {
  local name=$1; shift
  begin "$name"; echo; echo "=== $name"
  "$@" 2>&1 | tee "$OUT/$name.log"; local code=${PIPESTATUS[0]}
  if [ "$code" = 0 ]; then say "--- $name: passed"; else say "--- $name: FAIL (exit $code)"; fi
  grep -E '^ *(PASS|FAIL|SKIP) ' "$OUT/$name.log" | awk '!said[$0]++' >> "$P"   # (verify prints its own summary again)
}

# What is missing on this computer is said before anything starts.
missing=
for c in git node npm python3 xprop dbus-monitor tar sha256sum; do command -v "$c" > /dev/null || missing="$missing $c"; done
[ -n "$missing" ] && { echo "Missing on this computer:$missing"; echo "(xprop: sudo apt install x11-utils; dbus-monitor: sudo apt install dbus)"; exit 2; }
[ "$(node -p 'Number(process.versions.node.split(".")[0]) >= 24')" = true ] || { echo "Node $(node -v) is too old: 24 or newer is needed on PATH"; exit 2; }
command -v opencode > /dev/null || [ -x "$HOME/.opencode/bin/opencode" ] || [ -x /opt/OpenCode/resources/opencode-cli ] || { echo "OpenCode is missing (npm install -g opencode-ai): two checks use it, with a free model and without a sign-in"; exit 2; }
command -v "${CODE:-code}" > /dev/null || { echo "VS Code is missing on PATH (set CODE to its command)"; exit 2; }
# (A browser from the snap store does not see the tests' folders in /tmp. Ubuntu's own chromium-browser is a script that starts it.)
browser=${AIVENUE_BROWSER:-$(command -v google-chrome google-chrome-stable chromium chromium-browser microsoft-edge microsoft-edge-stable | head -n 1)}
if [ ! -x "$browser" ] || [[ "$(readlink -f "$browser")" = */snap* ]] || head -c 4096 "$browser" | grep -qa /snap/; then
  echo "A Chrome, Chromium or Edge that is not from the snap store is missing: install Google Chrome, or set AIVENUE_BROWSER to its path"; exit 2
fi
[ "${XDG_SESSION_TYPE:-}" = x11 ] || { echo "This session is ${XDG_SESSION_TYPE:-unknown}: log in with \"Ubuntu on Xorg\" (X11)"; exit 2; }
pgrep -x aivenue > /dev/null && { echo "Aivenue is running: close it first"; exit 2; }
unset ELECTRON_RUN_AS_NODE
begin start
say "Aivenue $VERSION ($COMMIT), $(date '+%Y-%m-%d %H:%M'), $(lsb_release -ds 2>/dev/null), git $(git --version | cut -d' ' -f3), Node $(node -v), $browser"

if on verify; then
  begin package
  if sha256sum -c SHA256SUMS.txt > "$OUT/sha256.log" 2>&1; then say "PASS  the package is whole"; else say "FAIL  the package is not whole (results/sha256.log)"; fi
  # Types, every test twice, the package, its window; the tests only Linux can run must have run.
  part verify env BRANCH="$BRANCH" bash "$T/ubuntu-verify.sh" "$HERE"/*.bundle "$COMMIT" "$VERSION" "$V"
  part linux-only node "$T/linux-only-check.mjs" "$V/results/test-npm.log"
fi
P=$OUT/parts/start.txt
[ -f "$V/src/packages/desktop/dist/standalone.cjs" ] || { say "FAIL  nothing was built, the other parts cannot run"; ONLY=; }
if on stop; then
  part stop node "$T/stop-check.mjs" "$V/src" "$OUT/stop"
  # The same on the version before: it must show the fault here, or the check above proves nothing.
  if [ ! -f "$V/old/packages/desktop/dist/standalone.cjs" ]; then
    rm -rf "$V/old"
    git clone -q -b "$CONTROL" "$HERE"/*.bundle "$V/old" 2> "$OUT/old-build.log" && (cd "$V/old" && npm ci && node scripts/build.mjs --hub-only) >> "$OUT/old-build.log" 2>&1
  fi
  if [ -f "$V/old/packages/desktop/dist/standalone.cjs" ]; then part stop-control node "$T/stop-check.mjs" "$V/old" "$OUT/stop-control" --control
  else begin stop-control; say "FAIL  $CONTROL could not be built for the comparison (results/old-build.log)"; fi
fi
on crash && part crash node "$T/crash-check.mjs" "$V/src" "$OUT/crash"
on attention && part attention node "$T/attention-check.mjs" "$(ls -d "$V"/app/*/ | head -n 1)" "$OUT/attention"
# The .vsix as it would be published, in the VS Code of this computer (its own windows and settings are left alone).
on vscode && part vscode node "$T/vscode-live-check.mjs" "$HERE"/*.vsix "$OUT/vscode" "$COMMIT"

for p in $ALL; do cat "$OUT/parts/$p.txt" 2> /dev/null || echo "FAIL  $p did not run"; done > "$SUM"
F=$HERE/results-$(date +%Y%m%d-%H%M).tar.gz
# (Exit 1: a file changed meanwhile, such as a log. More than that: there is no whole archive.)
tar -czf "$F" --exclude=node_modules --exclude=src --exclude=old --exclude=app --exclude=vscode-user --exclude=vscode-ext --exclude='*.tar.gz' -C "$HERE" results; [ $? -gt 1 ] && echo "FAIL  the archive could not be written: send back the folder results instead" >> "$SUM"
echo; echo "================ $SUM"; cat "$SUM"; echo
if grep -q FAIL "$SUM"; then echo "Not everything passed. Send back $F"; exit 1; fi
echo "Everything passed. Send back $F, and go on with the list in 驗收清單.md"
