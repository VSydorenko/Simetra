import {
  CommandFailure,
  type HookContext,
  type ObjectModule,
} from "simetra/model"
import { describe, expect, it } from "vitest"
import { APP_EVENTS_MAX } from "../call-scope"
import { fullSink } from "./diagnostics-support"
import { catalog } from "./fixtures"
import { create, session, setup, type Override } from "./harness"

// `ctx.diagnose` (Р-Ж2-12) і `ctx` у дії `afterCommit` (Р-Ж2-13).

type Modules = Record<string, ObjectModule<object>>

const core: Override = (text, params) =>
  text.includes("client_save")
    ? undefined
    : text.includes("rights_role_save")
      ? {
          rows: [
            {
              r: JSON.stringify({
                id: (JSON.parse(params[0]!) as { id: string }).id,
                version: 1,
                code: "R",
              }),
            },
          ],
        }
      : undefined

const clientId = catalog.objects.find((o) => o.name === "Client")!.id

async function run(modules: Modules, operation: object = create) {
  const sink = fullSink()
  const { runtime } = await setup(core, {
    objectModules: modules,
    diagnostics: sink,
  })
  sink.mockClear()
  const outcome = await runtime.run(session, operation as typeof create).then(
    () => undefined,
    (error: unknown) => (error instanceof CommandFailure ? error.error : error)
  )
  const events = sink.mock.calls.flatMap(([records]) =>
    records.map(({ event }) => event)
  )
  const batches = sink.mock.calls.map(([records]) =>
    records.map(({ event }) => event)
  )
  return { events, outcome, batches }
}

const diagnosing = (...inputs: unknown[]): Modules => ({
  "Catalog.Client": {
    beforeWrite({ ctx, draft }) {
      for (const input of inputs) {
        ;(ctx.diagnose as (input: unknown) => void)(input)
      }
      return draft
    },
  },
})

const appEvents = (events: { name: string }[]) =>
  events.filter(({ name }) => name.startsWith("app."))
const completion = (events: { name: string }[]) =>
  events.find(({ name }) => name === "runtime.call") as
    { counts?: { dropped?: number } } | undefined

describe("ctx.diagnose", () => {
  it("adds an event with callId, attempt, object and phase of the hook", async () => {
    const { events } = await run(
      diagnosing({
        name: "app.order-sent",
        severity: "warn",
        attributes: { channel: "mail", n: 2, ok: true },
      })
    )
    const call = events.find(({ name }) => name === "runtime.call")!
    expect(appEvents(events)).toEqual([
      expect.objectContaining({
        name: "app.order-sent",
        severity: "warn",
        callId: call.callId,
        attempt: 1,
        object: clientId,
        phase: 0,
        attributes: { channel: "mail", n: 2, ok: true },
      }),
    ])
  })

  it("is delivered after a rollback too", async () => {
    const { events, outcome } = await run({
      "Catalog.Client": {
        beforeWrite({ ctx }) {
          ctx.diagnose({ name: "app.before-refusal", severity: "info" })
          return ctx.reject("busy")
        },
      },
    })
    expect(outcome).toMatchObject({ code: "command.rejected" })
    expect(appEvents(events).map(({ name }) => name)).toEqual([
      "app.before-refusal",
    ])
  })

  it("drops invalid attributes and keeps the event", async () => {
    const { events } = await run(
      diagnosing({
        name: "app.checked",
        severity: "info",
        attributes: { "Bad Key": 1 },
      })
    )
    const [event] = appEvents(events)
    expect(event).toMatchObject({ name: "app.checked", severity: "info" })
    expect(event).not.toHaveProperty("attributes")
    expect(completion(events)?.counts?.dropped).toBeUndefined()
  })

  it.each([
    ["a name outside app.", { name: "host.x", severity: "info" }],
    ["a platform name", { name: "runtime.call", severity: "info" }],
    // Подія платформи, яка за схемою дозволяє ті самі поля, що й хук:
    // лише перевірка `app.` не дає застосунку підробити її.
    [
      "a forged platform event",
      { name: "runtime.hook-error", severity: "info" },
    ],
    ["a severity outside the list", { name: "app.x", severity: "fatal" }],
    ["no input", undefined],
  ])("drops %s and counts it in counts.dropped", async (_, input) => {
    const { events, outcome } = await run(diagnosing(input))
    expect(outcome).toBeUndefined()
    expect(appEvents(events)).toEqual([])
    expect(events.filter(({ name }) => name === "runtime.call")).toHaveLength(1)
    expect(completion(events)?.counts).toMatchObject({ dropped: 1 })
  })

  it("accepts 16 events per call and counts the rest in counts.dropped", async () => {
    const inputs = Array.from({ length: APP_EVENTS_MAX + 3 }, (_, n) => ({
      name: `app.e${n}`,
      severity: "debug",
    }))
    const { events } = await run(diagnosing(...inputs))
    expect(appEvents(events)).toHaveLength(16)
    expect(completion(events)?.counts).toMatchObject({ dropped: 3 })
  })

  it("refuses outside its hook", async () => {
    let kept: HookContext | undefined
    const { events } = await run({
      "Catalog.Client": {
        beforeWrite({ ctx, draft }) {
          kept = ctx
          return draft
        },
      },
    })
    expect(events.length).toBeGreaterThan(0)
    expect(() =>
      kept!.diagnose({ name: "app.late", severity: "info" })
    ).toThrow("command.internal")
  })
})

describe("ctx in an afterCommit action", () => {
  it("a misused ctx writes into the afterCommit packet of its own call", async () => {
    const { events, batches } = await run({
      "Catalog.Client": {
        beforeWrite({ ctx, draft }) {
          ctx.afterCommit(() => ctx.reject("late"))
          return draft
        },
      },
    })
    const call = events.find(({ name }) => name === "runtime.call")!
    const hookErrors = events.filter(
      ({ name }) => name === "runtime.hook-error"
    )
    expect(hookErrors).toHaveLength(1)
    expect(hookErrors[0]).toMatchObject({
      callId: call.callId,
      object: clientId,
      phase: 0,
    })
    // Пакет `afterCommit` — окремий від основного: `runtime.call` там немає.
    const packet = batches.find((batch) =>
      batch.some((event) => event.name === "runtime.hook-error")
    )!
    expect(packet.map(({ name }) => name)).toEqual([
      "runtime.hook-error",
      "runtime.after-commit-error",
    ])
  })

  it("a saved ctx of call A used in an action of call B writes nothing into B", async () => {
    let saved: HookContext | undefined
    const sink = fullSink()
    const { runtime } = await setup(core, {
      objectModules: {
        "Catalog.Client": {
          beforeWrite({ ctx, draft }) {
            if (saved === undefined) saved = ctx
            else ctx.afterCommit(() => saved!.reject("foreign"))
            return draft
          },
        },
      },
      diagnostics: sink,
    })
    await runtime.run(session, create)
    sink.mockClear()
    await runtime.run(session, create)
    const names = sink.mock.calls.flatMap(([records]) =>
      records.map(({ event }) => event.name)
    )
    expect(names).toContain("runtime.after-commit-error")
    expect(names).not.toContain("runtime.hook-error")
  })
})
