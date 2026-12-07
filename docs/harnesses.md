# Native delegation per harness

`install.sh` covers opencode, claude, codex, gemini, pi, omp. Cross-repo
delegation now runs on each harness's native subagent tool, so there are
no worker flags, panes, or prompts to paste.

| Harness | Delegation transport | Notes |
|---|---|---|
| opencode V2 + concerto plugin | `concerto_spawn(directory, spec, brief)` | headless session; plugin wakes the orchestrator on finish or report |
| opencode without the plugin | `subagent` tool with `concerto-worker` | in-repo work only — no cwd control |
| codex | `spawn_agent({task_name, message})` | child inherits cwd, sandbox, model; `wait_agent` collects the answer |
| claude | Task tool with a `general-purpose` agent | absolute target path goes in the spec |
| gemini | none | in-repo work only |

## Isolation

Each installed block is self-contained: it carries only that harness's
transport, so a session never sees another harness's tool names. The
core prompt (`src/orchestrator.md`) is harness-neutral; the transport
file is appended per harness at install time.

## Workspace-root requirement

Start the orchestrator at the workspace root (the folder holding sibling
project repos), not inside one repo. Codex children inherit your cwd and
sandbox, and `spawn_agent` has no cwd parameter — the absolute target
path in the task spec is the only way to point a child at a sibling
repo. A workspace-root cwd puts every sibling repo inside the sandbox.

## Loop

1. Spawn one child per target directory (independent directories in
   parallel; never two children in one directory). The spec is
   self-contained: absolute directory, goal, files, constraints,
   definition of done, test command, and "run
   `git -C <dir> rev-parse --show-toplevel` first and work only inside
   that repo".
2. Wait — `wait_agent` on codex, the Task result on claude, the plugin's
   wake event on opencode.
3. Review the diff yourself: `git -C <dir> diff` and `git -C <dir>
   status`, and run the test command when the outcome is unclear. One
   follow-up correction, then report the blocker.

## Worker safety

The opencode `concerto-worker` agent denies at the agent level: the
question tool, subagents other than `cavecrew-*`, and the concerto
namespace except `report`. Those cannot be unlocked by a task spec.

Shell state changes (reset --hard, terraform/kubectl/helm/docker
applies, repo create, DB migrations, force push) are denied by the
user's global opencode permission config. This repo does not write that
config, so those floors depend on the user's setup. For
claude/codex/gemini/pi/omp the rules come from the Worker Contract text
in the installed block. The contract expects state changes to be
reported, not run.
