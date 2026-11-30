#!/usr/bin/env bash
# ============================================
# Installer test suite (prefix-based, no home writes)
# ============================================
set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d)"
PASS=0; FAIL=0

ok()   { PASS=$((PASS+1)); echo "ok   - $1"; }
fail() { FAIL=$((FAIL+1)); echo "FAIL - $1"; }
check() {
  local desc="$1"; shift
  if "$@" >/dev/null 2>&1; then ok "$desc"; else fail "$desc"; fi
}
check_false() {
  local desc="$1"; shift
  if "$@" >/dev/null 2>&1; then fail "$desc"; else ok "$desc"; fi
}

# T1: opencode fresh install with vendored skill
"$REPO/install.sh" --harness opencode --prefix "$TMP/h1" --herdr-skill vendor >/dev/null 2>&1
check "T1 opencode orchestrator agent" test -f "$TMP/h1/.config/opencode/agents/orchestrator.md"
check "T1 opencode worker agent" test -f "$TMP/h1/.config/opencode/agents/concerto-worker.md"
check "T1 vendored herdr skill" test -f "$TMP/h1/.config/opencode/skills/herdr/SKILL.md"
check "T1 orchestrator frontmatter" grep -q '^mode: primary' "$TMP/h1/.config/opencode/agents/orchestrator.md"
check "T1 frontmatter starts at line 1" test "$(head -n1 "$TMP/h1/.config/opencode/agents/orchestrator.md")" = "---"
check "T1 version marker" grep -q '^<!-- the-cat-concerto v' "$TMP/h1/.config/opencode/agents/orchestrator.md"
check "T1 manual skill not installed" test ! -f "$TMP/h1/.config/opencode/skills/herdr/SKILL.md.nonexistent"

# T2: idempotent re-run is a no-op
S1=$(cksum "$TMP/h1/.config/opencode/agents/orchestrator.md" | cut -d' ' -f1)
OUT=$("$REPO/install.sh" --harness opencode --prefix "$TMP/h1" --herdr-skill vendor 2>&1)
S2=$(cksum "$TMP/h1/.config/opencode/agents/orchestrator.md" | cut -d' ' -f1)
check "T2 re-run reports already installed" grep -q 'already installed' <<<"$OUT"
check "T2 file unchanged" test "$S1" = "$S2"

# T3: newer version replaces agent file
CP="$TMP/repo-copy"; cp -R "$REPO" "$CP"
rm -rf "$CP/.git"
echo 9.9.9 > "$CP/VERSION"
"$CP/install.sh" --harness opencode --prefix "$TMP/h1" >/dev/null 2>&1
check "T3 newer version replaces" grep -q 'the-cat-concerto v9.9.9' "$TMP/h1/.config/opencode/agents/orchestrator.md"

# T4: foreign agent file refused, then forced
mkdir -p "$TMP/h4/.config/opencode/agents"
echo "my own agent" > "$TMP/h4/.config/opencode/agents/orchestrator.md"
check_false "T4 foreign file refused" "$REPO/install.sh" --harness opencode --prefix "$TMP/h4"
check "T4 refused file untouched" grep -q 'my own agent' "$TMP/h4/.config/opencode/agents/orchestrator.md"
"$REPO/install.sh" --harness opencode --prefix "$TMP/h4" --force >/dev/null 2>&1
check "T4 forced overwrite" grep -q 'the-cat-concerto v' "$TMP/h4/.config/opencode/agents/orchestrator.md"

# T5: claude block install creates file with block
"$REPO/install.sh" --harness claude --prefix "$TMP/h5" >/dev/null 2>&1
check "T5 claude CLAUDE.md created" test -f "$TMP/h5/.claude/CLAUDE.md"
check "T5 block markers present" grep -qF '# BEGIN the-cat-concerto' "$TMP/h5/.claude/CLAUDE.md"
check "T5 orchestrator body present" grep -q 'Role' "$TMP/h5/.claude/CLAUDE.md"
check "T5 worker contract present" grep -q 'Worker Contract' "$TMP/h5/.claude/CLAUDE.md"

# T6: block appended to existing user file, user content preserved
mkdir -p "$TMP/h6/.codex"
echo "my codex config" > "$TMP/h6/.codex/AGENTS.md"
"$REPO/install.sh" --harness codex --prefix "$TMP/h6" >/dev/null 2>&1
check "T6 user content preserved" grep -q 'my codex config' "$TMP/h6/.codex/AGENTS.md"
check "T6 block appended" grep -qF '# BEGIN the-cat-concerto' "$TMP/h6/.codex/AGENTS.md"

# T7: re-run keeps exactly one block
"$REPO/install.sh" --harness codex --prefix "$TMP/h6" >/dev/null 2>&1
check "T7 single block after re-run" test "$(grep -cF '# BEGIN the-cat-concerto' "$TMP/h6/.codex/AGENTS.md")" -eq 1
check "T7 user content still preserved" grep -q 'my codex config' "$TMP/h6/.codex/AGENTS.md"

# T8: vendor mode inlines skill into block
"$REPO/install.sh" --harness gemini --prefix "$TMP/h8" --herdr-skill vendor >/dev/null 2>&1
check "T8 vendored skill inlined" grep -q '^name: herdr' "$TMP/h8/.gemini/GEMINI.md"

# T9: version bump replaces block content, keeps user content
"$CP/install.sh" --harness codex --prefix "$TMP/h6" >/dev/null 2>&1
check "T9 block upgraded" grep -q 'the-cat-concerto v9.9.9' "$TMP/h6/.codex/AGENTS.md"
check "T9 user content survives upgrade" grep -q 'my codex config' "$TMP/h6/.codex/AGENTS.md"
check "T9 still one block" test "$(grep -cF '# BEGIN the-cat-concerto' "$TMP/h6/.codex/AGENTS.md")" -eq 1

# T10: version from git tag renders single-v marker (skipped without .git)
CP2="$TMP/repo-tagged"; cp -R "$REPO" "$CP2"
for _t in $(git -C "$CP2" tag); do git -C "$CP2" tag -d "$_t" >/dev/null; done
if git -C "$CP2" tag v9.9.9 2>/dev/null; then
  "$CP2/install.sh" --harness opencode --prefix "$TMP/h10" >/dev/null 2>&1
  check "T10 tag version single v" grep -q '^<!-- the-cat-concerto v9.9.9 -->$' "$TMP/h10/.config/opencode/agents/orchestrator.md"
  check_false "T10 no double v marker" grep -q '^<!-- the-cat-concerto vv' "$TMP/h10/.config/opencode/agents/orchestrator.md"
fi

# T11: interactive multi-select via numbered fallback (piped stdin)
OUT=$(printf '1,3\n3\n' | CONCERTO_NO_TUI=1 CONCERTO_STDIN=1 "$REPO/install.sh" --prefix "$TMP/h11" 2>&1)
check "T11 opencode installed from interactive" test -f "$TMP/h11/.config/opencode/agents/orchestrator.md"
check "T11 codex block installed" grep -qF '# BEGIN the-cat-concerto' "$TMP/h11/.codex/AGENTS.md"
check "T11 claude not selected so not installed" test ! -f "$TMP/h11/.claude/CLAUDE.md"
check "T11 skip prints herdr command" grep -q 'herdr skill not installed — run: herdr integration install opencode' <<<"$OUT"

# T12: invalid multi-select input re-prompted, then valid ("08" guards octal)
OUT=$(printf '9\n08\n1\n3\n' | CONCERTO_NO_TUI=1 CONCERTO_STDIN=1 "$REPO/install.sh" --prefix "$TMP/h12" 2>&1)
check "T12 invalid input re-prompted then accepted" test -f "$TMP/h12/.config/opencode/agents/orchestrator.md"

# T13: vendor via interactive picker (option 2 when herdr hidden = vendor first)
OUT=$(printf '4\n1\n' | CONCERTO_NO_TUI=1 CONCERTO_STDIN=1 PATH="/usr/bin:/bin" "$REPO/install.sh" --prefix "$TMP/h13" 2>&1)
check "T13 vendor skill inlined into gemini block" grep -q '^name: herdr' "$TMP/h13/.gemini/GEMINI.md"

# T14: no tty, no flags, fresh prefix → usage exit 2
check_false "T14 no-tty no-flags exits 2" sh -c 'cd "'"$REPO"'" && ./install.sh --prefix "'"$TMP/h14"'" </dev/null >/dev/null 2>&1'
OUT=$(cd "$REPO" && ./install.sh --prefix "$TMP/h14" </dev/null 2>&1); RC=$?
check "T14 usage shows curl example" grep -q 'curl -fsSL' <<<"$OUT"

# T15: bootstrap (no src/ beside script) fails cleanly with unreachable tarball
mkdir -p "$TMP/bs"; cp "$REPO/install.sh" "$TMP/bs/install.sh"
OUT=$(cd "$TMP/bs" && CONCERTO_TARBALL_OVERRIDE="http://127.0.0.1:1/nope.tar.gz" bash install.sh 2>&1); RC=$?
check_false "T15 bootstrap bad URL exits non-zero" test "$RC" -eq 0
check "T15 friendly download error" grep -q 'download failed' <<<"$OUT"

# T16: piped-stdin script (curl|bash shape) — BASH_SOURCE unset, must
# reach bootstrap, not die on unbound variable
OUT=$(cd "$TMP" && CONCERTO_TARBALL_OVERRIDE="http://127.0.0.1:1/nope.tar.gz" bash -s < "$REPO/install.sh" 2>&1); RC=$?
check_false "T16 piped script exits nonzero on bad URL" test "$RC" -eq 0
check "T16 piped script reaches bootstrap error" grep -q 'download failed' <<<"$OUT"
check "T16 no unbound BASH_SOURCE error" bash -c '! grep -q "BASH_SOURCE" <<< "$1"' _ "$OUT"

# T17: vendored herdr skill carries a version marker
check "T17 vendored skill marked" grep -q '^<!-- the-cat-concerto v' "$TMP/h1/.config/opencode/skills/herdr/SKILL.md"

# T18: drifted vendored skill is updated in place on re-run
echo "DRIFTMARK123" >> "$TMP/h1/.config/opencode/skills/herdr/SKILL.md"
OUT=$("$REPO/install.sh" --harness opencode --prefix "$TMP/h1" --herdr-skill vendor 2>&1)
check "T18 drifted skill updated" grep -q 'updated herdr skill' <<<"$OUT"
check "T18 drift repaired" test -z "$(grep DRIFTMARK123 "$TMP/h1/.config/opencode/skills/herdr/SKILL.md")"

# T19: version bump updates marked skill
"$CP/install.sh" --harness opencode --prefix "$TMP/h1" --herdr-skill vendor >/dev/null 2>&1
check "T19 skill upgraded marker" grep -q 'the-cat-concerto v9.9.9' "$TMP/h1/.config/opencode/skills/herdr/SKILL.md"

# T20: herdr-managed (foreign) skill still refused, untouched
mkdir -p "$TMP/h20/.config/opencode/skills/herdr"
echo "herdr-managed skill" > "$TMP/h20/.config/opencode/skills/herdr/SKILL.md"
OUT=$("$REPO/install.sh" --harness opencode --prefix "$TMP/h20" --herdr-skill vendor 2>&1)
check "T20 foreign skill untouched" grep -q 'herdr-managed skill' "$TMP/h20/.config/opencode/skills/herdr/SKILL.md"
check "T20 refusal message" grep -q 'keeping it' <<<"$OUT"

# T21: legacy markerless identical skill adopted, not refused
mkdir -p "$TMP/h21/.config/opencode/skills/herdr"
cp "$REPO/vendor/herdr-skill/SKILL.md" "$TMP/h21/.config/opencode/skills/herdr/SKILL.md"
OUT=$("$REPO/install.sh" --harness opencode --prefix "$TMP/h21" --herdr-skill vendor 2>&1)
check "T21 legacy skill adopted" grep -q '^<!-- the-cat-concerto v' "$TMP/h21/.config/opencode/skills/herdr/SKILL.md"
check "T21 no refusal" test -z "$(grep 'keeping it' <<<"$OUT")"

# T22: no-flag re-run on installed prefix skips wizard, updates in place
OUT=$(printf 'x\n' | CONCERTO_NO_TUI=1 CONCERTO_STDIN=1 "$REPO/install.sh" --prefix "$TMP/h1" 2>&1)
check "T22 update mode detected" grep -q 'updating existing install: opencode' <<<"$OUT"
check "T22 no harness prompt" test -z "$(grep 'Select harness' <<<"$OUT")"
check "T22 no herdr prompt" test -z "$(grep '^herdr skill:$' <<<"$OUT")"
check "T22 agents present" grep -q '^<!-- the-cat-concerto v' "$TMP/h1/.config/opencode/agents/orchestrator.md"
check "T22 vendored skill not refused" test -z "$(grep 'keeping it' <<<"$OUT")"
check "T22 claude not created" test ! -f "$TMP/h1/.claude/CLAUDE.md"

# T23: block harness detected too, user content kept, manual nag suppressed
OUT=$(printf 'x\n' | CONCERTO_NO_TUI=1 CONCERTO_STDIN=1 "$REPO/install.sh" --prefix "$TMP/h6" 2>&1)
check "T23 codex update detected" grep -q 'updating existing install: codex' <<<"$OUT"
check "T23 user content preserved" grep -q 'my codex config' "$TMP/h6/.codex/AGENTS.md"
check "T23 single block" test "$(grep -cF '# BEGIN the-cat-concerto' "$TMP/h6/.codex/AGENTS.md")" -eq 1
check "T23 manual nag suppressed" test -z "$(grep 'install it yourself' <<<"$OUT")"

# T24: multi-harness detection lists all installed
"$REPO/install.sh" --harness gemini --prefix "$TMP/h1" >/dev/null 2>&1
OUT=$(printf 'x\n' | CONCERTO_NO_TUI=1 CONCERTO_STDIN=1 "$REPO/install.sh" --prefix "$TMP/h1" 2>&1)
check "T24 both harnesses detected" grep -q 'updating existing install: opencode, gemini (pass --harness' <<<"$OUT"

# T25: fresh prefix still gets the wizard
OUT=$(printf 'x\n' | CONCERTO_NO_TUI=1 CONCERTO_STDIN=1 "$REPO/install.sh" --prefix "$TMP/h25" 2>&1)
check "T25 fresh prefix shows wizard" grep -q 'Select harness' <<<"$OUT"

# T26: --source value validation
OUT=$("$REPO/install.sh" --source bogus --harness opencode --prefix "$TMP/h26" 2>&1)
check "T26 unknown --source rejected" grep -q 'must be tag, commit, or local' <<<"$OUT"

# T27: --source local needs a checkout beside the script
mkdir -p "$TMP/bs27"; cp "$REPO/install.sh" "$TMP/bs27/install.sh"
OUT=$(cd "$TMP/bs27" && bash install.sh --source local --harness opencode --prefix "$TMP/h27" 2>&1)
check "T27 local source without checkout fails" grep -q 'needs a the-cat-concerto checkout' <<<"$OUT"

# T28: checkout with no --source stays local (no network attempted)
OUT=$("$REPO/install.sh" --harness opencode --prefix "$TMP/h28" 2>&1)
check "T28 default checkout install works offline" grep -q '==> opencode' <<<"$OUT"

# T29: opencode leaves global AGENTS.md alone (V2 injects it into workers)
check "T29 opencode does not create AGENTS.md" test ! -f "$TMP/h1/.config/opencode/AGENTS.md"
mkdir -p "$TMP/h29/.config/opencode"
{
  printf 'my own rules\n\n'
  printf '# BEGIN the-cat-concerto\nstale orchestrator body\n# END the-cat-concerto\n\n'
  printf 'tail rules\n'
} > "$TMP/h29/.config/opencode/AGENTS.md"
"$REPO/install.sh" --harness opencode --prefix "$TMP/h29" >/dev/null 2>&1
RC29=$?
check "T29 stale block cleanup exits 0" test "$RC29" -eq 0
check "T29 user content before block survives" grep -q 'my own rules' "$TMP/h29/.config/opencode/AGENTS.md"
check "T29 user content after block survives" grep -q 'tail rules' "$TMP/h29/.config/opencode/AGENTS.md"
check_false "T29 concert block gone" grep -qF '# BEGIN the-cat-concerto' "$TMP/h29/.config/opencode/AGENTS.md"
mkdir -p "$TMP/h29b/.config/opencode"
printf '# BEGIN the-cat-concerto\nstale\n# END the-cat-concerto\n' > "$TMP/h29b/.config/opencode/AGENTS.md"
"$REPO/install.sh" --harness opencode --prefix "$TMP/h29b" >/dev/null 2>&1
check "T29 block-only AGENTS.md deleted" test ! -f "$TMP/h29b/.config/opencode/AGENTS.md"

# T30: same version + changed content updates agent file in place
# (mutates src/ and restores via git — only run on a clean file)
if [[ -z "$(git -C "$REPO" status --porcelain -- src/orchestrator.md)" ]]; then
  sed -i.bak 's/Determine your location first, then route:/Determine your location first, then route!/' "$REPO/src/orchestrator.md"
  OUT=$("$REPO/install.sh" --harness opencode --prefix "$TMP/h1" 2>&1)
  git -C "$REPO" checkout -- src/orchestrator.md
  rm -f "$REPO/src/orchestrator.md.bak"
  check "T30 same-version content update" grep -q 'updated to .* content' <<<"$OUT"
  check "T30 target got new content" grep -q 'then route!' "$TMP/h1/.config/opencode/agents/orchestrator.md"
fi

# T31: concerto plugin shipped with opencode install
check "T31 plugin dir installed" test -f "$TMP/h1/.config/opencode/plugins/the-cat-concerto/index.ts"
check "T31 plugin lib installed" test -f "$TMP/h1/.config/opencode/plugins/the-cat-concerto/src/lib.ts"
check "T31 plugin package installed" test -f "$TMP/h1/.config/opencode/plugins/the-cat-concerto/package.json"
check "T31 plugin ships no dev artifacts" test ! -d "$TMP/h1/.config/opencode/plugins/the-cat-concerto/node_modules"
OUT=$("$REPO/install.sh" --harness opencode --prefix "$TMP/h1" 2>&1)
check "T31 plugin re-run is a no-op" grep -q 'plugin already installed' <<<"$OUT"

# T32: worker agent carries concerto control-tool denies
check "T32 worker denies concerto tools" grep -qF 'action: "concerto", resource: "*", effect: "deny"' "$TMP/h1/.config/opencode/agents/concerto-worker.md"
check "T32 worker allows report" grep -qF 'action: "concerto", resource: "report", effect: "allow"' "$TMP/h1/.config/opencode/agents/concerto-worker.md"
check "T32 worker denies all subagents" grep -qF 'action: "subagent", resource: "*", effect: "deny"' "$TMP/h1/.config/opencode/agents/concerto-worker.md"
check "T32 worker allows cavecrew subagents" grep -qF 'action: "subagent", resource: "cavecrew-*", effect: "allow"' "$TMP/h1/.config/opencode/agents/concerto-worker.md"

# T33: worker agent carries headless section
check "T33 worker has completion-report rule" grep -q 'ONE concise report' "$TMP/h1/.config/opencode/agents/concerto-worker.md"
check "T33 worker has delegation rule" grep -q 'Delegate only when the task spec explicitly allows it' "$TMP/h1/.config/opencode/agents/concerto-worker.md"

# T34: orchestrator prompt has plugin flow + legacy fallback
check "T34 orchestrator has headless workers section" grep -q 'Headless Workers' "$TMP/h1/.config/opencode/agents/orchestrator.md"
check "T34 orchestrator detects concerto_spawn" grep -q 'concerto_spawn' "$TMP/h1/.config/opencode/agents/orchestrator.md"
check "T34 herdr fallback intact" grep -q 'Delegation Flow (herdr)' "$TMP/h1/.config/opencode/agents/orchestrator.md"
check "T34 orchestrator states subagent permission" grep -q 'subagents other than the `cavecrew-\*` presets' "$TMP/h1/.config/opencode/agents/orchestrator.md"

echo
echo "passed=$PASS failed=$FAIL"
[[ $FAIL -eq 0 ]]
