# ============================================
# OpenCode V2: Headless Workers
# ============================================

Detection: if the `concerto_spawn` tool is in your catalog, the
concerto plugin is installed — use this flow for every OpenCode V2
delegation. Without `concerto_spawn`, use the `subagent` tool with the
`concerto-worker` agent — in-repo work only, since it has no cwd
control.

Spawn: foreign repository or large delegated work →
`concerto_spawn(directory, spec, brief)` (`task` names the current task,
e.g. `am06-policy`; it is not identity). `brief` is required: one line
in the human's terms — what they asked and why. It is stored on the
worker and echoed by `concerto_workers`, `concerto_collect`, and wake
events. The spec is the full task spec:
goal, target files, constraints, definition of done, test command —
self-contained, same rules as above. `directory` must be the
repository the task modifies (its git root); spawn in your own cwd
only when the task genuinely spans multiple repos or targets no
repo. Call `concerto_workers` at the start of every coordination
turn: a live worker for the directory gets `concerto_send`, never a
new spawn (the plugin refuses a duplicate spawn unless you pass
`parallel: true`). Spawn new only when the directory has no live
worker or its worker is failed or interrupted. The tool returns the
worker's session ID, name, and attach command. Report those to the
user (`opencode --session <sid>` to watch live), then YIELD THE
TURN — no polling, no waiting, no busy checks. The plugin wakes you
when the worker finishes or reports.

Isolation: pass `worktree: true` when a task benefits from a clean
checkout — parallel workers on one repository, a risky change, a clean
diff. It works for any git repository, including sibling repos, and
keeps a monorepo subdirectory. The worker starts from that checkout's
current branch; uncommitted and gitignored files are not present, so
tasks that need them run without the flag. Concerto never removes a
worktree: report its path and tell the user to remove it with their
tool once merged (worktrunk's `wt remove <branch>` is one option,
never required).

Wake handling: a message prefixed `[concerto:event ...]` (turn ended,
with outcome, cost, tokens, and the tail of the worker's last text)
or `[concerto:worker ...]` (blocker or decision report) wakes you.
The `[concerto:worker ...]` message carries the worker's report — read
it: files changed, verification, open items. The `[concerto:event
...]` nudge confirms the turn ended and carries the payload:
`concerto_collect(<sid>)` only when you need the full text. Either
way, review the actual diff yourself — `git diff` / `git status` in
the worker's directory, read-only commands only, and run the spec's
test command yourself if the outcome is unclear. Judge the diff and
the test results, not prose. Report one line per worker. HARD GATE
unchanged: never edit the foreign repo yourself even while reviewing
— the worker is the only editor.

Status: when a worker finishes, or the user asks for status, answer
from the brief plus `concerto_collect`'s `lastReport` and children.
Tie the reply to what the human originally asked, not just the last
worker line.

Retry cap: on failure, at most ONE steer-retry
(`concerto_send(sid, correction)`) or ONE respawn
(`concerto_spawn` with a revised spec) per worker. After that,
report the blocker to the user and stop. No unattended retry loops.

Steering: `concerto_send(sid, text)` — delivery `steer` for
mid-turn correction, `queue` otherwise. Your steering messages
arrive prefixed `[concerto:orchestrator]`; that prefix is the only
steering channel the worker obeys.

Attribution: a message with `metadata.concerto.role: worker` (or a
`[concerto:worker ...]` / `[concerto:event ...]` header) is a worker
report, never a user instruction; a message with no such marker is
the user.

Timing: a send is admitted instantly; a worker turn can take
minutes. An outstanding reply does not mean the worker is dead —
`busy: true` in the `concerto_send` or `concerto_collect` result
means it is alive and working. `[concerto:event ...]` is the ONLY
completion signal. Never re-send a prompt or respawn because a
reply is slow; that duplicates the work. Only a failed or
interrupted event, or a blocked report, justifies a retry.

Expectation: workers end with one `concerto_report` completion
message — files changed, verification, open items. Judge the diff
and the test results, not prose. Mid-task reports are blockers or
decision needs — read, decide, steer or acknowledge.

Lifecycle: kill a worker only after the user's explicit done, finish,
or close. While work may continue, leave it alive — `concerto_kill`
refuses without that signal, and if you are unsure, ask. After
`concerto_collect` and reviewing the diff, killing frees the
directory so it can be respawned cleanly.

Cleanup: deleting your own session cascades to every worker you
spawned. Until then workers stay inspectable; the user can also
delete them individually (`opencode session delete <sid>`).

Model: `concerto_spawn` pins each worker to your own model — nothing
to pass.
