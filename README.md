# the-cat-concerto

Orchestrator prompt + worker contract for coding agents. Delegation
uses each harness's native subagents — there is no runtime dependency
to install.

One orchestrator prompt routes work by location: inside your repo it
edits directly; at a workspace root with sibling project repos it
delegates each repo to a native subagent, then reviews the diff. Every
delegated task carries the worker contract: self-contained spec, test
command, no state-changing commands, report back with files and
verification.

## Prerequisites

None beyond the harness itself. Cross-repo delegation needs a harness
with a subagent tool:

- codex — `spawn_agent` / `wait_agent`, children inherit cwd, sandbox,
  and model
- claude — the Task tool with a `general-purpose` agent
- opencode — concerto plugin headless workers; the `subagent` tool for
  in-repo work
- gemini — no subagent tool; in-repo work only

For codex, run the orchestrator at the workspace root so every sibling
repo sits inside the child's sandbox. The child has no cwd parameter,
so the task spec carries the absolute target path.

## Install

One-liner — interactive, no clone needed:

```bash
curl -fsSL https://raw.githubusercontent.com/Herdanis/the-cat-concerto/main/install.sh | bash
```

By default this installs the latest release tag. To install from the
latest commit on `main` instead:

```bash
curl -fsSL https://raw.githubusercontent.com/Herdanis/the-cat-concerto/main/install.sh | bash -s -- --source commit
```

You get one question: pick your harnesses (arrow keys + space to
select, enter to confirm, backspace to go back).

Non-interactive (CI, scripts) — clone and pass flags:

```bash
git clone --depth 1 https://github.com/Herdanis/the-cat-concerto /tmp/the-cat-concerto
/tmp/the-cat-concerto/install.sh --harness <harness>
```

Supported harnesses: `opencode`, `claude` (Claude Code), `codex`,
`gemini`, `pi`, `omp`.

On OpenCode V2 the install also ships the concerto plugin
(`concerto_spawn`/`workers`/`send`/`report`/`collect`/`kill` tools). The
orchestrator spawns workers as silent headless sessions: no pane, no
paste, no polling — the plugin wakes the orchestrator
when a worker finishes, and every cross-session message carries a
`[concerto:...]` provenance prefix plus `metadata.concerto.role`
(`worker` or `orchestrator`) — an unmarked message is the user.
`brief` pins the human's ask to the worker — stored and echoed by every
concerto tool — and `concerto_collect` returns the worker's last report
plus any subagent children and their costs.
Parallel workers on one repo pass `worktree: true` (optionally
`branch: <slug>`) to get one checkout each. Worktrees work for any git
repository, keep a monorepo subdirectory, and start from that
checkout's current branch; they are create-only and the human removes
them with their worktree tool once merged.
Watch any worker live with
`opencode --session <id>`.

## Options

| Flag | Values | Default | Meaning |
|---|---|---|---|
| `--harness` | opencode, claude, codex, gemini, pi, omp (comma-sep for multiple) | interactive prompt | target harness(es) |
| `--source` | tag, commit, local | tag for curl installs, local for a checkout | where the prompts come from: latest git tag, latest main commit, or the checkout beside the script (testing) |
| `--prefix DIR` | any dir | `$HOME` | install root (for testing) |
| `--force` | — | off | overwrite files that lack concert markers |
| `CONCERTO_NO_TUI=1` | env | — | numbered prompts instead of arrow-key TUI |

## What gets installed

| Harness | Orchestrator | Worker |
|---|---|---|
| opencode | `~/.config/opencode/agents/orchestrator.md` | `~/.config/opencode/agents/concerto-worker.md` + plugin at `~/.config/opencode/plugins/the-cat-concerto/` (V2) |
| claude | marked block in `~/.claude/CLAUDE.md` | same block |
| codex | marked block in `~/.codex/AGENTS.md` | same block |
| gemini | marked block in `~/.gemini/GEMINI.md` | same block |
| pi | marked block in `~/.pi/agent/AGENTS.md` | same block |
| omp | marked block in `~/.omp/agent/AGENTS.md` | same block |

Block-mode harnesses get one block: a precedence line ("if you
received a delegated task spec, you are the worker"), the
orchestrator core, that harness's transport, then the Worker Contract.
A delegated child therefore already carries the contract. Each install
is self-contained: a block documents only its own harness's transport
and never another harness or its tools.

Re-running the installer is safe: same version = no-op, newer version =
in-place upgrade; foreign files are refused unless `--force`. With no
flags, an already-installed system skips the prompts entirely and just
updates what's there (pass `--harness` to add or change harnesses).

The opencode install writes agent files only — never
`~/.config/opencode/AGENTS.md`, which OpenCode V2 injects into every
session including workers. A block left there by an older version is
stripped on the next run (the file is deleted only if nothing else
remains).

Plugin discovery assumption: OpenCode V2 auto-discovers
`~/.config/opencode/plugins/<dir>/`. After installing, verify with
`opencode plugin list` — `the-cat-concerto` should be listed. If it
is not, register it explicitly (never hand-edit `opencode.jsonc`):

```bash
opencode plugin add ~/.config/opencode/plugins/the-cat-concerto
```

## Commits and pushes

The orchestrator never commits or pushes on its own, and neither does a
delegated child: a commit happens only when you explicitly ask and the
task spec names it.

The installed `concerto-worker` agent (opencode) denies at the agent
level: the question tool, subagents other than the `cavecrew-*`
presets, and the concerto namespace except `report`. No task spec can
unlock those.

Shell state changes — reset --hard, terraform apply/destroy, kubectl
apply/create/delete/scale, helm upgrade, docker stack deploy, gh repo
create, gh pr merge, DB migrations, force push — are denied by your
global opencode permission config, not by this repo; the installer
never writes that config. If those floors are absent or loosened, the
worker contract still says to write the change and report the exact
command for you to run.

For block-mode harnesses (claude/codex/gemini/pi/omp) the rules come
from the Worker Contract text, not a permission file.

## Uninstall

- opencode: delete `agents/orchestrator.md`,
  `agents/concerto-worker.md`, and `plugins/the-cat-concerto/`. Nothing
  of ours lives in `~/.config/opencode/AGENTS.md`; a legacy block there
  is removed by the installer on the next run
- claude/codex/gemini/pi/omp: delete everything from the
  `# BEGIN the-cat-concerto` line through the
  `# END the-cat-concerto` line, markers included

## License

MIT — see [LICENSE](LICENSE).
