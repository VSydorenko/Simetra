import {
  PLATFORM_ROLES,
  ZERO_UUID,
  channelTopic,
  runtimeCatalogSchema,
  type RuntimeCatalog,
} from "simetra/model"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { recordingSink, shapesOf } from "./diagnostics-support"
import { createCommandRuntime } from "../runtime"
import { fakeDatabase, failureOf } from "./fake-database"
import { commandObject } from "./fixtures"
import {
  CLAIMS,
  COMMIT,
  answer,
  commandClaims,
  readSetup,
  session,
  setup,
  type Override,
} from "./harness"

/**
 * Короткі транзакції рантайму на оболонці: режими `write` і `read` коротких
 * шляхів. Оракул — `docs/architecture/server-transaction.md` «Рядок режиму»,
 * «Вирок і власник кінця транзакції», `docs/architecture/server-command.md`
 * «Помилки», «Час», «Утрата з'єднання», `docs/architecture/data-read.md`
 * «Транзакція й пакет». Час стоїть, доки тест його не просуне:
 * `statement_timeout` — від залишку бюджету, а відлік іде ще до `connect()`.
 */
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["performance"] })
})
afterEach(() => {
  vi.useRealTimers()
})

const DOC_ID = "00000000-0000-4000-8000-0000000000d0"
const storageCatalog: RuntimeCatalog = runtimeCatalogSchema.parse({
  format: 1,
  sortLanguage: "en-US",
  timezone: "UTC",
  platformVersion: "0.0.0-test",
  scopeKinds: false,
  snapshotHash: "hash-1",
  objects: [
    commandObject({
      id: DOC_ID,
      name: "Document",
      table: "document",
      storage: { maxBytes: 1000, mediaTypes: ["text/plain"] },
      attributes: [
        {
          name: "fileName",
          column: "file_name",
          type: "Text" as const,
          pgType: "text",
          castType: "text" as const,
          required: true,
          insert: true,
          update: true,
        },
        {
          name: "company",
          column: "company_id",
          type: "Ref" as const,
          pgType: "uuid",
          castType: "uuid" as const,
          required: false,
          insert: true,
          update: false,
        },
      ],
    }),
  ],
})

const INSTANCE = "77777777-7777-4777-8777-777777777777:1:2:3"
const READ_ONLY = {
  text: "BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY",
  params: [],
}
const WRITE = { text: "BEGIN ISOLATION LEVEL READ COMMITTED", params: [] }
const ENSURE = {
  text: 'SELECT "simetra"."storage_instance_ensure"()',
  params: [],
}
const STORAGE_ROLE = `SET LOCAL ROLE "${PLATFORM_ROLES.files}"`
/** Налаштування короткого читання без claims: роль — в операторі налаштування. */
const storageSetup = (statement = "15000") => ({
  ...readSetup(PLATFORM_ROLES.files, statement, "16000"),
  params: ["", statement, "16000", PLATFORM_ROLES.files],
})
const noClaims = (statement = "30000") => {
  const claims = commandClaims(statement)
  return { ...claims, params: ["", ...claims.params.slice(1)] }
}

/** Виклики порту другого з'єднання: перше — транзакція створення рантайму. */
async function ensureCalls(over: Override = () => undefined) {
  const db = fakeDatabase({
    query: (text, params) => over(text, params) ?? answer(text, storageCatalog),
  })
  const log = recordingSink()
  const runtime = await createCommandRuntime({
    database: db.database,
    catalog: storageCatalog,
    diagnostics: log,
  })
  const connects = db.calls.flatMap((c, i) => ("connect" in c ? [i] : []))
  return { runtime, log, calls: db.calls.slice(connects[1]) }
}

describe("a short read on the shell", () => {
  const rebindStore = () => {
    const rebound: string[] = []
    return {
      rebound,
      store: {
        put: () => Promise.reject(new Error("unused")),
        get: () => Promise.reject(new Error("unused")),
        delete: async () => undefined,
        async *list() {},
        async *listPrefixes() {},
        checkInstance: async () => undefined,
        bind: async () => undefined,
        rebind: async (instance: string) => void rebound.push(instance),
      },
    }
  }
  const answers: Override = (text) => {
    if (text.includes("pg_is_in_recovery")) return { rows: [{ recovery: "f" }] }
    if (text.includes("storage_instance_id"))
      return { rows: [{ id: INSTANCE }] }
    return undefined
  }

  it("reads the recovery state and the binding under the storage role with claims, pinned settings, the read budget and no lock_timeout", async () => {
    const { db, runtime } = await setup(answers, { catalog: storageCatalog })
    const s = rebindStore()
    await runtime.rebindFileStore(s.store)
    expect(s.rebound).toEqual([INSTANCE])
    expect(db.calls).toEqual([
      { connect: true },
      READ_ONLY,
      storageSetup(),
      {
        text: "SELECT pg_catalog.pg_is_in_recovery() AS recovery",
        params: [],
      },
      COMMIT,
      { release: false },
      { connect: true },
      READ_ONLY,
      storageSetup(),
      { text: 'SELECT "simetra"."storage_instance_id"() AS id', params: [] },
      COMMIT,
      { release: false },
    ])
    expect(JSON.stringify(db.calls)).not.toContain("lock_timeout")
  })

  it("an exhausted budget is command.timeout without the statement of the body", async () => {
    const { db, runtime } = await setup(
      (text, params) => {
        // Бюджет читання вичерпано, поки відкривалася транзакція.
        if (text.startsWith("BEGIN")) vi.advanceTimersByTime(15_000)
        return answers(text, params)
      },
      { catalog: storageCatalog }
    )
    expect(
      await failureOf(runtime.rebindFileStore(rebindStore().store))
    ).toEqual({
      code: "command.timeout",
    })
    expect(db.calls).toEqual([
      { connect: true },
      READ_ONLY,
      storageSetup("1"),
      { text: "ROLLBACK", params: [] },
      { release: false },
    ])
  })

  it("a connect failure without SQLSTATE and not from the pool adapter is command.unavailable", async () => {
    const { runtime, log } = await setup(
      undefined,
      {},
      new Error("pool is exhausted")
    )
    expect(await failureOf(runtime.authorizeChannels(session, []))).toEqual({
      code: "command.unavailable",
    })
    expect(shapesOf(log)).toHaveLength(1)
  })
})

describe("authorizeChannels: the read-only COMMIT rule", () => {
  const CHANNEL = channelTopic({
    kind: "changes",
    scopeKindId: ZERO_UUID,
    scope: ZERO_UUID,
    object: "00000000-0000-4000-8000-000000000001",
  })
  const allowed: Override = (text) =>
    text.includes("signal_topic_allowed")
      ? { rows: [{ channel: CHANNEL }] }
      : undefined
  /** Збій `COMMIT` лише після створення рантайму. */
  const afterStart = (error: unknown): Override => {
    let commits = 0
    return (text, params) =>
      text === "COMMIT" && commits++ > 0 ? { error } : allowed(text, params)
  }

  it("a COMMIT that fails without SQLSTATE keeps the grant, the connection is destroyed", async () => {
    const { runtime, db } = await setup(afterStart(new TypeError("boom")))
    const grant = await runtime.authorizeChannels(session, [CHANNEL])
    expect({ ...grant }).toMatchObject({ channels: [CHANNEL] })
    expect(db.calls.at(-1)).toEqual({ release: true })
  })

  it("an oracle refusal plus a failing COMMIT stays a refusal: no grant", async () => {
    const { runtime, db } = await setup((text, params) => {
      if (text.includes("signal_topic_allowed"))
        return { error: Object.assign(new Error("full"), { code: "53200" }) }
      return afterStart(new Error("lost"))(text, params)
    })
    expect(
      await failureOf(runtime.authorizeChannels(session, [CHANNEL]))
    ).toEqual({
      code: "command.internal",
    })
    expect(db.calls.slice(-2)).toEqual([
      { text: "ROLLBACK", params: [] },
      { release: false },
    ])
  })
})

describe("a short write on the shell", () => {
  it("runs as a command transaction without claims under the storage role", async () => {
    const { calls } = await ensureCalls()
    expect(calls).toEqual([
      { connect: true },
      WRITE,
      noClaims(),
      { text: STORAGE_ROLE, params: [] },
      ENSURE,
      COMMIT,
      { release: false },
    ])
    // Ті самі закріплені налаштування, що й у claims читання.
    expect(noClaims().text.startsWith(CLAIMS.text)).toBe(true)
  })

  it("retries a serialization failure", async () => {
    let failures = 1
    const { calls } = await ensureCalls((text) =>
      text === ENSURE.text && failures-- > 0
        ? { error: Object.assign(new Error("conflict"), { code: "40001" }) }
        : undefined
    )
    expect(calls.filter((c) => "connect" in c)).toHaveLength(2)
    expect(calls.at(-1)).toEqual({ release: false })
  })

  it.each([
    ["25P03 on COMMIT", Object.assign(new Error("idle"), { code: "25P03" })],
    ["an error without SQLSTATE on COMMIT", new TypeError("boom")],
  ])(
    "%s: command.unavailable, the connection is destroyed",
    async (_, error) => {
      let ensured = false
      const db = fakeDatabase({
        query: (text) => {
          if (text === ENSURE.text) ensured = true
          return ensured && text === "COMMIT"
            ? { error }
            : answer(text, storageCatalog)
        },
      })
      const log = recordingSink()
      // Старт — поза моделлю долі (§5.3): межа знімає `fate` оболонки.
      expect(
        await failureOf(
          createCommandRuntime({
            database: db.database,
            catalog: storageCatalog,
            diagnostics: log,
          })
        )
      ).toEqual({ code: "command.unavailable" })
      expect(db.calls.at(-1)).toEqual({ release: true })
    }
  )
})
