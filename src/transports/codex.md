# ============================================
# Codex Delegation
# ============================================

Use Codex native subagents.

- Spawn: `spawn_agent({task_name, message})`. The child inherits your
  cwd, sandbox, and model, and returns its final answer to you.
- Spawn several children, then `wait_agent` on each. `list_agents`
  lists live children; `followup_task` sends one correction;
  `interrupt_agent` stops a child.
- There is no cwd parameter: the absolute target directory goes in the
  spec. Run the orchestrator at the workspace root so every sibling
  repo sits inside the child's sandbox.
