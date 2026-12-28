import type { DiagnosticSink } from "simetra/model"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { useJournalCapture } from "./journal-capture"

const current = vi.hoisted(() => ({ request: {} as { waitUntil?: unknown } }))
const created = vi.hoisted(() => ({
  options: [] as {
    defer: (work: Promise<unknown>) => void
    database: unknown
    objectModules: unknown
    diagnostics: DiagnosticSink
  }[],
  handlerOptions: [] as { diagnostics: DiagnosticSink }[],
}))

vi.mock("nitro/context", () => ({ useRequest: () => current.request }))
// Слухачі пулу — поза екземпляром: тест порту порівнює пул з `{}`
const listeners = vi.hoisted(() => ({
  all: [] as { event: string; listener: (error: Error) => void }[],
}))
vi.mock("pg", () => ({
  Pool: class {
    on(event: string, listener: (error: Error) => void) {
      listeners.all.push({ event, listener })
    }
  },
}))
vi.mock("#instrument", () => ({
  wrapDatabase: (database: unknown) => ({ wrapped: database }),
}))
// `emitDiagnostic` — справжній: журнал доставляє записи лише через нього
vi.mock("simetra/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("simetra/server")>()),
  fromPgPool: (pool: unknown) => ({ port: pool }),
  createCommandRuntime: async (options: never) => {
    created.options.push(options)
    return {}
  },
  createDataHandler: (_runtime: unknown, options: never) => {
    created.handlerOptions.push(options)
    return () => undefined
  },
}))

// Повний режим: причина події — те, що передано журналу, а текст винятку лише в ній
const journal = useJournalCapture({ SIMETRA_JOURNAL_FULL: "1" })

beforeEach(() => {
  created.options.length = 0
  created.handlerOptions.length = 0
  listeners.all.length = 0
  vi.stubEnv("SIMETRA_RUNTIME_DATABASE_URL", "postgres://r@h/db")
})

async function load() {
  return await import("../src/server/runtime")
}

describe("runtime binding", () => {
  it("creates the runtime lazily, once", async () => {
    const { getDataHandler } = await load()
    expect(created.options).toHaveLength(0)
    const first = getDataHandler()
    const second = getDataHandler()
    await Promise.all([first, second])
    expect(second).toBe(first)
    expect(created.options).toHaveLength(1)
  })

  // Обрив вільного з'єднання без слухача `error` валить процес
  it("listens to the idle-client error of the pool and journals host.runtime-pool", async () => {
    const { getDataHandler } = await load()
    await getDataHandler()
    const [entry] = listeners.all.filter((l) => l.event === "error")
    expect(entry).toBeDefined()
    entry!.listener(new Error("connection terminated"))
    expect(journal.named("host.runtime-pool")).toMatchObject([
      {
        SeverityText: "ERROR",
        Attributes: { "cause.message": "connection terminated" },
      },
    ])
  })

  it("gives the runtime and the data handler the sink of the process journal", async () => {
    const { getDataHandler } = await load()
    await getDataHandler()
    const record = {
      event: {
        schema: 1,
        eventId: "00000000-0000-4000-8000-0000000000aa",
        time: "2026-12-20T10:00:00.000Z",
        name: "host.probe",
        severity: "info",
        source: "server",
      },
    } as const
    // Той самий приймач: запис через `diagnostics` обох доходить до stdout журналу
    created.options[0]!.diagnostics([record])
    created.handlerOptions[0]!.diagnostics([record])
    expect(journal.named("host.probe")).toHaveLength(2)
  })

  // Без модулів проведення не судить залишок: видаткова мовчки йде в мінус
  it("gives the runtime the object modules of the application", async () => {
    const { getDataHandler } = await load()
    const { objectModules } = await import("../generated/object-modules.server")
    await getDataHandler()
    expect(created.options[0]?.objectModules).toBe(objectModules)
  })

  it("gives one runtime to getRuntime and the data handler", async () => {
    const { getRuntime, getDataHandler } = await load()
    const first = getRuntime()
    expect(getRuntime()).toBe(first)
    await Promise.all([first, getDataHandler()])
    expect(created.options).toHaveLength(1)
  })

  it("routes the database port through wrapDatabase", async () => {
    const { getDataHandler } = await load()
    await getDataHandler()
    expect(created.options[0]?.database).toEqual({ wrapped: { port: {} } })
  })

  it("defer takes waitUntil of the current request, not of the first one", async () => {
    const { getDataHandler } = await load()
    await getDataHandler()
    const { defer } = created.options[0]!
    const first = vi.fn()
    const second = vi.fn()
    const work1 = Promise.resolve(1)
    const work2 = Promise.resolve(2)

    current.request = { waitUntil: first }
    defer(work1)
    current.request = { waitUntil: second }
    defer(work2)

    expect(first.mock.calls).toEqual([[work1]])
    expect(second.mock.calls).toEqual([[work2]])
  })

  it("journals host.deferred, the failure of deferred work, when the platform has no waitUntil", async () => {
    const { getDataHandler } = await load()
    await getDataHandler()
    current.request = {}
    created.options[0]!.defer(Promise.reject(new Error("late")))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(journal.named("host.deferred")).toMatchObject([
      { SeverityText: "ERROR", Attributes: { "cause.message": "late" } },
    ])
  })
})
