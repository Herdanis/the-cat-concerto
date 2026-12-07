#!/usr/bin/env bash
# ============================================
# Installer test suite (prefix-based, no home writes)
# ============================================
set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d)"
LEGACY=$(printf 'h%s' 'erdr')   # removed transport name, kept out of this file's text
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

# T1: opencode fresh install
"$REPO/install.sh" --harness opencode --prefix "$TMP/h1" >/dev/null 2>&1
check "T1 opencode orchestrator agent" test -f "$TMP/h1/.config/opencode/agents/orchestrator.md"
check "T1 opencode worker agent" test -f "$TMP/h1/.config/opencode/agents/concerto-worker.md"
check "T1 orchestrator frontmatter" grep -q '^mode: primary' "$TMP/h1/.config/opencode/agents/orchestrator.md"
check "T1 frontmatter starts at line 1" test "$(head -n1 "$TMP/h1/.config/opencode/agents/orchestrator.md")" = "---"
check "T1 version marker" grep -q '^<!-- the-cat-concerto v' "$TMP/h1/.config/opencode/agents/orchestrator.md"
check "T1 no skills dir installed" test ! -d "$TMP/h1/.config/opencode/skills"

# T2: idempotent re-run is a no-op
S1=$(cksum "$TMP/h1/.config/opencode/agents/orchestrator.md" | cut -d' ' -f1)
OUT=$("$REPO/install.sh" --harness opencode --prefix "$TMP/h1" 2>&1)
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

# T8: block has one Worker Contract and the precedence line first
check "T8 exactly one Worker Contract heading" test "$(grep -c '^# Worker Contract$' "$TMP/h6/.codex/AGENTS.md")" -eq 1
check "T8 child rules point at installed contract" grep -q 'prepend the same contract' "$TMP/h6/.codex/AGENTS.md"
check_false "T8 no source-path pointer" grep -q 'src/worker.md' "$TMP/h6/.codex/AGENTS.md"
check "T8 precedence line present" grep -q 'If you received a delegated task spec, you are the worker' "$TMP/h6/.codex/AGENTS.md"
check "T8 precedence before Role" test "$(grep -n 'delegated task spec, you are the worker' "$TMP/h6/.codex/AGENTS.md" | cut -d: -f1)" -lt "$(grep -n '^# Role$' "$TMP/h6/.codex/AGENTS.md" | cut -d: -f1)"

# T9: version bump replaces block content, keeps user content
"$CP/install.sh" --harness codex --prefix "$TMP/h6" >/dev/null 2>&1
check "T9 block upgraded" grep -q 'the-cat-concerto v9.9.9' "$TMP/h6/.codex/AGENTS.md"
check "T9 user content survives upgrade" grep -q 'my codex config' "$TMP/h6/.codex/AGENTS.md"
check "T9 still one block" test "$(grep -cF '# BEGIN the-cat-concerto' "$TMP/h6/.codex/AGENTS.md")" -eq 1

# T10: version from git tag renders single-v marker (clean checkout)
CP2="$TMP/repo-tagged"; cp -R "$REPO" "$CP2"
git -C "$CP2" add -A && git -C "$CP2" -c user.email=t@example.com -c user.name=t commit -qm snapshot
for _t in $(git -C "$CP2" tag); do git -C "$CP2" tag -d "$_t" >/dev/null; done
if git -C "$CP2" tag v9.9.9 2>/dev/null; then
  "$CP2/install.sh" --harness opencode --prefix "$TMP/h10" >/dev/null 2>&1
  check "T10 tag version single v" grep -q '^<!-- the-cat-concerto v9.9.9 -->$' "$TMP/h10/.config/opencode/agents/orchestrator.md"
  check_false "T10 no double v marker" grep -q '^<!-- the-cat-concerto vv' "$TMP/h10/.config/opencode/agents/orchestrator.md"
fi

# T10b: dirty checkout ignores the exact tag and stamps VERSION
CP3="$TMP/repo-dirty"; cp -R "$REPO" "$CP3"
echo "dirty" >> "$CP3/README.md"
"$CP3/install.sh" --harness opencode --prefix "$TMP/h10b" >/dev/null 2>&1
check "T10b dirty checkout uses VERSION" test \
  "$(sed -n 's/^<!-- the-cat-concerto v\(.*\) -->$/\1/p' "$TMP/h10b/.config/opencode/agents/orchestrator.md" | head -n1)" \
  = "$(tr -d '[:space:]' < "$CP3/VERSION")"

# T11: interactive multi-select via numbered fallback (piped stdin)
OUT=$(printf '1,3\n' | CONCERTO_NO_TUI=1 CONCERTO_STDIN=1 "$REPO/install.sh" --prefix "$TMP/h11" 2>&1)
check "T11 opencode installed from interactive" test -f "$TMP/h11/.config/opencode/agents/orchestrator.md"
check "T11 codex block installed" grep -qF '# BEGIN the-cat-concerto' "$TMP/h11/.codex/AGENTS.md"
check "T11 claude not selected so not installed" test ! -f "$TMP/h11/.claude/CLAUDE.md"
check "T11 only one prompt" test "$(grep -c 'Select harness' <<<"$OUT")" -eq 1

# T12: invalid multi-select input re-prompted, then valid ("08" guards octal)
OUT=$(printf '9\n08\n1\n3\n' | CONCERTO_NO_TUI=1 CONCERTO_STDIN=1 "$REPO/install.sh" --prefix "$TMP/h12" 2>&1)
check "T12 invalid input re-prompted then accepted" test -f "$TMP/h12/.config/opencode/agents/orchestrator.md"

# T13: the old skill flag is unknown now
OUT=$("$REPO/install.sh" --harness codex --prefix "$TMP/h13" "--$LEGACY-skill" vendor 2>&1); RC=$?
check_false "T13 old skill flag rejected non-zero" test "$RC" -eq 0
check "T13 rejection prints usage" grep -q '^Usage: install.sh' <<<"$OUT"
check "T13 nothing installed" test ! -f "$TMP/h13/.codex/AGENTS.md"
check "T13 usage lists no skill flag" test -z "$(grep -i "$LEGACY-skill" <<<"$OUT" | grep -iv '^Usage')"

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

# T17: no-flag re-run on installed prefix skips wizard, updates in place
OUT=$(printf 'x\n' | CONCERTO_NO_TUI=1 CONCERTO_STDIN=1 "$REPO/install.sh" --prefix "$TMP/h1" 2>&1)
check "T17 update mode detected" grep -q 'updating existing install: opencode' <<<"$OUT"
check "T17 no harness prompt" test -z "$(grep 'Select harness' <<<"$OUT")"
check "T17 agents present" grep -q '^<!-- the-cat-concerto v' "$TMP/h1/.config/opencode/agents/orchestrator.md"
check "T17 claude not created" test ! -f "$TMP/h1/.claude/CLAUDE.md"

# T18: block harness detected too, user content kept
OUT=$(printf 'x\n' | CONCERTO_NO_TUI=1 CONCERTO_STDIN=1 "$REPO/install.sh" --prefix "$TMP/h6" 2>&1)
check "T18 codex update detected" grep -q 'updating existing install: codex' <<<"$OUT"
check "T18 user content preserved" grep -q 'my codex config' "$TMP/h6/.codex/AGENTS.md"
check "T18 single block" test "$(grep -cF '# BEGIN the-cat-concerto' "$TMP/h6/.codex/AGENTS.md")" -eq 1
check "T18 no error output" test -z "$(grep -i '^error' <<<"$OUT")"

# T19: multi-harness detection lists all installed
"$REPO/install.sh" --harness gemini --prefix "$TMP/h1" >/dev/null 2>&1
OUT=$(printf 'x\n' | CONCERTO_NO_TUI=1 CONCERTO_STDIN=1 "$REPO/install.sh" --prefix "$TMP/h1" 2>&1)
check "T19 both harnesses detected" grep -q 'updating existing install: opencode, gemini (pass --harness' <<<"$OUT"

# T20: fresh prefix still gets the wizard
OUT=$(printf 'x\n' | CONCERTO_NO_TUI=1 CONCERTO_STDIN=1 "$REPO/install.sh" --prefix "$TMP/h20" 2>&1)
check "T20 fresh prefix shows wizard" grep -q 'Select harness' <<<"$OUT"

# T21: --source value validation
OUT=$("$REPO/install.sh" --source bogus --harness opencode --prefix "$TMP/h21" 2>&1)
check "T21 unknown --source rejected" grep -q 'must be tag, commit, or local' <<<"$OUT"

# T22: --source local needs a checkout beside the script
mkdir -p "$TMP/bs22"; cp "$REPO/install.sh" "$TMP/bs22/install.sh"
OUT=$(cd "$TMP/bs22" && bash install.sh --source local --harness opencode --prefix "$TMP/h22" 2>&1)
check "T22 local source without checkout fails" grep -q 'needs a the-cat-concerto checkout' <<<"$OUT"

# T23: checkout with no --source stays local (no network attempted)
OUT=$("$REPO/install.sh" --harness opencode --prefix "$TMP/h23" 2>&1)
check "T23 default checkout install works offline" grep -q '==> opencode' <<<"$OUT"

# T24: opencode leaves global AGENTS.md alone (V2 injects it into workers)
check "T24 opencode does not create AGENTS.md" test ! -f "$TMP/h1/.config/opencode/AGENTS.md"
mkdir -p "$TMP/h24/.config/opencode"
{
  printf 'my own rules\n\n'
  printf '# BEGIN the-cat-concerto\nstale orchestrator body\n# END the-cat-concerto\n\n'
  printf 'tail rules\n'
} > "$TMP/h24/.config/opencode/AGENTS.md"
"$REPO/install.sh" --harness opencode --prefix "$TMP/h24" >/dev/null 2>&1
RC24=$?
check "T24 stale block cleanup exits 0" test "$RC24" -eq 0
check "T24 user content before block survives" grep -q 'my own rules' "$TMP/h24/.config/opencode/AGENTS.md"
check "T24 user content after block survives" grep -q 'tail rules' "$TMP/h24/.config/opencode/AGENTS.md"
check_false "T24 concert block gone" grep -qF '# BEGIN the-cat-concerto' "$TMP/h24/.config/opencode/AGENTS.md"
mkdir -p "$TMP/h24b/.config/opencode"
printf '# BEGIN the-cat-concerto\nstale\n# END the-cat-concerto\n' > "$TMP/h24b/.config/opencode/AGENTS.md"
"$REPO/install.sh" --harness opencode --prefix "$TMP/h24b" >/dev/null 2>&1
check "T24 block-only AGENTS.md deleted" test ! -f "$TMP/h24b/.config/opencode/AGENTS.md"

# T25: same version + changed content updates agent file in place
# (mutates src/ and restores via git — only run on a clean file)
if [[ -z "$(git -C "$REPO" status --porcelain -- src/orchestrator.md)" ]]; then
  sed -i.bak 's/^You are the orchestrator, not the editor\./You are the orchestrator, not the editor!/' "$REPO/src/orchestrator.md"
  OUT=$("$REPO/install.sh" --harness opencode --prefix "$TMP/h1" 2>&1)
  git -C "$REPO" checkout -- src/orchestrator.md
  rm -f "$REPO/src/orchestrator.md.bak"
  check "T25 same-version content update" grep -q 'updated to .* content' <<<"$OUT"
  check "T25 target got new content" grep -q 'not the editor!' "$TMP/h1/.config/opencode/agents/orchestrator.md"
fi

# T26: concerto plugin shipped with opencode install
check "T26 plugin dir installed" test -f "$TMP/h1/.config/opencode/plugins/the-cat-concerto/index.ts"
check "T26 plugin lib installed" test -f "$TMP/h1/.config/opencode/plugins/the-cat-concerto/src/lib.ts"
check "T26 plugin package installed" test -f "$TMP/h1/.config/opencode/plugins/the-cat-concerto/package.json"
check "T26 plugin ships no dev artifacts" test ! -d "$TMP/h1/.config/opencode/plugins/the-cat-concerto/node_modules"
IVER=$(sed -n 's/^<!-- the-cat-concerto v\(.*\) -->$/\1/p' "$TMP/h1/.config/opencode/agents/orchestrator.md" | head -n1)
check "T26 plugin version stamped" grep -q "\"version\": \"$IVER\"" "$TMP/h1/.config/opencode/plugins/the-cat-concerto/package.json"
OUT=$("$REPO/install.sh" --harness opencode --prefix "$TMP/h1" 2>&1)
check "T26 plugin re-run is a no-op" grep -q 'plugin already installed' <<<"$OUT"

# T27: worker agent carries concerto control-tool denies
check "T27 worker denies concerto tools" grep -qF 'action: "concerto", resource: "*", effect: "deny"' "$TMP/h1/.config/opencode/agents/concerto-worker.md"
check "T27 worker allows report" grep -qF 'action: "concerto", resource: "report", effect: "allow"' "$TMP/h1/.config/opencode/agents/concerto-worker.md"
check "T27 worker denies all subagents" grep -qF 'action: "subagent", resource: "*", effect: "deny"' "$TMP/h1/.config/opencode/agents/concerto-worker.md"
check "T27 worker allows cavecrew subagents" grep -qF 'action: "subagent", resource: "cavecrew-*", effect: "allow"' "$TMP/h1/.config/opencode/agents/concerto-worker.md"

# T28: worker agent carries headless section + contract
check "T28 worker has completion-report rule" grep -q 'ONE concise report' "$TMP/h1/.config/opencode/agents/concerto-worker.md"
check "T28 worker has delegation rule" grep -q 'Delegate only when the task spec explicitly allows it' "$TMP/h1/.config/opencode/agents/concerto-worker.md"
check "T28 worker has contract heading" grep -q '^# Worker Contract$' "$TMP/h1/.config/opencode/agents/concerto-worker.md"

# T29: orchestrator has native delegation + opencode plugin flow
check "T29 orchestrator has native delegation section" grep -q '^# Native Delegation$' "$TMP/h1/.config/opencode/agents/orchestrator.md"
check "T29 orchestrator has headless workers section" grep -q 'Headless Workers' "$TMP/h1/.config/opencode/agents/orchestrator.md"
check "T29 orchestrator detects concerto_spawn" grep -q 'concerto_spawn' "$TMP/h1/.config/opencode/agents/orchestrator.md"
check "T29 orchestrator documents brief" grep -q 'concerto_spawn(directory, spec, brief)' "$TMP/h1/.config/opencode/agents/orchestrator.md"

# T30: no removed-transport string in any installed artifact
check_false "T30 no legacy transport in opencode orchestrator" grep -qi "$LEGACY" "$TMP/h1/.config/opencode/agents/orchestrator.md"
check_false "T30 no legacy transport in opencode worker" grep -qi "$LEGACY" "$TMP/h1/.config/opencode/agents/concerto-worker.md"
check_false "T30 no legacy transport in claude block" grep -qi "$LEGACY" "$TMP/h5/.claude/CLAUDE.md"
check_false "T30 no legacy transport in codex block" grep -qi "$LEGACY" "$TMP/h6/.codex/AGENTS.md"
check_false "T30 no legacy transport in plugin files" grep -rqi "$LEGACY" "$TMP/h1/.config/opencode/plugins/the-cat-concerto"

# T31: block contains orchestrator + contract + precedence
check "T31 claude block has native delegation" grep -q '^# Native Delegation$' "$TMP/h5/.claude/CLAUDE.md"
check "T31 claude block has Task transport" grep -q 'Task tool' "$TMP/h5/.claude/CLAUDE.md"
check "T31 claude block has precedence line" grep -q 'delegated task spec, you are the worker' "$TMP/h5/.claude/CLAUDE.md"

# T32: per-harness content isolation
"$REPO/install.sh" --harness gemini --prefix "$TMP/h32g" >/dev/null 2>&1
"$REPO/install.sh" --harness pi --prefix "$TMP/h32p" >/dev/null 2>&1
"$REPO/install.sh" --harness omp --prefix "$TMP/h32o" >/dev/null 2>&1

CODEX_BLOCK="$TMP/h6/.codex/AGENTS.md"
check_false "T32 codex block no opencode" grep -qi 'opencode' "$CODEX_BLOCK"
check_false "T32 codex block no concerto_spawn" grep -q 'concerto_spawn' "$CODEX_BLOCK"
check_false "T32 codex block no plugin wording" grep -qi 'the-cat-concerto plugin' "$CODEX_BLOCK"
check_false "T32 codex block no claude" grep -qi 'claude' "$CODEX_BLOCK"
check "T32 codex block has spawn_agent" grep -q 'spawn_agent' "$CODEX_BLOCK"
check "T32 codex block has wait_agent" grep -q 'wait_agent' "$CODEX_BLOCK"

CLAUDE_BLOCK="$TMP/h5/.claude/CLAUDE.md"
check_false "T32 claude block no opencode" grep -qi 'opencode' "$CLAUDE_BLOCK"
check_false "T32 claude block no spawn_agent" grep -q 'spawn_agent' "$CLAUDE_BLOCK"
check_false "T32 claude block no codex" grep -qi 'codex' "$CLAUDE_BLOCK"
check "T32 claude block has Task transport" grep -q 'Task tool' "$CLAUDE_BLOCK"

GEMINI_BLOCK="$TMP/h32g/.gemini/GEMINI.md"
check_false "T32 gemini block no opencode" grep -qi 'opencode' "$GEMINI_BLOCK"
check_false "T32 gemini block no spawn_agent" grep -q 'spawn_agent' "$GEMINI_BLOCK"
check_false "T32 gemini block no Task tool" grep -q 'Task tool' "$GEMINI_BLOCK"
check "T32 gemini block says in-repo only" grep -q 'in-repo only' "$GEMINI_BLOCK"

for _h in pi omp; do
  case "$_h" in
    pi)  _f="$TMP/h32p/.pi/agent/AGENTS.md" ;;
    omp) _f="$TMP/h32o/.omp/agent/AGENTS.md" ;;
  esac
  check_false "T32 $_h block no opencode" grep -qi 'opencode' "$_f"
  check_false "T32 $_h block no spawn_agent" grep -q 'spawn_agent' "$_f"
  check_false "T32 $_h block no Task tool" grep -q 'Task tool' "$_f"
  check "T32 $_h block has generic transport" grep -q 'native subagent tool' "$_f"
done

OC_ORCH="$TMP/h1/.config/opencode/agents/orchestrator.md"
check "T32 opencode agent has concerto_spawn" grep -q 'concerto_spawn' "$OC_ORCH"
check "T32 opencode agent has headless section" grep -q 'Headless Workers' "$OC_ORCH"
check_false "T32 opencode agent no spawn_agent" grep -q 'spawn_agent' "$OC_ORCH"
check_false "T32 opencode agent no Task tool" grep -q 'Task tool' "$OC_ORCH"

echo
echo "passed=$PASS failed=$FAIL"
[[ $FAIL -eq 0 ]]
