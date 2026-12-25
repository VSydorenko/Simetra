import {
  CommandFailure,
  ZERO_UUID,
  channelTopic,
  runtimeCatalogSchema,
  type RuntimeCatalog,
} from "simetra/model"
import { describe, expect, it } from "vitest"
import {
  anomaly,
  batchesOf,
  databaseError,
  recordingSink,
  shape,
  type Shape,
} from "./diagnostics-support"
import { createCommandRuntime } from "../runtime"
import { fakeDatabase, type Call } from "./fake-database"
import {
  ID,
  OTHER,
  COMPANY,
  catalog,
  commandObject,
  rootCatalog,
} from "./fixtures"
import { USER, answer, create, session, type Override } from "./harness"

/**
 * Характеризаційна матриця оболонки транзакції T3: «шлях × точка відмови» на
 * порт-фейку. Клітинка змінюється лише разом зі зміною видимої поведінки й
 * рядком документа. Оракул — `docs/architecture/server-transaction.md` «Вирок і
 * власник кінця транзакції», `docs/architecture/server-command.md` «Помилки»,
 * «Час», «Утрата з'єднання», `docs/architecture/data-read.md` «Транзакція й
 * пакет»; тест фіксує код відмови, послідовність викликів порту (`connect`,
 * оператори, `release` із `destroy`) і запис у журнал, а не текст повідомлень.
 * Оператори названо мітками (`label`): точні тексти й параметри кожного шляху
 * стережуть його власні тести.
 */

// --- мітки викликів порту ----------------------------------------------------

const NAMES: [string, string][] = [
  ["request.jwt.claims", "claims"],
  ["simetra.command'", "context"],
  ["AS provider_login", "login facts"],
  ["pg_has_role", "member"],
  ["AS function_exists", "applied facts"],
  ["applied_runtime_catalog", "applied catalog"],
  ["current_user_id", "current user"],
  ["row_version_epoch", "epoch"],
  ["principal_enroll", "enroll"],
  ['file_attach"(', "attach"],
  ["storage_pending_left", "pending"],
  ['_save"(', "core"],
  ["signal_topic_allowed", "channels"],
  ["principal_session", "principal session"],
  ["storage_instance_ensure", "ensure"],
  ["lock_timeout', $2", "limits"],
  ['FROM "public"."rights_role"', "read"],
]

/** Читабельна мітка виклику порту; невпізнаний оператор лишається текстом. */
function label(call: Call): string {
  if ("connect" in call) return "connect"
  if ("release" in call) return call.release ? "destroy" : "release"
  const { text } = call
  if (/^(BEGIN|COMMIT|ROLLBACK)/.test(text)) return text
  const role = /^SET LOCAL ROLE "(.+)"$/.exec(text)
  if (role !== null) return `role:${role[1]}`
  return NAMES.find(([part]) => text.includes(part))?.[1] ?? text
}
const labelsOf = (calls: readonly Call[]) => calls.map(label)

// --- шляхи -------------------------------------------------------------------

/** Що зробити з портом у клітинці матриці. */
interface Fault {
  /** Відповідь на оператор до `defaults` шляху. */
  over?: Override
  /** `connect()` відмовляє цією помилкою. */
  connect?: unknown
  /** `release()` без знищення кидає це. */
  release?: unknown
}

/** Код відмови чи `ok`; `+unknown` — `fate: "unknown"` у помилці (невідомий `COMMIT`). */
type Verdict = string

interface Observed {
  calls: string[]
  /** Пакети журналу виклику в зіставній формі. */
  log: Shape[][]
  verdict: Verdict
}

interface Path {
  name: string
  begin: string
  /** Оператори налаштування після `BEGIN` (порожньо — `NO_SETUP`). */
  setup: string[]
  /** Оператори тіла до `COMMIT`. */
  body: string[]
  /** Оператор тіла, на якому ламаємо; решта тіла до нього виконується. */
  failBody: string
  /**
   * Транзакція читання: збій `COMMIT` значення не скасовує
   * (`docs/architecture/server-transaction.md` «Вирок і власник кінця
   * транзакції»).
   */
  keepsValue?: true
  /** Виклик поза моделлю долі (старт): межа знімає `fate` оболонки (§5.3). */
  outsideFate?: true
  observe(fault: Fault): Promise<Observed>
}

const verdictOf = async (
  call: Promise<unknown>,
  ok: (value: unknown) => Verdict = () => "ok"
): Promise<Verdict> => {
  try {
    return ok(await call)
  } catch (error) {
    if (error instanceof CommandFailure) {
      return `${error.error.code}${error.error.fate === "unknown" ? "+unknown" : ""}`
    }
    throw error
  }
}

/** `release()` без знищення кидає: звільнення після `COMMIT`. */
function releaseThrows(
  database: { connect: () => Promise<unknown> },
  thrown: unknown
) {
  const connect = database.connect.bind(database) as () => Promise<{
    query: (...args: never[]) => unknown
    release: (destroy?: boolean) => void
  }>
  database.connect = async () => {
    const client = await connect()
    return {
      query: client.query.bind(client),
      release(destroy?: boolean) {
        client.release(destroy)
        if (destroy !== true) throw thrown
      },
    }
  }
}

/**
 * Рантайм на порті зі скриптом `fault`; старт рантайму (його транзакція
 * створення й `ensure` рядка прив'язки) іде без помилок, а виклик шляху — із
 * ними.
 */
async function boot(
  options: { catalog: RuntimeCatalog; defaults?: Override },
  fault: Fault
) {
  let armed = false
  const db = fakeDatabase({
    query: (text, params) =>
      (armed ? fault.over?.(text, params) : undefined) ??
      options.defaults?.(text, params) ??
      answer(text, options.catalog),
    connect: () =>
      armed && fault.connect !== undefined
        ? { error: fault.connect }
        : undefined,
  })
  const log = recordingSink()
  const runtime = await createCommandRuntime({
    database: db.database,
    catalog: options.catalog,
    diagnostics: log,
  })
  db.calls.splice(0)
  log.mockClear()
  if (fault.release !== undefined) releaseThrows(db.database, fault.release)
  armed = true
  return { db, log, runtime }
}

/** Шлях на рантаймі, створеному `boot`; `call` — що викликати. */
function onRuntime(
  options: { catalog: RuntimeCatalog; defaults?: Override },
  call: (
    runtime: Awaited<ReturnType<typeof boot>>["runtime"]
  ) => Promise<unknown>,
  ok?: (value: unknown) => Verdict
): Path["observe"] {
  return async (fault) => {
    const { db, log, runtime } = await boot(options, fault)
    const verdict = await verdictOf(call(runtime), ok)
    return { calls: labelsOf(db.calls), log: batchesOf(log), verdict }
  }
}

const BEGIN_WRITE = "BEGIN ISOLATION LEVEL READ COMMITTED"
const BEGIN_READ_ONLY = "BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY"
const BEGIN_SNAPSHOT = "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"

// `inspect`: створення рантайму; жодного налаштування, перший оператор —
// факти ролі входу під роллю входу (`docs/architecture/server-command.md`
// «Старт рантайму»).
const inspectPath: Path = {
  name: "inspect",
  begin: BEGIN_READ_ONLY,
  setup: [],
  body: [
    "login facts",
    "member",
    "member",
    "member",
    "role:simetra_files",
    "role:simetra_command",
    "applied facts",
    "applied catalog",
  ],
  failBody: "applied catalog",
  keepsValue: true,
  async observe(fault) {
    const db = fakeDatabase({
      query: (text, params) =>
        fault.over?.(text, params) ?? answer(text, catalog),
      connect: () =>
        fault.connect !== undefined ? { error: fault.connect } : undefined,
    })
    if (fault.release !== undefined) releaseThrows(db.database, fault.release)
    const log = recordingSink()
    const verdict = await verdictOf(
      createCommandRuntime({ database: db.database, catalog, diagnostics: log })
    )
    return { calls: labelsOf(db.calls), log: batchesOf(log), verdict }
  },
}

// `readParts`: пакет читання, одна частина-картка.
const READ = 'FROM "public"."rights_role" t'
const RIGHTS = { kind: "Catalog" as const, name: "RightsRole" }
const readPartsPath: Path = {
  name: "readParts",
  begin: BEGIN_SNAPSHOT,
  setup: ["claims", "epoch"],
  body: ["read"],
  failBody: "read",
  keepsValue: true,
  observe: onRuntime(
    {
      catalog,
      defaults: (text) =>
        text.includes(READ)
          ? {
              rows: [
                { row: JSON.stringify({ id: OTHER, version: 1, code: "R" }) },
              ],
            }
          : undefined,
    },
    (runtime) =>
      runtime.readParts(session, [
        { type: "query", query: { object: RIGHTS, id: OTHER } },
      ]),
    (value) => {
      const [item] = (
        value as {
          items: ({ ok: true } | { ok: false; error: { code: string } })[]
        }
      ).items
      return item!.ok ? "ok" : item!.error.code
    }
  ),
}

// Коротка транзакція: `authorizeChannels` (режим знімка).
const CHANNEL = channelTopic({
  kind: "changes",
  scopeKindId: ZERO_UUID,
  scope: ZERO_UUID,
  object: "00000000-0000-4000-8000-000000000001",
})
const shortPath: Path = {
  name: "short (authorizeChannels)",
  begin: BEGIN_SNAPSHOT,
  setup: ["claims"],
  body: ["current user", "channels"],
  failBody: "channels",
  keepsValue: true,
  observe: onRuntime(
    {
      catalog,
      defaults: (text) =>
        text.includes("signal_topic_allowed")
          ? { rows: [{ channel: CHANNEL }] }
          : undefined,
    },
    (runtime) => runtime.authorizeChannels(session, [CHANNEL])
  ),
}

// `run`: команда `create` одного рядка.
const runPath: Path = {
  name: "run",
  begin: BEGIN_WRITE,
  setup: ["claims", "role:simetra_command"],
  body: ["current user", "context", "core", "epoch"],
  failBody: "epoch",
  observe: onRuntime({ catalog }, (runtime) => runtime.run(session, create)),
}

// `principalEnroll`: `committedAttempt`, claims порожні (функція входу не
// судить актора).
const USERS_ID = "00000000-0000-4000-8000-000000000020"
const target = (name: string, context: string) => ({
  function: { schema: "simetra", name },
  context,
})
const keysCatalog: RuntimeCatalog = runtimeCatalogSchema.parse({
  ...rootCatalog,
  objects: [
    ...rootCatalog.objects,
    commandObject({
      id: USERS_ID,
      name: "Users",
      table: "users",
      scopeKindId: undefined,
      scopeColumn: undefined,
      signal: false,
      operations: {
        issuePrincipalKey: target("principal_key_put", "issuePrincipalKey"),
        revokePrincipalKey: target(
          "principal_key_revoke",
          "revokePrincipalKey"
        ),
      },
    }),
  ],
})
const ENTRY = `smk_${"E".repeat(43)}`
const enrollPath: Path = {
  name: "principalEnroll",
  begin: BEGIN_WRITE,
  setup: ["claims", "role:simetra_command"],
  body: ["enroll"],
  failBody: "enroll",
  observe: onRuntime(
    {
      catalog: keysCatalog,
      defaults: (text) =>
        text.includes("principal_enroll")
          ? {
              rows: [
                {
                  r: JSON.stringify({
                    userId: USER,
                    keyId: "22222222-2222-4222-8222-222222222222",
                    expiresAt: "2026-12-15T10:00:00+00:00",
                  }),
                },
              ],
            }
          : undefined,
    },
    (runtime) => runtime.principalEnroll(ENTRY)
  ),
}

// `attachFile`: `attempt` з кроком вкладення; об'єкт зі `storage`.
const DOC_ID = "00000000-0000-4000-8000-0000000000d0"
const attribute = (name: string, column: string, extra = {}) => ({
  name,
  column,
  type: "Text" as const,
  pgType: "text",
  castType: "text" as const,
  required: false,
  insert: true,
  update: true,
  ...extra,
})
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
        attribute("fileName", "file_name", { required: true }),
        attribute("note", "note"),
        attribute("fileSize", "file_size", { insert: false, update: false }),
        attribute("fileContentType", "file_content_type", {
          insert: false,
          update: false,
        }),
        attribute("company", "company_id", {
          type: "Ref" as const,
          pgType: "uuid",
          castType: "uuid" as const,
          update: false,
        }),
      ],
    }),
  ],
})
const attachPath: Path = {
  name: "attachFile",
  begin: BEGIN_WRITE,
  setup: ["claims", "role:simetra_command"],
  body: [
    "current user",
    "role:simetra_files",
    "attach",
    "role:simetra_command",
    "context",
    "core",
    "role:simetra_files",
    "pending",
    "role:simetra_command",
    "epoch",
  ],
  failBody: "epoch",
  observe: onRuntime(
    {
      catalog: storageCatalog,
      defaults: (text) => {
        if (text.includes("document_save"))
          return {
            rows: [
              {
                r: JSON.stringify({
                  id: ID,
                  version: 1,
                  file_name: "a.txt",
                  company_id: COMPANY,
                }),
              },
            ],
          }
        if (text.includes("storage_pending_left"))
          return { rows: [{ pending: "f" }] }
        if (text.includes("storage_instance_id"))
          return {
            rows: [{ id: "77777777-7777-4777-8777-777777777777:1:2:3" }],
          }
        return undefined
      },
    },
    (runtime) =>
      runtime.attachFile(session, {
        object: { kind: "Catalog", name: "Document" },
        scope: COMPANY,
        id: ID,
        name: "a.txt",
        fields: { note: "n" },
        size: 5,
        contentType: "text/plain",
      })
  ),
}

// Коротке читання: `principalSession` (режим `read`, без claims).
const KEY = `smk_${"P".repeat(43)}`
const shortReadPath: Path = {
  name: "short read (principalSession)",
  begin: BEGIN_READ_ONLY,
  setup: ["claims"],
  body: ["principal session"],
  failBody: "principal session",
  keepsValue: true,
  observe: onRuntime(
    {
      catalog: keysCatalog,
      defaults: (text) =>
        text.includes("principal_session")
          ? { rows: [{ id: USER }] }
          : undefined,
    },
    (runtime) => runtime.principalSession(KEY)
  ),
}

// Короткий запис: `ensureInstanceRow` — друга транзакція створення рантайму
// зі `storage` (першу, `inspect`, клітинка не ламає й з журналу не чекає).
const ensurePath: Path = {
  name: "short write (ensureInstanceRow)",
  begin: BEGIN_WRITE,
  outsideFate: true,
  setup: ["claims", "role:simetra_files"],
  body: ["ensure"],
  failBody: "ensure",
  async observe(fault) {
    let connects = 0
    const db = fakeDatabase({
      query: (text, params) =>
        (connects >= 2 ? fault.over?.(text, params) : undefined) ??
        answer(text, storageCatalog),
      connect: (index) =>
        index >= 1 && fault.connect !== undefined
          ? { error: fault.connect }
          : undefined,
    })
    const database = {
      async connect() {
        connects++
        const client = await db.database.connect()
        if (connects < 2 || fault.release === undefined) return client
        return {
          query: client.query.bind(client),
          release(destroy?: boolean) {
            client.release(destroy)
            if (destroy !== true) throw fault.release
          },
        }
      },
    }
    const log = recordingSink()
    const verdict = await verdictOf(
      createCommandRuntime({
        database,
        catalog: storageCatalog,
        diagnostics: log,
      })
    )
    // Виклики другого з'єднання: перше — `inspect`.
    const connectAt = db.calls.flatMap((c, i) => ("connect" in c ? [i] : []))
    const second = connectAt[1]!
    return {
      calls: labelsOf(db.calls.slice(second)),
      log: batchesOf(log),
      verdict,
    }
  },
}

// --- клітинки ----------------------------------------------------------------

const PATHS = [
  inspectPath,
  readPartsPath,
  shortPath,
  shortReadPath,
  ensurePath,
  runPath,
  enrollPath,
  attachPath,
]

const dbError = { code: "53200", message: "out of memory" }
const lost = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })
const refused = Object.assign(new Error("connect ECONNREFUSED"), {
  code: "ECONNREFUSED",
})
const nodeCode = Object.assign(new Error("EPERM: operation not permitted"), {
  code: "EPERM",
})
const idle = { code: "25P03", message: "idle in transaction timeout" }

/** Відмовляє оператор з міткою `name` (перший такий) цією помилкою. */
const failing =
  (name: string, error: unknown): Override =>
  (text) =>
    label({ text, params: [] }) === name ? { error } : undefined

/** Мітки, з яких складається виклик до `upTo` включно (`connect`, `BEGIN`, …). */
const through = (path: Path, upTo: "begin" | "setup" | "body") => [
  "connect",
  path.begin,
  ...(upTo === "begin"
    ? []
    : upTo === "setup"
      ? path.setup.slice(0, 1)
      : [...path.setup, ...path.body]),
]
/** Тіло до оператора `failBody` включно: решта після нього не виконується. */
const bodyThroughFail = (path: Path) => [
  "connect",
  path.begin,
  ...path.setup,
  ...path.body.slice(0, path.body.indexOf(path.failBody) + 1),
]
const DOOMED = ["ROLLBACK", "release"]
const DESTROYED = ["destroy"]

describe.each(PATHS)("transaction path: $name", (path) => {
  it("connect refused: command.unavailable, one connect call, the error logged", async () => {
    const observed = await path.observe({ connect: refused })
    expect(observed.verdict).toBe("command.unavailable")
    expect(observed.calls).toEqual(["connect"])
    expect(observed.log).toEqual([[databaseError(refused)]])
  })

  it("BEGIN fails with a database error: command.internal, ROLLBACK, release, logged", async () => {
    const observed = await path.observe({
      over: (text) =>
        text.startsWith("BEGIN") ? { error: dbError } : undefined,
    })
    expect(observed.verdict).toBe("command.internal")
    expect(observed.calls).toEqual([...through(path, "begin"), ...DOOMED])
    expect(observed.log).toEqual([[databaseError(dbError)]])
  })

  it.skipIf(path.setup.length === 0)(
    "the first setup statement fails with a database error: command.internal, ROLLBACK, release, logged",
    async () => {
      const observed = await path.observe({
        over: failing(path.setup[0]!, dbError),
      })
      expect(observed.verdict).toBe("command.internal")
      expect(observed.calls).toEqual([...through(path, "setup"), ...DOOMED])
      expect(observed.log).toEqual([[databaseError(dbError)]])
    }
  )

  it("a body statement fails with a database error: command.internal, ROLLBACK, release, logged", async () => {
    const observed = await path.observe({
      over: failing(path.failBody, dbError),
    })
    expect(observed.verdict).toBe("command.internal")
    expect(observed.calls).toEqual([...bodyThroughFail(path), ...DOOMED])
    expect(observed.log).toEqual([[databaseError(dbError)]])
  })

  it("a body statement loses the connection: command.unavailable, destroy without ROLLBACK, logged", async () => {
    const observed = await path.observe({
      over: failing(path.failBody, lost),
    })
    expect(observed.verdict).toBe("command.unavailable")
    expect(observed.calls).toEqual([...bodyThroughFail(path), ...DESTROYED])
    expect(observed.log).toEqual([[databaseError(lost)]])
  })

  it("a body statement fails with a five-character Node code (EPERM): not a SQLSTATE, command.internal, destroy without ROLLBACK, logged", async () => {
    const observed = await path.observe({
      over: failing(path.failBody, nodeCode),
    })
    expect(observed.verdict).toBe("command.internal")
    expect(observed.calls).toEqual([...bodyThroughFail(path), ...DESTROYED])
    expect(observed.log).toEqual([[databaseError(nodeCode)]])
  })

  it("25P03 in the body: command.timeout, destroy without ROLLBACK, not logged", async () => {
    const observed = await path.observe({
      over: failing(path.failBody, idle),
    })
    expect(observed.verdict).toBe("command.timeout")
    expect(observed.calls).toEqual([...bodyThroughFail(path), ...DESTROYED])
    expect(observed.log).toEqual([])
  })

  it("COMMIT throws a lost connection: the commit outcome is unknown, destroy without ROLLBACK, logged", async () => {
    const observed = await path.observe({
      over: (text) => (text === "COMMIT" ? { error: lost } : undefined),
    })
    expect(observed.verdict).toBe(
      path.keepsValue
        ? "ok"
        : path.outsideFate
          ? "command.unavailable"
          : "command.unavailable+unknown"
    )
    expect(observed.calls).toEqual([
      ...through(path, "body"),
      "COMMIT",
      ...DESTROYED,
    ])
    expect(observed.log).toEqual([[databaseError(lost)]])
  })

  it("COMMIT answers ROLLBACK: not a success; the connection is destroyed; logged once", async () => {
    const observed = await path.observe({
      over: (text) => (text === "COMMIT" ? { command: "ROLLBACK" } : undefined),
    })
    expect(observed.verdict).toBe("command.internal")
    expect(observed.calls).toEqual([
      ...through(path, "body"),
      "COMMIT",
      "destroy",
    ])
    expect(observed.log).toEqual([[anomaly()]])
  })

  const thrown = new Error(
    "Release called on client which has already been released"
  )
  it("release after COMMIT throws: the outcome stays, only the journal records it", async () => {
    const observed = await path.observe({ release: thrown })
    expect(observed.verdict).toBe("ok")
    expect(observed.calls).toEqual([
      ...through(path, "body"),
      "COMMIT",
      "release",
    ])
    // Виняток звільнення після `COMMIT` — `runtime.release-error`.
    expect(observed.log).toEqual([
      [shape("runtime.release-error", { attempt: 1, error: thrown })],
    ])
  })

  it("success: the exact statement sequence, COMMIT, release without destroy, nothing logged", async () => {
    const observed = await path.observe({})
    expect(observed.verdict).toBe("ok")
    expect(observed.calls).toEqual([
      ...through(path, "body"),
      "COMMIT",
      "release",
    ])
    expect(observed.log).toEqual([])
  })
})
