import { createHash } from "node:crypto"
import {
  PINNED_SESSION_SETTINGS,
  READ_BATCH_MAX,
  runtimeCatalogSchema,
  type ReadPart,
  type ReadQueryPart,
  type ReadQuery,
} from "simetra/model"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  anomaly,
  batchesOf,
  databaseError,
  shapesOf,
} from "./diagnostics-support"
import {
  createCommandRuntime,
  type CommandRuntime,
  type CommandRuntimeOptions,
} from "../runtime"
import { fakeDatabase, failureOf, type Answer } from "./fake-database"
import {
  ID,
  LINK,
  OTHER,
  TASK,
  catalog,
  client,
  commandObject,
  link,
  linkCatalog,
  rootCatalog,
  taskCatalog,
  sample,
} from "./fixtures"
import {
  EPOCH,
  OPEN,
  admitCreate,
  READ_BEGIN,
  RIGHTS,
  ROLLBACK,
  ORGANIZATION,
  answer,
  create,
  HARNESS_EPOCH,
  readSetup,
  session,
  setup,
  statementTimeout,
  type Override,
} from "./harness"
import { STOCK as REGISTER_STOCK, registerCatalog } from "./register-fixtures"

// Часу немає, доки тест його не просуне: `statement_timeout` оператора
// налаштування — від залишку бюджету, а відлік іде ще до `connect()`, тож
// будь-яка пауза машини інакше міняла б параметр у точному переліку операторів.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["performance"] })
})
afterEach(() => {
  vi.useRealTimers()
})

// Роль запиту; запасний шлях — роль команд (`readSetup`).
const REQUEST_ROLE = "simetra_user"
const ANONYMOUS_ROLE = "simetra_anon"
const COMMIT = { text: "COMMIT", params: [] }
// Оператор читання — за таблицею: створення рантайму теж шле `SELECT`.
const READ = 'FROM "public"."rights_role" t'
const isRead = (text: string) => text.includes(READ)
const rowOfColumns = (...columns: string[]) =>
  `jsonb_build_object(${["id", "version", ...columns].map((c) => `'${c}', t."${c}"`).join(", ")})::text`
// Лінивих колонок немає: картка й список — той самий вираз рядка.
const LIST = `SELECT ${rowOfColumns("code")} AS row ${READ}`
const byId = {
  text: `${LIST} WHERE t."id" = $1::uuid LIMIT 1`,
  params: [OTHER],
}
const byCode = {
  text: `${LIST} WHERE (t."code" = $1::text AND t."id" > $2::uuid) ORDER BY t."id" LIMIT $3`,
  params: ["R", ID, "200"],
}
const page: ReadQuery = {
  object: RIGHTS,
  where: {
    and: [
      { attribute: "code", op: "eq", value: "R" },
      { attribute: "ref", op: "gt", value: ID },
    ],
  },
  limit: 200,
}
const counted = {
  text: `SELECT count(*) AS n FROM (SELECT 1 ${READ} LIMIT $1) c`,
  params: ["10001"],
}
const rowOf = (id: string, version: number) => ({
  row: JSON.stringify({ id, version, code: "R" }),
})
const rows: Override = (text) =>
  isRead(text) ? { rows: [rowOf(OTHER, 2), rowOf(ID, 3)] } : undefined
/** Відкриття транзакції читання: `BEGIN`, налаштування, епоха. */
const opened = (role = REQUEST_ROLE) => [
  { connect: true },
  READ_BEGIN,
  readSetup(role),
  EPOCH,
]
const read = (
  statement: { text: string; params: string[] },
  role = "simetra_command"
) => [...opened(role), statement, COMMIT, { release: false }]
const failed = (statement: unknown, end: unknown[]) => [
  ...opened(),
  statement,
  ...end,
]

const R1 = "77777777-7777-4777-8777-777777777777"
const linkCard = {
  text: `SELECT ${rowOfColumns("code", "region_id", "backup_id", "ghost_id", "archive_id")} AS row FROM "public"."link" t WHERE t."id" = $1::uuid LIMIT 1`,
  params: [ID],
}
const regions = {
  text:
    `SELECT jsonb_build_object('id', t."id", 'version', t."version", 'code', t."code")::text` +
    ` AS row FROM "public"."region" t WHERE "id" = ANY(ARRAY[$1::uuid])`,
  params: [R1],
}

// Довідник з лінивим реквізитом: фільтр за ним — відмова до бази.
const DOC = { kind: "Catalog" as const, name: "Doc" }
const docCatalog = runtimeCatalogSchema.parse({
  ...catalog,
  objects: [
    ...catalog.objects,
    commandObject({
      id: "00000000-0000-4000-8000-000000000020",
      name: "Doc",
      table: "doc",
      attributes: [
        {
          ...client.attributes[0]!,
          name: "body",
          column: "body",
          type: "Text",
          load: "lazy",
        },
      ],
    }),
  ],
})

/** Значення, будь-яке читання якого кидає. */
function revoked(): object {
  const { proxy, revoke } = Proxy.revocable({}, {})
  revoke()
  return proxy
}

describe("CommandRuntime.read", () => {
  it("reads under the request role and decodes the rows", async () => {
    const { db, runtime } = await setup(rows)
    expect(await runtime.read(session, page)).toEqual({
      rows: [
        { ref: OTHER, version: 2, code: "R" },
        { ref: ID, version: 3, code: "R" },
      ],
    })
    expect(db.calls).toEqual(read(byCode, REQUEST_ROLE))
  })

  it("reads a card as rows", async () => {
    const { runtime } = await setup((text) =>
      isRead(text) ? { rows: [rowOf(OTHER, 2)] } : undefined
    )
    expect(await runtime.read(session, { object: RIGHTS, id: OTHER })).toEqual({
      rows: [{ ref: OTHER, version: 2, code: "R" }],
    })
  })

  it.each<[string, string | number, object]>([
    ["a count", "3", { count: 3 }],
    ["a count at the cap", "10000", { count: 10_000 }],
    ["a count past the cap", "10001", { count: 10_000, capped: true }],
    ["a count as a number", 7, { count: 7 }],
  ])("reads %s", async (_, n, expected) => {
    const { db, runtime } = await setup((text) =>
      isRead(text) ? { rows: [{ n }] } : undefined
    )
    expect(
      await runtime.read(session, { object: RIGHTS, count: true })
    ).toEqual(expected)
    expect(db.calls).toEqual(read(counted, REQUEST_ROLE))
  })

  it("keeps the request role when readFallback is set but the membership exists", async () => {
    const { db, runtime } = await setup(rows, { readFallback: true })
    await runtime.read(session, { object: RIGHTS, id: OTHER })
    expect(db.calls).toEqual(read(byId, REQUEST_ROLE))
  })

  it("reads through the fallback path under readFallback without the user membership", async () => {
    const { db, runtime } = await setup(
      (text, params) =>
        text.includes("pg_has_role") && params[0] === REQUEST_ROLE
          ? { rows: [{ member: "f" }] }
          : rows(text, params),
      { readFallback: true }
    )
    await runtime.read(session, { object: RIGHTS, id: OTHER })
    expect(db.calls).toEqual(read(byId))
  })

  it.each([true, "true"])(
    "reads an anonymous session (claim %j) under the anonymous role",
    async (claim) => {
      const { db, runtime } = await setup(rows)
      const anonymous = { ...session, is_anonymous: claim }
      await runtime.read(anonymous, { object: RIGHTS, id: OTHER })
      expect(db.calls).toEqual([
        { connect: true },
        READ_BEGIN,
        readSetup(ANONYMOUS_ROLE, undefined, undefined, anonymous),
        EPOCH,
        byId,
        COMMIT,
        { release: false },
      ])
    }
  )

  it("keeps the anonymous role under readFallback without the user membership", async () => {
    const { db, runtime } = await setup(
      (text, params) =>
        text.includes("pg_has_role") && params[0] === REQUEST_ROLE
          ? { rows: [{ member: "f" }] }
          : rows(text, params),
      { readFallback: true }
    )
    const anonymous = { ...session, is_anonymous: true }
    await runtime.read(anonymous, { object: RIGHTS, id: OTHER })
    expect(db.calls[2]).toEqual(
      readSetup(ANONYMOUS_ROLE, undefined, undefined, anonymous)
    )
  })

  it("refuses a login role without the anonymous membership at creation, readFallback or not", async () => {
    for (const readFallback of [false, true]) {
      const failure = await failureOf(
        setup(
          (text, params) =>
            text.includes("pg_has_role") && params[0] === ANONYMOUS_ROLE
              ? { rows: [{ member: "f" }] }
              : undefined,
          { readFallback }
        )
      )
      expect(failure).toEqual({
        code: "command.read-role-missing",
        role: ANONYMOUS_ROLE,
      })
    }
  })

  // Сесія із суб'єктом, але без дійсного claim аноніма: інакше адаптер
  // host-а, що забув claim, тихо дав би анонімові права користувача.
  const invalidClaims: [string, object][] = [
    ["without the anonymous claim", { sub: "user-1", role: "simetra_user" }],
    ["with the claim 1", { ...session, is_anonymous: 1 }],
    ["with the claim null", { ...session, is_anonymous: null }],
    ['with the claim "yes"', { ...session, is_anonymous: "yes" }],
  ]
  it.each(
    invalidClaims.flatMap(([name, claims]) => [
      [
        `read ${name}`,
        (runtime: CommandRuntime) =>
          runtime.read(claims as never, { object: RIGHTS, id: OTHER }),
        {},
      ] as const,
      [
        `run ${name}`,
        (runtime: CommandRuntime) => runtime.run(claims as never, create),
        { fate: "not_applied" },
      ] as const,
    ])
  )(
    "refuses %s as command.unauthenticated before the database",
    async (_, act, fate) => {
      const { db, runtime } = await setup()
      expect(await failureOf(act(runtime))).toEqual({
        code: "command.unauthenticated",
        ...fate,
      })
      expect(db.calls).toEqual([])
    }
  )

  it.each([
    ["a limit over 200", { ...page, limit: 201 }, { path: "limit" }],
    [
      "an unknown attribute",
      { ...page, where: { attribute: "nope", op: "eq", value: 1 } },
      { path: "where.attribute" },
    ],
    [
      "a filter by a lazy attribute",
      {
        object: DOC,
        where: { attribute: "body", op: "eq", value: "x" },
        limit: 1,
      },
      { path: "where.attribute", reason: "lazy" },
    ],
    [
      "a query of the old form",
      { object: RIGHTS, where: {}, after: ID, limit: 1 },
      { path: "where" },
    ],
    [
      "an unknown object",
      { object: { kind: "Catalog", name: "Nope" }, id: ID },
      { path: "object" },
    ],
  ])(
    "rejects %s as command.invalid before the database",
    async (_, query, extra) => {
      const { db, runtime } = await setup(undefined, { catalog: docCatalog })
      // Шлях — відносно об'єкта запиту; невідомий об'єкт — без `object`.
      const { object } = query as { object: unknown }
      expect(await failureOf(runtime.read(session, query as never))).toEqual({
        code: "command.invalid",
        ...extra,
        pathKind: "structural",
        ...(extra.path === "object" ? {} : { object }),
      })
      expect(db.calls).toEqual([])
    }
  )

  it.each([
    [
      "a pair whose type getter throws",
      "subject",
      {
        id: OTHER,
        get type(): string {
          throw new Error("trap")
        },
      },
    ],
    ["a revoked proxy as a pair", "subject", revoked()],
    ["a revoked proxy as a scalar", "code", revoked()],
  ])(
    "rejects %s in where as command.invalid before the database",
    async (_, name, value) => {
      const { db, runtime } = await setup(undefined, { catalog: taskCatalog })
      const where = { attribute: name, op: "eq" as const, value }
      const object = name === "code" ? RIGHTS : TASK
      expect(
        await failureOf(runtime.read(session, { object, where, limit: 1 }))
      ).toEqual({
        code: "command.invalid",
        path: "where.value",
        pathKind: "structural",
        object,
      })
      expect(db.calls).toEqual([])
    }
  )

  it.each([
    ["without sub", { role: "simetra_user" }],
    ["with an empty sub", { sub: "" }],
  ])(
    "rejects a session %s as command.unauthenticated before the database",
    async (_, claims) => {
      const { db, runtime } = await setup()
      expect(
        await failureOf(
          runtime.read(claims as never, { object: RIGHTS, id: OTHER })
        )
      ).toEqual({ code: "command.unauthenticated" })
      expect(db.calls).toEqual([])
    }
  )

  it("maps 22P02 of the read to command.invalid without logging", async () => {
    const { db, runtime, log } = await setup((text) =>
      isRead(text)
        ? { error: { code: "22P02", message: "bad input" } }
        : undefined
    )
    expect(
      await failureOf(runtime.read(session, { object: RIGHTS, id: OTHER }))
    ).toEqual({ code: "command.invalid" })
    expect(db.calls).toEqual(failed(byId, [ROLLBACK, { release: false }]))
    expect(log).not.toHaveBeenCalled()
  })

  it("takes the read statement_timeout from readStatementTimeoutMs", async () => {
    const { db, runtime } = await setup(rows, { readStatementTimeoutMs: 250 })
    await runtime.read(session, { object: RIGHTS, id: OTHER })
    expect(db.calls[2]).toEqual(readSetup(REQUEST_ROLE, "250"))
  })

  it("maps 57014 of the read to command.timeout without logging", async () => {
    const { db, runtime, log } = await setup((text) =>
      isRead(text)
        ? { error: { code: "57014", message: "canceling statement" } }
        : undefined
    )
    expect(
      await failureOf(runtime.read(session, { object: RIGHTS, id: OTHER }))
    ).toEqual({ code: "command.timeout" })
    expect(db.calls).toEqual(failed(byId, [ROLLBACK, { release: false }]))
    expect(log).not.toHaveBeenCalled()
  })

  it("maps an unknown database error to command.internal and logs it", async () => {
    const raw = { code: "XX000", message: "secret row data" }
    const { db, runtime, log } = await setup((text) =>
      isRead(text) ? { error: raw } : undefined
    )
    expect(
      await failureOf(runtime.read(session, { object: RIGHTS, id: OTHER }))
    ).toEqual({ code: "command.internal" })
    expect(db.calls).toEqual(failed(byId, [ROLLBACK, { release: false }]))
    expect(batchesOf(log)).toEqual([[databaseError(raw)]])
  })

  it.each(["40001", "40P01"])(
    "maps %s of the read to command.internal, logs it and does not retry",
    async (code) => {
      const raw = { code, message: "conflict" }
      const { db, runtime, log } = await setup((text) =>
        isRead(text) ? { error: raw } : undefined
      )
      expect(
        await failureOf(runtime.read(session, { object: RIGHTS, id: OTHER }))
      ).toEqual({ code: "command.internal" })
      expect(db.calls).toEqual(failed(byId, [ROLLBACK, { release: false }]))
      expect(batchesOf(log)).toEqual([[databaseError(raw)]])
    }
  )

  it("destroys the connection on a lost connection without ROLLBACK", async () => {
    const { db, runtime, log } = await setup((text) =>
      isRead(text) ? { error: { code: "08006", message: "gone" } } : undefined
    )
    expect(
      await failureOf(runtime.read(session, { object: RIGHTS, id: OTHER }))
    ).toEqual({ code: "command.unavailable" })
    expect(db.calls).toEqual(failed(byId, [{ release: true }]))
    expect(log).not.toHaveBeenCalled()
  })

  it("destroys the connection once when ROLLBACK fails too", async () => {
    const { db, runtime } = await setup((text) =>
      isRead(text)
        ? { error: { code: "XX000", message: "x" } }
        : text === ROLLBACK.text
          ? { error: { code: "XX000", message: "y" } }
          : undefined
    )
    await failureOf(runtime.read(session, { object: RIGHTS, id: OTHER }))
    expect(db.calls).toEqual(failed(byId, [ROLLBACK, { release: true }]))
  })

  it("maps a failed connect to command.unavailable and logs the original error", async () => {
    const raw = new Error("refused")
    const { db, runtime, log } = await setup(undefined, {}, raw)
    expect(
      await failureOf(runtime.read(session, { object: RIGHTS, id: OTHER }))
    ).toEqual({ code: "command.unavailable" })
    expect(db.calls).toEqual([{ connect: true }])
    expect(batchesOf(log)).toEqual([[databaseError(raw)]])
  })

  // `docs/architecture/server-transaction.md` «Вирок і власник кінця
  // транзакції»: без SQLSTATE і без утрати з'єднання — вада, не недоступність.
  it("destroys the connection on a read error without SQLSTATE, maps it to command.internal and logs it", async () => {
    const raw = new TypeError("driver bug")
    const { db, runtime, log } = await setup((text) =>
      isRead(text) ? { error: raw } : undefined
    )
    expect(
      await failureOf(runtime.read(session, { object: RIGHTS, id: OTHER }))
    ).toEqual({ code: "command.internal" })
    expect(db.calls).toEqual(failed(byId, [{ release: true }]))
    expect(batchesOf(log)).toEqual([[databaseError(raw)]])
  })

  it("refuses a COMMIT answered ROLLBACK as command.internal, destroys the connection and logs it", async () => {
    // Відповідь діє лише на читання: створення рантайму теж має `COMMIT`.
    let armed = false
    const { db, runtime, log } = await setup((text, params) =>
      armed && text === COMMIT.text
        ? { command: "ROLLBACK" }
        : rows(text, params)
    )
    armed = true
    expect(
      await failureOf(runtime.read(session, { object: RIGHTS, id: OTHER }))
    ).toEqual({ code: "command.internal" })
    expect(db.calls).toEqual([...opened(), byId, COMMIT, { release: true }])
    expect(batchesOf(log)).toEqual([[anomaly()]])
  })

  it("fails a row of the wrong shape as command.internal and logs it", async () => {
    // Рядки декодуються до `COMMIT`: з них `include` бере id.
    const { db, runtime, log } = await setup((text) =>
      isRead(text) ? { rows: [{ row: 42 }] } : undefined
    )
    expect(
      await failureOf(runtime.read(session, { object: RIGHTS, id: OTHER }))
    ).toEqual({ code: "command.internal" })
    expect(db.calls).toEqual(failed(byId, [ROLLBACK, { release: false }]))
    expect(batchesOf(log)).toEqual([[anomaly()]])
  })

  it("fails a group of the wrong shape as command.internal and logs it", async () => {
    // Журнал називає колонку, якої бракує ключу групи.
    const { runtime, log } = await setup((text) =>
      isRead(text)
        ? { rows: [{ key: JSON.stringify({ nope: 1 }), n: "1" }] }
        : undefined
    )
    expect(
      await failureOf(
        runtime.read(session, {
          object: RIGHTS,
          groupBy: [{ attribute: "code" }],
        })
      )
    ).toEqual({ code: "command.internal" })
    expect(batchesOf(log)).toEqual([
      [{ ...anomaly(), database: { column: "code" } }],
    ])
  })

  it("refuses lines over TABULAR_LINES_MAX as command.invalid with the section path", async () => {
    const line = { id: OTHER, parent_id: ID, line_number: 1 }
    const { db, runtime, log } = await setup(
      (text) =>
        text.includes('"public"."organization"')
          ? {
              rows: [
                {
                  owner_version: "1",
                  tabular: JSON.stringify({
                    sample_lines: Array.from({ length: 5001 }, () => line),
                  }),
                },
              ],
            }
          : undefined,
      { catalog: rootCatalog }
    )
    expect(
      await failureOf(
        runtime.read(session, {
          object: ORGANIZATION,
          tabularSection: "lines",
          owner: ID,
        })
      )
    ).toEqual({
      code: "command.invalid",
      reason: "tabular-too-large",
      path: "lines",
      pathKind: "attribute",
      object: ORGANIZATION,
    })
    expect(db.calls).toEqual([
      ...opened(),
      expect.objectContaining({ params: [ID, "5001"] }),
      COMMIT,
      { release: false },
    ])
    expect(log).not.toHaveBeenCalled()
  })

  describe("include", () => {
    const answers =
      (region: unknown): Override =>
      (text) =>
        text.includes('"public"."link"')
          ? {
              rows: [
                { row: JSON.stringify({ id: ID, version: 1, region_id: R1 }) },
              ],
            }
          : text.includes('"public"."region"')
            ? { rows: [{ row: region }] }
            : undefined
    const query = { object: LINK, id: ID, include: ["region"] }

    it("reads the targets by a second statement in the same transaction", async () => {
      const { db, runtime } = await setup(
        answers(JSON.stringify({ id: R1, version: 2, code: "N" })),
        { catalog: linkCatalog }
      )
      expect(await runtime.read(session, query)).toEqual({
        rows: [{ ref: ID, version: 1, region: R1 }],
        included: { "Catalog.Region": [{ ref: R1, version: 2, code: "N" }] },
      })
      expect(db.calls).toEqual([
        ...opened(),
        linkCard,
        regions,
        COMMIT,
        { release: false },
      ])
    })

    it("fails a target row of the wrong shape as a logged command.internal", async () => {
      const { db, runtime, log } = await setup(answers(42), {
        catalog: linkCatalog,
      })
      expect(await failureOf(runtime.read(session, query))).toEqual({
        code: "command.internal",
      })
      expect(db.calls).toEqual(
        failed(linkCard, [regions, ROLLBACK, { release: false }])
      )
      expect(batchesOf(log)).toEqual([[anomaly()]])
    })
  })

  it.each(["the same", "another"])(
    "rejects read of %s runtime inside a hook and fails the command",
    async (which) => {
      const otherDb = fakeDatabase({ query: (text) => answer(text) })
      const other: CommandRuntime = await createCommandRuntime({
        database: otherDb.database,
        catalog,
      })
      otherDb.calls.splice(0)
      const inner: unknown[] = []
      const { db, runtime } = await setup(undefined, {
        objectModules: {
          "Catalog.Client": {
            async beforeWrite({ draft }) {
              const target = which === "the same" ? runtime : other
              inner.push(
                await failureOf(
                  target.read(session, { object: RIGHTS, id: OTHER })
                )
              )
              return draft
            },
          },
        },
      })
      expect(await failureOf(runtime.run(session, create))).toEqual({
        fate: "not_applied",
        code: "command.nested",
      })
      expect(inner).toEqual([{ code: "command.nested" }])
      expect(db.calls).toEqual([
        ...OPEN,
        admitCreate("client"),
        ROLLBACK,
        { release: false },
      ])
      expect(otherDb.calls).toEqual([])
    }
  )
})

// `backup` веде на іншу ціль, ніж `region`: частина з обома `include` —
// три оператори, тож межу операторів видно в межах READ_BATCH_MAX частин.
const wideCatalog = runtimeCatalogSchema.parse({
  ...linkCatalog,
  objects: linkCatalog.objects.map((o) =>
    o.id !== link.id
      ? o
      : {
          ...o,
          attributes: o.attributes.map((a) =>
            a.name === "backup"
              ? { ...a, ref: { ...a.ref!, object: client.id } }
              : a
          ),
        }
  ),
})

describe("CommandRuntime.readParts", () => {
  const R2 = "88888888-8888-4888-8888-888888888888"
  const R3 = "99999999-9999-4999-8999-999999999999"
  const HEX = "a".repeat(64)
  const card = (id: string): ReadQueryPart => ({
    type: "query",
    query: { object: RIGHTS, id },
  })
  const cardOf = (id: string) => ({
    text: `${LIST} WHERE t."id" = $1::uuid LIMIT 1`,
    params: [id],
  })
  const valueOf = (id: string) => ({
    rows: [{ ref: id, version: 1, code: "R" }],
  })
  // Картка за ключем відповідає своїм рядком: частини видно за id.
  const cards: Override = (text, params) =>
    isRead(text) ? { rows: [rowOf(params[0]!, 1)] } : undefined
  /** Відповідь `answer` лише частині з ключем `id`; решта — `cards`. */
  const failing =
    (id: string, failure: Answer): Override =>
    (text, params) =>
      isRead(text) && params[0] === id ? failure : cards(text, params)
  const three = [card(OTHER), card(R2), card(R3)]
  const ok = (value: unknown) => ({ ok: true, value })
  const fail = (error: unknown) => ({ ok: false, error })
  const ABORTED = { code: "command.unavailable", reason: "batch-aborted" }
  const TIMEOUT = { code: "command.timeout" }

  it("reads every part in one REPEATABLE READ READ ONLY transaction: setup, epoch, a statement per part and target, COMMIT", async () => {
    const { db, runtime } = await setup(
      (text, params) =>
        text.includes("count(*)")
          ? { rows: [{ n: "3" }] }
          : text.includes('"public"."link"')
            ? {
                rows: [
                  {
                    row: JSON.stringify({ id: ID, version: 1, region_id: R1 }),
                  },
                ],
              }
            : text.includes('"public"."region"')
              ? {
                  rows: [
                    { row: JSON.stringify({ id: R1, version: 2, code: "N" }) },
                  ],
                }
              : cards(text, params),
      { catalog: linkCatalog }
    )
    expect(
      await runtime.readParts(session, [
        card(OTHER),
        { type: "query", query: { object: LINK, id: ID, include: ["region"] } },
        { type: "query", query: { object: RIGHTS, count: true } },
      ])
    ).toEqual({
      epoch: HARNESS_EPOCH,
      items: [
        ok(valueOf(OTHER)),
        ok({
          rows: [{ ref: ID, version: 1, region: R1 }],
          included: { "Catalog.Region": [{ ref: R1, version: 2, code: "N" }] },
        }),
        ok({ count: 3 }),
      ],
    })
    expect(db.calls).toEqual([
      ...opened(),
      cardOf(OTHER),
      linkCard,
      regions,
      counted,
      COMMIT,
      { release: false },
    ])
  })

  // Сторінка з порожніми наприкінці: два оператори, коли є місце в межі пакета.
  const passed: ReadQueryPart = {
    type: "query",
    query: {
      object: RIGHTS,
      orderBy: [
        { attribute: "code", direction: "desc", nulls: "last" },
        { attribute: "ref", direction: "desc" },
      ],
      limit: 5,
    },
  }

  it("reads a page with the empty values last in two statements of the transaction", async () => {
    const { db, runtime } = await setup((text, params) =>
      text.includes("NOT (")
        ? { rows: [rowOf(OTHER, 1)] }
        : isRead(text)
          ? { rows: [rowOf(params[0] === "4" ? R2 : R3, 1)] }
          : undefined
    )
    expect(await runtime.readParts(session, [passed])).toEqual({
      epoch: HARNESS_EPOCH,
      items: [ok({ rows: [OTHER, R2].flatMap((id) => valueOf(id).rows) })],
    })
    const order = `ORDER BY t."code" DESC, t."id" DESC LIMIT $1`
    expect(db.calls).toEqual([
      ...opened(),
      { text: `${LIST} WHERE NOT (t."code" IS NULL) ${order}`, params: ["5"] },
      { text: `${LIST} WHERE t."code" IS NULL ${order}`, params: ["4"] },
      COMMIT,
      { release: false },
    ])
  })

  it("leaves one statement to a page whose second would pass the bound of the batch", async () => {
    const { db, runtime } = await setup(undefined, { catalog: wideCatalog })
    // 9 × 3 + 3 сторінки = 30 з 32: другий оператор дістають лише дві перші.
    const wide: ReadQueryPart = {
      type: "query",
      query: { object: LINK, id: ID, include: ["region", "backup"] },
    }
    const { items } = await runtime.readParts(session, [
      ...Array.from({ length: 9 }, () => wide),
      passed,
      passed,
      passed,
    ])
    expect(items.every((item) => item.ok)).toBe(true)
    const pages = db.calls.flatMap((c) =>
      "text" in c && isRead(String(c.text)) ? [String(c.text)] : []
    )
    expect(pages.map((text) => text.includes("NULLS LAST"))).toEqual([
      false,
      false,
      false,
      false,
      true,
    ])
  })

  it("sets up the transaction in one statement: claims, the pinned settings, limits, the role last", async () => {
    const { db, runtime } = await setup(cards)
    await runtime.readParts(session, [card(OTHER)])
    const { text } = db.calls[2] as { text: string }
    expect(
      [...text.matchAll(/set_config\('([^']+)'/g)].map((m) => m[1])
    ).toEqual([
      "request.jwt.claims",
      // Закріплені налаштування — перелік T0 у його порядку
      // (`docs/architecture/server-transaction.md` «Рядок режиму»).
      ...PINNED_SESSION_SETTINGS.map((s) => s.name),
      "statement_timeout",
      "transaction_timeout",
      "role",
    ])
    expect(text).toMatch(/set_config\('role', \$4, true\)$/)
    expect(db.calls[2]).toEqual(readSetup(REQUEST_ROLE))
  })

  it("returns the epoch of the epoch statement and renders known for it after that statement", async () => {
    const { db, runtime } = await setup((text, params) =>
      text.includes("row_version_epoch")
        ? { rows: [{ epoch: HEX }] }
        : text.includes("simetra_known")
          ? { rows: [{ row: "0" }] }
          : cards(text, params)
    )
    const result = await runtime.readParts(session, [
      { ...card(OTHER), known: { epoch: HEX, keys: [OTHER], versions: ["1"] } },
      {
        ...card(R2),
        known: { epoch: "b".repeat(64), keys: [R2], versions: ["1"] },
      },
    ])
    expect(result).toEqual({
      epoch: HEX,
      items: [ok({ rows: [{ known: 0 }] }), ok(valueOf(R2))],
    })
    // Епоха бази відома лише з оператора епохи: умовна проєкція — після нього.
    expect(db.calls.slice(0, 4)).toEqual(opened())
    expect((db.calls[4] as { text: string }).text).toContain("simetra_known")
    expect(db.calls[5]).toEqual(cardOf(R2))
  })

  it("a marker with include reads its targets in the same transaction: statements are the epoch, the known read and one per target", async () => {
    const { db, runtime } = await setup(
      (text) =>
        text.includes("row_version_epoch")
          ? { rows: [{ epoch: HEX }] }
          : text.includes("simetra_known")
            ? {
                rows: [
                  { row: JSON.stringify({ $known: 0, region_id: R1 }) },
                  { row: JSON.stringify({ $known: 1, region_id: R1 }) },
                ],
              }
            : text.includes('"public"."region"')
              ? {
                  rows: [
                    { row: JSON.stringify({ id: R1, version: 2, code: "N" }) },
                  ],
                }
              : undefined,
      { catalog: linkCatalog }
    )
    const result = await runtime.readParts(session, [
      {
        type: "query",
        query: { object: LINK, limit: 10, include: ["region"] },
        known: { epoch: HEX, keys: [ID, OTHER], versions: ["1", "1"] },
      },
    ])
    expect(result).toEqual({
      epoch: HEX,
      items: [
        ok({
          rows: [
            { known: 0, copies: { region: R1 } },
            { known: 1, copies: { region: R1 } },
          ],
          included: { "Catalog.Region": [{ ref: R1, version: 2, code: "N" }] },
        }),
      ],
    })
    // Відкриття — 4 записи, далі частина й одна ціль, `COMMIT` і повернення зʼєднання.
    expect(db.calls).toHaveLength(4 + 2 + 2)
    expect(db.calls[5]).toEqual(regions)
  })

  it("reads with a null epoch and ignores known when the database has no epoch row", async () => {
    // Для читання `NULL` законний (репліка, база без рядка епохи,
    // `docs/architecture/data-read.md` «Умовне читання й епоха версій»):
    // відповідь повна, `known` не береться до уваги.
    const { db, runtime } = await setup((text, params) =>
      text.includes("row_version_epoch")
        ? { rows: [{ epoch: null }] }
        : cards(text, params)
    )
    const result = await runtime.readParts(session, [
      { ...card(OTHER), known: { epoch: HEX, keys: [OTHER], versions: ["1"] } },
    ])
    expect(result).toEqual({ epoch: null, items: [ok(valueOf(OTHER))] })
    expect(db.calls).toEqual([
      ...opened(),
      cardOf(OTHER),
      COMMIT,
      { release: false },
    ])
  })

  it.each<[string, Answer]>([
    ["an epoch that is not 64 hex", { rows: [{ epoch: "zz" }] }],
    ["an epoch of the wrong type", { rows: [{ epoch: 42 }] }],
    ["no epoch row", { rows: [] }],
  ])(
    "fails every part on %s as a logged command.internal",
    async (_, epoch) => {
      const { db, runtime, log } = await setup((text, params) =>
        text.includes("row_version_epoch") ? epoch : cards(text, params)
      )
      expect(await runtime.readParts(session, [card(OTHER), card(R2)])).toEqual(
        {
          epoch: null,
          items: [
            fail({ code: "command.internal" }),
            fail({ code: "command.internal" }),
          ],
        }
      )
      expect(db.calls).toEqual([...opened(), ROLLBACK, { release: false }])
      expect(batchesOf(log)).toEqual([[anomaly()]])
    }
  )

  it("gives 57014 of the second of three parts command.timeout; the first keeps its rows, the third is batch-aborted", async () => {
    const { db, runtime, log } = await setup(
      failing(R2, { error: { code: "57014", message: "canceling statement" } })
    )
    expect(await runtime.readParts(session, three)).toEqual({
      epoch: HARNESS_EPOCH,
      items: [ok(valueOf(OTHER)), fail(TIMEOUT), fail(ABORTED)],
    })
    expect(db.calls).toEqual([
      ...opened(),
      cardOf(OTHER),
      cardOf(R2),
      ROLLBACK,
      { release: false },
    ])
    expect(log).not.toHaveBeenCalled()
  })

  it("gives 25P04 of a part command.timeout, aborts the rest and destroys the connection without ROLLBACK", async () => {
    const { db, runtime } = await setup(
      failing(R2, { error: { code: "25P04", message: "transaction timeout" } })
    )
    expect(await runtime.readParts(session, three)).toEqual({
      epoch: HARNESS_EPOCH,
      items: [ok(valueOf(OTHER)), fail(TIMEOUT), fail(ABORTED)],
    })
    expect(db.calls).toEqual([
      ...opened(),
      cardOf(OTHER),
      cardOf(R2),
      { release: true },
    ])
  })

  it("gives every part left on a lost connection command.unavailable and destroys it", async () => {
    const { db, runtime, log } = await setup(
      failing(R2, { error: { code: "08006", message: "gone" } })
    )
    expect(await runtime.readParts(session, three)).toEqual({
      epoch: HARNESS_EPOCH,
      items: [
        ok(valueOf(OTHER)),
        fail({ code: "command.unavailable" }),
        fail({ code: "command.unavailable" }),
      ],
    })
    expect(db.calls).toEqual([
      ...opened(),
      cardOf(OTHER),
      cardOf(R2),
      { release: true },
    ])
    expect(log).not.toHaveBeenCalled()
  })

  it.each<[string, Answer]>([
    ["an unknown database error", { error: { code: "XX000", message: "x" } }],
    ["a row of the wrong shape", { rows: [{ row: 42 }] }],
  ])(
    "fails a part on %s as a logged command.internal and aborts the rest",
    async (_, failure) => {
      const { db, runtime, log } = await setup(failing(R2, failure))
      expect(await runtime.readParts(session, three)).toEqual({
        epoch: HARNESS_EPOCH,
        items: [
          ok(valueOf(OTHER)),
          fail({ code: "command.internal" }),
          fail(ABORTED),
        ],
      })
      expect(db.calls).toEqual([
        ...opened(),
        cardOf(OTHER),
        cardOf(R2),
        ROLLBACK,
        { release: false },
      ])
      expect(shapesOf(log)).toHaveLength(1)
    }
  )

  it("refuses an invalid part alone, before the database, and reads the others", async () => {
    const { db, runtime } = await setup(cards)
    const invalid: ReadPart = { type: "query", query: { ...page, limit: 201 } }
    expect(
      await runtime.readParts(session, [card(OTHER), invalid, card(R2)])
    ).toEqual({
      epoch: HARNESS_EPOCH,
      items: [
        ok(valueOf(OTHER)),
        fail({
          code: "command.invalid",
          path: "limit",
          pathKind: "structural",
          object: RIGHTS,
        }),
        ok(valueOf(R2)),
      ],
    })
    expect(db.calls).toEqual([
      ...opened(),
      cardOf(OTHER),
      cardOf(R2),
      COMMIT,
      { release: false },
    ])
  })

  it("keeps the refusal of an invalid part after a database error in a part before it", async () => {
    const { runtime } = await setup(
      failing(OTHER, { error: { code: "57014", message: "canceling" } })
    )
    const invalid: ReadPart = { type: "query", query: { ...page, limit: 201 } }
    expect(
      await runtime.readParts(session, [card(OTHER), invalid, card(R2)])
    ).toEqual({
      epoch: HARNESS_EPOCH,
      items: [
        fail(TIMEOUT),
        fail({
          code: "command.invalid",
          path: "limit",
          pathKind: "structural",
          object: RIGHTS,
        }),
        fail(ABORTED),
      ],
    })
  })

  it.each<[string, Answer]>([
    ["the BEGIN", { error: { code: "08006", message: "gone" } }],
    ["the epoch statement", { error: { code: "08006", message: "gone" } }],
  ])(
    "gives every part command.unavailable when the connection is lost on %s",
    async (where, failure) => {
      // Не `BEGIN` взагалі: створення рантайму теж його шле.
      const marker =
        where === "the BEGIN" ? "REPEATABLE READ" : "row_version_epoch"
      const { db, runtime } = await setup((text, params) =>
        text.includes(marker) ? failure : cards(text, params)
      )
      expect(await runtime.readParts(session, [card(OTHER), card(R2)])).toEqual(
        {
          epoch: null,
          items: [
            fail({ code: "command.unavailable" }),
            fail({ code: "command.unavailable" }),
          ],
        }
      )
      expect(db.calls.at(-1)).toEqual({ release: true })
      expect(db.calls.some((c) => "text" in c && isRead(c.text))).toBe(false)
    }
  )

  it("gives every part command.unavailable on a failed connect and logs it once", async () => {
    const raw = new Error("refused")
    const { db, runtime, log } = await setup(undefined, {}, raw)
    expect(await runtime.readParts(session, [card(OTHER), card(R2)])).toEqual({
      epoch: null,
      items: [
        fail({ code: "command.unavailable" }),
        fail({ code: "command.unavailable" }),
      ],
    })
    expect(db.calls).toEqual([{ connect: true }])
    expect(batchesOf(log)).toEqual([[databaseError(raw)]])
  })

  // Епоха — перший оператор тіла: тіло кинуло до неї, тож жодної частини
  // воно не записало — помилка кожної, епохи немає (вихід `body` до епохи).
  it("gives every part the error of a refused epoch statement, with no epoch", async () => {
    const refused = { code: "53200", message: "out of memory" }
    const { db, runtime, log } = await setup((text, params) =>
      text.includes("row_version_epoch")
        ? { error: refused }
        : cards(text, params)
    )
    expect(await runtime.readParts(session, [card(OTHER), card(R2)])).toEqual({
      epoch: null,
      items: [
        fail({ code: "command.internal" }),
        fail({ code: "command.internal" }),
      ],
    })
    expect(db.calls).toEqual([...opened(), ROLLBACK, { release: false }])
    expect(batchesOf(log)).toEqual([[databaseError(refused)]])
  })

  it("gives every part command.internal when the epoch is not 64 hex, with no epoch, and logs the anomaly", async () => {
    const { db, runtime, log } = await setup((text, params) =>
      text.includes("row_version_epoch")
        ? { rows: [{ epoch: "not hex" }] }
        : cards(text, params)
    )
    expect(await runtime.readParts(session, [card(OTHER), card(R2)])).toEqual({
      epoch: null,
      items: [
        fail({ code: "command.internal" }),
        fail({ code: "command.internal" }),
      ],
    })
    expect(db.calls).toEqual([...opened(), ROLLBACK, { release: false }])
    expect(batchesOf(log)).toEqual([
      [databaseError(new Error("row version epoch is not 64 hex"))],
    ])
  })

  describe("fields through references", () => {
    // Крок шляху називають за `id`, а реквізити фікстури його не мають.
    const foreignCatalog = runtimeCatalogSchema.parse({
      ...linkCatalog,
      objects: [...linkCatalog.objects, sample].map((o) => ({
        ...o,
        attributes: o.attributes.map((a) => ({
          ...a,
          id: `${o.id}#${a.name}`,
        })),
      })),
    })
    const where = { attribute: "region.code", op: "isNull" as const }
    const page: ReadPart = {
      type: "query",
      query: {
        object: LINK,
        limit: 5,
        orderBy: [{ attribute: "region.code", direction: "asc" }],
      },
    }
    const count: ReadPart = {
      type: "query",
      query: { object: LINK, count: true, where },
    }
    const NARROW = { ...TIMEOUT, reason: "narrow-filter" }
    const answers: Override = (text, params) =>
      text.includes("count(*)")
        ? { rows: [{ n: "3" }] }
        : text.includes('"public"."link"')
          ? { rows: [] }
          : cards(text, params)

    it("refuses only the third read with them, before its statement", async () => {
      const { db, runtime } = await setup(answers, { catalog: foreignCatalog })
      const { items } = await runtime.readParts(session, [
        page,
        card(OTHER),
        count,
        count,
      ])
      expect(items).toEqual([
        ok({ rows: [], cells: [] }),
        ok(valueOf(OTHER)),
        ok({ count: 3 }),
        fail({
          code: "command.invalid",
          path: "where.attribute",
          pathKind: "structural",
          reason: "foreign-reads-too-many",
          object: LINK,
        }),
      ])
      const counts = db.calls.filter(
        (c) => "text" in c && c.text.includes("count(*)")
      )
      expect(counts).toHaveLength(1)
    })

    it("refuses a path that it may not take without any database call", async () => {
      const { db, runtime } = await setup(answers, { catalog: foreignCatalog })
      const query = (rest: object) =>
        ({ type: "query", query: { object: LINK, ...rest } }) as ReadPart
      const { items } = await runtime.readParts(session, [
        query({ count: true, where: { ...where, attribute: "region.nope" } }),
        query({ groupBy: [{ attribute: "code" }], where }),
        query({ groupBy: [{ attribute: "region.code" }] }),
        query({
          limit: 5,
          orderBy: [{ attribute: "region", direction: "asc" }],
        }),
        {
          type: "query",
          query: {
            ...{ object: { kind: "Catalog", name: "Sample" }, limit: 5 },
            ...{ tabularSection: "lines", where },
          },
        },
      ])
      expect(
        items.map((item) => ("error" in item ? item.error.path : "accepted"))
      ).toEqual([
        "where.attribute",
        "where.attribute",
        "groupBy.0.attribute",
        "orderBy.0.attribute",
        "where.attribute",
      ])
      expect(db.calls).toEqual([])
    })

    it("a timeout of the database says to narrow the condition, of them alone", async () => {
      const slow = { error: { code: "57014", message: "canceling statement" } }
      const { runtime } = await setup(
        (text, params) =>
          text.includes("region") ? slow : answers(text, params),
        { catalog: foreignCatalog }
      )
      const { items } = await runtime.readParts(session, [card(OTHER), page])
      expect(items).toEqual([ok(valueOf(OTHER)), fail(NARROW)])
    })

    const byKeys: ReadPart = {
      type: "query",
      query: { object: LINK, keys: [ID], values: ["region.code"] },
    }

    it("refuses only the second read by keys, which the other limit does not count", async () => {
      const { runtime } = await setup(answers, { catalog: foreignCatalog })
      const parts = [page, count, byKeys, byKeys, card(OTHER)]
      const { items } = await runtime.readParts(session, parts)
      expect(items).toEqual([
        ok({ rows: [], cells: [] }),
        ok({ count: 3 }),
        ok({ rows: [], cells: [] }),
        fail({
          code: "command.invalid",
          path: "values",
          pathKind: "structural",
          reason: "foreign-reads-too-many",
          object: LINK,
        }),
        ok(valueOf(OTHER)),
      ])
    })

    it("a timeout of a read by keys has no condition to narrow", async () => {
      const slow = { error: { code: "57014", message: "canceling statement" } }
      const { runtime } = await setup(
        (text, params) =>
          text.includes("region") ? slow : answers(text, params),
        { catalog: foreignCatalog }
      )
      const { items } = await runtime.readParts(session, [byKeys])
      expect(items).toEqual([fail(TIMEOUT)])
    })

    it("a budget spent before their statements says nothing about the condition", async () => {
      vi.useFakeTimers()
      try {
        const { runtime } = await setup(
          (text, params) => {
            if (text.includes("row_version_epoch"))
              vi.advanceTimersByTime(20_000)
            return answers(text, params)
          },
          { catalog: foreignCatalog }
        )
        const { items } = await runtime.readParts(session, [page, card(OTHER)])
        expect(items).toEqual([fail(TIMEOUT), fail(TIMEOUT)])
      } finally {
        vi.useRealTimers()
      }
    })

    // Власний оператор сторінки пішов і з'їв час: `include` уже не встиг.
    it("a budget spent by the page itself, over on its include, says to narrow", async () => {
      vi.useFakeTimers()
      try {
        const { db, runtime } = await setup(
          (text, params) => {
            if (!text.includes('"public"."link"')) return answers(text, params)
            vi.advanceTimersByTime(20_000)
            return {
              rows: [
                {
                  row: JSON.stringify({ id: ID, version: 1, region_id: R1 }),
                  cells: JSON.stringify({
                    values: { f0: "N" },
                    hidden: { "region.code": false },
                  }),
                },
              ],
            }
          },
          { catalog: foreignCatalog }
        )
        const { items } = await runtime.readParts(session, [
          { ...page, query: { ...page.query, include: ["region"] } },
          card(OTHER),
        ] as ReadPart[])
        expect(items).toEqual([fail(NARROW), fail(TIMEOUT)])
        // Таблицю називає лише приєднання сторінки: `include` не пішов.
        expect(
          db.calls.filter(
            (c) => "text" in c && c.text.includes('"public"."region"')
          )
        ).toHaveLength(1)
      } finally {
        vi.useRealTimers()
      }
    })

    it("the table a guest does not read stays out of the statement", async () => {
      const textOf = async (claims: typeof session) => {
        const { db, runtime } = await setup(answers, {
          catalog: foreignCatalog,
        })
        await runtime.readParts(claims, [page])
        return db.calls.flatMap((c) => ("text" in c ? [c.text] : [])).join()
      }
      expect(await textOf(session)).toContain('"public"."region"')
      const guest = await textOf({ ...session, is_anonymous: true })
      expect(guest).toContain("f0_hidden")
      expect(guest).not.toContain('"public"."region"')
    })
  })

  const linkPart = (include: string[]): ReadPart => ({
    type: "query",
    query: { object: LINK, id: ID, include },
  })
  const wide = linkPart(["region", "backup"])
  it.each<[string, ReadPart[], boolean]>([
    [
      // Ціль `include` — свій оператор: 16 × 2.
      "32 statements of parts",
      Array.from({ length: 16 }, () => linkPart(["region"])),
      true,
    ],
    [
      "32 statements and an invalid part",
      [
        ...Array.from({ length: 10 }, () => wide),
        linkPart(["region"]),
        { type: "query", query: { ...page, limit: 201 } },
      ],
      true,
    ],
    ["33 statements of parts", Array.from({ length: 11 }, () => wide), false],
    [
      "33 statements with include targets",
      [
        ...Array.from({ length: 10 }, () => wide),
        card(OTHER),
        card(R2),
        card(R3),
      ],
      false,
    ],
    [
      // Межа частин — і тут, не лише в конверті: викликач у процесі його
      // не проходить.
      "READ_BATCH_MAX + 1 parts",
      Array.from({ length: READ_BATCH_MAX + 1 }, () => card(OTHER)),
      false,
    ],
  ])(
    "bounds the statements by READ_BATCH_STATEMENTS_MAX: %s",
    async (_, parts, accepted) => {
      const { db, runtime } = await setup(cards, { catalog: wideCatalog })
      const read = runtime.readParts(session, parts)
      if (accepted) {
        // Без рядків цілі `include` оператора не шлють: видно лише, що
        // транзакція відкрита й закомічена.
        await read
        expect(db.calls).toContainEqual(EPOCH)
        expect(db.calls).toContainEqual(COMMIT)
      } else {
        expect(await failureOf(read)).toEqual({
          code: "command.invalid",
          reason: "batch-too-large",
        })
        expect(db.calls).toEqual([])
      }
    }
  )

  it("stops at the part fit reports as overflow: the parts after it are batch-budget without their statements", async () => {
    const { db, runtime } = await setup(cards)
    const fit = vi.fn((index: number) =>
      index === 1 ? ("overflow" as const) : ("accept" as const)
    )
    expect(await runtime.readParts(session, three, { fit })).toEqual({
      epoch: HARNESS_EPOCH,
      items: [
        ok(valueOf(OTHER)),
        ok(valueOf(R2)),
        fail({ code: "command.unavailable", reason: "batch-budget" }),
      ],
    })
    expect(fit.mock.calls).toEqual([
      [0, valueOf(OTHER)],
      [1, valueOf(R2)],
    ])
    expect(db.calls).toEqual([
      ...opened(),
      cardOf(OTHER),
      cardOf(R2),
      COMMIT,
      { release: false },
    ])
  })

  it.each<[string, Answer, unknown[]]>([
    [
      "a lost connection",
      { error: { code: "08006", message: "gone" } },
      [{ release: true }],
    ],
    [
      "a database error",
      { error: { code: "XX000", message: "x" } },
      [ROLLBACK, { release: false }],
    ],
  ])(
    "keeps the values of every part on %s at COMMIT",
    async (_, failure, end) => {
      let armed = false
      const { db, runtime } = await setup((text, params) =>
        armed && text === COMMIT.text ? failure : cards(text, params)
      )
      armed = true
      expect(await runtime.readParts(session, [card(OTHER), card(R2)])).toEqual(
        {
          epoch: HARNESS_EPOCH,
          items: [ok(valueOf(OTHER)), ok(valueOf(R2))],
        }
      )
      expect(db.calls).toEqual([
        ...opened(),
        cardOf(OTHER),
        cardOf(R2),
        COMMIT,
        ...end,
      ])
    }
  )

  it("answers no parts without the database", async () => {
    const { db, runtime } = await setup()
    expect(await runtime.readParts(session, [])).toEqual({
      epoch: null,
      items: [],
    })
    expect(db.calls).toEqual([])
  })

  it("rejects a session without sub as command.unauthenticated before the database", async () => {
    const { db, runtime } = await setup()
    expect(
      await failureOf(
        runtime.readParts({ role: "simetra_user" } as never, [card(OTHER)])
      )
    ).toEqual({ code: "command.unauthenticated" })
    expect(db.calls).toEqual([])
  })

  describe("time budget", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["performance", "setTimeout"] })
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    /** Час «минає» на відповіді бази оператору, для якого `when` істинне. */
    const elapse =
      (
        when: (text: string, params: readonly (string | null)[]) => boolean,
        ms: number
      ): Override =>
      (text, params) => {
        if (when(text, params)) vi.advanceTimersByTime(ms)
        return cards(text, params)
      }
    const atEpoch = (text: string) => text.includes("row_version_epoch")

    it("lowers statement_timeout before a part once the rest is under the ceiling", async () => {
      const { db, runtime } = await setup(elapse(atEpoch, 5000))
      await runtime.readParts(session, [card(OTHER), card(R2)])
      // Другій частині залишок не менший за чинні 10 000 мс — без прелюдії.
      expect(db.calls).toEqual([
        ...opened(),
        statementTimeout("10000"),
        cardOf(OTHER),
        cardOf(R2),
        COMMIT,
        { release: false },
      ])
    })

    const LOWER = "SELECT pg_catalog.set_config('statement_timeout'"
    const lowerings = (calls: readonly unknown[]) =>
      calls.filter(
        (c) =>
          typeof c === "object" &&
          c !== null &&
          "text" in c &&
          (c as { text: string }).text.startsWith(LOWER)
      )
    const every = (text: string) => !text.includes("pg_has_role")

    it.each<[string, (runtime: CommandRuntime) => Promise<unknown>, number]>([
      [
        "a single read",
        (runtime) => runtime.read(session, { object: RIGHTS, id: OTHER }),
        1,
      ],
      [
        "two parts",
        (runtime) => runtime.readParts(session, [card(OTHER), card(R2)]),
        2,
      ],
    ])(
      "sends no lower statement_timeout by default when each answer takes 3 ms: %s",
      async (_, call, parts) => {
        const { db, runtime } = await setup(elapse(every, 3))
        await call(runtime)
        // 4 + частини + `COMMIT`; з'єднання й звільнення — не оператори.
        expect(lowerings(db.calls)).toEqual([])
        expect(db.calls.filter((c) => "text" in c)).toHaveLength(4 + parts)
      }
    )

    it("sends exactly one lower statement_timeout near the deadline", async () => {
      const { db, runtime } = await setup((text, params) => {
        vi.advanceTimersByTime(atEpoch(text) ? 14_000 : 3)
        return cards(text, params)
      })
      await runtime.readParts(session, [card(OTHER), card(R2), card(R3)])
      expect(lowerings(db.calls)).toHaveLength(1)
      expect(db.calls[4]).toEqual(lowerings(db.calls)[0])
      expect(db.calls[5]).toEqual(cardOf(OTHER))
    })

    it("never sets 0: a rest of 1.2 ms rounds up to 2", async () => {
      const { db, runtime } = await setup(elapse(atEpoch, 14_998.8))
      await runtime.readParts(session, [card(OTHER)])
      expect(db.calls[4]).toEqual(statementTimeout("2"))
    })

    it.each<[string, Partial<CommandRuntimeOptions>, string, string]>([
      ["a budget over the ceiling", { readBudgetMs: 20_000 }, "15000", "21000"],
      ["a budget under the ceiling", { readBudgetMs: 5000 }, "5000", "6000"],
      ["a lower ceiling", { readStatementTimeoutMs: 250 }, "250", "16000"],
    ])(
      "takes the ceiling and the transaction_timeout guard from the options: %s",
      async (_, options, statement, guard) => {
        const { db, runtime } = await setup(elapse(atEpoch, 3000), options)
        await runtime.readParts(session, [card(OTHER)])
        expect(db.calls[2]).toEqual(readSetup(REQUEST_ROLE, statement, guard))
        // Залишок 17 с і 12 с не нижчий за стелю 15 000 і 250 мс; 2 с — нижчий.
        expect(db.calls[4]).toEqual(
          options.readBudgetMs === 5000
            ? statementTimeout("2000")
            : cardOf(OTHER)
        )
      }
    )

    it.each([
      ["at the deadline", 14_999.6],
      ["past the deadline", 15_010],
    ])(
      "gives the parts %s command.timeout without their statements",
      async (_, ms) => {
        const { db, runtime } = await setup(elapse(atEpoch, ms))
        expect(
          await runtime.readParts(session, [card(OTHER), card(R2)])
        ).toEqual({
          epoch: HARNESS_EPOCH,
          items: [fail(TIMEOUT), fail(TIMEOUT)],
        })
        expect(db.calls).toEqual([...opened(), COMMIT, { release: false }])
      }
    )

    it("keeps the rows of a part read before the deadline", async () => {
      const { db, runtime } = await setup(
        elapse((text, params) => isRead(text) && params[0] === OTHER, 15_000)
      )
      expect(await runtime.readParts(session, three)).toEqual({
        epoch: HARNESS_EPOCH,
        items: [ok(valueOf(OTHER)), fail(TIMEOUT), fail(TIMEOUT)],
      })
      expect(db.calls).toEqual([
        ...opened(),
        cardOf(OTHER),
        COMMIT,
        { release: false },
      ])
    })

    it("checks the deadline before an include target too", async () => {
      const { db, runtime } = await setup(
        (text, params) => {
          if (text.includes('"public"."link"')) {
            vi.advanceTimersByTime(15_000)
            return {
              rows: [
                { row: JSON.stringify({ id: ID, version: 1, region_id: R1 }) },
              ],
            }
          }
          return cards(text, params)
        },
        { catalog: linkCatalog }
      )
      expect(
        await runtime.readParts(session, [
          {
            type: "query",
            query: { object: LINK, id: ID, include: ["region"] },
          },
          card(OTHER),
        ])
      ).toEqual({ epoch: HARNESS_EPOCH, items: [fail(TIMEOUT), fail(TIMEOUT)] })
      expect(db.calls).toEqual([
        ...opened(),
        linkCard,
        COMMIT,
        { release: false },
      ])
    })
  })
})

describe("CommandRuntime: частина rights", () => {
  const rightsCatalog = runtimeCatalogSchema.parse({
    ...catalog,
    rightsSnapshot: true,
  })
  const SNAPSHOT_STATEMENT = {
    text: 'SELECT "simetra"."rights_client_snapshot"()::text AS snapshot',
    params: [],
  }
  const U = "44444444-4444-4444-8444-444444444444"
  const SCOPE = "55555555-5555-4555-8555-555555555555"
  const rightsRow = (object: string, action: string) => ({
    level: "global",
    levelId: null,
    scope: null,
    container: null,
    object,
    action,
    extent: "all",
    dimensionId: null,
  })
  const snapshot = {
    userId: U,
    scopeSets: [{ scopeKind: "org", scope: SCOPE }],
    rights: [rightsRow("a", "read"), rightsRow("b", "read")],
    members: [{ scopeKind: "org", scope: SCOPE, member: U }],
    heldContainers: [],
    dimensionValues: [{ dimension: SCOPE, values: [U] }],
  }
  const reordered = {
    userId: U,
    scopeSets: [{ scopeKind: "org", scope: SCOPE }],
    rights: [rightsRow("b", "read"), rightsRow("a", "read")],
    members: [{ scopeKind: "org", scope: SCOPE, member: U }],
    heldContainers: [],
    dimensionValues: [{ dimension: SCOPE, values: [U] }],
  }
  // Свій відбиток тесту: канонічний JSON збирається вручну, не кодом сервера.
  const fingerprint = (value: typeof snapshot) =>
    createHash("sha256")
      .update(
        JSON.stringify({
          userId: value.userId,
          scopeSets: value.scopeSets,
          rights: value.rights.map((r) => ({
            level: r.level,
            levelId: r.levelId,
            scope: r.scope,
            container: r.container,
            object: r.object,
            action: r.action,
            extent: r.extent,
            dimensionId: r.dimensionId,
          })),
          members: value.members,
          heldContainers: value.heldContainers,
          dimensionValues: value.dimensionValues,
        })
      )
      .digest("hex")
  const card = (id: string): ReadQueryPart => ({
    type: "query",
    query: { object: RIGHTS, id },
  })
  const cardOf = (id: string) => ({
    text: `${LIST} WHERE t."id" = $1::uuid LIMIT 1`,
    params: [id],
  })
  const answering =
    (value: unknown): Override =>
    (text, params) =>
      text === SNAPSHOT_STATEMENT.text
        ? { rows: [{ snapshot: JSON.stringify(value) }] }
        : isRead(text)
          ? { rows: [rowOf(params[0]!, 1)] }
          : undefined
  const open = (override: Override) =>
    setup(override, { catalog: rightsCatalog })
  const RIGHTS_PART = { type: "rights" } as const

  it("runs [query, rights] in one transaction: BEGIN, setup, epoch, the query, the snapshot statement, COMMIT", async () => {
    const { db, runtime } = await open(answering(snapshot))
    const result = await runtime.readParts(session, [card(OTHER), RIGHTS_PART])
    expect(db.calls).toEqual([
      ...opened(),
      cardOf(OTHER),
      SNAPSHOT_STATEMENT,
      COMMIT,
      { release: false },
    ])
    expect(result.items[1]).toEqual({
      ok: true,
      value: { rightsVersion: fingerprint(snapshot), snapshot },
    })
    expect(result.items[0]!.ok).toBe(true)
  })

  it("opens a transaction for a batch of the rights part alone", async () => {
    const { db, runtime } = await open(answering(snapshot))
    const result = await runtime.readParts(session, [RIGHTS_PART])
    expect(db.calls).toEqual([
      ...opened(),
      SNAPSHOT_STATEMENT,
      COMMIT,
      { release: false },
    ])
    expect(result.epoch).toBe(HARNESS_EPOCH)
  })

  it("leaves the snapshot out when known is the current rightsVersion, still running the statement", async () => {
    const { db, runtime } = await open(answering(snapshot))
    const known = fingerprint(snapshot)
    const result = await runtime.readParts(session, [{ type: "rights", known }])
    expect(result.items).toEqual([
      { ok: true, value: { rightsVersion: known } },
    ])
    expect(db.calls).toContainEqual(SNAPSHOT_STATEMENT)
  })

  it("sends the snapshot when known differs from the current rightsVersion", async () => {
    const { runtime } = await open(answering(snapshot))
    const result = await runtime.readParts(session, [
      { type: "rights", known: "b".repeat(64) },
    ])
    expect(result.items).toEqual([
      {
        ok: true,
        value: { rightsVersion: fingerprint(snapshot), snapshot },
      },
    ])
  })

  it("gives the same rightsVersion and snapshot for rows in another order", async () => {
    const first = await (
      await open(answering(snapshot))
    ).runtime.rightsSnapshot(session)
    const second = await (
      await open(answering(reordered))
    ).runtime.rightsSnapshot(session)
    expect(second.rightsVersion).toBe(first.rightsVersion)
    expect(second.snapshot).toEqual(first.snapshot)
  })

  it("rightsSnapshot(session) returns the value with the snapshot", async () => {
    const { runtime } = await open(answering(snapshot))
    expect(await runtime.rightsSnapshot(session)).toEqual({
      rightsVersion: fingerprint(snapshot),
      snapshot,
    })
  })

  it("answers an anonymous session without any database call", async () => {
    const { db, runtime } = await open(answering(snapshot))
    const empty = {
      userId: null,
      scopeSets: [],
      rights: [],
      members: [],
      heldContainers: [],
      dimensionValues: [],
    }
    const anonymous = { ...session, is_anonymous: true }
    expect(await runtime.readParts(anonymous, [RIGHTS_PART])).toEqual({
      epoch: null,
      items: [
        {
          ok: true,
          value: {
            rightsVersion: fingerprint(empty as unknown as typeof snapshot),
            snapshot: empty,
          },
        },
      ],
    })
    expect(db.calls).toEqual([])
  })

  it("runs no snapshot statement for an anonymous session beside a query part", async () => {
    const { db, runtime } = await open(answering(snapshot))
    const anonymous = { ...session, is_anonymous: true }
    const result = await runtime.readParts(anonymous, [
      card(OTHER),
      RIGHTS_PART,
    ])
    expect(db.calls).not.toContainEqual(SNAPSHOT_STATEMENT)
    expect(result.items[1]).toMatchObject({
      ok: true,
      value: {
        snapshot: {
          userId: null,
          scopeSets: [],
          rights: [],
          members: [],
          heldContainers: [],
          dimensionValues: [],
        },
      },
    })
  })

  it.each([
    ["not JSON", "{"],
    ["an unknown field", JSON.stringify({ ...snapshot, extra: 1 })],
    ["a wrong shape", JSON.stringify({ userId: 5 })],
  ])(
    "fails the part with command.internal and logs when the output is %s",
    async (_, text) => {
      const { db, runtime, log } = await open((sql, params) =>
        sql === SNAPSHOT_STATEMENT.text
          ? { rows: [{ snapshot: text }] }
          : isRead(sql)
            ? { rows: [rowOf(params[0]!, 1)] }
            : undefined
      )
      const result = await runtime.readParts(session, [
        RIGHTS_PART,
        card(OTHER),
      ])
      expect(result.items[0]).toEqual({
        ok: false,
        error: { code: "command.internal" },
      })
      expect(result.items[1]!.ok).toBe(true)
      expect(shapesOf(log)).toContainEqual(
        expect.objectContaining({ name: "runtime.database-error", attempt: 1 })
      )
      expect(db.calls.at(-2)).toEqual(COMMIT)
    }
  )

  it("counts the snapshot statement against READ_BATCH_STATEMENTS_MAX", async () => {
    const wide: ReadQueryPart = {
      type: "query",
      query: { object: LINK, id: ID, include: ["region", "backup"] },
    }
    const tens = Array.from({ length: 10 }, () => wide)
    const wideRights = runtimeCatalogSchema.parse({
      ...wideCatalog,
      rightsSnapshot: true,
    })
    // 10 × 3 + 1 + 1 = 32: на межі.
    const within = await setup(answering(snapshot), { catalog: wideRights })
    await within.runtime.readParts(session, [...tens, card(OTHER), RIGHTS_PART])
    expect(within.db.calls).toContainEqual(SNAPSHOT_STATEMENT)
    // 10 × 3 + 2 + 1 = 33: частина `rights` — оператор, що перетинає межу.
    const over = await setup(answering(snapshot), { catalog: wideRights })
    expect(
      await failureOf(
        over.runtime.readParts(session, [
          ...tens,
          {
            type: "query",
            query: { object: LINK, id: ID, include: ["region"] },
          },
          RIGHTS_PART,
        ])
      )
    ).toEqual({ code: "command.invalid", reason: "batch-too-large" })
    expect(over.db.calls).toEqual([])
  })

  it("does not count the snapshot of an anonymous session as a statement", async () => {
    const wide: ReadQueryPart = {
      type: "query",
      query: { object: LINK, id: ID, include: ["region", "backup"] },
    }
    const wideRights = runtimeCatalogSchema.parse({
      ...wideCatalog,
      rightsSnapshot: true,
    })
    const { runtime } = await setup(answering(snapshot), {
      catalog: wideRights,
    })
    // 10 × 3 + 2 = 32 без знімка: анонім його до бази не шле.
    const result = await runtime.readParts({ ...session, is_anonymous: true }, [
      ...Array.from({ length: 10 }, () => wide),
      { type: "query", query: { object: LINK, id: ID, include: ["region"] } },
      RIGHTS_PART,
    ])
    expect(result.items.at(-1)!.ok).toBe(true)
  })

  it("refuses a second rights part for the whole request before the database", async () => {
    const { db, runtime } = await open(answering(snapshot))
    expect(
      await failureOf(
        runtime.readParts(session, [RIGHTS_PART, card(OTHER), RIGHTS_PART])
      )
    ).toEqual({ code: "command.invalid" })
    expect(db.calls).toEqual([])
  })

  it("refuses the part of a catalog without rights functions, alone", async () => {
    const { db, runtime } = await setup(answering(snapshot))
    const result = await runtime.readParts(session, [RIGHTS_PART, card(OTHER)])
    expect(result.items[0]).toEqual({
      ok: false,
      error: { code: "command.invalid" },
    })
    expect(result.items[1]!.ok).toBe(true)
    expect(db.calls).not.toContainEqual(SNAPSHOT_STATEMENT)
  })

  it("stops at fit overflow before the rights part: batch-budget, no snapshot statement", async () => {
    const { db, runtime } = await open(answering(snapshot))
    const result = await runtime.readParts(
      session,
      [card(OTHER), RIGHTS_PART],
      { fit: () => "overflow" }
    )
    expect(result.items[1]).toEqual({
      ok: false,
      error: { code: "command.unavailable", reason: "batch-budget" },
    })
    expect(db.calls).not.toContainEqual(SNAPSHOT_STATEMENT)
  })

  it("stops after the rights part when fit reports overflow for it", async () => {
    const { db, runtime } = await open(answering(snapshot))
    const result = await runtime.readParts(
      session,
      [RIGHTS_PART, card(OTHER)],
      { fit: (index) => (index === 0 ? "overflow" : "accept") }
    )
    expect(result.items[1]).toEqual({
      ok: false,
      error: { code: "command.unavailable", reason: "batch-budget" },
    })
    expect(db.calls).not.toContainEqual(cardOf(OTHER))
  })
})

describe("CommandRuntime: a register read", () => {
  const MOVEMENTS = '"public"."stock" t'
  const movements = {
    register: REGISTER_STOCK,
    source: "movements" as const,
    limit: 5,
  }

  it("runs the register statement under the request role, after the setup", async () => {
    const { db, runtime } = await setup(
      (text) => (text.includes(MOVEMENTS) ? { rows: [] } : undefined),
      { catalog: registerCatalog }
    )
    expect(await runtime.read(session, movements)).toEqual({ rows: [] })
    const [statement] = db.calls.filter(
      (c) => "text" in c && c.text.includes(MOVEMENTS)
    )
    expect(db.calls).toEqual(read(statement as never, REQUEST_ROLE))
  })

  it("maps 57014 of a register read to command.timeout without logging", async () => {
    const { runtime, log } = await setup(
      (text) =>
        text.includes(MOVEMENTS)
          ? { error: { code: "57014", message: "canceling statement" } }
          : undefined,
      { catalog: registerCatalog }
    )
    expect(await failureOf(runtime.read(session, movements))).toEqual({
      code: "command.timeout",
    })
    expect(log).not.toHaveBeenCalled()
  })

  it("maps 42501 of a register read to rls with the register named", async () => {
    const { runtime } = await setup(
      (text) =>
        text.includes(MOVEMENTS)
          ? { error: { code: "42501", message: "permission denied" } }
          : undefined,
      { catalog: registerCatalog }
    )
    expect(await failureOf(runtime.read(session, movements))).toEqual({
      code: "command.forbidden",
      reason: "rls",
      object: REGISTER_STOCK,
    })
  })
})
