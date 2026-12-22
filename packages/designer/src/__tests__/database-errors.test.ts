import type { Diagnostic } from "simetra/compiler"
import {
  ApplyConnectionLost,
  ApplyDbError,
  type EngineAction,
} from "simetra/schema"
import { describe, expect, it } from "vitest"
import { TOOL_PIPELINE } from "./helpers/budget"
import { narrow } from "../tools/database-tools"
import { toolByName } from "../tools/catalog"
import { invoke } from "../tools/invoke"
import type { DatabaseResource } from "../tools/types"
import { opts, project, useTmpProjects } from "./helpers/catalog"
import {
  DatabaseRefusal,
  classifyDatabaseError,
  connectionErrorMessage,
  databaseResource,
  describeConnection,
  withDatabase,
} from "../io/database"
import {
  ShadowCreateRefusedError,
  ShadowServerError,
  ShadowServerMismatchError,
} from "../schema-engine/errors"
import { shadowServerRefusal } from "../schema-engine/pg-delta/adapter"

/**
 * Облікові дані не витікають (спека designer §3.2): межа
 * `connectionErrorMessage` складає текст лише зі стабільних фраз, адреси
 * `host:port/db` і коду помилки. Рядки нижче досить незвичні, щоб пошук
 * підрядка доводив їхню відсутність.
 */
useTmpProjects()

const USER = "leaky_user_q7x"
const PASSWORD = "S3cret-pa55-Zq9"
const URL_ = `postgresql://${USER}:${PASSWORD}@db.example.test:6543/app_db`
const DESCRIBE = describeConnection(URL_)

function pgError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}

/** Підказка про режим з'єднання тіні (спека designer §3.2). */
const SHADOW_MODE =
  "The shadow needs a direct or session-mode connection; a transaction-mode pooler is not guaranteed to support it."

const leaks = (text: string) =>
  [USER, PASSWORD, URL_].filter((secret) => text.includes(secret))

describe("describeConnection", () => {
  it("shows host, port and database only", () => {
    expect(DESCRIBE).toBe("db.example.test:6543/app_db")
    expect(leaks(DESCRIBE)).toEqual([])
  })

  it("defaults the port and never quotes an unparsable string", () => {
    expect(describeConnection("postgres://u:p@h/db")).toBe("h:5432/db")
    expect(describeConnection(PASSWORD)).toBe("the configured database")
  })

  // Хост береться так, як його візьме `pg` (семантика `pg-connection-string`):
  // інакше `instructions` покажуть інший хост, ніж той, до якого підключиться запуск
  it.each([
    ["postgres://u:p@h:6543/db", "h:6543/db"],
    ["postgresql://u:p@h/db", "h:5432/db"],
    ["postgres://u:p@/db?host=db.example.test", "db.example.test:5432/db"],
    ["postgres://u:p@h/db?host=other", "other:5432/db"],
    [
      "postgres://u:p@/db?host=/var/run/postgresql",
      "/var/run/postgresql:5432/db",
    ],
    [
      "postgres://u:p@/db?host=%2Fvar%2Frun%2Fpostgresql&port=5433",
      "/var/run/postgresql:5433/db",
    ],
    ["postgres://u:p@%2Fvar%2Frun%2Fpg/db", "/var/run/pg:5432/db"],
    ["postgres:///db", "localhost:5432/db"],
    ["postgres://u:p@[::1]:5433/db", "[::1]:5433/db"],
    ["postgres://u:p@h:6543/a%20b", "h:6543/a b"],
  ])("takes the host of %s the way pg does", (url, shown) => {
    expect(describeConnection(url)).toBe(shown)
    expect(leaks(describeConnection(url))).toEqual([])
  })

  it("never quotes a string without a postgres scheme", () => {
    // `pg-connection-string` читає голий рядок як відносний URL і віддав би
    // його як ім'я бази — тож без схеми не цитуємо
    expect(describeConnection("hunter2-secret")).toBe("the configured database")
    expect(describeConnection("http://u:p@h/db")).toBe(
      "the configured database"
    )
  })
})

describe("classifyDatabaseError", () => {
  const names = {
    target: DESCRIBE,
    shadow: "shadow.example.test:5432/postgres",
  }
  const refusals: [string, unknown, RegExp][] = [
    [
      "a bad password",
      pgError("28P01", `password authentication failed for user "${USER}"`),
      /^Authentication to the database at db\.example\.test:6543\/app_db failed/,
    ],
    [
      "another 28xxx",
      pgError("28000", `role "${USER}" is not permitted to log in`),
      /^Authentication to the database/,
    ],
    [
      "an unreachable host",
      pgError("ECONNREFUSED", `connect ECONNREFUSED ${URL_}`),
      /is unreachable \(ECONNREFUSED\)/,
    ],
    [
      "an unknown host",
      pgError("ENOTFOUND", `getaddrinfo ENOTFOUND ${USER}`),
      /is unreachable \(ENOTFOUND\)/,
    ],
    [
      "a connection exception 08xxx",
      pgError("08006", `connection failure ${URL_}`),
      /connection to the database at .* failed \(SQLSTATE 08006\)/,
    ],
    [
      "a missing database",
      pgError("3D000", `database "${PASSWORD}" does not exist`),
      /does not exist/,
    ],
    [
      "a missing privilege",
      pgError("42501", `permission denied for ${USER}`),
      /lacks a privilege .* \(SQLSTATE 42501\)/,
    ],
    [
      "an invalid URL",
      Object.assign(new TypeError(`Invalid URL ${URL_}`), {
        code: "ERR_INVALID_URL",
      }),
      /^The connection string is not a valid URL/,
    ],
    [
      "a lost connection without a code",
      new Error(`Connection terminated unexpectedly ${URL_}`),
      /was lost or timed out/,
    ],
    [
      "a connection timeout without a code",
      new Error("Connection terminated due to connection timeout"),
      /was lost or timed out/,
    ],
    [
      "a failed shadow cleanup",
      new AggregateError(
        [pgError("28P01", USER), new Error(PASSWORD)],
        `shadow run failed ${URL_}`
      ),
      /^Authentication to the database/,
    ],
    [
      "another major version of the shadow server",
      new ShadowServerMismatchError("safe mismatch text"),
      /^safe mismatch text$/,
    ],
    ["our own refusal", new DatabaseRefusal("safe text"), /^safe text$/],
  ]
  for (const [name, error, expected] of refusals) {
    it(`refuses ${name} with a redacted message`, () => {
      const c = classifyDatabaseError(error, names)
      expect(c.kind).toBe("refusal")
      const text = c.kind === "refusal" ? c.message : ""
      expect(text).toMatch(expected)
      expect(leaks(text)).toEqual([])
    })
  }

  const failures: [string, unknown, Record<string, string>][] = [
    [
      "a read-only violation",
      pgError("25006", `cannot execute CREATE TABLE ${URL_}`),
      { database: DESCRIBE, error: "Error", sqlstate: "25006" },
    ],
    [
      "an internal error",
      pgError("XX000", `boom ${PASSWORD}`),
      { database: DESCRIBE, error: "Error", sqlstate: "XX000" },
    ],
    [
      // П'ять літер, як SQLSTATE, але це код Node
      "a Node code shaped like a SQLSTATE",
      pgError("EPIPE", `write EPIPE ${URL_}`),
      { database: DESCRIBE, error: "Error EPIPE" },
    ],
    [
      "a TypeError that mentions a url",
      new TypeError(`cannot read url of ${URL_}`),
      { database: DESCRIBE, error: "TypeError" },
    ],
    [
      "an error without a code",
      new Error(`boom ${URL_}`),
      { database: DESCRIBE, error: "Error" },
    ],
    [
      "a non-error",
      `${USER}:${PASSWORD}`,
      { database: DESCRIBE, error: "unknown" },
    ],
  ]
  for (const [name, error, params] of failures) {
    it(`reports ${name} as a failure, not a refusal`, () => {
      expect(classifyDatabaseError(error, names)).toEqual({
        kind: "failure",
        params,
      })
      const text = connectionErrorMessage(error, DESCRIBE, "diff")
      expect(text).toMatch(/^The diff call to the database at /)
      expect(leaks(text)).toEqual([])
    })
  }

  it("reads the SQLSTATE of a runner error like a driver code", () => {
    // Раннер застосування кидає помилку порту T2 з `sqlstate`, а не `code`
    const privilege = classifyDatabaseError(
      new ApplyDbError(`permission denied for ${USER}`, "42501"),
      names
    )
    expect(privilege).toEqual(
      classifyDatabaseError(pgError("42501", "permission denied"), names)
    )
    expect(privilege.kind).toBe("refusal")
    expect(
      classifyDatabaseError(
        new ApplyDbError(`boom ${PASSWORD}`, "XX000"),
        names
      )
    ).toEqual({
      kind: "failure",
      params: { database: DESCRIBE, error: "ApplyDbError", sqlstate: "XX000" },
    })
    const lost = classifyDatabaseError(
      new ApplyConnectionLost(`connection failure ${URL_}`),
      names
    )
    expect(lost.kind === "refusal" && lost.message).toMatch(
      /was lost or timed out/
    )
    expect(leaks(JSON.stringify(lost))).toEqual([])
  })

  it("names the server that failed to create the shadow", () => {
    const own = classifyDatabaseError(
      new ShadowCreateRefusedError(false),
      names
    )
    expect(own).toMatchObject({ kind: "refusal" })
    expect(own.kind === "refusal" && own.message).toContain(
      `created on ${DESCRIBE}: the connecting role lacks CREATEDB. Grant CREATEDB to the role or, where the provider allows a separate shadow server, point --shadow-url-env`
    )
    const base = classifyDatabaseError(
      new ShadowCreateRefusedError(true),
      names
    )
    expect(base.kind === "refusal" && base.message).toContain(
      "created on shadow.example.test:5432/postgres: the connecting role lacks CREATEDB."
    )
    // Причина відома — підказка про режим з'єднання лише відволікала б
    for (const c of [own, base])
      expect(c.kind === "refusal" && c.message).not.toContain(SHADOW_MODE)
  })

  it("describes a failure on the shadow server by its own address", () => {
    const unreachable = classifyDatabaseError(
      new ShadowServerError(pgError("ECONNREFUSED", URL_), true),
      names
    )
    expect(unreachable.kind === "refusal" && unreachable.message).toContain(
      "The database at shadow.example.test:5432/postgres is unreachable"
    )
    expect(unreachable.kind === "refusal" && unreachable.message).toContain(
      `${SHADOW_MODE} Nothing changed.`
    )
    // Збій роботи з тінню — теж відмова з вимогою, а не `database.failed`:
    // його підказка «підключення вдалося» про тінь була б неправдою
    const failed = classifyDatabaseError(
      new ShadowServerError(pgError("XX000", USER), true),
      names
    )
    expect(failed).toEqual({
      kind: "refusal",
      message: `A shadow database could not be created or reached on shadow.example.test:5432/postgres (Error, SQLSTATE XX000). ${SHADOW_MODE} Nothing changed.`,
    })
    expect(leaks(JSON.stringify(failed))).toEqual([])
  })

  it("describes a co-located shadow failure by the target address", () => {
    // Тінь поруч із ціллю: пулер створив базу, але не пустив до неї за іменем
    const coLocated = classifyDatabaseError(
      new ShadowServerError(pgError("XX000", USER), false),
      names
    )
    expect(coLocated).toEqual({
      kind: "refusal",
      message: `A shadow database could not be created or reached on ${DESCRIBE} (Error, SQLSTATE XX000). ${SHADOW_MODE} Nothing changed.`,
    })
    const missing = classifyDatabaseError(
      new ShadowServerError(pgError("3D000", USER), false),
      names
    )
    expect(missing.kind === "refusal" && missing.message).toContain(
      `The database at ${DESCRIBE} does not exist. ${SHADOW_MODE}`
    )
  })

  it("recognises our errors by class, not by name", () => {
    const impostor = new Error(`impostor ${PASSWORD}`)
    impostor.name = "ShadowServerMismatchError"
    expect(classifyDatabaseError(impostor, names)).toMatchObject({
      kind: "failure",
    })
  })
})

describe("databaseResource", () => {
  it("is absent without the variable named at launch", () => {
    expect(databaseResource({}, { url: "APP_DB" })).toBeUndefined()
    expect(databaseResource({ APP_DB: "" }, { url: "APP_DB" })).toBeUndefined()
    // Типова змінна не підміняє названу
    expect(
      databaseResource({ SIMETRA_DATABASE_URL: URL_ }, { url: "APP_DB" })
    ).toBeUndefined()
  })

  it("reads the named variable and describes it without credentials", async () => {
    const resource = databaseResource({ APP_DB: URL_ }, { url: "APP_DB" })!
    expect(resource.describe).toBe(DESCRIBE)
    expect(await resource.connect()).toEqual({
      target: { url: URL_ },
      describe: DESCRIBE,
    })
  })

  it("adds the shadow server named at launch", async () => {
    const resource = databaseResource(
      { APP_DB: URL_, APP_SHADOW: "postgres://s/x" },
      { url: "APP_DB", shadow: "APP_SHADOW" }
    )!
    expect((await resource.connect()).shadowBase).toEqual({
      url: "postgres://s/x",
    })
  })

  it("refuses a shadow variable named at launch but not set", async () => {
    const resource = databaseResource(
      { APP_DB: URL_ },
      { url: "APP_DB", shadow: "APP_SHADOW" }
    )!
    await expect(resource.connect()).rejects.toThrow(
      /APP_SHADOW named by --shadow-url-env is not set/
    )
  })
})

describe("withDatabase", () => {
  const resource = databaseResource({ APP_DB: URL_ }, { url: "APP_DB" })!

  it("turns a connection failure into a redacted refusal without a cause", async () => {
    const error = await withDatabase(resource, "diff", () =>
      Promise.reject(
        pgError("28P01", `password authentication failed for user "${USER}"`)
      )
    ).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(DatabaseRefusal)
    expect(leaks((error as Error).message)).toEqual([])
    expect((error as Error).cause).toBeUndefined()
  })

  it("turns a failure of the database work into a redacted diagnostic", async () => {
    const outcome = await withDatabase(resource, "diff", () =>
      Promise.reject(pgError("XX000", `internal error near ${URL_}`))
    )
    expect(outcome).toMatchObject({
      ok: false,
      diagnostic: {
        code: "database.failed",
        severity: "error",
        params: {
          tool: "diff",
          database: DESCRIBE,
          error: "Error",
          sqlstate: "XX000",
        },
      },
    })
    expect(leaks(JSON.stringify(outcome))).toEqual([])
  })

  it("lets a bug in the work through instead of reporting database.failed", async () => {
    const bug = new TypeError(
      "Cannot read properties of undefined (reading 'x')"
    )
    const error = await withDatabase(resource, "diff", () =>
      Promise.reject(bug)
    ).catch((e: unknown) => e)
    expect(error).toBe(bug)
  })

  it("still classifies a driver error without a code as database.failed", async () => {
    // Текст драйвера без коду (`Error`) лишається за межею: його не цитують
    const outcome = await withDatabase(resource, "diff", () =>
      Promise.reject(new Error(`Client error near ${URL_}`))
    )
    expect(outcome).toMatchObject({
      ok: false,
      diagnostic: { code: "database.failed" },
    })
    expect(leaks(JSON.stringify(outcome))).toEqual([])
  })

  it("describes a shadow-server failure with the shadow address", async () => {
    const withShadow = databaseResource(
      {
        APP_DB: URL_,
        APP_SHADOW: `postgres://${USER}:${PASSWORD}@sh.test:7000/x`,
      },
      { url: "APP_DB", shadow: "APP_SHADOW" }
    )!
    const error = await withDatabase(withShadow, "diff", () =>
      Promise.reject(new ShadowServerError(pgError("ECONNREFUSED", URL_), true))
    ).catch((e: unknown) => e)
    expect((error as Error).message).toContain("The database at sh.test:7000/x")
    expect(leaks((error as Error).message)).toEqual([])
  })
})

describe("shadow on another server", () => {
  it("is accepted with the same major version", () => {
    expect(shadowServerRefusal(17, 17)).toBeUndefined()
  })

  it("is refused with another major version", () => {
    // Другого сервера іншої мажорної версії локально немає: перевірку
    // версії адаптер робить саме цією функцією, тож версії впорскуються
    expect(shadowServerRefusal(17, 16)).toBe(
      "The shadow server runs PostgreSQL 16, the target runs PostgreSQL 17; the shadow must run the same major version. Nothing changed."
    )
  })
})

describe("diff narrowed to tables", () => {
  const action = (
    over: Partial<EngineAction> & Pick<EngineAction, "sql">
  ): EngineAction => ({
    verb: "create",
    produces: [],
    consumes: [],
    destroys: [],
    produced: [],
    destroyed: [],
    consumed: [],
    transactionality: "transactional",
    newSegmentBefore: false,
    lockedTables: [],
    lockClass: "accessExclusive",
    dataLoss: false,
    rewriteRisk: false,
    ...over,
  })
  // FK замовлення залежить від клієнта, але належить замовленню; GRANT не
  // має ні `produces`, ні `destroys` — його ціль лише в `consumes`
  const fk = action({
    sql: "alter table app.orders add constraint orders_customer_id_fkey …",
    produces: ["constraint:app.orders.orders_customer_id_fkey"],
    consumes: ["table:app.orders", "table:app.customer"],
  })
  const grant = action({
    sql: "grant select on app.customer to simetra_anon",
    verb: "alter",
    consumes: ["table:app.customer", "role:simetra_anon"],
  })
  const index = action({
    sql: "create index customer_name_idx on app.customer (name)",
    produces: ["index:app.customer_name_idx"],
    consumes: ["table:app.customer"],
  })
  const models = [
    {
      tables: [
        {
          schema: "app",
          name: "customer",
          columns: [],
          indexes: [{ name: "customer_name_idx" }],
        },
        { schema: "app", name: "orders", columns: [], indexes: [] },
      ],
      enumTypes: [],
      units: [],
    },
  ]
  const data = {
    plan: [fk, grant, index],
    differences: [
      {
        path: "tables.app.orders.foreignKeys.orders_customer_id_fkey",
        kind: "missing" as const,
        detail: "",
      },
      {
        path: "tables.app.customer.indexes.customer_name_idx",
        kind: "missing" as const,
        detail: "",
      },
      {
        path: "units.acl:(table:app.customer).simetra_anon",
        kind: "missing" as const,
        detail: "",
      },
    ],
    diagnostics: [],
  }

  it("keeps an action by what it creates or drops, not by what it depends on", () => {
    const customer = narrow(data, [{ schema: "app", name: "customer" }], models)
    expect(customer.plan).toEqual([grant, index])
    expect(customer.differences.map((d) => d.path)).toEqual([
      "tables.app.customer.indexes.customer_name_idx",
      "units.acl:(table:app.customer).simetra_anon",
    ])
    const orders = narrow(data, [{ schema: "app", name: "orders" }], models)
    expect(orders.plan).toEqual([fk])
    expect(orders.differences.map((d) => d.path)).toEqual([
      "tables.app.orders.foreignKeys.orders_customer_id_fkey",
    ])
  })
  it("keeps diagnostics of the named tables and those it cannot attribute", () => {
    // Мітка — у `message`: код діагностики — закритий перелік правил
    const engine = (label: string, object?: string): Diagnostic => ({
      code: "engine.unrepresentable",
      severity: "error",
      file: "",
      pointer: "",
      message: label,
      params: object === undefined ? {} : { object },
    })
    const diagnostics = [
      engine("orders-table", "table:app.orders"),
      engine("orders-constraint", "constraint:app.orders.orders_check"),
      engine("orders-acl", "acl:(table:app.orders).grantee:simetra_anon"),
      engine("customer-table", "table:app.customer"),
      engine("customer-index", "index:app.customer_name_idx"),
      engine("customer-comment", "comment:(column:app.customer.name)"),
      // Без атрибуції чи з об'єктом поза таблицями фільтр не судить
      engine("whole-schema"),
      engine("function", "function:app.touch()"),
      engine("role", "role:reader"),
      // Діагностика компілятора стосується файлу метаданих, а не бази
      {
        ...engine("metadata", "table:app.customer"),
        file: "custom-tables/Customer/Customer.meta.json",
      },
    ]
    const orders = narrow(
      { plan: [], differences: [], diagnostics },
      [{ schema: "app", name: "orders" }],
      models
    )
    expect(orders.diagnostics.map((d) => d.message)).toEqual([
      "orders-table",
      "orders-constraint",
      "orders-acl",
      "whole-schema",
      "function",
      "role",
      "metadata",
    ])
  })

  describe("types and sequences of the named tables", () => {
    // Енам і послідовність адресуються схемою, а не таблицею: зв'язок з
    // таблицею дають колонки й одиниці обох моделей
    const table = (
      name: string,
      columns: {
        name: string
        type: string
        default?: string
        identity?: { generation: "always" | "byDefault"; sequence: string }
      }[]
    ) => ({ schema: "app", name, columns, indexes: [] })
    const desired = {
      tables: [
        table("orders", [
          {
            name: "id",
            type: "bigint",
            identity: {
              generation: "always" as const,
              sequence: "orders_id_seq",
            },
          },
          { name: "status", type: "app.order_status" },
          {
            name: "number",
            type: "integer",
            default: "nextval('app.order_number_seq'::regclass)",
          },
          { name: "line", type: "integer" },
        ]),
        table("customer", [{ name: "kind", type: "customer_kind[]" }]),
      ],
      enumTypes: [
        { schema: "app", name: "order_status", values: ["new", "done"] },
        { schema: "app", name: "customer_kind", values: ["a"] },
      ],
      units: [
        {
          class: "sequenceOwnedBy" as const,
          identity: "sequenceOwnedBy:app.order_line_seq",
          schema: "app",
          name: "order_line_seq",
          sql: 'ALTER SEQUENCE app.order_line_seq OWNED BY app."orders".line',
        },
        {
          class: "sequenceOwnedBy" as const,
          identity: "sequenceOwnedBy:app.customer_seq",
          schema: "app",
          name: "customer_seq",
          sql: "ALTER SEQUENCE app.customer_seq OWNED BY app.customer.id",
        },
      ],
    }
    // У живій базі колонки статусу ще немає: енам видно лише з бажаної моделі
    const target = {
      tables: [table("orders", []), table("customer", [])],
      enumTypes: [{ schema: "app", name: "order_status", values: ["new"] }],
      units: [],
    }
    const typeAction = (id: string) =>
      action({ sql: `alter type ${id}`, verb: "alter", produces: [id] })
    const seqAction = (id: string) =>
      action({ sql: `create sequence ${id}`, produces: [id] })
    const plan = [
      typeAction("type:app.order_status"),
      typeAction("type:app.customer_kind"),
      seqAction("sequence:app.orders_id_seq"),
      seqAction("sequence:app.order_number_seq"),
      seqAction("sequence:app.order_line_seq"),
      seqAction("sequence:app.customer_seq"),
    ]
    const difference = (path: string) => ({
      path,
      kind: "missing" as const,
      detail: "",
    })
    const differences = [
      difference("enumTypes.app.customer_kind"),
      difference("enumTypes.app.order_status"),
      difference("units.acl:(sequence:app.order_number_seq).simetra_anon"),
      difference("units.sequence:app.customer_seq"),
      difference("units.sequence:app.order_line_seq"),
      difference("units.sequenceOwnedBy:app.order_line_seq"),
    ]

    it("keeps the enum types and sequences of the named tables and drops the others", () => {
      const orders = narrow(
        { plan, differences, diagnostics: [] },
        [{ schema: "app", name: "orders" }],
        [target, desired]
      )
      expect(orders.plan.map((a) => a.produces[0])).toEqual([
        "type:app.order_status",
        "sequence:app.orders_id_seq",
        "sequence:app.order_number_seq",
        "sequence:app.order_line_seq",
      ])
      expect(orders.differences.map((d) => d.path)).toEqual([
        "enumTypes.app.order_status",
        "units.acl:(sequence:app.order_number_seq).simetra_anon",
        "units.sequence:app.order_line_seq",
        "units.sequenceOwnedBy:app.order_line_seq",
      ])
    })

    it("resolves an unqualified array of an enum type", () => {
      const customer = narrow(
        { plan, differences, diagnostics: [] },
        [{ schema: "app", name: "customer" }],
        [target, desired]
      )
      expect(customer.plan.map((a) => a.produces[0])).toEqual([
        "type:app.customer_kind",
        "sequence:app.customer_seq",
      ])
      expect(customer.differences.map((d) => d.path)).toEqual([
        "enumTypes.app.customer_kind",
        "units.sequence:app.customer_seq",
      ])
    })
  })
})

describe("unit identities of the named tables with names that need quotes", () => {
  const difference = (path: string) => ({
    path,
    kind: "missing" as const,
    detail: "",
  })
  const model = {
    tables: [
      { schema: "app", name: "Order.Items", columns: [], indexes: [] },
      { schema: "app", name: "other", columns: [], indexes: [] },
    ],
    enumTypes: [],
    units: [
      {
        class: "sequenceOwnedBy" as const,
        identity: 'sequenceOwnedBy:app."Seq,One"',
        schema: "app",
        name: "Seq,One",
        sql: 'ALTER SEQUENCE app."Seq,One" OWNED BY app."Order.Items".id',
      },
    ],
  }
  const differences = [
    difference('units.trigger:app."Order.Items"."Touch"'),
    difference('units.trigger:app.other."Touch"'),
    difference('units.sequence:app."Seq,One"'),
    difference('units.sequenceOwnedBy:app."Seq,One"'),
    difference('units.table:app."Order.Items"'),
  ]

  it("matches the unit paths of the table, its trigger and its owned sequence", () => {
    const narrowed = narrow(
      { plan: [], differences, diagnostics: [] },
      [{ schema: "app", name: "Order.Items" }],
      [model]
    )
    expect(narrowed.differences.map((d) => d.path)).toEqual([
      'units.trigger:app."Order.Items"."Touch"',
      'units.sequence:app."Seq,One"',
      'units.sequenceOwnedBy:app."Seq,One"',
      'units.table:app."Order.Items"',
    ])
  })
})

// Збій бази через каталог інструментів: компіляція й план перед збоєм — бюджет `TOOL_PIPELINE`
describe("database failures through the catalog", TOOL_PIPELINE, () => {
  const failing = (error: Error): DatabaseResource => ({
    describe: DESCRIBE,
    connect: () => Promise.reject(error),
  })

  it("a failure of the database work exits 1 with a redacted diagnostic", async () => {
    const dir = await project()
    const r = await invoke(
      toolByName("diff")!,
      {},
      {
        ...opts(dir),
        database: failing(pgError("XX000", `boom ${URL_}`)),
      }
    )
    expect(r.refusal).toBeUndefined()
    expect(r.ok).toBe(false)
    expect(r.diagnostics.map((d) => d.code)).toContain("database.failed")
    expect(leaks(JSON.stringify(r))).toEqual([])
  })

  it("a refused connection is a refusal", async () => {
    const dir = await project()
    const r = await invoke(
      toolByName("diff")!,
      {},
      {
        ...opts(dir),
        database: failing(
          pgError("28P01", `password authentication failed for user "${USER}"`)
        ),
      }
    )
    expect(r.refusal?.reason).toBe("refused")
    expect(leaks(JSON.stringify(r))).toEqual([])
  })
})
