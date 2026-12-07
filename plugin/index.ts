import { Plugin } from "@opencode/plugin"
import {
  WORKER_AGENT,
  buildNudge,
  concertoTitle,
  currentBranch,
  hasBusyChildren,
  isBusy,
  isConcertoWorker,
  isLive,
  endsOnReport,
  lastReportText,
  lastTurnReported,
  normalizeBrief,
  orchestratorPrefix,
  shouldNudge,
  workerDenyRules,
  workerPrefix,
  workerTag,
  worktreeSlug,
  userSaysDone,
  type Outcome,
} from "./src/lib"

// Concerto metadata discriminator: a message carrying
// metadata.concerto.role is ours, not the user's.
const PROVENANCE = (sid: string, role: "worker" | "orchestrator", name?: string, task?: string) => ({
  concerto: { from: sid, role, ...(name ? { name } : {}), ...(task ? { task } : {}) },
})

const schema = (properties: Record<string, unknown>, required: string[]) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
})

const assertConcerto = (
  ctx: Parameters<NonNullable<Parameters<typeof Plugin.define>[0]["setup"]>>[0],
  context: { sessionID: string; messageID: string; id: string },
  tool: string,
) =>
  ctx.permission.assert({
    sessionID: context.sessionID,
    source: { type: "tool", messageID: context.messageID, id: context.id },
    action: "concerto",
    resources: [tool],
  })

const lastAssistantText = (messages: Array<{ type: string; content?: unknown }>): string => {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.type !== "assistant") continue
    const parts = Array.isArray(message.content) ? message.content : []
    const text = parts
      .filter((part): part is { type: string; text: string } => {
        const candidate = part as { type?: unknown; text?: unknown }
        return candidate.type === "text" && typeof candidate.text === "string"
      })
      .map((part) => part.text)
      .join("\n")
    if (text) return text
  }
  return ""
}

type Tokens = { input?: number; output?: number }

const costOf = (value?: number): number => (typeof value === "number" && Number.isFinite(value) ? value : 0)
const tokensOf = (value?: Tokens): { input: number; output: number } => ({
  input: value?.input ?? 0,
  output: value?.output ?? 0,
})

type WorkerMeta = {
  name: string
  directory: string
  source?: string
  worktree?: string
  task?: string
  brief?: string
}

// Newest real user message: worker reports and orchestrator synthetics carry
// metadata.concerto and never count as user approval.
const newestUserText = (
  messages: Array<{ type?: string; text?: unknown; content?: unknown; metadata?: unknown }>,
): string => {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message?.type !== "user" || (message.metadata as { concerto?: unknown } | undefined)?.concerto) continue
    const parts = Array.isArray(message.content) ? message.content : []
    const text = [
      ...(typeof message.text === "string" ? [message.text] : []),
      ...parts.flatMap((part) => {
        const candidate = part as { type?: unknown; text?: unknown }
        return candidate?.type === "text" && typeof candidate.text === "string" ? [candidate.text] : []
      }),
    ].join("\n")
    return text
  }
  return ""
}

const workerMeta = (info: { metadata?: unknown }): WorkerMeta => {
  const concerto = (info.metadata as { concerto?: unknown } | undefined)?.concerto
  if (typeof concerto !== "object" || concerto === null) return { name: "worker", directory: "" }
  const meta = concerto as {
    name?: unknown
    directory?: unknown
    source?: unknown
    worktree?: unknown
    task?: unknown
    brief?: unknown
  }
  return {
    name: typeof meta.name === "string" ? meta.name : "worker",
    directory: typeof meta.directory === "string" ? meta.directory : "",
    ...(typeof meta.source === "string" ? { source: meta.source } : {}),
    ...(typeof meta.worktree === "string" ? { worktree: meta.worktree } : {}),
    ...(typeof meta.task === "string" ? { task: meta.task } : {}),
    ...(typeof meta.brief === "string" ? { brief: meta.brief } : {}),
  }
}

const ownerError = (sid: string, parentID: string | undefined, caller: string): string =>
  `concerto: worker ${sid} belongs to orchestrator ${parentID ?? "none"}, not ${caller}`

// The owner is the worker's parentID: a session with no parent has no owner.
// A worker's parent is its orchestrator, never itself, so no session can be
// its own delivery target.
const route = (info: { parentID?: string | null; agent?: string }): string =>
  info.parentID ? info.parentID : ""

const MOVE_DEADLINE_MS = 3000
const NUDGE_DEDUPE_MS = 60_000

// One dedupe map per process: every per-location plugin instance shares it,
// so a completion seen by several instances still yields one nudge.
const nudged: Map<string, number> = ((globalThis as any).__concertoNudged ??= new Map())

// session.move lands at the next delivery boundary, so reads right after it can
// still show the pre-move directory. Poll until the target shows up; anything
// else before the deadline is a real failure.
const waitForMove = async (
  ctx: Parameters<NonNullable<Parameters<typeof Plugin.define>[0]["setup"]>>[0],
  sessionID: string,
  directory: string,
) => {
  const deadline = Date.now() + MOVE_DEADLINE_MS
  for (;;) {
    const info = await ctx.session.get({ sessionID })
    if (info.location?.directory === directory || Date.now() >= deadline) return info
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

export default Plugin.define({
  id: "the-cat-concerto",
  async setup(ctx) {
    // Every worker this orchestrator owns, live or not.
    const owned = async (orchestratorID: string, directory?: string) => {
      const listed = await ctx.session.list({ parentID: orchestratorID })
      return listed.data.filter(
        (info) => isConcertoWorker(info.metadata) && (!directory || workerMeta(info).directory === directory),
      )
    }

    await ctx.tool.transform((tools) => {
      tools.namespace({ name: "concerto", description: "Headless worker orchestration" })

      tools.add({
        name: "spawn",
        description:
          "Spawn a headless concerto-worker session in a target directory with a task spec. Returns sessionID, name, brief, and attach command. " +
          "brief is required: one line in the human's terms — what they asked and why — stored with the worker and echoed by workers/collect/events. " +
          "Refuses when a live worker for the same directory already exists under you — use concerto_send on that session instead. " +
          "Pass parallel: true only for genuine parallel work in one directory; it applies to non-worktree spawns only. " +
          "worktree: true creates a fresh worktree through OpenCode's worktree API, works for any target repository including sibling repos, starts from the target checkout's current branch, keeps subdirectories; concerto never removes it (the human removes it with their worktree tool). " +
          "name defaults to the directory basename and is stable identity; task is a short task id shown in the title only.",
        input: schema(
          {
            directory: { type: "string", description: "Absolute or repo-relative target working directory" },
            spec: { type: "string", description: "Self-contained task spec: goal, files, constraints, test command" },
            brief: {
              type: "string",
              minLength: 1,
              description:
                "One line in the human's terms: what they asked and why. Stored with the worker and echoed by workers/collect/events.",
            },
            task: { type: "string", description: "Short task id (e.g. am06-policy). Title only, not identity." },
            parallel: {
              type: "boolean",
              description: "Allow a second live worker in the same directory, non-worktree spawns only (default false)",
            },
            worktree: {
              type: "boolean",
              description:
                "Create a fresh worktree through OpenCode's worktree API and spawn there (default false)",
            },
            branch: { type: "string", description: "Worktree name override (defaults to the task id)" },
          },
          ["directory", "spec", "brief"],
        ),
        options: { namespace: "concerto", codemode: false },
        async execute(raw, context) {
          await assertConcerto(ctx, context, "spawn")
          const input = raw as {
            directory: string
            spec: string
            brief: string
            task?: string
            parallel?: boolean
            worktree?: boolean
            branch?: string
          }
          const brief = normalizeBrief(input.brief)
          if (!brief) {
            return { content: "concerto: brief is required — one line in the human's terms" }
          }
          const own = await ctx.session.get({ sessionID: context.sessionID })
          const directory = input.directory.startsWith("/")
            ? input.directory
            : `${(own.location?.directory ?? ctx.location.directory).replace(/\/+$/, "")}/${input.directory}`
          const name = directory.split("/").filter(Boolean).pop() ?? "worker"
          const isolated = input.worktree === true

          if (isolated && !ctx.worktree?.create) {
            return { content: "concerto: worktree API unavailable — spawn without worktree: true" }
          }
          // Worktree spawns land on a fresh path, so the duplicate gate only
          // guards direct spawns.
          if (!isolated && !input.parallel) {
            const existing = (await owned(context.sessionID, directory)).find((info) => isLive(info.outcome))
            if (existing) {
              return {
                content: `concerto: live worker ${existing.id} already exists for ${directory} — use concerto_send for follow-up work, or parallel: true for genuine parallel work`,
              }
            }
          }
          const worker = await ctx.session.create({
            agent: WORKER_AGENT,
            model: own.model,
            location: { directory },
            parentID: context.sessionID,
            title: concertoTitle(name, input.task),
            metadata: workerTag(name, directory, input.task, brief),
            permissions: workerDenyRules(),
          })
          // The per-location plugin instance ignores create's location — move
          // explicitly, confirm it landed, THEN prompt: a prompt before the
          // move lets the worker's first turn run without its spec.
          await ctx.session.move({ sessionID: worker.id, directory })
          const landed = await waitForMove(ctx, worker.id, directory)
          if (landed.location?.directory !== directory || (isolated && !landed.projectID)) {
            // A session left unspecced would stay "live" and trip the
            // duplicate gate on the next attempt.
            await ctx.session.update({ sessionID: worker.id, archived: true })
            return {
              content: `concerto: session ${worker.id} did not move to ${directory} (at ${landed.location?.directory ?? "unknown"}) — no spec sent, no turn started, session archived`,
            }
          }
          if (!isolated) {
            await ctx.session.synthetic({
              sessionID: worker.id,
              text: `${orchestratorPrefix()}\nHuman request: ${brief}\n\n${input.spec}`,
              delivery: "steer",
              metadata: PROVENANCE(context.sessionID, "orchestrator"),
            })
            await ctx.session.update({ sessionID: worker.id, archived: true })
            return {
              content: JSON.stringify({
                sessionID: worker.id,
                name,
                brief,
                task: input.task,
                directory,
                attach: `opencode --session ${worker.id}`,
              }),
            }
          }
          // A non-empty worktree list means a git repository: the root row
          // always exists. A lookup error or a non-git target must fail here,
          // never fall back to the user's checkout.
          let worktrees: Array<{ directory: string }>
          try {
            worktrees = await ctx.worktree.list({ projectID: landed.projectID })
          } catch (error) {
            await ctx.session.update({ sessionID: worker.id, archived: true })
            return {
              content: `concerto: worktree lookup failed at ${directory}: ${error instanceof Error ? error.message : String(error)} — spawn without worktree: true, session archived`,
            }
          }
          if (worktrees.length === 0) {
            await ctx.session.update({ sessionID: worker.id, archived: true })
            return {
              content: `concerto: worktree requires a git repository at ${directory} — spawn without worktree: true, session archived`,
            }
          }
          const base = currentBranch(directory)
          const slug = worktreeSlug(input.branch ?? input.task, name)
          let created: { directory: string }
          try {
            created = await ctx.worktree.create({
              projectID: landed.projectID,
              name: slug,
              ...(base ? { branch: base } : {}),
            })
          } catch (error) {
            await ctx.session.update({ sessionID: worker.id, archived: true })
            return {
              content: `concerto: worktree create failed: ${error instanceof Error ? error.message : String(error)} — session archived`,
            }
          }
          const finalDirectory = landed.subpath ? `${created.directory}/${landed.subpath}` : created.directory
          await ctx.session.move({ sessionID: worker.id, directory: finalDirectory })
          const moved = await waitForMove(ctx, worker.id, finalDirectory)
          if (moved.location?.directory !== finalDirectory) {
            await ctx.session.update({ sessionID: worker.id, archived: true })
            return {
              content: `concerto: session ${worker.id} did not move to ${finalDirectory} (at ${moved.location?.directory ?? "unknown"}) — worktree left at ${created.directory}, session archived`,
            }
          }
          await ctx.session.synthetic({
            sessionID: worker.id,
            text: `${orchestratorPrefix()}\nHuman request: ${brief}\n\n${input.spec}`,
            delivery: "steer",
            metadata: PROVENANCE(context.sessionID, "orchestrator"),
          })
          await ctx.session.update({
            sessionID: worker.id,
            metadata: workerTag(name, finalDirectory, input.task, brief, {
              source: directory,
              worktree: created.directory,
            }),
            archived: true,
          })
          return {
            content: JSON.stringify({
              sessionID: worker.id,
              name,
              brief,
              task: input.task,
              directory: finalDirectory,
              worktree: created.directory,
              attach: `opencode --session ${worker.id}`,
            }),
          }
        },
      })

      tools.add({
        name: "workers",
        description:
          "List the concerto workers you own, optionally filtered by directory: name, task, sessionID, directory, busy, outcome. " +
          "Call this before spawning — a live worker for the directory gets concerto_send, never a second spawn.",
        input: schema({ directory: { type: "string", description: "Only workers in this directory" } }, []),
        options: { namespace: "concerto", codemode: false },
        async execute(raw, context) {
          await assertConcerto(ctx, context, "workers")
          const input = raw as { directory?: string }
          const entries = (await owned(context.sessionID)).map((info) => {
            const meta = workerMeta(info)
            return {
              name: meta.name,
              task: meta.task,
              ...(meta.brief ? { brief: meta.brief } : {}),
              sessionID: info.id,
              directory: meta.directory || info.location?.directory,
              source: meta.source,
              worktree: meta.worktree,
              busy: isBusy(info.time),
              outcome: info.outcome,
            }
          })
          const matches = entries.filter(
            (entry) => !input.directory || entry.directory === input.directory || entry.source === input.directory,
          )
          return { content: JSON.stringify(matches) }
        },
      })

      tools.add({
        name: "send",
        description:
          "Send a steering message to a worker session. Use steer for mid-turn correction, queue otherwise. Only the worker's owning orchestrator may send.",
        input: schema(
          {
            sessionID: { type: "string", description: "Worker session id" },
            text: { type: "string", description: "Message text" },
            delivery: { type: "string", enum: ["steer", "queue"] },
          },
          ["sessionID", "text"],
        ),
        options: { namespace: "concerto", codemode: false },
        async execute(raw, context) {
          await assertConcerto(ctx, context, "send")
          const input = raw as { sessionID: string; text: string; delivery?: "steer" | "queue" }
          const delivery = input.delivery ?? "queue"
          const info = await ctx.session.get({ sessionID: input.sessionID })
          if (info.parentID !== context.sessionID) {
            return { content: ownerError(input.sessionID, info.parentID, context.sessionID) }
          }
          await ctx.session.synthetic({
            sessionID: input.sessionID,
            text: `${orchestratorPrefix()}\n${input.text}`,
            delivery,
            metadata: PROVENANCE(context.sessionID, "orchestrator"),
          })
          return { content: JSON.stringify({ sessionID: input.sessionID, delivery, busy: isBusy(info.time) }) }
        },
      })

      tools.add({
        name: "kill",
        description:
          "End a worker session you own: interrupts a running turn, then deletes the session. Only the worker's owning orchestrator may kill.",
        input: schema({ sessionID: { type: "string", description: "Worker session id" } }, ["sessionID"]),
        options: { namespace: "concerto", codemode: false },
        async execute(raw, context) {
          await assertConcerto(ctx, context, "kill")
          const input = raw as { sessionID: string }
          const info = await ctx.session.get({ sessionID: input.sessionID })
          if (info.parentID !== context.sessionID) {
            return { content: ownerError(input.sessionID, info.parentID, context.sessionID) }
          }
          const messages = await ctx.session.context({ sessionID: context.sessionID })
          if (!userSaysDone(newestUserText(messages))) {
            return { content: "concerto: kill needs the user's explicit done/finish/close — ask the user before ending a worker" }
          }
          const childrenRemoved: string[] = []
          const children = (await ctx.session.list({ parentID: input.sessionID })).data
          for (const child of children) {
            try {
              if (isBusy(child.time)) await ctx.session.interrupt({ sessionID: child.id })
            } catch {
              // A child already gone must not block the next removal.
            }
            try {
              await ctx.session.remove({ sessionID: child.id })
              childrenRemoved.push(child.id)
            } catch {
              // Keep removing: the worker removal must still run.
            }
          }
          const interrupted = isBusy(info.time)
          if (interrupted) await ctx.session.interrupt({ sessionID: input.sessionID })
          await ctx.session.remove({ sessionID: input.sessionID })
          return {
            content: JSON.stringify({
              sessionID: input.sessionID,
              killed: true,
              interrupted,
              childrenRemoved,
            }),
          }
        },
      })

      tools.add({
        name: "report",
        description: "Worker-only: report a blocker or decision need to the parent orchestrator session.",
        input: schema({ text: { type: "string", description: "Report text" } }, ["text"]),
        options: { namespace: "concerto", codemode: false },
        async execute(raw, context) {
          await assertConcerto(ctx, context, "report")
          const input = raw as { text: string }
          const own = await ctx.session.get({ sessionID: context.sessionID })
          if (!own.parentID) {
            return { content: "concerto_report: session has no parent orchestrator" }
          }
          const meta = workerMeta(own)
          await ctx.session.synthetic({
            sessionID: own.parentID,
            text: `${workerPrefix(meta.name, meta.directory, context.sessionID, meta.task)}\n${input.text}`,
            delivery: "steer",
            metadata: PROVENANCE(context.sessionID, "worker", meta.name, meta.task),
          })
          return { content: "sent" }
        },
      })

      tools.add({
        name: "collect",
        description:
          "Collect a worker session's outcome: brief, task, outcome, cost, tokens, title, last report, and its subagent children with per-child cost/tokens. Only the worker's owning orchestrator may collect.",
        input: schema({ sessionID: { type: "string", description: "Worker session id" } }, ["sessionID"]),
        options: { namespace: "concerto", codemode: false },
        async execute(raw, context) {
          await assertConcerto(ctx, context, "collect")
          const input = raw as { sessionID: string }
          const info = await ctx.session.get({ sessionID: input.sessionID })
          if (info.parentID !== context.sessionID) {
            return { content: ownerError(input.sessionID, info.parentID, context.sessionID) }
          }
          const messages = await ctx.session.context({ sessionID: input.sessionID })
          const meta = workerMeta(info)
          const children = (await ctx.session.list({ parentID: input.sessionID })).data
          const childRows = []
          for (const child of children) {
            let tail = ""
            try {
              tail = lastAssistantText(await ctx.session.context({ sessionID: child.id })).trim().slice(-300)
            } catch {
              // Unreadable child history must not fail the whole collect.
            }
            childRows.push({
              sessionID: child.id,
              agent: child.agent,
              outcome: child.outcome,
              busy: isBusy(child.time),
              cost: costOf(child.cost),
              tokens: tokensOf(child.tokens),
              lastAssistantText: tail,
            })
          }
          const childCost = children.reduce((sum, child) => sum + costOf(child.cost), 0)
          const childTokens = children.reduce(
            (sum, child) => {
              const tokens = tokensOf(child.tokens)
              return { input: sum.input + tokens.input, output: sum.output + tokens.output }
            },
            { input: 0, output: 0 },
          )
          const workerTokens = tokensOf(info.tokens)
          return {
            content: JSON.stringify({
              brief: meta.brief,
              task: meta.task,
              outcome: info.outcome,
              cost: info.cost,
              tokens: info.tokens,
              title: info.title,
              directory: info.location?.directory,
              source: meta.source,
              worktree: meta.worktree,
              busy: isBusy(info.time),
              lastAssistantText: lastAssistantText(messages),
              lastReport: lastReportText(messages),
              children: childRows,
              childCost,
              childTokens,
              totalCost: costOf(info.cost) + childCost,
              totalTokens: {
                input: workerTokens.input + childTokens.input,
                output: workerTokens.output + childTokens.output,
              },
            }),
          }
        },
      })
    })

    // Event wake: one message per finished concerto worker, delivered to the
    // worker's owning orchestrator (info.parentID) — never broadcast. A
    // per-location plugin instance has no handle on its own orchestrator
    // session, so the owner is resolved from the worker; `route` states the
    // accepted owner only for workers whose parent is a real orchestrator
    // session, and delivery goes to that same parent. Steer delivery lands
    // even inside a busy turn. Two loops drive the same sendNudge.
    const controller = new AbortController()
    const sendNudge = async (info: Awaited<ReturnType<typeof ctx.session.get>>, outcome: Outcome) => {
      // Subagent children inherit worker metadata but never the worker agent,
      // so only real workers are nudgable.
      if (info.agent !== WORKER_AGENT) return
      const last = nudged.get(info.id)
      if (last !== undefined && Date.now() - last < NUDGE_DEDUPE_MS) return
      if (!info.parentID) return
      // A worker whose subagent children still run has not really finished:
      // wait for them, and leave the dedupe unstamped so a later event lands.
      try {
        const children = (await ctx.session.list({ parentID: info.id })).data
        if (hasBusyChildren(children)) return
      } catch {
        // Unreadable children must not block the wake.
      }
      // Atomic check-and-set, before any further await: the execution loop and
      // the idle loop race the same completion and only one may pass.
      const seen = nudged.get(info.id)
      if (seen !== undefined && Date.now() - seen < NUDGE_DEDUPE_MS) return
      nudged.set(info.id, Date.now())
      let messages: Awaited<ReturnType<typeof ctx.session.context>> = []
      try {
        messages = await ctx.session.context({ sessionID: info.id })
        if (lastTurnReported(messages)) {
          nudged.delete(info.id)
          return
        }
        // Spawn/move fires succeeded before the first turn: no assistant
        // message means no real completion, so release the stamp for the
        // wake that follows the actual turn.
        if (outcome === "succeeded" && !messages.some((message) => message.type === "assistant")) {
          nudged.delete(info.id)
          return
        }
      } catch {
        // No history readable: fall through and send the nudge.
      }
      const meta = workerMeta(info)
      const tail = lastAssistantText(messages).trim().slice(-300)
      await ctx.session.synthetic({
        sessionID: info.parentID,
        text: [
          buildNudge({ name: meta.name, sid: info.id, directory: meta.directory, outcome }),
          ...(meta.brief ? [`human: ${meta.brief}`] : []),
          `cost $${info.cost.toFixed(4)} · tokens ${info.tokens.input}/${info.tokens.output}`,
          ...(tail ? [tail] : []),
        ].join("\n"),
        delivery: "steer",
        metadata: PROVENANCE(info.id, "worker", meta.name, meta.task),
      })
    }

    void (async () => {
      for await (const event of ctx.event.subscribe({
        types: ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"],
        signal: controller.signal,
      })) {
        try {
          const info = await ctx.session.get({ sessionID: event.data.sessionID })
          // Delivery target is info.parentID, so the owning orchestrator is
          // resolved from the worker, not guessed by this instance. `route`
          // decides whether that owner is reachable at all.
          const owner = route(info)
          if (!shouldNudge(info, owner)) continue
          await sendNudge(info, event.type.replace("session.execution.", "") as Outcome)
        } catch {
          // A bad event must not kill the wake loop.
        }
      }
    })()

    // Second wake: session.execution.succeeded never fires for completion-only
    // turns on some providers, so the idle notice drives the same nudge.
    void (async () => {
      for await (const event of ctx.event.subscribe({ types: ["session.idle"], signal: controller.signal })) {
        try {
          const info = await ctx.session.get({ sessionID: event.data.sessionID })
          const owner = route(info)
          if (!shouldNudge(info, owner) || isBusy(info.time)) continue
          const messages = await ctx.session.context({ sessionID: info.id })
          if (endsOnReport(messages)) continue
          const outcome = info.outcome === "failed" || info.outcome === "interrupted" ? info.outcome : "succeeded"
          await sendNudge(info, outcome)
        } catch {
          // A bad event must not kill the wake loop.
        }
      }
    })()
    return () => controller.abort()
  },
})
