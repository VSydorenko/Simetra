import { inspect } from "node:util"
import { describe, expect, it } from "vitest"
import {
  CommandFailure,
  type BeforeWriteContext,
  type ObjectModule,
  type RejectOptions,
} from "simetra/model"
import { createDataHandler } from "../data-handler"
import { mapDatabaseError } from "../errors"
import { fullSink } from "./diagnostics-support"
import { COMPANY, OTHER, catalog } from "./fixtures"
import { handlerRecorder } from "./handler-recorder"
import { create, session, setup } from "./harness"

/**
 * `message` у `ctx.reject` (спека життєвого циклу §5.4): текст доходить до
 * людини й агента, а в жодну подію журналу не йде. Unit: відмова відкочується
 * до запису, тож вердикту Postgres тут немає.
 */

const MARK = "Клієнт «Ромашка» закритий"
const message = { uk: MARK, en: "The client Daisy is closed" }
const ID = "11111111-1111-4111-8111-111111111111"
const CLIENT = { kind: "Catalog", name: "Client" } as const
const clientId = catalog.objects.find((o) => o.name === "Client")!.id
const clientHash = catalog.objects.find((o) => o.name === "Client")!.kernelHash

const world = async (modules: Record<string, ObjectModule<object>>) => {
  const sink = fullSink()
  const { runtime } = await setup(undefined, {
    objectModules: modules,
    diagnostics: sink,
  })
  sink.mockClear()
  return {
    runtime,
    events: () =>
      sink.mock.calls.flatMap(([records]) => records.map(({ event }) => event)),
    causes: () =>
      sink.mock.calls
        .flatMap(([records]) => records)
        .flatMap(({ cause }) => (cause === undefined ? [] : [cause])),
  }
}

const refusing = (reject: (ctx: BeforeWriteContext) => unknown) => ({
  "Catalog.Client": {
    beforeWrite: ({ ctx }: { ctx: BeforeWriteContext }) => reject(ctx) as never,
  },
})

const errorOf = (work: Promise<unknown>) =>
  work.then(
    () => {
      throw new Error("expected a refusal")
    },
    (error: unknown) => {
      if (!(error instanceof CommandFailure)) throw error
      return error.error
    }
  )

describe("message of ctx.reject", () => {
  it("reaches the wire beside its path, and no event of the journal", async () => {
    const { runtime, events } = await world(
      refusing((ctx) => ctx.reject("client-closed", { path: "code", message }))
    )
    const log = handlerRecorder()
    const handle = createDataHandler(runtime, { diagnostics: log.diagnostics })
    const response = await handle(
      session,
      {
        subject: session.sub,
        request: {
          type: "run",
          operation: {
            action: "create",
            object: clientId,
            id: ID,
            values: { company_id: COMPANY },
          },
          kernels: { [clientId]: clientHash },
        },
      },
      { secFetchSite: "same-origin", expectedOrigin: "https://app.example" }
    )
    expect(response).toMatchObject({
      ok: false,
      error: {
        code: "command.rejected",
        reason: "client-closed",
        fate: "not_applied",
        object: clientId,
        problems: [{ code: "client-closed", path: "code", message }],
      },
    })
    const recorded = JSON.stringify([events(), log.events()])
    // Без цього порожній журнал теж «не мав би» тексту.
    expect(recorded).toContain("client-closed")
    expect(recorded).not.toContain(MARK)
    expect(recorded).not.toContain(message.en)
  })

  const text = (length: number) => "я".repeat(length)
  it.each<[string, unknown, object | undefined]>([
    ["one language", { en: "Closed" }, { en: "Closed" }],
    ["500 characters", { uk: text(500) }, { uk: text(500) }],
    ["501 characters", { uk: text(501) }, undefined],
    ["501 in the second language", { uk: "а", en: text(501) }, undefined],
    ["a blank language", { uk: "  ", en: "Closed" }, undefined],
    ["no language", {}, undefined],
    ["an unknown language", { de: "Zu" }, undefined],
    ["a text without languages", "Closed", undefined],
  ])("%s", async (_, given, sent) => {
    const { runtime, events, causes } = await world(
      refusing((ctx) =>
        ctx.reject("client-closed", { message: given } as RejectOptions)
      )
    )
    const error = await errorOf(runtime.run(session, create))
    if (sent !== undefined) {
      expect(error).toMatchObject({
        code: "command.rejected",
        problems: [{ code: "client-closed", message: sent }],
      })
      // Другого шляху показу, повз перелік, немає.
      expect(error).not.toHaveProperty("message")
      return
    }
    expect(error).toEqual({ code: "command.internal", fate: "not_applied" })
    expect(events()).toContainEqual(
      expect.objectContaining({ name: "runtime.hook-error", object: clientId })
    )
    const said = inspect(causes(), { depth: 6 })
    expect(said).toContain("reject-message")
    expect(said).not.toContain(text(501))
  })

  it("reads the value of the hook once", async () => {
    let reads = 0
    const { runtime } = await world(
      refusing((ctx) =>
        ctx.reject("client-closed", {
          message: {
            get uk() {
              return ++reads === 1 ? "Перше" : text(501)
            },
          },
        })
      )
    )
    expect(await errorOf(runtime.run(session, create))).toMatchObject({
      problems: [{ message: { uk: "Перше" } }],
    })
    expect(reads).toBe(1)
  })
})

it.each([
  ["Ромашка", "reject-code"],
  ["Client-Closed", "reject-code"],
  ["a".repeat(65), "reject-code"],
  ["value.mine", "reject-code"],
])("a code %s is an anomaly of the hook", async (code, said) => {
  const { runtime, events, causes } = await world(
    refusing((ctx) => ctx.reject(code))
  )
  expect(await errorOf(runtime.run(session, create))).toEqual({
    code: "command.internal",
    fate: "not_applied",
  })
  const cause = inspect(causes(), { depth: 6 })
  expect(cause).toContain(said)
  expect(cause).not.toContain(code)
  expect(JSON.stringify(events())).toContain("runtime.hook-error")
})

describe("a refusal of a phase started by ctx.run", () => {
  it("names its own object and no path, though the object is of the same kind", async () => {
    const { runtime } = await world({
      "Catalog.Client": {
        beforeWrite: ({ ctx, draft }) =>
          ctx.id === ID
            ? draft
            : ctx.reject("client-closed", { path: "code", message }),
        async onWrite({ ctx }) {
          await ctx.run({
            action: "create",
            object: CLIENT,
            id: OTHER,
            values: { company: COMPANY },
          })
        },
      },
    })
    expect(await errorOf(runtime.run(session, create))).toEqual({
      code: "command.rejected",
      reason: "client-closed",
      operation: "create",
      object: CLIENT,
      problems: [{ code: "client-closed", message }],
      fate: "not_applied",
    })
  })
})

// Друга операція пакета — не вкладена фаза, хоч її номер і більший за нуль.
it("a refusal of the second operation of a batch keeps its path", async () => {
  const { runtime } = await world({
    "Catalog.Client": {
      beforeWrite: ({ ctx, draft }) =>
        ctx.id === ID ? draft : ctx.reject("client-closed", { path: "code" }),
    },
  })
  const second = "22222222-2222-4222-8222-222222222222"
  expect(
    await errorOf(
      runtime.run(session, [
        { ...create, id: ID },
        { ...create, id: second },
      ])
    )
  ).toMatchObject({
    reason: "client-closed",
    problems: [{ code: "client-closed", path: "code" }],
    object: CLIENT,
  })
})

it("the text of a database error is never a message", () => {
  const error = mapDatabaseError(
    {
      code: "P0001",
      message: "command.rejected",
      detail: MARK,
      hint: MARK,
      connectionLost: false,
    },
    catalog,
    {
      kind: "write",
      object: catalog.objects.find((o) => o.name === "Client")!,
      operation: "update",
    }
  )
  expect(error).toEqual({ code: "command.internal" })
})
