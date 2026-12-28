import {
  BATCH_MAX,
  TABULAR_LINES_MAX,
  runtimeCatalogSchema,
  type RuntimeObject,
} from "simetra/model"
import { describe, expect, it } from "vitest"
import {
  batchesOf,
  databaseError,
  fullSink,
  recordingSink,
  shapesOf,
} from "./diagnostics-support"
import { contextFieldsOf } from "../runtime"
import {
  answer,
  create as createOp,
  session as userSession,
  setup,
} from "./harness"
import {
  CommandFailure,
  READ_BATCH_MAX,
  diagnosticEventSchema,
  type CallContext,
  type DiagnosticSink,
} from "simetra/model"
import { ZodError } from "zod"
import {
  RUNTIME_METHODS,
  callContextOf,
  createCommandRuntime,
  readRoleOf,
  sessionKind,
  type CommandRuntimeOptions,
  type RuntimeMethod,
} from "../runtime"
import { fakeDatabase, failureOf, type Answer } from "./fake-database"
import { catalog, commandObject } from "./fixtures"

const BEGIN = {
  text: "BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY",
  params: [],
}
// Факти ролі входу — перший оператор кожної транзакції створення; параметри:
// схема платформи, роль-власник і ролі входу провайдера літералом масиву (порт
// передає лише текст).
const FACTS = {
  text: `SELECT
  COALESCE((SELECT pg_catalog.pg_has_role(session_user, n.nspowner, 'MEMBER')
            FROM pg_catalog.pg_namespace n WHERE n.nspname = $1), false)
    OR COALESCE((SELECT pg_catalog.pg_has_role(session_user, o.oid, 'MEMBER')
                 FROM pg_catalog.pg_roles o WHERE o.rolname = $2), false) AS owner,
  EXISTS (SELECT FROM pg_catalog.pg_roles x WHERE x.rolsuper
          AND pg_catalog.pg_has_role(session_user, x.oid, 'MEMBER')) AS superuser,
  EXISTS (SELECT FROM pg_catalog.pg_roles x WHERE x.rolbypassrls
          AND pg_catalog.pg_has_role(session_user, x.oid, 'MEMBER')) AS bypassrls,
  EXISTS (SELECT FROM pg_catalog.pg_roles x WHERE x.rolcreaterole
          AND pg_catalog.pg_has_role(session_user, x.oid, 'MEMBER')) AS createrole,
  EXISTS (SELECT FROM pg_catalog.pg_roles x
          WHERE x.rolname IN ('pg_execute_server_program', 'pg_read_server_files', 'pg_write_server_files')
          AND pg_catalog.pg_has_role(session_user, x.oid, 'MEMBER')) AS server_files,
  EXISTS (SELECT FROM pg_catalog.pg_roles x WHERE x.rolname = 'pg_read_all_data'
          AND pg_catalog.pg_has_role(session_user, x.oid, 'MEMBER')) AS read_all_data,
  EXISTS (SELECT FROM pg_catalog.pg_roles x WHERE x.rolname = 'pg_write_all_data'
          AND pg_catalog.pg_has_role(session_user, x.oid, 'MEMBER')) AS write_all_data,
  EXISTS (SELECT FROM pg_catalog.pg_roles x WHERE x.rolname = 'pg_database_owner'
          AND pg_catalog.pg_has_role(session_user, x.oid, 'MEMBER')) AS database_owner,
  EXISTS (SELECT FROM pg_catalog.pg_roles x WHERE x.rolname = ANY ($3::text[])
          AND pg_catalog.pg_has_role(session_user, x.oid, 'MEMBER')) AS provider_login`,
  params: ["simetra", "simetra_owner", '{"simetra_auth"}'],
}
const FACT_COLUMNS = [
  "owner",
  "superuser",
  "bypassrls",
  "createrole",
  "server_files",
  "read_all_data",
  "write_all_data",
  "database_owner",
  "provider_login",
] as const
/** Рядок фактів: істинні лише `held`. */
const facts = (
  ...held: (typeof FACT_COLUMNS)[number][]
): { rows: Record<string, unknown>[] } => ({
  rows: [
    Object.fromEntries(
      FACT_COLUMNS.map((c) => [c, held.includes(c) ? "t" : "f"])
    ),
  ],
})
const member = (role: string) => ({
  text: `SELECT COALESCE((SELECT pg_catalog.pg_has_role(session_user, r.oid, 'SET')
            FROM pg_catalog.pg_roles r WHERE r.rolname = $1), false) AS member`,
  params: [role],
})
// Ролі запиту за призначенням: `user`, далі `anonymous`.
const MEMBER = member("simetra_user")
const MEMBER_ANON = member("simetra_anon")
const MEMBER_FILES = member("simetra_files")
// Факти про застосований каталог: схема й функція — `EXISTS`, а не помилка.
const APPLIED_FACTS = {
  text: `SELECT
  EXISTS (SELECT FROM pg_catalog.pg_namespace n WHERE n.nspname = $1) AS schema_exists,
  EXISTS (SELECT FROM pg_catalog.pg_proc p
          JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = $1 AND p.proname = $2 AND p.pronargs = 0) AS function_exists`,
  params: ["simetra", "applied_runtime_catalog"],
}
/** Факти каталогу: схема й функція є / немає. */
const catalogFacts = (schema: boolean, fn: boolean): Answer => ({
  rows: [
    { schema_exists: schema ? "t" : "f", function_exists: fn ? "t" : "f" },
  ],
})
const ROLE = { text: 'SET LOCAL ROLE "simetra_command"', params: [] }
const FILES_ROLE = { text: 'SET LOCAL ROLE "simetra_files"', params: [] }
const APPLIED = {
  text: 'SELECT "simetra"."applied_runtime_catalog"() AS applied',
  params: [],
}
/** Відповідь функції каталогу: порт віддає `jsonb` текстом. */
const applied = (value: unknown): Answer => ({
  rows: [{ applied: JSON.stringify({ catalog: value }) }],
})
const COMMIT = { text: "COMMIT", params: [] }
const ROLLBACK = { text: "ROLLBACK", params: [] }

/** Порт відповідає як база з моделлю каталогу; `override` — про що кейс. */
function create(
  override: (
    text: string,
    params: readonly (string | null)[]
  ) => Answer | undefined = () => undefined,
  options: {
    readFallback?: boolean
    objectModules?: never
    startRequest?: CallContext
    diagnostics?: DiagnosticSink
  } = {}
) {
  const db = fakeDatabase({
    query: (text, params) =>
      override(text, params) ??
      (text === FACTS.text
        ? facts()
        : text === APPLIED_FACTS.text
          ? catalogFacts(true, true)
          : text === APPLIED.text
            ? applied(catalog)
            : text === MEMBER.text
              ? { rows: [{ member: "t" }] }
              : {}),
  })
  const log = recordingSink()
  const runtime = createCommandRuntime({
    database: db.database,
    catalog,
    diagnostics: log,
    ...options,
  })
  return { db, runtime, log }
}

describe("createCommandRuntime", () => {
  it("checks login facts, membership, role and the applied catalog in one read-only transaction", async () => {
    const { db, runtime } = create()
    await runtime
    expect(db.calls).toEqual([
      { connect: true },
      BEGIN,
      FACTS,
      MEMBER,
      MEMBER_ANON,
      MEMBER_FILES,
      FILES_ROLE,
      ROLE,
      APPLIED_FACTS,
      APPLIED,
      COMMIT,
      { release: false },
    ])
  })

  it.each([
    ["owner", "owner"],
    ["superuser", "superuser"],
    ["bypassrls", "bypassrls"],
    ["createrole", "createrole"],
    ["server_files", "server-files"],
    ["read_all_data", "read-all-data"],
    ["write_all_data", "write-all-data"],
    ["database_owner", "database-owner"],
    ["provider_login", "provider-login"],
  ] as const)(
    "refuses a login role holding %s as privileged-login %s, before anything else",
    async (column, reason) => {
      const { db, runtime } = create((text) =>
        text === FACTS.text ? facts(column) : undefined
      )
      expect(await failureOf(runtime)).toEqual({
        code: "command.privileged-login",
        reason,
      })
      expect(db.calls).toEqual([
        { connect: true },
        BEGIN,
        FACTS,
        ROLLBACK,
        { release: false },
      ])
    }
  )

  // Кожен кейс тримає свій факт і всі пізніші: причина — завжди перша.
  it.each([
    ["owner", "owner"],
    ["superuser", "superuser"],
    ["bypassrls", "bypassrls"],
    ["createrole", "createrole"],
    ["server_files", "server-files"],
    ["read_all_data", "read-all-data"],
    ["write_all_data", "write-all-data"],
    ["database_owner", "database-owner"],
    ["provider_login", "provider-login"],
  ] as const)(
    "names %s first when it and every later fact hold",
    async (column, reason) => {
      const later = FACT_COLUMNS.slice(FACT_COLUMNS.indexOf(column))
      const { runtime } = create((text) =>
        text === FACTS.text ? facts(...later) : undefined
      )
      expect(await failureOf(runtime)).toEqual({
        code: "command.privileged-login",
        reason,
      })
    }
  )

  it("refuses a privileged login before judging the applied catalog", async () => {
    const { runtime } = create((text) =>
      text === FACTS.text
        ? facts("owner")
        : text === APPLIED.text
          ? applied(null)
          : undefined
    )
    expect(await failureOf(runtime)).toEqual({
      code: "command.privileged-login",
      reason: "owner",
    })
  })

  // Роль, якої немає в базі, — факт `false`, а не помилка: другої транзакції
  // з повторним судом фактів немає.
  it("reads a request role absent from the database as a fact in the same transaction", async () => {
    const { db, runtime } = create((text, params) =>
      text === MEMBER.text && params[0] === "simetra_anon"
        ? { rows: [{ member: "f" }] }
        : undefined
    )
    expect(await failureOf(runtime)).toEqual({
      code: "command.read-role-missing",
      role: "simetra_anon",
    })
    expect(db.calls).toEqual([
      { connect: true },
      BEGIN,
      FACTS,
      MEMBER,
      MEMBER_ANON,
      MEMBER_FILES,
      FILES_ROLE,
      ROLE,
      APPLIED_FACTS,
      APPLIED,
      COMMIT,
      { release: false },
    ])
  })

  it.each<[string, Answer]>([
    ["no row", { rows: [] }],
    ["a null fact", { rows: [{ ...facts().rows[0], provider_login: null }] }],
  ])(
    "refuses facts with %s as command.internal and logs it",
    async (_, answer) => {
      const { db, runtime, log } = create((text) =>
        text === FACTS.text ? answer : undefined
      )
      expect(await failureOf(runtime)).toEqual({ code: "command.internal" })
      expect(shapesOf(log)).toHaveLength(1)
      expect(db.calls).toEqual([
        { connect: true },
        BEGIN,
        FACTS,
        ROLLBACK,
        { release: false },
      ])
    }
  )

  // Відкат доведено лише тегом `ROLLBACK`: інший тег — стан з'єднання
  // невідомий, і воно не повертається в пул.
  it("destroys the connection when ROLLBACK after a refused login answers another tag", async () => {
    const { db, runtime } = create((text) =>
      text === FACTS.text
        ? facts("owner")
        : text === "ROLLBACK"
          ? { command: "COMMIT" }
          : undefined
    )
    expect(await failureOf(runtime)).toEqual({
      code: "command.privileged-login",
      reason: "owner",
    })
    expect(db.calls).toEqual([
      { connect: true },
      BEGIN,
      FACTS,
      ROLLBACK,
      { release: true },
    ])
  })

  it.each<[string, Answer]>([
    ["no row", { rows: [] }],
    [
      "a fact that is not t or f",
      { rows: [{ schema_exists: "t", function_exists: null }] },
    ],
  ])(
    "refuses catalog facts with %s as command.internal and logs it",
    async (_, answer) => {
      const { runtime, log } = create((text) =>
        text === APPLIED_FACTS.text ? answer : undefined
      )
      expect(await failureOf(runtime)).toEqual({ code: "command.internal" })
      expect(shapesOf(log)).toHaveLength(1)
    }
  )

  // Запобіжник сесії в тілі: `25P04` — не збій бази, а закрита сесія.
  it("maps a session timeout in the body to command.timeout and destroys the connection", async () => {
    const { db, runtime, log } = create((text) =>
      text === ROLE.text
        ? { error: { code: "25P04", message: "transaction timeout" } }
        : undefined
    )
    expect(await failureOf(runtime)).toEqual({ code: "command.timeout" })
    expect(log).not.toHaveBeenCalled()
    expect(db.calls.at(-1)).toEqual({ release: true })
  })

  // Старт судить каталог, а не хеш знімка: зміна, якої каталог хоста не
  // бачить, хоста не зупиняє (`docs/architecture/server-command.md` «Старт
  // рантайму»).
  it("starts against another snapshot hash with a compatible applied catalog", async () => {
    const { runtime } = create((text) =>
      text === APPLIED.text
        ? applied({ ...catalog, snapshotHash: "hash-0" })
        : undefined
    )
    await expect(runtime).resolves.toBeDefined()
  })

  it("rejects an applied catalog without a host object as incompatible with its section and id", async () => {
    const [first, ...rest] = catalog.objects
    const { runtime } = create((text) =>
      text === APPLIED.text
        ? applied({ ...catalog, snapshotHash: "hash-0", objects: rest })
        : undefined
    )
    expect(await failureOf(runtime)).toEqual({
      code: "command.model-mismatch",
      reason: "incompatible",
      section: "objects",
      id: first!.id,
      hashes: { catalog: "hash-1", applied: "hash-0" },
    })
  })

  it("rejects an applied catalog the schema does not parse as incompatible format", async () => {
    const { runtime } = create((text) =>
      text === APPLIED.text ? applied({ snapshotHash: 7 }) : undefined
    )
    expect(await failureOf(runtime)).toEqual({
      code: "command.model-mismatch",
      reason: "incompatible",
      section: "format",
      hashes: { catalog: "hash-1", applied: null },
    })
  })

  it.each([
    ["no marker row", "not-applied", { rows: [{ applied: null }] }],
    ["no platform schema", "not-applied", catalogFacts(false, false)],
    ["a marker without a catalog", "catalog-not-recorded", applied(null)],
    ["no catalog function", "catalog-not-recorded", catalogFacts(true, false)],
  ])("rejects %s as %s with applied null", async (_, reason, answer) => {
    // Факти про схему й функцію ведуть до відмови без виклику функції;
    // рядок без marker — відповідь самої функції.
    const facts =
      "rows" in answer && "schema_exists" in (answer.rows?.[0] ?? {})
    const { db, runtime } = create((text) =>
      text === (facts ? APPLIED_FACTS.text : APPLIED.text)
        ? (answer as Answer)
        : undefined
    )
    expect(await failureOf(runtime)).toEqual({
      code: "command.model-mismatch",
      reason,
      hashes: { catalog: "hash-1", applied: null },
    })
    expect(db.calls).toEqual([
      { connect: true },
      BEGIN,
      FACTS,
      MEMBER,
      MEMBER_ANON,
      MEMBER_FILES,
      FILES_ROLE,
      ROLE,
      APPLIED_FACTS,
      ...(facts ? [] : [APPLIED]),
      COMMIT,
      { release: false },
    ])
  })

  // Функція каталогу завжди повертає рядок обгортки: інша відповідь — вада
  // бази, і рантайм не стартує, а не вважає базу «не застосованою».
  it.each<[string, Answer]>([
    ["no row", { rows: [] }],
    ["a value that is not text", { rows: [{ applied: 1 }] }],
    ["a JSON array", { rows: [{ applied: "[]" }] }],
    ["text that is not JSON", { rows: [{ applied: "x" }] }],
    ["an object without the catalog key", { rows: [{ applied: "{}" }] }],
  ])(
    "refuses an applied catalog answer with %s as command.internal and logs it",
    async (_, answer) => {
      const { runtime, log } = create((text) =>
        text === APPLIED.text ? answer : undefined
      )
      expect(await failureOf(runtime)).toEqual({ code: "command.internal" })
      expect(shapesOf(log)).toHaveLength(1)
    }
  )

  // Відповідь бази на перевірку членства лише ролі `role`.
  const onMember =
    (role: string, answer: Answer) =>
    (text: string, params: readonly (string | null)[]) =>
      text === MEMBER.text && params[0] === role ? answer : undefined
  const NOT_MEMBER: Answer = { rows: [{ member: "f" }] }

  it.each(["simetra_user", "simetra_anon"])(
    "rejects a missing membership in %s with the role",
    async (role) => {
      const { runtime } = create(onMember(role, NOT_MEMBER))
      expect(await failureOf(runtime)).toEqual({
        code: "command.read-role-missing",
        role,
      })
    }
  )

  // Роль, якої немає в базі, `COALESCE` дає `false`: той самий результат, що й
  // без членства, і в тій самій транзакції (немає `42704`, немає другого кола).
  it("treats a request role absent from the database as missing, in one transaction", async () => {
    const absent = onMember("simetra_user", { rows: [{ member: "f" }] })
    const { db, runtime } = create(absent)
    expect(await failureOf(runtime)).toEqual({
      code: "command.read-role-missing",
      role: "simetra_user",
    })
    expect(db.calls).toEqual([
      { connect: true },
      BEGIN,
      FACTS,
      MEMBER,
      MEMBER_ANON,
      MEMBER_FILES,
      FILES_ROLE,
      ROLE,
      APPLIED_FACTS,
      APPLIED,
      COMMIT,
      { release: false },
    ])
    await expect(
      create(absent, { readFallback: true }).runtime
    ).resolves.toHaveProperty("run")
  })

  it("lets readFallback replace the missing user membership", async () => {
    const { runtime } = create(onMember("simetra_user", NOT_MEMBER), {
      readFallback: true,
    })
    await expect(runtime).resolves.toHaveProperty("run")
  })

  it("keeps readFallback from replacing the missing anonymous membership", async () => {
    const { runtime } = create(onMember("simetra_anon", NOT_MEMBER), {
      readFallback: true,
    })
    expect(await failureOf(runtime)).toEqual({
      code: "command.read-role-missing",
      role: "simetra_anon",
    })
  })

  it("maps a failed connect to command.unavailable and logs the original error", async () => {
    const raw = new Error("refused")
    const db = fakeDatabase({
      query: () => ({}),
      connect: () => ({ error: raw }),
    })
    const log = recordingSink()
    const runtime = createCommandRuntime({
      database: db.database,
      catalog,
      diagnostics: log,
    })
    expect(await failureOf(runtime)).toEqual({ code: "command.unavailable" })
    expect(db.calls).toEqual([{ connect: true }])
    expect(batchesOf(log)).toEqual([[databaseError(raw)]])
  })

  // `docs/architecture/server-transaction.md` «Вирок і власник кінця
  // транзакції»: без SQLSTATE і без утрати з'єднання — вада драйвера чи T3, не
  // недоступність; з'єднанню однаково не довіряють.
  it("destroys the connection on an error without SQLSTATE, maps it to command.internal and logs it", async () => {
    const raw = new TypeError("driver bug")
    const { db, runtime, log } = create((text) =>
      text === APPLIED.text ? { error: raw } : undefined
    )
    expect(await failureOf(runtime)).toEqual({ code: "command.internal" })
    expect(db.calls).toEqual([
      { connect: true },
      BEGIN,
      FACTS,
      MEMBER,
      MEMBER_ANON,
      MEMBER_FILES,
      FILES_ROLE,
      ROLE,
      APPLIED_FACTS,
      APPLIED,
      { release: true },
    ])
    expect(batchesOf(log)).toEqual([[databaseError(raw)]])
  })

  it("maps a refused SET LOCAL ROLE to command.internal and logs it", async () => {
    const raw = { code: "42501", message: "permission denied to set role" }
    const { db, runtime, log } = create((text) =>
      text === ROLE.text ? { error: raw } : undefined
    )
    expect(await failureOf(runtime)).toEqual({ code: "command.internal" })
    expect(shapesOf(log)).toContainEqual(databaseError(raw))
    expect(db.calls).toEqual([
      { connect: true },
      BEGIN,
      FACTS,
      MEMBER,
      MEMBER_ANON,
      MEMBER_FILES,
      FILES_ROLE,
      ROLE,
      ROLLBACK,
      { release: false },
    ])
  })

  // І20: брак членства `simetra_files` — факт, відмова старту з названою
  // роллю; `SET LOCAL ROLE` до відмови не доходить.
  it("refuses at startup with the named role when the login is no member of the files role", async () => {
    const { db, runtime, log } = create(onMember("simetra_files", NOT_MEMBER))
    expect(await failureOf(runtime)).toEqual({
      code: "command.read-role-missing",
      role: "simetra_files",
    })
    expect(log).not.toHaveBeenCalled()
    expect(db.calls).toEqual([
      { connect: true },
      BEGIN,
      FACTS,
      MEMBER,
      MEMBER_ANON,
      MEMBER_FILES,
      ROLLBACK,
      { release: false },
    ])
  })

  it.each([
    ["an unknown object", { "Catalog.Nope": {} }],
    [
      "a key outside OBJECT_MODULE_KEYS",
      { "Catalog.Client": { beforeDelete: () => {} } },
    ],
  ])("rejects %s before the database", async (_, objectModules) => {
    const db = fakeDatabase({ query: () => ({}) })
    await expect(
      createCommandRuntime({
        database: db.database,
        catalog,
        objectModules: objectModules as never,
      })
    ).rejects.toThrow(/objectModules/)
    expect(db.calls).toEqual([])
  })

  // Подія `filling` звіряється в обидва боки ще до бази; `"none"` — явна згода
  // хоста без коду застосунку.
  describe("the declared event filling and the modules", () => {
    const client = catalog.objects.find((o) => o.name === "Client")!
    const declared = runtimeCatalogSchema.parse({
      ...catalog,
      objects: [
        { ...client, filling: {} },
        ...catalog.objects.filter((o) => o !== client),
      ],
    })
    const filling = () => ({})
    const start = (
      runtimeCatalog: typeof catalog,
      objectModules: CommandRuntimeOptions["objectModules"]
    ) => {
      const db = fakeDatabase({
        query: (text) => answer(text, runtimeCatalog),
      })
      return {
        db,
        runtime: createCommandRuntime({
          database: db.database,
          catalog: runtimeCatalog,
          ...(objectModules === undefined ? {} : { objectModules }),
        }),
      }
    }

    it.each<
      [string, typeof catalog, CommandRuntimeOptions["objectModules"], RegExp]
    >([
      [
        "declared, no modules given",
        declared,
        undefined,
        /object-modules\.filling-missing/,
      ],
      [
        "declared, the module of another object only",
        declared,
        { "Catalog.Ticket": { onWrite: () => {} } },
        /object-modules\.filling-missing/,
      ],
      [
        "declared, the module without it",
        declared,
        { "Catalog.Client": { beforeWrite: ({ draft }) => draft } },
        /object-modules\.filling-missing/,
      ],
      [
        "not declared, the module has it",
        catalog,
        { "Catalog.Client": { filling } },
        /object-modules\.filling-undeclared/,
      ],
    ])("refuses before the database: %s", async (_, c, modules, code) => {
      const { db, runtime } = start(c, modules)
      await expect(runtime).rejects.toThrow(code)
      expect(db.calls).toEqual([])
    })

    it.each<[string, typeof catalog, CommandRuntimeOptions["objectModules"]]>([
      ["declared and present", declared, { "Catalog.Client": { filling } }],
      ["declared, without modules on purpose", declared, "none"],
      ["not declared, without modules on purpose", catalog, "none"],
    ])("starts: %s", async (_, c, modules) => {
      expect((await start(c, modules).runtime).catalog).toEqual(c)
    })
  })

  // Файл модуля є, а в мапі його немає: правило об'єкта мовчки не діяло б.
  describe("the module files of the objects and the modules", () => {
    const withModule = runtimeCatalogSchema.parse({
      ...catalog,
      objects: catalog.objects.map((o) =>
        o.name === "Client" ? { ...o, hasModule: true } : o
      ),
    })
    const start = (
      runtimeCatalog: typeof catalog,
      objectModules: CommandRuntimeOptions["objectModules"]
    ) => {
      const db = fakeDatabase({ query: (text) => answer(text, runtimeCatalog) })
      return {
        db,
        runtime: createCommandRuntime({
          database: db.database,
          catalog: runtimeCatalog,
          ...(objectModules === undefined ? {} : { objectModules }),
        }),
      }
    }

    it.each<[string, CommandRuntimeOptions["objectModules"], RegExp]>([
      [
        "no modules given",
        undefined,
        /"Catalog\.Client".*object-modules\.server\.ts.*\[object-modules\.module-missing\]/,
      ],
      [
        "the module of another object only",
        { "Catalog.Ticket": {} },
        /"Catalog\.Client".*\[object-modules\.module-missing\]/,
      ],
      [
        "a module file without a default export",
        { "Catalog.Client": undefined } as never,
        /"Catalog\.Client".*export default.*\[object-modules\.no-default\]/,
      ],
    ])("refuses before the database: %s", async (_, modules, message) => {
      const { db, runtime } = start(withModule, modules)
      await expect(runtime).rejects.toThrow(message)
      expect(db.calls).toEqual([])
    })

    it.each<[string, typeof catalog, CommandRuntimeOptions["objectModules"]]>([
      ["the module is given", withModule, { "Catalog.Client": {} }],
      ["without modules on purpose", withModule, "none"],
      // Зайвий у мапі модуль виконується, тож правила не губить
      ["a module without a file", catalog, { "Catalog.Client": {} }],
    ])("starts: %s", async (_, c, modules) => {
      expect((await start(c, modules).runtime).catalog).toEqual(c)
    })
  })

  it("rejects an invalid catalog before the database", async () => {
    const db = fakeDatabase({ query: () => ({}) })
    await expect(
      createCommandRuntime({
        database: db.database,
        catalog: { ...catalog, format: 2 },
      })
    ).rejects.toBeInstanceOf(ZodError)
    expect(db.calls).toEqual([])
  })

  it.each([
    ["maxAttempts", 0],
    ["maxAttempts", 1.5],
    ["maxDepth", 0],
    ["readStatementTimeoutMs", 0],
    ["readStatementTimeoutMs", 1.5],
    ["commandBudgetMs", 500],
    ["commandBudgetMs", 1000.5],
    ["trialBudgetMs", 500],
    ["maxConcurrentTrials", 0],
    ["maxConcurrentTrials", 1.5],
    ["lockTimeoutMs", 0],
    ["maxBatch", 0],
    ["maxBatch", BATCH_MAX + 1],
    ["maxTabularLines", 0],
    ["maxTabularLines", TABULAR_LINES_MAX + 1],
  ])("rejects %s = %s before the database", async (option, value) => {
    const db = fakeDatabase({ query: () => ({}) })
    await expect(
      createCommandRuntime({ database: db.database, catalog, [option]: value })
    ).rejects.toBeInstanceOf(ZodError)
    expect(db.calls).toEqual([])
  })
})

describe("an object without operations", () => {
  it("refuses any action with invalid(action) before the database", async () => {
    const readOnly: RuntimeObject = {
      ...commandObject({ name: "Report", table: "report" }),
      operations: undefined,
      operationFacts: undefined,
      lock: undefined,
      lockActions: undefined,
    }
    const readOnlyCatalog = runtimeCatalogSchema.parse({
      ...catalog,
      objects: [readOnly],
    })
    const db = fakeDatabase({
      query: (text) =>
        text === FACTS.text
          ? facts()
          : text === APPLIED_FACTS.text
            ? catalogFacts(true, true)
            : text === APPLIED.text
              ? applied(readOnlyCatalog)
              : text === MEMBER.text
                ? { rows: [{ member: "t" }] }
                : {},
    })
    const runtime = await createCommandRuntime({
      database: db.database,
      catalog: readOnlyCatalog,
    })
    const created = db.calls.length
    const error = await failureOf(
      runtime.run(
        { sub: "user-1", role: "simetra_user", is_anonymous: false },
        {
          action: "update",
          object: { kind: "Catalog", name: "Report" },
          id: "11111111-1111-4111-8111-111111111111",
          expectedVersion: 1,
        }
      )
    )
    expect(error).toEqual({
      fate: "not_applied",
      code: "command.invalid",
      path: "action",
      pathKind: "structural",
      object: { kind: "Catalog", name: "Report" },
    })
    expect(db.calls.slice(created)).toEqual([])
  })
})

describe("readRoleOf", () => {
  it("reads under the user role by default", () => {
    expect(readRoleOf()).toBe("simetra_user")
  })

  it("reads the anonymous role by its purpose", () => {
    expect(readRoleOf("anonymous")).toBe("simetra_anon")
  })
})

describe("sessionKind", () => {
  it.each<[string, Record<string, unknown>, string]>([
    ["true", { is_anonymous: true }, "anonymous"],
    ['"true"', { is_anonymous: "true" }, "anonymous"],
    ["false", { is_anonymous: false }, "user"],
    ['"false"', { is_anonymous: "false" }, "user"],
    ["1", { is_anonymous: 1 }, "invalid"],
    ["null", { is_anonymous: null }, "invalid"],
    ['"yes"', { is_anonymous: "yes" }, "invalid"],
    ["an absent claim", {}, "invalid"],
  ])("reads the anonymous claim %s (%o) as %s", (_, claims, kind) => {
    expect(sessionKind({ sub: "user-1", ...claims })).toBe(kind)
  })
})

// Подія завершення на кожен виклик (Р-Ж2-5, Р-Ж2-8, І-Ж2-5) і `withRequest`
// (Р-Ж2-9): приймач із усіма подіями, `setup` лишає від створення лише його.

const completionsOf = (sink: ReturnType<typeof fullSink>) =>
  sink.mock.calls
    .flatMap(([records]) => records.map(({ event }) => event))
    .filter(({ name }) => name === "runtime.call")

/** Виклик кожного методу рантайму: недійсні аргументи — відмова до бази, як і сам виклик. */
const CALLS: Record<
  RuntimeMethod,
  (runtime: Awaited<ReturnType<typeof setup>>["runtime"]) => Promise<unknown>
> = {
  run: (r) => r.run(userSession, createOp),
  read: (r) => r.read({} as never, {} as never),
  readParts: (r) => r.readParts({} as never, []),
  report: (r) => r.report({} as never, {} as never),
  fill: (r) => r.fill({} as never, {} as never),
  rightsSnapshot: (r) => r.rightsSnapshot({} as never),
  authorizeChannels: (r) => r.authorizeChannels({} as never, []),
  checkUpload: (r) => r.checkUpload({} as never, {} as never),
  attachFile: (r) => r.attachFile({} as never, {} as never),
  reconcileFiles: (r) => r.reconcileFiles({} as never, {} as never),
  bindFileStore: (r) => r.bindFileStore({} as never),
  rebindFileStore: (r) => r.rebindFileStore({} as never),
  acceptInvitation: (r) => r.acceptInvitation({} as never, "x", {} as never),
  workspaces: (r) => r.workspaces({} as never, {} as never),
  principalEnroll: (r) => r.principalEnroll("x"),
  principalSession: (r) => r.principalSession("x"),
  systemSession: (r) => r.systemSession("x"),
  principalKeys: (r) => r.principalKeys({} as never, "x"),
}

describe("runtime.call on every method (I-Ж2-5)", () => {
  it("the table, the calls and the runtime name the same methods", async () => {
    const { runtime } = await setup()
    const keys = Object.keys(RUNTIME_METHODS).sort()
    expect(keys.length).toBeGreaterThan(0)
    expect(Object.keys(CALLS).sort()).toEqual(keys)
    expect(
      Object.keys(runtime)
        .filter((key) => key !== "catalog" && key !== "withRequest")
        .sort()
    ).toEqual(keys)
  })

  it.each(Object.keys(CALLS) as RuntimeMethod[])(
    "%s gives exactly one runtime.call, also for a refusal before the database",
    async (method) => {
      const log = fullSink()
      const { runtime } = await setup(undefined, { diagnostics: log })
      log.mockClear()
      await CALLS[method](runtime).catch(() => undefined)
      const events = completionsOf(log)
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({ method })
    }
  )

  it("createCommandRuntime gives one runtime.call start into the sink of its options", async () => {
    const log = fullSink()
    await setup(undefined, { diagnostics: log })
    const events = completionsOf(log)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      method: "start",
      outcome: "ok",
      transaction: "committed",
      attempt: 1,
    })
  })

  it("a refusal before the database is refused with transaction none", async () => {
    const log = fullSink()
    const { runtime } = await setup(undefined, { diagnostics: log })
    log.mockClear()
    await runtime.run({} as never, createOp).catch(() => undefined)
    expect(completionsOf(log)[0]).toMatchObject({
      method: "run",
      outcome: "refused",
      code: "command.unauthenticated",
      transaction: "none",
    })
    expect(completionsOf(log)[0]).not.toHaveProperty("attempt")
  })

  it("a refusal after claimsText (readParts over READ_BATCH_MAX) carries the actor the serializer accepted", async () => {
    const log = fullSink()
    const { runtime } = await setup(undefined, { diagnostics: log })
    log.mockClear()
    await runtime
      .readParts(
        userSession,
        Array.from({ length: READ_BATCH_MAX + 1 }, () => ({
          type: "rights" as const,
        }))
      )
      .catch(() => undefined)
    expect(completionsOf(log)[0]).toMatchObject({
      method: "readParts",
      outcome: "refused",
      code: "command.invalid",
      transaction: "none",
    })
    // `sub` стенда не UUID: у подію не йде, але вид — з прийнятих claims
    expect(completionsOf(log)[0]!.actor).toEqual({ kind: "human" })
  })

  it("run on success counts operations, phases and rows", async () => {
    const log = fullSink()
    const { runtime } = await setup(undefined, { diagnostics: log })
    log.mockClear()
    const result = await runtime.run(userSession, createOp)
    expect(completionsOf(log)[0]).toMatchObject({
      outcome: "ok",
      transaction: "committed",
      counts: {
        operations: 1,
        phases: result.changes.length,
        rows: result.operations.filter(({ row }) => row !== null).length,
      },
    })
  })

  it("readParts counts its parts and the failed ones; a part that fails alone is still outcome ok", async () => {
    const log = fullSink()
    const { runtime } = await setup(undefined, { diagnostics: log })
    log.mockClear()
    const result = await runtime.readParts(userSession, [
      { type: "query", query: {} as never },
      { type: "query", query: {} as never },
    ])
    expect(result.items.every((item) => !item.ok)).toBe(true)
    expect(completionsOf(log)[0]).toMatchObject({
      method: "readParts",
      outcome: "ok",
      counts: { parts: 2, partsFailed: 2 },
    })
  })

  it("a failed connect: failed, unavailable, no BEGIN sent — none", async () => {
    const log = fullSink()
    const { runtime } = await setup(
      undefined,
      { diagnostics: log },
      { code: "ECONNREFUSED" }
    )
    log.mockClear()
    await runtime.run(userSession, createOp).catch(() => undefined)
    expect(completionsOf(log)[0]).toMatchObject({
      outcome: "failed",
      code: "command.unavailable",
      severity: "error",
      transaction: "none",
    })
  })
})

describe("withRequest (Р-Ж2-9)", () => {
  const TRACE = "0af7651916cd43dd8448eb211c80319c"
  const SPAN = "b7ad6b7169203331"
  const PARENT = `00-${TRACE}-${SPAN}-01`

  async function viewed(context: { requestId: string; traceparent?: string }) {
    const log = fullSink()
    const { runtime } = await setup(undefined, { diagnostics: log })
    log.mockClear()
    await runtime
      .withRequest(context)
      .run({} as never, createOp)
      .catch(() => undefined)
    return completionsOf(log)[0]!
  }

  it.each(["", "a b", "x".repeat(65), "é", "a/b"])(
    "refuses requestId %j synchronously with command.invalid request-id",
    async (requestId) => {
      const { runtime } = await setup()
      let thrown: unknown
      try {
        runtime.withRequest({ requestId })
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(CommandFailure)
      expect((thrown as CommandFailure).error).toEqual({
        code: "command.invalid",
        reason: "request-id",
      })
    }
  )

  it("refuses a requestId that is not text and a context that is not an object", async () => {
    const { runtime } = await setup()
    for (const context of [{ requestId: 1 }, {}, null, undefined]) {
      expect(() => runtime.withRequest(context as never)).toThrow(
        CommandFailure
      )
    }
  })

  it("the event carries the requestId and the ids of a valid traceparent", async () => {
    expect(
      await viewed({ requestId: "req-1", traceparent: PARENT })
    ).toMatchObject({
      requestId: "req-1",
      traceId: TRACE,
      spanId: SPAN,
    })
  })

  it.each([
    `ff-${TRACE}-${SPAN}-01`,
    `00-${"0".repeat(32)}-${SPAN}-01`,
    `00-${TRACE}-${"0".repeat(16)}-01`,
    `00-${TRACE.toUpperCase()}-${SPAN}-01`,
    `00-${TRACE}-${SPAN}`,
    `00-${TRACE.slice(1)}-${SPAN}-01`,
    "garbage",
    "",
  ])(
    "an invalid traceparent %j is ignored: no traceId, the requestId stays",
    async (traceparent) => {
      const event = await viewed({ requestId: "req-2", traceparent })
      expect(event.requestId).toBe("req-2")
      expect(event).not.toHaveProperty("traceId")
      expect(event).not.toHaveProperty("spanId")
    }
  )

  // Подія `host.*` хоста й `runtime.call` одного запиту — один розбір `traceparent`
  it.each([PARENT, `ff-${TRACE}-${SPAN}-01`, "garbage"])(
    "contextFieldsOf gives the host event the same trace fields as runtime.call (traceparent %j)",
    async (traceparent) => {
      const context = { requestId: "req-5", traceparent }
      const event = await viewed(context)
      const fields = contextFieldsOf(context)
      expect(fields).toEqual({
        requestId: event.requestId,
        ...(event.traceId === undefined
          ? {}
          : { traceId: event.traceId, spanId: event.spanId }),
      })
      // Спершу наявність: дійсний `traceparent` справді дає поля
      if (traceparent === PARENT) expect(fields.traceId).toBe(TRACE)
    }
  )

  it("every event of the call, details included, carries the requestId", async () => {
    const log = fullSink()
    const { runtime } = await setup(
      undefined,
      { diagnostics: log },
      { code: "ECONNREFUSED" }
    )
    log.mockClear()
    await runtime
      .withRequest({ requestId: "req-3", traceparent: PARENT })
      .run(userSession, createOp)
      .catch(() => undefined)
    const events = log.mock.calls.flatMap(([records]) =>
      records.map((r) => r.event)
    )
    expect(events.map((e) => e.name)).toEqual([
      "runtime.database-error",
      "runtime.call",
    ])
    for (const event of events) {
      expect(event).toMatchObject({
        requestId: "req-3",
        traceId: TRACE,
        spanId: SPAN,
      })
    }
  })

  it("the view keeps its own copy: changing the context object afterwards changes nothing", async () => {
    const log = fullSink()
    const { runtime } = await setup(undefined, { diagnostics: log })
    log.mockClear()
    const context = { requestId: "req-4", traceparent: PARENT }
    const view = runtime.withRequest(context)
    context.requestId = "changed"
    context.traceparent = "garbage"
    await view.run({} as never, createOp).catch(() => undefined)
    expect(completionsOf(log)[0]).toMatchObject({
      requestId: "req-4",
      traceId: TRACE,
    })
  })

  it("a view's own withRequest replaces the context; the runtime itself is unchanged; without a view every call gets a new UUID", async () => {
    const log = fullSink()
    const { runtime } = await setup(undefined, { diagnostics: log })
    log.mockClear()
    const first = runtime.withRequest({ requestId: "one", traceparent: PARENT })
    await first
      .withRequest({ requestId: "two" })
      .run({} as never, createOp)
      .catch(() => undefined)
    await first.run({} as never, createOp).catch(() => undefined)
    await runtime.run({} as never, createOp).catch(() => undefined)
    await runtime.run({} as never, createOp).catch(() => undefined)
    const [replaced, kept, plainA, plainB] = completionsOf(log)
    expect(replaced).toMatchObject({ requestId: "two" })
    expect(replaced).not.toHaveProperty("traceId")
    expect(kept).toMatchObject({ requestId: "one", traceId: TRACE })
    expect(plainA!.requestId).toMatch(/^[0-9a-f-]{36}$/)
    expect(plainA!.requestId).not.toBe(plainB!.requestId)
    expect(plainA).not.toHaveProperty("traceId")
  })
})

describe("callContextOf and startRequest (Р-Ж3-2, Р-Ж3-9)", () => {
  const TRACE = "0af7651916cd43dd8448eb211c80319c"
  const SPAN = "b7ad6b7169203331"
  const PARENT = `00-${TRACE}-${SPAN}-01`
  const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

  it("a valid requestId passes unchanged, with the traceparent as is", () => {
    expect(callContextOf({ requestId: "req-1", traceparent: PARENT })).toEqual({
      requestId: "req-1",
      traceparent: PARENT,
    })
    expect(callContextOf({ requestId: "req-1" })).toEqual({
      requestId: "req-1",
    })
  })

  // І-Ж3-4: недійсне значення хоста не повторюється ніде.
  it.each([
    ["a space", { requestId: "a b" }],
    ["a line break", { requestId: "a\nb" }],
    ["a trailing line break", { requestId: "abc\n" }],
    ["65 characters", { requestId: "x".repeat(65) }],
    ["empty", { requestId: "" }],
    ["not text", { requestId: 1 }],
    ["missing", {}],
    ["null context", null],
    ["a text context", "req-1"],
    [
      "a getter that throws",
      {
        get requestId(): string {
          throw new Error("host failure")
        },
      },
    ],
  ])("%s: a UUID replaces it, the value is not repeated", (_name, context) => {
    const result = callContextOf(context)
    expect(result.requestId).toMatch(UUID)
    expect(callContextOf(context).requestId).not.toBe(result.requestId)
    expect(JSON.stringify(result)).not.toContain("a b")
    expect(() =>
      diagnosticEventSchema.shape.requestId.parse(result.requestId)
    ).not.toThrow()
  })

  it("the traceId of the boundary context and of a view made by withRequest is the same", async () => {
    const log = fullSink()
    const { runtime } = await setup(undefined, { diagnostics: log })
    log.mockClear()
    await runtime
      .withRequest(callContextOf({ requestId: "req-t", traceparent: PARENT }))
      .run({} as never, createOp)
      .catch(() => undefined)
    await runtime
      .withRequest(callContextOf({ requestId: "req-u", traceparent: "bad" }))
      .run({} as never, createOp)
      .catch(() => undefined)
    const events = log.mock.calls
      .flatMap(([records]) => records.map(({ event }) => event))
      .filter(({ name }) => name === "runtime.call")
    expect(events[0]).toMatchObject({
      requestId: "req-t",
      traceId: TRACE,
      spanId: SPAN,
    })
    expect(events[1]!.requestId).toBe("req-u")
    expect(events[1]).not.toHaveProperty("traceId")
  })

  it("withRequest still refuses the invalid requestId the boundary replaces", async () => {
    const { runtime } = await setup()
    expect(() => runtime.withRequest({ requestId: "a b" })).toThrow(
      CommandFailure
    )
  })

  const startEvents = (sink: ReturnType<typeof fullSink>) =>
    sink.mock.calls
      .flatMap(([records]) => records.map(({ event }) => event))
      .filter(({ name }) => name === "runtime.call")

  it("startRequest gives the start event its requestId and trace; a later call takes the requestId of withRequest", async () => {
    const sink = fullSink()
    const { runtime } = create(undefined, {
      diagnostics: sink,
      startRequest: { requestId: "start-1", traceparent: PARENT },
    })
    const created = await runtime
    expect(startEvents(sink)).toEqual([
      expect.objectContaining({
        method: "start",
        outcome: "ok",
        requestId: "start-1",
        traceId: TRACE,
        spanId: SPAN,
      }),
    ])
    sink.mockClear()
    await created.run({} as never, createOp).catch(() => undefined)
    expect(startEvents(sink)[0]!.requestId).not.toBe("start-1")
  })

  it("a refused start carries the startRequest in its event", async () => {
    const sink = fullSink()
    const { runtime } = create(
      (text) => (text === FACTS.text ? facts("superuser") : undefined),
      { diagnostics: sink, startRequest: { requestId: "start-2" } }
    )
    expect(await failureOf(runtime)).toMatchObject({
      code: "command.privileged-login",
    })
    expect(startEvents(sink)).toEqual([
      expect.objectContaining({
        method: "start",
        outcome: "failed",
        requestId: "start-2",
      }),
    ])
  })

  it("an invalid startRequest is refused as withRequest refuses it, before any database call", async () => {
    const sink = fullSink()
    const { db, runtime } = create(undefined, {
      diagnostics: sink,
      startRequest: { requestId: "a b" },
    })
    expect(await failureOf(runtime)).toEqual({
      code: "command.invalid",
      reason: "request-id",
    })
    expect(db.calls).toEqual([])
    expect(sink).not.toHaveBeenCalled()
  })
})
