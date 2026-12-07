import { readFileSync, statSync } from "node:fs"
import { dirname, join } from "node:path"

export type Outcome = "succeeded" | "failed" | "interrupted"

export const WORKER_AGENT = "concerto-worker"

export type WorkerTag = {
  concerto: {
    role: "worker"
    name: string
    directory: string
    source?: string
    worktree?: string
    task?: string
    brief?: string
  }
}

export function workerTag(
  name: string,
  directory: string,
  task?: string,
  brief?: string,
  origin?: { source?: string; worktree?: string },
): WorkerTag {
  return {
    concerto: {
      role: "worker",
      name,
      directory,
      ...(origin?.source ? { source: origin.source } : {}),
      ...(origin?.worktree ? { worktree: origin.worktree } : {}),
      ...(task ? { task } : {}),
      ...(brief ? { brief } : {}),
    },
  }
}

// One line in the human's terms: collapse whitespace, trim, cap at 280.
export function normalizeBrief(text: string): string {
  const collapsed = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : ""
  return collapsed.slice(0, 280).trimEnd()
}

export function isConcertoWorker(meta: unknown): boolean {
  return (
    typeof meta === "object" &&
    meta !== null &&
    (meta as { concerto?: unknown }).concerto !== null &&
    typeof (meta as { concerto?: { role?: unknown } }).concerto === "object" &&
    (meta as { concerto: { role?: unknown } }).concerto.role === "worker"
  )
}

export interface NudgeInfo {
  metadata?: unknown
  parentID?: string | null
  location?: { directory?: string }
}

// Owner check: only the orchestrator that spawned the worker may touch it.
// No directory argument: a plugin instance only sees events from its own
// location, and a worker's location is its target repo, not the parent's.
export function shouldNudge(info: NudgeInfo, orchestratorID: string): boolean {
  return (
    isConcertoWorker(info.metadata) &&
    typeof orchestratorID === "string" &&
    orchestratorID !== "" &&
    info.parentID === orchestratorID
  )
}

export interface PermissionRule {
  action: string
  resource: string
  effect: "allow" | "deny"
}

// Deny-all first, then allow report: last match wins, so workers may
// report blockers but never spawn, steer, collect, or enumerate siblings.
export function workerDenyRules(): PermissionRule[] {
  return [
    { action: "concerto", resource: "*", effect: "deny" },
    { action: "concerto", resource: "report", effect: "allow" },
  ]
}

export function workerPrefix(name: string, directory: string, sid: string, task?: string): string {
  return `[concerto:worker ${name}${task ? ` ${task}` : ""}${dirSuffix(name, directory)} ${sid}]`
}

const dirSuffix = (name: string, directory: string): string => {
  const base = directory.split("/").filter(Boolean).pop()
  return base && base !== name ? ` (${base})` : ""
}

export function orchestratorPrefix(): string {
  return "[concerto:orchestrator]"
}

// Word-bounded so "undone"/"closed-minded" never count; negation or continuation vetoes.
export function userSaysDone(text: string): boolean {
  return (
    /\b(done|finished?|closed?|wrap up|shut down|ship it)\b/i.test(text) &&
    !/\b(not|never|no|keep going|continue|wait|hold on|one more|still)\b|n't\b/i.test(text)
  )
}

// Worktrunk derives the branch name from the worktree directory basename, so
// the slug must survive as one legal hyphenated token.
export function worktreeSlug(task: string | undefined, base: string): string {
  return `concerto-${task ?? base}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "")
}

// Never runs git: reads .git/HEAD directly, following a worktree's gitdir file.
// Walks up to the repository root; detached HEAD or any read error is undefined.
export function currentBranch(directory: string): string | undefined {
  let current = directory
  for (;;) {
    const dotGit = join(current, ".git")
    let stat: ReturnType<typeof statSync> | undefined
    try {
      stat = statSync(dotGit)
    } catch {
      // No .git here: keep walking up.
    }
    if (stat) {
      try {
        const gitDir = stat.isDirectory()
          ? dotGit
          : readFileSync(dotGit, "utf8").match(/^gitdir:\s*(.+)$/m)?.[1]?.trim()
        if (!gitDir) return undefined
        const head = readFileSync(join(gitDir.startsWith("/") ? gitDir : join(current, gitDir), "HEAD"), "utf8")
        return head.trim().match(/^ref:\s*refs\/heads\/(.+)$/)?.[1]?.trim() || undefined
      } catch {
        return undefined
      }
    }
    const parent = dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

export function concertoTitle(name: string, task?: string): string {
  return `concerto: ${name}${task ? ` — ${task}` : ""}`
}

export interface SessionTime {
  busy?: number
  idle?: number
}

// idle is only stamped when a turn finishes; absent means never idle.
export function isBusy(time?: SessionTime): boolean {
  return (time?.busy ?? 0) > (time?.idle ?? 0)
}

// Live means the worker may still take work: no terminal outcome yet.
export function isLive(outcome?: Outcome | null): boolean {
  return outcome !== "failed" && outcome !== "interrupted"
}

// True when the turn that just finished called concerto_report at all —
// a worker that reports then adds a closing sentence still counts.
// context() may return newest-first, so order by created time first.
export function lastTurnReported(
  messages: Array<{ type?: string; content?: unknown; time?: { created?: unknown } }>,
): boolean {
  const ordered = [...messages].sort((a, b) => created(a) - created(b))
  for (let i = ordered.length - 1; i >= 0; i--) {
    const message = ordered[i]
    if (message?.type === "user") break
    if (message?.type !== "assistant") continue
    const parts = Array.isArray(message.content) ? message.content : []
    const reported = parts.some((part) => {
      const candidate = part as { type?: unknown; name?: unknown; state?: { status?: unknown } }
      return candidate?.type === "tool" && candidate.name === "concerto_report" && candidate.state?.status === "completed"
    })
    if (reported) return true
  }
  return false
}

// True when the newest assistant message's last part is a completed report
// call: a trailing text part means the report is still a draft, so the nudge
// still lands. Stored tool name is "report", LLM-facing name "concerto_report".
export function endsOnReport(messages: Array<{ type?: string; content?: unknown }>): boolean {
  if (!Array.isArray(messages) || messages.length === 0) return false
  const newest = messages[messages.length - 1] as { type?: unknown; content?: unknown } | undefined
  if (newest?.type !== "assistant" || !Array.isArray(newest.content)) return false
  const last = newest.content[newest.content.length - 1] as
    | { type?: unknown; name?: unknown; state?: { status?: unknown } }
    | undefined
  return (
    last?.type === "tool" &&
    (last.name === "report" || last.name === "concerto_report") &&
    last.state?.status === "completed"
  )
}

// Missing/invalid timestamps sort as 0 and keep input order (stable sort).
const created = (message: { time?: { created?: unknown } }): number =>
  typeof message?.time?.created === "number" && Number.isFinite(message.time.created) ? message.time.created : 0

// True while any subagent child is still running: the worker's own turn can
// end before its children do, so the wake must wait for them.
export function hasBusyChildren(children: Array<{ time?: SessionTime }>): boolean {
  return children.some((child) => isBusy(child?.time))
}

// Newest completed report tool call, whatever turn it belongs to: the text
// part is the worker's last report to the orchestrator.
export function lastReportText(
  messages: Array<{ type?: string; content?: unknown; time?: { created?: unknown } }>,
): string {
  const ordered = [...messages].sort((a, b) => created(a) - created(b))
  for (let i = ordered.length - 1; i >= 0; i--) {
    const parts = Array.isArray(ordered[i]?.content) ? (ordered[i].content as unknown[]) : []
    for (let j = parts.length - 1; j >= 0; j--) {
      const part = parts[j] as {
        type?: unknown
        name?: unknown
        state?: { status?: unknown; input?: { text?: unknown } }
      }
      if (part?.type !== "tool" || (part.name !== "report" && part.name !== "concerto_report")) continue
      if (part.state?.status !== "completed") continue
      const text = part.state.input?.text
      if (typeof text === "string") return text
    }
  }
  return ""
}

export interface NudgeInput {
  name: string
  sid: string
  directory: string
  outcome: Outcome
}

// Completion signal only: the worker's report carries the substance.
export function buildNudge(input: NudgeInput): string {
  return `[concerto:event ${input.name}${dirSuffix(input.name, input.directory)} ${input.sid}] ${input.outcome} — collect and review now`
}
