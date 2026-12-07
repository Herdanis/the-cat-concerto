# Known Issues

## OpenCode V2 Delegation

- **Plugin detection is the switch**: `concerto_spawn` in the
  orchestrator's tool catalog means headless workers. Without it,
  opencode delegates through its `subagent` tool, which has no cwd
  control — in-repo work only.
- **`--auto` is safe for agent-level denies**: the worker agent's
  question, non-`cavecrew-*` subagent, and concerto-namespace denies
  outrank auto-approval (denies are checked after allow/ask). Shell
  state changes — apply, deploy, push, migrate, repo create — are not
  denied by the agent; they depend on the user's global opencode
  permission floors, which this repo does not write.
- **No orchestrator body in `~/.config/opencode/AGENTS.md`**: V2
  injects the global AGENTS.md into every session, workers included.
  The installer only strips a stale block from that file.

## Codex Native Subagents

- **No cwd parameter**: `spawn_agent` takes only `task_name` and
  `message`; the child inherits the parent's cwd and sandbox. Run the
  orchestrator at the workspace root so sibling repos are inside the
  child's sandbox, and put the absolute target path in the task spec.
- **Model and sandbox are inherited**: pass no override unless the task
  needs one; the child's final answer comes back to the orchestrator.
  Spawn several children first, then `wait_agent` on each.

## macOS test.py symlink false-negative

- `test_regression_test_runner` can false-red on macOS when home directory path resolves through `/var → /private/var` symlink. Test home-dir gate sees different canonical path than expected.
- Fix: rerun with `TMPDIR=/private/tmp` to force canonical paths. No code issue — test environment only.
