import { beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "../index"
import { WORKER_AGENT } from "../src/lib"

// ============================================
// Fake Plugin Context
// ============================================

type Tool = {
  name: string
  description: string
  execute: (input: unknown, context: { sessionID: string; messageID: string; id: string }) => Promise<{ content: string }>
}

const ORCHESTRATOR = "ses_orchestrator"

// The dedupe map is process-wide and outlives each test's plugin setup.
beforeEach(() => {
  ;((globalThis as { __concertoNudged?: Map<string, number> }).__concertoNudged)?.clear()
})

// Records every session API call in order and serves just enough state for
// spawn to run. `directory` is where move actually lands the session.
// `moveLag` simulates the projected move: the first N reads after a move keep
// returning the pre-move location.
function harness(
  options: {
    landIn?: string | string[]
    moveLag?: number
    siblings?: Array<Record<string, unknown>>
    events?: Array<{ type: string; data: { sessionID: string } }>
    worktreeError?: string
    history?: Array<Record<string, unknown>>
    worktrees?: Array<{ directory: string }>
    worktreeListError?: string
    target?: { projectID?: string; subpath?: string }
    worktreePath?: string
  } = {},
) {
  const calls: string[] = []
  const worktreeListCalls: Array<{ projectID: string }> = []
  const worktreeCalls: Array<{ projectID: string; name?: string; branch?: string }> = []
  const interrupts: string[] = []
  const removals: string[] = []
  const synthetics: Array<Record<string, any>> = []
  const sessions = new Map<string, Record<string, any>>([
    [
      ORCHESTRATOR,
      {
        id: ORCHESTRATOR,
        parentID: undefined,
        location: { directory: "/repo" },
        model: { providerID: "p", id: "m" },
        time: { created: 0, updated: 0 },
      },
    ],
  ])
  const tools: Tool[] = []
  const pending = new Map<string, { directory: string; lag: number }>()
  let created = 0
  let moved = 0

  const ctx: any = {
    location: { directory: "/repo", project: { id: "prj_1", directory: "/repo", canonical: "/repo" } },
    permission: { assert: async () => undefined },
    worktree: {
      list: async (input: { projectID: string }) => {
        worktreeListCalls.push(input)
        if (options.worktreeListError) throw new Error(options.worktreeListError)
        return options.worktrees ?? [{ directory: "/repo" }]
      },
      create: async (input: { projectID: string; name?: string; branch?: string }) => {
        worktreeCalls.push(input)
        if (options.worktreeError) throw new Error(options.worktreeError)
        return { directory: options.worktreePath ?? `/wt/${input.name}` }
      },
    },
    event: {
      subscribe: (input: { types?: string[] } = {}) => ({
        async *[Symbol.asyncIterator]() {
          for (const event of options.events ?? []) {
            if (!input.types || input.types.includes(event.type)) yield event
          }
        },
      }),
    },
    tool: {
      transform: async (callback: (editor: unknown) => Promise<void>) => {
        await callback({
          namespace: () => undefined,
          add: (tool: Tool) => tools.push(tool),
        })
      },
    },
    session: {
      list: async ({ parentID }: { parentID?: string } = {}) => ({
        data: (options.siblings ?? []).filter((row) => !parentID || row.parentID === parentID),
        cursor: {},
      }),
      create: async (input: Record<string, any>) => {
        calls.push("create")
        const id = `ses_worker${++created}`
        // A lagging harness starts the worker at the parent directory, like the
        // real create that ignores its location.
        const location = options.moveLag ? { directory: "/repo" } : input.location
        sessions.set(id, { ...input, id, location, time: { created: 0, updated: 0 } })
        return sessions.get(id)
      },
      get: async ({ sessionID }: { sessionID: string }) => {
        calls.push("get")
        const info = sessions.get(sessionID) ?? { id: sessionID, location: { directory: "/repo/api" } }
        const move = pending.get(sessionID)
        if (move && move.lag > 0) {
          move.lag -= 1
          return info
        }
        if (move) {
          info.location = { directory: move.directory }
          if (options.target?.projectID) info.projectID = options.target.projectID
          if (options.target?.subpath !== undefined) info.subpath = options.target.subpath
          pending.delete(sessionID)
        }
        return info
      },
      move: async ({ sessionID, directory }: { sessionID: string; directory: string }) => {
        calls.push("move")
        const landing = Array.isArray(options.landIn) ? (options.landIn[moved++] ?? directory) : (options.landIn ?? directory)
        pending.set(sessionID, { directory: landing, lag: options.moveLag ?? 0 })
      },
      synthetic: async (input: Record<string, any>) => {
        calls.push("synthetic")
        synthetics.push(input)
        return { id: "msg", sessionID: input.sessionID, type: "synthetic", time: { created: 0 }, payload: {}, delivery: "steer" }
      },
      interrupt: async ({ sessionID }: { sessionID: string }) => {
        calls.push("interrupt")
        interrupts.push(sessionID)
      },
      remove: async ({ sessionID }: { sessionID: string }) => {
        calls.push("remove")
        removals.push(sessionID)
      },
      prompt: async () => {
        calls.push("prompt")
        throw new Error("spawn must not use session.prompt")
      },
      update: async ({ sessionID, metadata, archived }: { sessionID: string; metadata?: unknown; archived?: boolean }) => {
        const info = sessions.get(sessionID)
        if (info) {
          if (metadata !== undefined) info.metadata = metadata
          if (archived !== undefined) info.archived = archived
        }
        calls.push("archive")
      },
      context: async () => options.history ?? [],
    },
  }

  return { ctx, calls, tools, sessions, worktreeListCalls, worktreeCalls, interrupts, removals, synthetics }
}

const tool = (tools: Tool[], name: string): Tool => {
  const found = tools.find((candidate) => candidate.name === name)
  if (!found) throw new Error(`tool ${name} missing`)
  return found
}

const caller = { sessionID: ORCHESTRATOR, messageID: "msg_1", id: "tool_1" }
const ok = { type: "allow" as const }

// ============================================
// Spawn Ordering
// ============================================

describe("spawn ordering", () => {
  it("moves, verifies the move, then enqueues the spec — never prompting first", async () => {
    const { ctx, calls, tools } = harness()
    await plugin.setup(ctx)
    const result = await tool(tools, "spawn").execute(
      { directory: "api", spec: "do the thing", brief: "fix it", task: "am06-policy" },
      caller,
    )

    // Leading get is the caller's own session lookup, before any create.
    expect(calls).toEqual(["get", "create", "move", "get", "synthetic", "archive"])
    expect(calls.indexOf("move")).toBeLessThan(calls.indexOf("synthetic"))
    expect(calls.indexOf("get")).toBeLessThan(calls.indexOf("synthetic"))
    expect(JSON.parse(result.content)).toMatchObject({ name: "api", task: "am06-policy", directory: "/repo/api" })
  })

  it("keeps title, metadata, and permissions on the created session", async () => {
    const { ctx, tools, sessions } = harness()
    await plugin.setup(ctx)
    await tool(tools, "spawn").execute({ directory: "/repo/api", spec: "spec", brief: "fix it", task: "am06" }, caller)

    const worker = sessions.get("ses_worker1")!
    expect(worker.title).toBe("concerto: api — am06")
    expect(worker.metadata).toEqual({
      concerto: { role: "worker", name: "api", directory: "/repo/api", task: "am06", brief: "fix it" },
    })
    expect(worker.permissions[0]).toEqual({ action: "concerto", resource: "*", effect: "deny" })
    expect(worker.parentID).toBe(ORCHESTRATOR)
  })

  it(
    "sends no spec and no turn when the move did not land",
    async () => {
      const { ctx, calls, tools } = harness({ landIn: "/elsewhere" })
      await plugin.setup(ctx)
      const result = await tool(tools, "spawn").execute({ directory: "/repo/api", spec: "spec", brief: "fix it" }, caller)

      // Polls the full deadline, so the get count varies with machine speed.
      expect(calls.at(-1)).toBe("archive")
      expect(calls).toContain("move")
      expect(calls).not.toContain("synthetic")
      expect(result.content).toContain("did not move to /repo/api")
      expect(result.content).toContain("session archived")
    },
    10_000,
  )

  it("waits out a lagging move projection before sending the spec", async () => {
    const { ctx, calls, tools } = harness({ moveLag: 2 })
    await plugin.setup(ctx)
    const result = await tool(tools, "spawn").execute({ directory: "/repo/api", spec: "spec", brief: "fix it" }, caller)

    expect(calls).toEqual(["get", "create", "move", "get", "get", "get", "synthetic", "archive"])
    expect(JSON.parse(result.content)).toMatchObject({ sessionID: "ses_worker1", directory: "/repo/api" })
  })

  it("title omits the task when none is given", async () => {
    const { ctx, tools, sessions } = harness()
    await plugin.setup(ctx)
    await tool(tools, "spawn").execute({ directory: "/repo/api", spec: "spec", brief: "fix it" }, caller)
    expect(sessions.get("ses_worker1")!.title).toBe("concerto: api")
  })
})

// ============================================
// Human Brief
// ============================================

describe("spawn brief", () => {
  it("normalizes, stores, and echoes the human brief", async () => {
    const { ctx, tools, sessions, synthetics } = harness()
    await plugin.setup(ctx)
    const result = await tool(tools, "spawn").execute(
      { directory: "/repo/api", spec: "spec body", brief: "  fix\n the   login bug  " },
      caller,
    )

    expect(sessions.get("ses_worker1")!.metadata).toEqual({
      concerto: { role: "worker", name: "api", directory: "/repo/api", brief: "fix the login bug" },
    })
    expect(JSON.parse(result.content).brief).toBe("fix the login bug")
    expect(String(synthetics[0].text)).toBe("[concerto:orchestrator]\nHuman request: fix the login bug\n\nspec body")
  })

  it("refuses a whitespace-only brief before creating a session", async () => {
    const { ctx, calls, tools } = harness()
    await plugin.setup(ctx)
    const result = await tool(tools, "spawn").execute({ directory: "/repo/api", spec: "spec", brief: "   \n " }, caller)

    expect(result.content).toBe("concerto: brief is required — one line in the human's terms")
    expect(calls).toEqual([])
  })

  it("workers lists the brief with each entry", async () => {
    const row = workerRow("ses_mine", "/repo/api")
    row.metadata.concerto.brief = "fix the login bug"
    const { ctx, tools } = harness({ siblings: [row] })
    await plugin.setup(ctx)
    const entries = JSON.parse((await tool(tools, "workers").execute({}, caller)).content)
    expect(entries[0].brief).toBe("fix the login bug")
  })
})

// ============================================
// Duplicate Gate And Ownership
// ============================================

const workerRow = (id: string, directory: string, outcome?: string) => ({
  id,
  parentID: ORCHESTRATOR,
  location: { directory },
  metadata: { concerto: { role: "worker", name: directory.split("/").pop(), directory } },
  time: { created: 0, updated: 0, busy: 0, idle: 1 },
  ...(outcome ? { outcome } : {}),
})

describe("duplicate-spawn gate", () => {
  it("refuses when a live worker exists for the directory", async () => {
    const { ctx, calls, tools } = harness({ siblings: [workerRow("ses_live", "/repo/api")] })
    await plugin.setup(ctx)
    const result = await tool(tools, "spawn").execute({ directory: "/repo/api", spec: "spec", brief: "fix it" }, caller)

    expect(calls).toEqual(["get"])
    expect(result.content).toContain("ses_live")
    expect(result.content).toContain("concerto_send")
  })

  it("allows a spawn when the existing worker failed", async () => {
    const { ctx, tools } = harness({ siblings: [workerRow("ses_dead", "/repo/api", "failed")] })
    await plugin.setup(ctx)
    const result = await tool(tools, "spawn").execute({ directory: "/repo/api", spec: "spec", brief: "fix it" }, caller)
    expect(JSON.parse(result.content).sessionID).toBe("ses_worker1")
  })

  it("allows a spawn with parallel: true", async () => {
    const { ctx, tools } = harness({ siblings: [workerRow("ses_live", "/repo/api")] })
    await plugin.setup(ctx)
    const result = await tool(tools, "spawn").execute({ directory: "/repo/api", spec: "spec", brief: "fix it", parallel: true }, caller)
    expect(JSON.parse(result.content).sessionID).toBe("ses_worker1")
  })

  it("ignores workers in other directories", async () => {
    const { ctx, tools } = harness({ siblings: [workerRow("ses_live", "/repo/web")] })
    await plugin.setup(ctx)
    const result = await tool(tools, "spawn").execute({ directory: "/repo/api", spec: "spec", brief: "fix it" }, caller)
    expect(JSON.parse(result.content).sessionID).toBe("ses_worker1")
  })
})

// ============================================
// Worktree Spawn
// ============================================

describe("worktree spawn", () => {
  const git = { target: { projectID: "prj_target", subpath: "api" } }

  it("creates a worktree in the target project and moves the worker into the subpath", async () => {
    const { ctx, tools, sessions, worktreeListCalls, worktreeCalls } = harness(git)
    await plugin.setup(ctx)
    const result = await tool(tools, "spawn").execute(
      { directory: "/repo/api", spec: "spec", brief: "fix it", task: "am06", worktree: true },
      caller,
    )

    expect(worktreeListCalls).toEqual([{ projectID: "prj_target" }])
    expect(worktreeCalls).toEqual([{ projectID: "prj_target", name: "concerto-am06" }])
    expect(sessions.get("ses_worker1")!.location).toEqual({ directory: "/wt/concerto-am06/api" })
    expect(JSON.parse(result.content)).toMatchObject({
      name: "api",
      directory: "/wt/concerto-am06/api",
      worktree: "/wt/concerto-am06",
    })
  })

  it("creates the worktree in the target repository, not the orchestrator's project", async () => {
    const { ctx, tools, sessions, worktreeCalls } = harness(git)
    sessions.get(ORCHESTRATOR)!.location = { directory: "/workspace" }
    ctx.location = { directory: "/workspace", project: { id: "prj_own", directory: "/workspace", canonical: "/workspace" } }
    await plugin.setup(ctx)
    await tool(tools, "spawn").execute(
      { directory: "/repo/api", spec: "spec", brief: "fix it", task: "am06", worktree: true },
      caller,
    )

    expect(worktreeCalls[0].projectID).toBe("prj_target")
    expect(worktreeCalls[0].projectID).not.toBe("prj_own")
  })

  it("lands a root target at the worktree root without a trailing slash", async () => {
    const { ctx, tools } = harness({ target: { projectID: "prj_target", subpath: "" } })
    await plugin.setup(ctx)
    const result = await tool(tools, "spawn").execute(
      { directory: "/repo/api", spec: "spec", brief: "fix it", task: "am06", worktree: true },
      caller,
    )

    const body = JSON.parse(result.content)
    expect(body.directory).toBe("/wt/concerto-am06")
    expect(body.worktree).toBe("/wt/concerto-am06")
  })

  it("starts from the target checkout's current branch", async () => {
    const root = mkdtempSync(join(tmpdir(), "concerto-wt-"))
    mkdirSync(join(root, ".git"))
    writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/feature\n")
    try {
      const { ctx, tools, worktreeCalls } = harness({ target: { projectID: "prj_target", subpath: "" } })
      await plugin.setup(ctx)
      await tool(tools, "spawn").execute(
        { directory: root, spec: "spec", brief: "fix it", task: "am06", worktree: true },
        caller,
      )

      expect(worktreeCalls[0]).toMatchObject({ projectID: "prj_target", name: "concerto-am06", branch: "feature" })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("refuses a non-git target after the move and archives the session", async () => {
    const { ctx, calls, tools, worktreeListCalls, worktreeCalls } = harness({
      worktrees: [],
      target: { projectID: "prj_target", subpath: "api" },
    })
    await plugin.setup(ctx)
    const result = await tool(tools, "spawn").execute(
      { directory: "/repo/api", spec: "spec", brief: "fix it", task: "am06", worktree: true },
      caller,
    )

    expect(result.content).toContain("requires a git repository")
    expect(worktreeListCalls).toEqual([{ projectID: "prj_target" }])
    expect(calls).toContain("create")
    expect(calls).toContain("move")
    expect(calls.at(-1)).toBe("archive")
    expect(calls).not.toContain("synthetic")
    expect(worktreeCalls).toEqual([])
  })

  it("fails instead of falling back when the worktree lookup errors", async () => {
    const { ctx, calls, tools, worktreeListCalls, worktreeCalls } = harness({
      worktreeListError: "boom",
      target: { projectID: "prj_target", subpath: "api" },
    })
    await plugin.setup(ctx)
    const result = await tool(tools, "spawn").execute(
      { directory: "/repo/api", spec: "spec", brief: "fix it", task: "am06", worktree: true },
      caller,
    )

    expect(result.content).toContain("worktree lookup failed")
    expect(worktreeListCalls).toEqual([{ projectID: "prj_target" }])
    expect(calls).toContain("create")
    expect(calls).toContain("move")
    expect(calls.at(-1)).toBe("archive")
    expect(calls).not.toContain("synthetic")
    expect(worktreeCalls).toEqual([])
  })

  it("refuses when the worktree API is unavailable", async () => {
    const { ctx, calls, tools, worktreeListCalls } = harness(git)
    delete ctx.worktree
    await plugin.setup(ctx)
    const result = await tool(tools, "spawn").execute(
      { directory: "/repo/api", spec: "spec", brief: "fix it", task: "am06", worktree: true },
      caller,
    )

    expect(result.content).toContain("worktree API unavailable")
    expect(calls).not.toContain("create")
    expect(worktreeListCalls).toEqual([])
  })

  it("archives the session and sends no spec when worktree create fails", async () => {
    const { ctx, calls, tools } = harness({ ...git, worktreeError: "no strategy" })
    await plugin.setup(ctx)
    const result = await tool(tools, "spawn").execute(
      { directory: "/repo/api", spec: "spec", brief: "fix it", task: "am06", worktree: true },
      caller,
    )

    expect(result.content).toStartWith("concerto: worktree create failed:")
    expect(calls).not.toContain("synthetic")
    expect(calls.at(-1)).toBe("archive")
  })

  it(
    "reports the worktree path and archives when the final move fails",
    async () => {
      const { ctx, calls, tools } = harness({ ...git, landIn: ["/repo/api", "/elsewhere"] })
      await plugin.setup(ctx)
      const result = await tool(tools, "spawn").execute(
        { directory: "/repo/api", spec: "spec", brief: "fix it", task: "am06", worktree: true },
        caller,
      )

      expect(result.content).toContain("/wt/concerto-am06")
      expect(result.content).toContain("session archived")
      expect(calls.at(-1)).toBe("archive")
      expect(calls).not.toContain("synthetic")
    },
    10_000,
  )

  it("never touches the worktree API when the flag is omitted", async () => {
    const { ctx, calls, tools, worktreeListCalls, worktreeCalls } = harness()
    await plugin.setup(ctx)
    await tool(tools, "spawn").execute({ directory: "/repo/api", spec: "spec", brief: "fix it" }, caller)

    expect(worktreeListCalls).toEqual([])
    expect(worktreeCalls).toEqual([])
    expect(calls).toEqual(["get", "create", "move", "get", "synthetic", "archive"])
  })

  it("uses the branch input as the worktree name override", async () => {
    const { ctx, tools, worktreeCalls } = harness(git)
    await plugin.setup(ctx)
    await tool(tools, "spawn").execute(
      { directory: "/repo/api", spec: "spec", brief: "fix it", task: "am06", branch: "custom", worktree: true },
      caller,
    )

    expect(worktreeCalls[0].name).toBe("concerto-custom")
  })

  it("stores the final directory, source, and worktree in the worker metadata", async () => {
    const { ctx, tools, sessions } = harness(git)
    await plugin.setup(ctx)
    await tool(tools, "spawn").execute(
      { directory: "/repo/api", spec: "spec", brief: "fix it", task: "am06", worktree: true },
      caller,
    )

    expect(sessions.get("ses_worker1")!.metadata).toEqual({
      concerto: {
        role: "worker",
        name: "api",
        directory: "/wt/concerto-am06/api",
        source: "/repo/api",
        worktree: "/wt/concerto-am06",
        task: "am06",
        brief: "fix it",
      },
    })
    expect(sessions.get("ses_worker1")!.archived).toBe(true)
  })
})

// ============================================
// Worktree Metadata And Listing
// ============================================

const worktreeRow = (id: string, source: string, directory: string) => ({
  id,
  parentID: ORCHESTRATOR,
  location: { directory },
  metadata: { concerto: { role: "worker", name: "backend", directory, source, worktree: "/wt/x" } },
  time: { created: 0, updated: 0, busy: 0, idle: 1 },
})

describe("worktree metadata", () => {
  it("workers returns the source and worktree paths", async () => {
    const { ctx, tools } = harness({ siblings: [worktreeRow("ses_wt", "/repo/backend", "/wt/x/backend")] })
    await plugin.setup(ctx)
    const entries = JSON.parse((await tool(tools, "workers").execute({}, caller)).content)
    expect(entries[0]).toMatchObject({ directory: "/wt/x/backend", source: "/repo/backend", worktree: "/wt/x" })
  })

  it("workers matches a worker by its source directory", async () => {
    const { ctx, tools } = harness({ siblings: [worktreeRow("ses_wt", "/repo/backend", "/wt/x/backend")] })
    await plugin.setup(ctx)
    const entries = JSON.parse((await tool(tools, "workers").execute({ directory: "/repo/backend" }, caller)).content)
    expect(entries).toHaveLength(1)
    expect(entries[0].sessionID).toBe("ses_wt")
  })

  it("workers ignores a worker whose source is another directory", async () => {
    const { ctx, tools } = harness({ siblings: [worktreeRow("ses_wt", "/repo/web", "/wt/x/web")] })
    await plugin.setup(ctx)
    const entries = JSON.parse((await tool(tools, "workers").execute({ directory: "/repo/backend" }, caller)).content)
    expect(entries).toEqual([])
  })

  it("collect returns the source and worktree paths", async () => {
    const row = worktreeRow("ses_wt", "/repo/backend", "/wt/x/backend")
    const { ctx, tools, sessions } = harness({ siblings: [row] })
    sessions.set("ses_wt", row)
    await plugin.setup(ctx)
    const result = JSON.parse((await tool(tools, "collect").execute({ sessionID: "ses_wt" }, caller)).content)
    expect(result).toMatchObject({ directory: "/wt/x/backend", source: "/repo/backend", worktree: "/wt/x" })
  })

  it("a live worktree worker does not block a direct spawn at its source", async () => {
    const { ctx, tools } = harness({ siblings: [worktreeRow("ses_wt", "/repo/api", "/wt/x/api")] })
    await plugin.setup(ctx)
    const result = await tool(tools, "spawn").execute({ directory: "/repo/api", spec: "spec", brief: "fix it" }, caller)
    expect(JSON.parse(result.content).sessionID).toBe("ses_worker1")
  })
})

describe("owner binding", () => {
  const spawn = async (handler: string, outcome?: string) => {
    const row = { ...workerRow("ses_w", "/repo/api", outcome), parentID: "ses_other" }
    const { ctx, calls, tools, sessions } = harness({ siblings: [row] })
    sessions.set("ses_w", row)
    await plugin.setup(ctx)
    const input = handler === "send" ? { sessionID: "ses_w", text: "x" } : { sessionID: "ses_w" }
    const result = await tool(tools, handler).execute(input, caller)
    return { result, calls }
  }

  it("refuses send from a non-owner", async () => {
    const { result, calls } = await spawn("send")
    expect(result.content).toBe("concerto: worker ses_w belongs to orchestrator ses_other, not ses_orchestrator")
    expect(calls).not.toContain("synthetic")
  })

  it("refuses collect from a non-owner", async () => {
    const { result } = await spawn("collect")
    expect(result.content).toContain("belongs to orchestrator ses_other")
  })
})

// A worker session that the owning orchestrator can drive.
const ownedWorker = (parentID: string) => ({
  id: "ses_w",
  parentID,
  location: { directory: "/repo/api" },
  metadata: { concerto: { role: "worker", name: "api", directory: "/repo/api" } },
  time: { created: 0, updated: 0 },
})

describe("owners can drive their worker", () => {
  it("send enqueues a synthetic orchestrator message", async () => {
    const { ctx, calls, tools, sessions } = harness()
    sessions.set("ses_w", ownedWorker(ORCHESTRATOR))
    const synthetic: Array<Record<string, unknown>> = []
    ctx.session.synthetic = async (input: Record<string, unknown>) => {
      calls.push("synthetic")
      synthetic.push(input)
    }
    await plugin.setup(ctx)
    await tool(tools, "send").execute({ sessionID: "ses_w", text: "steer me", delivery: "steer" }, caller)

    expect(synthetic).toHaveLength(1)
    expect(synthetic[0]).toMatchObject({
      sessionID: "ses_w",
      delivery: "steer",
      metadata: { concerto: { from: ORCHESTRATOR, role: "orchestrator" } },
    })
    expect(String(synthetic[0].text)).toStartWith("[concerto:orchestrator]")
  })

  it("report enqueues a synthetic worker-role message to the parent", async () => {
    const { ctx, calls, tools, sessions } = harness()
    sessions.set("ses_w", ownedWorker(ORCHESTRATOR))
    const synthetic: Array<Record<string, unknown>> = []
    ctx.session.synthetic = async (input: Record<string, unknown>) => {
      calls.push("synthetic")
      synthetic.push(input)
    }
    await plugin.setup(ctx)
    await tool(tools, "report").execute({ text: "blocked" }, { ...caller, sessionID: "ses_w" })

    expect(synthetic[0]).toMatchObject({
      sessionID: ORCHESTRATOR,
      delivery: "steer",
      metadata: { concerto: { from: "ses_w", role: "worker", name: "api" } },
    })
    expect(String(synthetic[0].text)).toStartWith("[concerto:worker api ses_w]")
  })

  it("workers lists only this orchestrator's workers", async () => {
    const { ctx, tools } = harness({
      siblings: [workerRow("ses_mine", "/repo/api"), { ...workerRow("ses_theirs", "/repo/api"), parentID: "ses_other" }],
    })
    await plugin.setup(ctx)
    const result = await tool(tools, "workers").execute({}, caller)
    const entries = JSON.parse(result.content)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ name: "api", sessionID: "ses_mine", directory: "/repo/api", busy: false })
    expect(entries[0]).not.toHaveProperty("lastAssistantText")
  })
})

// ============================================
// Collect
// ============================================

describe("collect", () => {
  const report = (text: string, created: number) => ({
    type: "assistant",
    time: { created },
    content: [{ type: "tool", name: "concerto_report", state: { status: "completed", input: { text } } }],
  })

  it("returns brief, lastReport, children, and totals", async () => {
    const worker = {
      ...ownedWorker(ORCHESTRATOR),
      metadata: { concerto: { role: "worker", name: "api", directory: "/repo/api", task: "am07", brief: "fix login" } },
      cost: 0.5,
      tokens: { input: 10, output: 2 },
    }
    const child = {
      id: "ses_child",
      parentID: "ses_w",
      agent: "cavecrew-investigator",
      location: { directory: "/repo/api" },
      time: { created: 1, busy: 1, idle: 2 },
      cost: 0.25,
      tokens: { input: 100, output: 20 },
    }
    const { ctx, tools, sessions } = harness({ siblings: [child] })
    sessions.set("ses_w", worker)
    sessions.set("ses_child", child)
    const contexts: Record<string, Array<Record<string, unknown>>> = {
      ses_w: [
        report("worker report", 1),
        { type: "assistant", time: { created: 2 }, content: [{ type: "text", text: "closing line" }] },
      ],
      ses_child: [{ type: "assistant", content: [{ type: "text", text: "child findings" }] }],
    }
    ctx.session.context = async ({ sessionID }: { sessionID: string }) => contexts[sessionID] ?? []
    await plugin.setup(ctx)

    const result = JSON.parse((await tool(tools, "collect").execute({ sessionID: "ses_w" }, caller)).content)
    expect(result).toMatchObject({
      brief: "fix login",
      task: "am07",
      lastReport: "worker report",
      childCost: 0.25,
      childTokens: { input: 100, output: 20 },
      totalCost: 0.75,
      totalTokens: { input: 110, output: 22 },
    })
    expect(result.children).toEqual([
      {
        sessionID: "ses_child",
        agent: "cavecrew-investigator",
        busy: false,
        cost: 0.25,
        tokens: { input: 100, output: 20 },
        lastAssistantText: "child findings",
      },
    ])
  })

  it("degrades an unreadable child to empty text and zero cost", async () => {
    const child = { id: "ses_child", parentID: "ses_w", agent: "cavecrew-builder", time: { created: 0 } }
    const { ctx, tools, sessions } = harness({ siblings: [child] })
    sessions.set("ses_w", ownedWorker(ORCHESTRATOR))
    sessions.set("ses_child", child)
    ctx.session.context = async ({ sessionID }: { sessionID: string }) => {
      if (sessionID === "ses_child") throw new Error("gone")
      return []
    }
    await plugin.setup(ctx)

    const result = JSON.parse((await tool(tools, "collect").execute({ sessionID: "ses_w" }, caller)).content)
    expect(result.children[0]).toMatchObject({
      sessionID: "ses_child",
      lastAssistantText: "",
      cost: 0,
      tokens: { input: 0, output: 0 },
    })
    expect(result.childCost).toBe(0)
    expect(result.totalCost).toBe(0)
  })
})

// ============================================
// Kill
// ============================================

describe("kill", () => {
  const kill = async (
    row: Record<string, unknown>,
    history: Array<Record<string, unknown>> = [{ type: "user", text: "all done, close it" }],
  ) => {
    const { ctx, calls, tools, sessions, interrupts, removals } = harness({ history })
    sessions.set("ses_w", row)
    await plugin.setup(ctx)
    const result = await tool(tools, "kill").execute({ sessionID: "ses_w" }, caller)
    return { result, calls, sessions, interrupts, removals }
  }

  it("kills an idle worker without interrupting", async () => {
    const { result, calls, interrupts, removals } = await kill(ownedWorker(ORCHESTRATOR))

    expect(removals).toEqual(["ses_w"])
    expect(interrupts).toEqual([])
    expect(calls).toEqual(["get", "remove"])
    expect(JSON.parse(result.content)).toEqual({ sessionID: "ses_w", killed: true, interrupted: false, childrenRemoved: [] })
  })

  it("interrupts a busy worker before removing it", async () => {
    const { result, calls, interrupts, removals } = await kill({
      ...ownedWorker(ORCHESTRATOR),
      time: { busy: 1 },
    })

    expect(interrupts).toEqual(["ses_w"])
    expect(removals).toEqual(["ses_w"])
    expect(calls).toEqual(["get", "interrupt", "remove"])
    expect(JSON.parse(result.content)).toEqual({ sessionID: "ses_w", killed: true, interrupted: true, childrenRemoved: [] })
  })

  it("refuses a non-owner without touching the session", async () => {
    const { result, calls, interrupts, removals } = await kill(ownedWorker("ses_other"))

    expect(result.content).toBe("concerto: worker ses_w belongs to orchestrator ses_other, not ses_orchestrator")
    expect(calls).toEqual(["get"])
    expect(interrupts).toEqual([])
    expect(removals).toEqual([])
  })

  it("refuses when the user has not said done", async () => {
    const { result, calls, sessions, interrupts, removals } = await kill(ownedWorker(ORCHESTRATOR), [
      { type: "user", text: "keep going" },
    ])

    expect(result.content).toBe(
      "concerto: kill needs the user's explicit done/finish/close — ask the user before ending a worker",
    )
    expect(interrupts).toEqual([])
    expect(removals).toEqual([])
    expect(calls).toEqual(["get"])
    expect(sessions.has("ses_w")).toBe(true)
  })

  it("kills after the user's explicit done signal", async () => {
    const { removals } = await kill(ownedWorker(ORCHESTRATOR), [
      { type: "user", text: "okay, all done — close it" },
    ])

    expect(removals).toEqual(["ses_w"])
  })

  it("ignores a newer worker report when looking for user approval", async () => {
    const { result, removals } = await kill(ownedWorker(ORCHESTRATOR), [
      { type: "user", text: "still working" },
      { type: "user", text: "done", metadata: { concerto: { role: "worker" } } },
    ])

    expect(result.content).toStartWith("concerto: kill needs the user's explicit done/finish/close")
    expect(removals).toEqual([])
  })

  it("removes busy children before the worker", async () => {
    const child = {
      id: "ses_child",
      parentID: "ses_w",
      agent: "cavecrew-builder",
      location: { directory: "/repo/api" },
      time: { busy: 1 },
    }
    const { ctx, tools, sessions, removals, interrupts } = harness({
      siblings: [child],
      history: [{ type: "user", text: "all done, close it" }],
    })
    sessions.set("ses_w", ownedWorker(ORCHESTRATOR))
    sessions.set("ses_child", child)
    await plugin.setup(ctx)
    const result = await tool(tools, "kill").execute({ sessionID: "ses_w" }, caller)

    expect(interrupts).toEqual(["ses_child"])
    expect(removals).toEqual(["ses_child", "ses_w"])
    expect(JSON.parse(result.content).childrenRemoved).toEqual(["ses_child"])
  })
})

// ============================================
// Wake Loop Routing
// ============================================

// setup() starts the wake loop asynchronously; let it drain the fake events.
const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

const finished = (sid: string) => [{ type: "session.execution.succeeded", data: { sessionID: sid } }]

const ownerlessRow = () => ({
  id: "ses_done",
  agent: "build",
  location: { directory: "/repo/api" },
  metadata: { concerto: { role: "worker", name: "api", directory: "/repo/api" } },
  time: { created: 0, updated: 0 },
  cost: 0.5,
  tokens: { input: 10, output: 2 },
})

describe("wake loop routing", () => {
  const assistantTurn = [{ type: "assistant", content: [{ type: "text", text: "done" }] }]

  const run = async (agent: string | undefined, parentID: string | undefined) => {
    const rows: Array<Record<string, unknown>> = [
      {
        id: "ses_done",
        parentID,
        agent,
        location: { directory: "/repo/api" },
        metadata: { concerto: { role: "worker", name: "api", directory: "/repo/api" } },
        time: { created: 0, updated: 0 },
        cost: 0.5,
        tokens: { input: 10, output: 2 },
      },
    ]
    const { ctx, sessions } = harness({ siblings: rows, events: finished("ses_done") })
    for (const row of rows) sessions.set(String(row.id), row)
    const nudges: Array<Record<string, unknown>> = []
    ctx.session.synthetic = async (input: Record<string, unknown>) => {
      nudges.push(input)
    }
    ctx.session.context = async () => assistantTurn
    await plugin.setup(ctx)
    await settle()
    return nudges
  }

  it("nudges the worker's owning orchestrator, carrying the payload", async () => {
    const nudges = await run(WORKER_AGENT, ORCHESTRATOR)
    expect(nudges).toHaveLength(1)
    expect(nudges[0]).toMatchObject({ sessionID: ORCHESTRATOR, delivery: "steer" })
    expect(String(nudges[0].text)).toContain("[concerto:event api ses_done] succeeded")
    expect(String(nudges[0].text)).toContain("tokens 10/2")
  })

  it("never nudges a non-concerto session, whatever its parent", async () => {
    const row = { ...ownerlessRow(), parentID: ORCHESTRATOR, metadata: undefined }
    const { ctx, sessions } = harness({ siblings: [row], events: finished("ses_done") })
    sessions.set("ses_done", row)
    const nudges: Array<Record<string, unknown>> = []
    ctx.session.synthetic = async (input: Record<string, unknown>) => {
      nudges.push(input)
    }
    ctx.session.context = async () => []
    await plugin.setup(ctx)
    await settle()
    expect(nudges).toEqual([])
  })

  // OpenCode copies the parent's metadata into subagent sessions; inherited
  // worker metadata must not make a child nudgable.
  it("never nudges a subagent child that inherited worker metadata", async () => {
    const child = {
      id: "ses_child",
      parentID: "ses_worker",
      agent: "cavecrew-investigator",
      location: { directory: "/repo/api" },
      metadata: { concerto: { role: "worker", name: "api", directory: "/repo/api" } },
      time: { created: 0, updated: 0 },
      cost: 0,
      tokens: { input: 0, output: 0 },
    }
    const { ctx, sessions } = harness({ siblings: [child], events: finished("ses_child") })
    sessions.set("ses_child", child)
    const nudges: Array<Record<string, unknown>> = []
    ctx.session.synthetic = async (input: Record<string, unknown>) => {
      nudges.push(input)
    }
    ctx.session.context = async () => assistantTurn
    await plugin.setup(ctx)
    await settle()
    expect(nudges).toEqual([])
  })

  it("never nudges a worker with no parent, whatever its agent", async () => {
    expect(await run(WORKER_AGENT, undefined)).toHaveLength(0)
  })

  it("wakes from the idle notice for a concerto-worker session", async () => {
    const rows = [{ ...ownerlessRow(), agent: WORKER_AGENT, parentID: ORCHESTRATOR }]
    const { ctx, sessions } = harness({ siblings: rows, events: [{ type: "session.idle", data: { sessionID: "ses_done" } }] })
    for (const row of rows) sessions.set(String(row.id), row)
    const nudges: Array<Record<string, unknown>> = []
    ctx.session.synthetic = async (input: Record<string, unknown>) => {
      nudges.push(input)
    }
    ctx.session.context = async () => [{ type: "assistant", content: [{ type: "text", text: "no report" }] }]
    await plugin.setup(ctx)
    await settle()
    expect(nudges).toHaveLength(1)
    expect(nudges[0]).toMatchObject({ sessionID: ORCHESTRATOR, delivery: "steer" })
  })

  // Idle-only providers: the execution event never arrives, so the idle notice
  // must carry the nudge on its own.
  it("nudges once from the idle notice when no execution event fires", async () => {
    const rows = [{ ...ownerlessRow(), agent: WORKER_AGENT, parentID: ORCHESTRATOR }]
    const { ctx, sessions } = harness({ siblings: rows, events: [{ type: "session.idle", data: { sessionID: "ses_done" } }] })
    for (const row of rows) sessions.set(String(row.id), row)
    const nudges: Array<Record<string, unknown>> = []
    ctx.session.synthetic = async (input: Record<string, unknown>) => {
      nudges.push(input)
    }
    ctx.session.context = async () => [{ type: "assistant", content: [{ type: "text", text: "no report" }] }]
    await plugin.setup(ctx)
    await settle()
    expect(nudges).toHaveLength(1)
    expect(String(nudges[0].text)).toContain("[concerto:event api ses_done] succeeded")
  })

  it("stays silent when the idle turn already ended on a report", async () => {
    const rows = [{ ...ownerlessRow(), agent: WORKER_AGENT, parentID: ORCHESTRATOR }]
    const events = [{ type: "session.idle", data: { sessionID: "ses_done" } }]
    const { ctx, sessions } = harness({ siblings: rows, events })
    for (const row of rows) sessions.set(String(row.id), row)
    const nudges: Array<Record<string, unknown>> = []
    ctx.session.synthetic = async (input: Record<string, unknown>) => {
      nudges.push(input)
    }
    ctx.session.context = async () => [
      { type: "assistant", content: [{ type: "tool", name: "report", state: { status: "completed" } }] },
    ]
    await plugin.setup(ctx)
    await settle()
    expect(nudges).toEqual([])
  })

  // Spawn/move fires succeeded before the first turn; that must not wake, and
  // it must not consume the dedupe window either.
  it("ignores a succeeded event before the first assistant turn, and the later real completion still wakes", async () => {
    const row = { ...ownerlessRow(), agent: WORKER_AGENT, parentID: ORCHESTRATOR }

    const first = harness({ siblings: [row], events: finished("ses_done") })
    first.sessions.set("ses_done", row)
    const early: Array<Record<string, unknown>> = []
    first.ctx.session.synthetic = async (input: Record<string, unknown>) => {
      early.push(input)
    }
    first.ctx.session.context = async () => [{ type: "user", content: [{ type: "text", text: "spec" }] }]
    await plugin.setup(first.ctx)
    await settle()
    expect(early).toEqual([])
    expect((globalThis as { __concertoNudged?: Map<string, number> }).__concertoNudged?.has("ses_done")).toBe(false)

    const second = harness({ siblings: [row], events: finished("ses_done") })
    second.sessions.set("ses_done", row)
    const later: Array<Record<string, unknown>> = []
    second.ctx.session.synthetic = async (input: Record<string, unknown>) => {
      later.push(input)
    }
    second.ctx.session.context = async () => assistantTurn
    await plugin.setup(second.ctx)
    await settle()
    expect(later).toHaveLength(1)
  })

  for (const outcome of ["failed", "interrupted"] as const) {
    it(`still nudges a ${outcome} turn with no assistant message`, async () => {
      const row = { ...ownerlessRow(), agent: WORKER_AGENT, parentID: ORCHESTRATOR }
      const events = [{ type: `session.execution.${outcome}`, data: { sessionID: "ses_done" } }]
      const { ctx, sessions } = harness({ siblings: [row], events })
      sessions.set("ses_done", row)
      const nudges: Array<Record<string, unknown>> = []
      ctx.session.synthetic = async (input: Record<string, unknown>) => {
        nudges.push(input)
      }
      ctx.session.context = async () => []
      await plugin.setup(ctx)
      await settle()
      expect(nudges).toHaveLength(1)
      expect(String(nudges[0].text)).toContain(`] ${outcome} — collect and review now`)
    })
  }

  // Two per-location plugin instances in one process both see the completion,
  // and each instance's two loops race too: exactly one synthetic must land.
  it("delivers exactly one synthetic nudge across concurrent instances and loops", async () => {
    const row = { ...ownerlessRow(), agent: WORKER_AGENT, parentID: ORCHESTRATOR }
    const events = [
      { type: "session.execution.succeeded", data: { sessionID: "ses_done" } },
      { type: "session.idle", data: { sessionID: "ses_done" } },
    ]
    const nudges: Array<Record<string, unknown>> = []
    await Promise.all(
      [0, 1].map(async () => {
        const { ctx, sessions } = harness({ siblings: [row], events })
        sessions.set("ses_done", row)
        ctx.session.synthetic = async (input: Record<string, unknown>) => {
          nudges.push(input)
        }
        ctx.session.context = async () => assistantTurn
        await plugin.setup(ctx)
      }),
    )
    await settle()
    expect(nudges).toHaveLength(1)
  })

  const nudgeWithChild = async (childTime: Record<string, number>) => {
    const worker = {
      ...ownerlessRow(),
      agent: WORKER_AGENT,
      parentID: ORCHESTRATOR,
      metadata: { concerto: { role: "worker", name: "api", directory: "/repo/api", brief: "fix login" } },
    }
    const child = {
      id: "ses_child",
      parentID: "ses_done",
      agent: "cavecrew-builder",
      location: { directory: "/repo/api" },
      time: { created: 0, ...childTime },
    }
    const { ctx, sessions } = harness({ siblings: [worker, child], events: finished("ses_done") })
    sessions.set("ses_done", worker)
    sessions.set("ses_child", child)
    const nudges: Array<Record<string, unknown>> = []
    ctx.session.synthetic = async (input: Record<string, unknown>) => {
      nudges.push(input)
    }
    ctx.session.context = async () => assistantTurn
    await plugin.setup(ctx)
    await settle()
    return nudges
  }

  it("suppresses the wake while a child is busy", async () => {
    expect(await nudgeWithChild({ busy: 2 })).toEqual([])
  })

  it("fires once children are idle and carries the human brief", async () => {
    const nudges = await nudgeWithChild({ busy: 1, idle: 2 })
    expect(nudges).toHaveLength(1)
    expect(String(nudges[0].text)).toContain("human: fix login")
  })
})
