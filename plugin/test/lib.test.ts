import { describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  WORKER_AGENT,
  buildNudge,
  concertoTitle,
  currentBranch,
  endsOnReport,
  hasBusyChildren,
  isBusy,
  isConcertoWorker,
  isLive,
  lastReportText,
  lastTurnReported,
  normalizeBrief,
  orchestratorPrefix,
  shouldNudge,
  userSaysDone,
  workerDenyRules,
  workerPrefix,
  workerTag,
  worktreeSlug,
} from "../src/lib"

describe("workerDenyRules", () => {
  it("denies all concerto tools then allows report", () => {
    const rules = workerDenyRules()
    expect(rules).toHaveLength(2)
    expect(rules[0]).toEqual({ action: "concerto", resource: "*", effect: "deny" })
    expect(rules[1]).toEqual({ action: "concerto", resource: "report", effect: "allow" })
  })
})

describe("shouldNudge", () => {
  it("true when the terminating worker's parent is the orchestrator", () => {
    expect(
      shouldNudge({ metadata: workerTag("backend", "/repo/backend"), parentID: "ses_parent" }, "ses_parent"),
    ).toBe(true)
  })

  it("false for another orchestrator's worker", () => {
    expect(
      shouldNudge({ metadata: workerTag("backend", "/repo/backend"), parentID: "ses_other" }, "ses_parent"),
    ).toBe(false)
  })

  it("false without parentID", () => {
    expect(shouldNudge({ metadata: workerTag("backend", "/repo/backend") }, "ses_parent")).toBe(false)
  })

  it("false without an orchestrator id", () => {
    expect(shouldNudge({ metadata: workerTag("backend", "/repo/backend"), parentID: "ses_parent" }, "")).toBe(false)
  })

  it("false without worker metadata", () => {
    expect(shouldNudge({ parentID: "ses_parent" }, "ses_parent")).toBe(false)
    expect(shouldNudge({ metadata: {}, parentID: "ses_parent" }, "ses_parent")).toBe(false)
    expect(shouldNudge({ metadata: { concerto: { role: "orchestrator" } }, parentID: "ses_parent" }, "ses_parent")).toBe(
      false,
    )
  })
})

describe("prefixes", () => {
  it("worker prefix shows the suffix only when it differs from the name", () => {
    expect(workerPrefix("backend", "/repo/backend", "ses_123")).toBe("[concerto:worker backend ses_123]")
    expect(workerPrefix("backend", "/repo/api", "ses_123")).toBe("[concerto:worker backend (api) ses_123]")
    expect(orchestratorPrefix()).toBe("[concerto:orchestrator]")
  })

  it("worker prefix carries the task token when given", () => {
    expect(workerPrefix("api", "/repo/api", "ses_123", "am06-policy")).toBe("[concerto:worker api am06-policy ses_123]")
    expect(workerPrefix("api", "/repo/wt", "ses_123", "am06-policy")).toBe(
      "[concerto:worker api am06-policy (wt) ses_123]",
    )
  })

  it("worker prefix omits the suffix when no directory basename exists", () => {
    expect(workerPrefix("backend", "", "ses_123")).toBe("[concerto:worker backend ses_123]")
  })
})

describe("concertoTitle", () => {
  it("shows the name alone, or name — task", () => {
    expect(concertoTitle("api")).toBe("concerto: api")
    expect(concertoTitle("api", "am06-policy")).toBe("concerto: api — am06-policy")
  })
})

describe("buildNudge", () => {
  it("first line dedupes the suffix when basename equals the name", () => {
    for (const outcome of ["succeeded", "failed", "interrupted"] as const) {
      expect(buildNudge({ name: "backend", sid: "ses_123", directory: "/repo/backend", outcome })).toBe(
        `[concerto:event backend ses_123] ${outcome} — collect and review now`,
      )
    }
  })

  it("first line shows the suffix when basename differs from the name", () => {
    expect(buildNudge({ name: "backend", sid: "ses_123", directory: "/repo/api", outcome: "succeeded" })).toBe(
      "[concerto:event backend (api) ses_123] succeeded — collect and review now",
    )
  })

  it("first line omits the suffix when no directory basename exists", () => {
    expect(buildNudge({ name: "w", sid: "ses_1", directory: "", outcome: "succeeded" })).toBe(
      "[concerto:event w ses_1] succeeded — collect and review now",
    )
  })

  it("is the completion signal only — no detail lines even with extra fields", () => {
    const text = buildNudge({
      name: "backend",
      sid: "ses_123",
      directory: "/repo/backend",
      outcome: "failed",
      title: "Fix auth flow",
      tokens: { input: 1200, output: 340 },
      cost: 0.0421,
      changedFiles: ["src/auth.ts", "test/auth.test.ts"],
      reason: "Test suite failed on login",
    } as Parameters<typeof buildNudge>[0])
    expect(text).toBe("[concerto:event backend ses_123] failed — collect and review now")
    expect(text).not.toContain("\n")
  })
})

const assistant = (content: unknown) => ({ type: "assistant", content })
const toolPart = (name: string, status: string) => ({ type: "tool", name, state: { status } })
const user = (content: unknown = []) => ({ type: "user", content })

const step = (type: string, content: unknown[], created: number) => ({ type, content, time: { created } })
const reportPart = () => toolPart("concerto_report", "completed")

describe("lastTurnReported", () => {
  it("true when the last assistant step completed a concerto_report", () => {
    expect(lastTurnReported([user(), assistant([reportPart(), { type: "text", text: "done" }])])).toBe(true)
  })

  it("true for oldest-first input with the report in an earlier step", () => {
    const turn = [
      step("user", [], 1),
      step("assistant", [{ type: "text", text: "checking" }, toolPart("shell", "completed")], 2),
      step("assistant", [reportPart()], 3),
      step("assistant", [{ type: "text", text: "Created the file. Left uncommitted." }], 4),
    ]
    expect(lastTurnReported(turn)).toBe(true)
  })

  it("true for newest-first input with the report in the second-to-last step", () => {
    const turn = [
      step("assistant", [{ type: "text", text: "Created the file. Left uncommitted." }], 4),
      step("assistant", [reportPart()], 3),
      step("assistant", [{ type: "text", text: "checking" }, toolPart("shell", "completed")], 2),
      step("user", [], 1),
    ]
    expect(lastTurnReported(turn)).toBe(true)
  })

  it("false when the report belongs to a previous turn, in either order", () => {
    const turn = [
      step("user", [], 1),
      step("assistant", [reportPart()], 2),
      step("user", [], 3),
      step("assistant", [{ type: "text", text: "new turn, no report" }], 4),
    ]
    expect(lastTurnReported(turn)).toBe(false)
    expect(lastTurnReported([...turn].reverse())).toBe(false)
  })

  it("false when the report call failed, in either order", () => {
    const turn = [step("user", [], 1), step("assistant", [toolPart("concerto_report", "error")], 2)]
    expect(lastTurnReported(turn)).toBe(false)
    expect(lastTurnReported([...turn].reverse())).toBe(false)
  })

  it("false when the report call never finished", () => {
    expect(lastTurnReported([user(), assistant([toolPart("concerto_report", "running")])])).toBe(false)
  })

  it("false when the turn has no report", () => {
    expect(lastTurnReported([user(), assistant([{ type: "text", text: "no report here" }])])).toBe(false)
  })

  it("treats missing timestamps as 0 and keeps input order", () => {
    const turn = [assistant([reportPart()]), assistant([{ type: "text", text: "trailing noise" }])]
    expect(lastTurnReported(turn)).toBe(true)
  })

  it("false for empty or malformed input", () => {
    expect(lastTurnReported([])).toBe(false)
    expect(lastTurnReported([{ type: "assistant" }])).toBe(false)
    expect(lastTurnReported([{ type: "assistant", content: "not-a-list" }])).toBe(false)
  })
})

describe("endsOnReport", () => {
  it("true when the newest assistant message ends on a report tool call", () => {
    expect(endsOnReport([user(), assistant([{ type: "text", text: "done" }, reportPart()])])).toBe(true)
  })

  it("false when a text part follows the report", () => {
    expect(endsOnReport([assistant([reportPart(), { type: "text", text: "summary noise" }])])).toBe(false)
  })

  it("true for the stored tool name `report`", () => {
    expect(endsOnReport([assistant([toolPart("report", "completed")])])).toBe(true)
  })

  it("false for empty, absent, or malformed content", () => {
    expect(endsOnReport([])).toBe(false)
    expect(endsOnReport([{ type: "assistant" }])).toBe(false)
    expect(endsOnReport([{ type: "assistant", content: "not-a-list" }])).toBe(false)
    expect(endsOnReport([assistant([])])).toBe(false)
    expect(endsOnReport([assistant([toolPart("concerto_report", "running")])])).toBe(false)
  })
})

describe("lastReportText", () => {
  const reportCall = (text: string) => ({
    type: "tool",
    name: "report",
    state: { status: "completed", input: { text } },
  })

  it("returns the newest completed report text", () => {
    const messages = [step("assistant", [reportCall("old")], 1), step("assistant", [reportCall("new")], 2)]
    expect(lastReportText(messages)).toBe("new")
  })

  it("ignores a text-only ending and keeps the last real report", () => {
    const messages = [
      step("assistant", [reportCall("worker report")], 1),
      step("assistant", [{ type: "text", text: "closing line" }], 2),
    ]
    expect(lastReportText(messages)).toBe("worker report")
  })

  it("orders newest-first input by created time", () => {
    const messages = [step("assistant", [reportCall("new")], 2), step("assistant", [reportCall("old")], 1)]
    expect(lastReportText(messages)).toBe("new")
  })

  it("accepts concerto_report and skips failed calls", () => {
    const messages = [
      step("assistant", [reportCall("old")], 1),
      step("assistant", [{ type: "tool", name: "concerto_report", state: { status: "error", input: { text: "bad" } } }], 2),
      step(
        "assistant",
        [{ type: "tool", name: "concerto_report", state: { status: "completed", input: { text: "good" } } }],
        3,
      ),
    ]
    expect(lastReportText(messages)).toBe("good")
  })

  it("returns empty when no completed report exists", () => {
    expect(lastReportText([])).toBe("")
    expect(lastReportText([step("assistant", [{ type: "text", text: "no report" }], 1)])).toBe("")
  })
})

describe("isBusy", () => {
  it("true when busy is newer than idle", () => {
    expect(isBusy({ busy: 200, idle: 100 })).toBe(true)
  })

  it("true when idle is absent while busy", () => {
    expect(isBusy({ busy: 200 })).toBe(true)
  })

  it("false when idle is newer than busy", () => {
    expect(isBusy({ busy: 100, idle: 200 })).toBe(false)
  })

  it("false when busy equals idle", () => {
    expect(isBusy({ busy: 100, idle: 100 })).toBe(false)
  })

  it("false when both are absent", () => {
    expect(isBusy({})).toBe(false)
    expect(isBusy(undefined)).toBe(false)
  })
})

describe("normalizeBrief", () => {
  it("collapses whitespace and trims", () => {
    expect(normalizeBrief("  fix\n\tthe   login  bug  ")).toBe("fix the login bug")
  })

  it("caps at 280 chars with no trailing space", () => {
    expect(normalizeBrief("a".repeat(400))).toHaveLength(280)
    const words = normalizeBrief("word ".repeat(100))
    expect(words.length).toBeLessThanOrEqual(280)
    expect(words.endsWith(" ")).toBe(false)
  })

  it("returns empty for whitespace-only input", () => {
    expect(normalizeBrief("   \n\t ")).toBe("")
  })
})

describe("hasBusyChildren", () => {
  it("true when any child is busy", () => {
    expect(hasBusyChildren([{ time: { busy: 1 } }])).toBe(true)
    expect(hasBusyChildren([{ time: { busy: 1, idle: 2 } }, { time: { busy: 3 } }])).toBe(true)
  })

  it("false when there are no children or all are idle", () => {
    expect(hasBusyChildren([])).toBe(false)
    expect(hasBusyChildren([{ time: { busy: 1, idle: 2 } }, {}])).toBe(false)
  })
})

describe("isLive", () => {
  it("false only for failed and interrupted", () => {
    expect(isLive(undefined)).toBe(true)
    expect(isLive(null)).toBe(true)
    expect(isLive("succeeded")).toBe(true)
    expect(isLive("failed")).toBe(false)
    expect(isLive("interrupted")).toBe(false)
  })
})

describe("isConcertoWorker / workerTag roundtrip", () => {
  it("tags and recognizes workers", () => {
    const tag = workerTag("backend", "/repo/backend", "am06")
    expect(tag).toEqual({ concerto: { role: "worker", name: "backend", directory: "/repo/backend", task: "am06" } })
    expect(isConcertoWorker(tag)).toBe(true)
  })

  it("carries the human brief when given", () => {
    const tag = workerTag("backend", "/repo/backend", "am06", "fix the login bug")
    expect(tag.concerto.brief).toBe("fix the login bug")
    expect(workerTag("backend", "/repo/backend").concerto).not.toHaveProperty("brief")
    expect(workerTag("backend", "/repo/backend", undefined, "").concerto).not.toHaveProperty("brief")
  })

  it("omits the task key when absent", () => {
    expect(workerTag("backend", "/repo/backend")).toEqual({
      concerto: { role: "worker", name: "backend", directory: "/repo/backend" },
    })
  })

  it("carries the source and worktree paths when given", () => {
    expect(workerTag("api", "/wt/x/backend", "am06", "fix it", { source: "/repo/backend", worktree: "/wt/x" })).toEqual({
      concerto: {
        role: "worker",
        name: "api",
        directory: "/wt/x/backend",
        source: "/repo/backend",
        worktree: "/wt/x",
        task: "am06",
        brief: "fix it",
      },
    })
  })

  it("omits source and worktree keys without an origin", () => {
    const tag = workerTag("backend", "/repo/backend").concerto
    expect(tag).not.toHaveProperty("source")
    expect(tag).not.toHaveProperty("worktree")
  })

  it("recognizes legacy tags without a directory field", () => {
    expect(isConcertoWorker({ concerto: { role: "worker", name: "legacy" } })).toBe(true)
  })

  it("rejects non-worker metadata", () => {
    expect(isConcertoWorker(undefined)).toBe(false)
    expect(isConcertoWorker({})).toBe(false)
    expect(isConcertoWorker({ concerto: {} })).toBe(false)
    expect(isConcertoWorker({ concerto: { role: "orchestrator" } })).toBe(false)
  })
})

describe("WORKER_AGENT", () => {
  it("names the concerto-worker agent", () => {
    expect(WORKER_AGENT).toBe("concerto-worker")
  })
})

describe("userSaysDone", () => {
  it("matches explicit done signals case-insensitively", () => {
    for (const text of ["done", "All finished.", "close it", "Ship it"]) {
      expect(userSaysDone(text)).toBe(true)
    }
  })

  it("rejects non-signals, negations, and glued words", () => {
    for (const text of ["not done", "keep going", "undone"]) {
      expect(userSaysDone(text)).toBe(false)
    }
  })

  it("rejects a done word followed by continuation phrasing", () => {
    expect(userSaysDone("done with the first part, keep going")).toBe(false)
    expect(userSaysDone("not yet, one more pass")).toBe(false)
  })
})

describe("worktreeSlug", () => {
  it("prefixes the task and keeps it a single hyphenated token", () => {
    expect(worktreeSlug("am06-policy", "api")).toBe("concerto-am06-policy")
  })

  it("lowercases and collapses illegal characters", () => {
    expect(worktreeSlug("Fix/Auth Bug", "api")).toBe("concerto-fix-auth-bug")
  })

  it("falls back to the directory base without a task", () => {
    expect(worktreeSlug(undefined, "api")).toBe("concerto-api")
  })

  it("caps at 40 chars with no trailing hyphen", () => {
    const slug = worktreeSlug("a".repeat(60), "api")
    expect(slug.length).toBeLessThanOrEqual(40)
    expect(slug.endsWith("-")).toBe(false)
  })
})

const scratch = () => mkdtempSync(join(tmpdir(), "concerto-branch-"))

describe("currentBranch", () => {
  it("reads the branch from .git/HEAD", () => {
    const root = scratch()
    try {
      mkdirSync(join(root, ".git"))
      writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/feature/x\n")
      expect(currentBranch(root)).toBe("feature/x")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("follows a worktree .git file's gitdir", () => {
    const root = scratch()
    try {
      const gitDir = join(root, "repo.git")
      mkdirSync(gitDir)
      writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/wt-branch\n")
      const worktree = join(root, "wt")
      mkdirSync(worktree)
      writeFileSync(join(worktree, ".git"), `gitdir: ${gitDir}\n`)
      expect(currentBranch(worktree)).toBe("wt-branch")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("returns undefined for a detached HEAD", () => {
    const root = scratch()
    try {
      mkdirSync(join(root, ".git"))
      writeFileSync(join(root, ".git", "HEAD"), "0123456789abcdef0123456789abcdef01234567\n")
      expect(currentBranch(root)).toBeUndefined()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("returns undefined for a missing directory", () => {
    const gone = scratch()
    rmSync(gone, { recursive: true, force: true })
    expect(currentBranch(gone)).toBeUndefined()
  })
})
