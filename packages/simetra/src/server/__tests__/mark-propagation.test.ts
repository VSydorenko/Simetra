import {
  BATCH_MAX,
  MARK_TARGETS_MAX,
  runtimeCatalogSchema,
  type HookContext,
  type ObjectModule,
  type Operation,
  type PostingContext,
  type RuntimeObject,
} from "simetra/model"
import { describe, expect, it } from "vitest"
import { inCall } from "../call-scope"
import { inTransaction } from "../db-transaction"
import { runPhase, type PreparedOperation } from "../phase"
import type { ClaimsText, RuntimeState } from "../transaction"
import { recordsOf, recordingSink } from "./diagnostics-support"
import {
  failureOf,
  fakeDatabase,
  type Answer,
  type Call,
} from "./fake-database"
import { COMPANY, catalog, client, commandObject } from "./fixtures"
import {
  CLIENT,
  COMMIT,
  EPOCH,
  LOCK,
  OPEN,
  RIGHTS,
  ROLLBACK,
  answer,
  assign,
  assignPhase,
  call,
  context,
  coreRow,
  session,
  setup,
  type Override,
} from "./harness"

/**
 * Поширення позначки видалення в T3 (`docs/architecture/server-command.md`
 * «Фази цілей позначки», «Помилки»): порядок операторів, версії, лік фаз і зведення відмов. Перелік дає фейк; що
 * саме він містить, доводять тести бази.
 */

const PARTY = { kind: "Catalog" as const, name: "Party" }
const DEAL = { kind: "Catalog" as const, name: "Deal" }
const key = (n: number) =>
  `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, "0")}`
const ROOT = key(1)
const ROOT_2 = key(2)
const CHILD = key(3)
const DEAL_1 = key(4)
const DEAL_2 = key(5)

const party = commandObject({
  name: "Party",
  table: "party",
  operations: {
    ...client.operations,
    markDeletion: {
      function: { schema: "public", name: "party_mark_deletion" },
      context: "markDeletion",
      targets: { schema: "public", name: "party_mark_targets" },
    },
  },
})
const deal = commandObject({ name: "Deal", table: "deal" })
/** Довідник каталогу без операції позначки. */
const unmarkable = commandObject({
  name: "Unmarkable",
  table: "unmarkable",
  operations: { create: client.operations!.create },
})
const markCatalog = runtimeCatalogSchema.parse({
  ...catalog,
  objects: [...catalog.objects, party, deal, unmarkable],
})

interface Listed {
  object: string
  key: string
}
const of = (object: RuntimeObject, ...keys: string[]): Listed[] =>
  keys.map((k) => ({ object: object.id, key: k }))

/** Версії, які ядро цілі віддає як «до» й «після». */
const BEFORE = 5
const AFTER = 6

/** Ядро позначки: без версії — рядок і версія «до», з версією — рядок. */
const markCore = (params: readonly (string | null)[]): Answer => {
  const [id, version] = params
  const row = (v: number) => ({
    id,
    version: v,
    code: "A",
    company_id: COMPANY,
  })
  return {
    rows: [
      {
        r: JSON.stringify(
          version === null
            ? { row: row(AFTER), previousVersion: String(BEFORE) }
            : row(Number(version) + 1)
        ),
      },
    ],
  }
}

type Modules = Record<string, ObjectModule<object>>

/** Рантайм, у якому перелік відповідає `list`, а ядра — як база. */
const marking = (
  list: Listed[] | Answer | ((root: string) => Listed[]),
  objectModules: Modules = {},
  override: Override = () => undefined,
  options: { signalMergeThreshold?: number } = {}
) =>
  setup(
    (text, params) => {
      const own = override(text, params)
      if (own !== undefined) return own
      if (text.includes("party_mark_targets")) {
        const given = typeof list === "function" ? list(params[0]!) : list
        return Array.isArray(given)
          ? { rows: given.map((row) => ({ ...row })) }
          : given
      }
      if (text.includes("_lock")) {
        const [, id, version] = params
        return { rows: [{ r: coreRow(id!, Number(version ?? BEFORE)) }] }
      }
      return text.includes("_mark_deletion") ? markCore(params) : undefined
    },
    { catalog: markCatalog, objectModules, ...options }
  )

const mark = (
  id = ROOT,
  expectedVersion = 1,
  value = true,
  object: typeof PARTY | typeof DEAL = PARTY
) =>
  ({
    action: "markDeletion",
    object,
    id,
    expectedVersion,
    mark: value,
  }) satisfies Operation

const markPhase = (
  table: string,
  id: string,
  version: string | null,
  value = "true"
) => [
  context("markDeletion", table, id),
  call(`${table}_mark_deletion`, "$1::uuid, $2::bigint, $3::boolean", [
    id,
    version,
    value,
  ]),
]
/** Замок рядка з `beforeWrite`; `version` `null` — фаза цілі. */
const lockPhase = (table: string, id: string, version: string | null) => [
  context("markDeletion", table, id),
  call(`${table}_lock`, LOCK, ["markDeletion", id, version, null, null]),
]
const listing = (id: string, limit: number, value = "true") => [
  context("markDeletion", "party", id),
  {
    text: 'SELECT object, key FROM "public"."party_mark_targets"($1::uuid, $2::boolean, $3::integer)',
    params: [id, value, String(limit)],
  },
]
const committed = (...phases: object[][]) => [
  ...OPEN,
  ...phases.flat(),
  EPOCH,
  COMMIT,
  { release: false },
]
const rolledBack = (...phases: object[][]) => [
  ...OPEN,
  ...phases.flat(),
  ROLLBACK,
  { release: false },
]
const texts = (calls: Call[]) =>
  calls.flatMap((c) => ("text" in c ? [c.text] : []))
const cores = (calls: Call[], table: string) =>
  calls.flatMap((c) =>
    "text" in c && c.text.includes(`"${table}_mark_deletion"`) ? [c.params] : []
  )

describe("propagation of markDeletion", () => {
  it("runs the root with its hooks, then the list, then one phase per target in the order of the list", async () => {
    const seen: string[] = []
    const watch: ObjectModule<object> = {
      beforeWrite({ ctx, draft }) {
        seen.push(`before ${ctx.object.name} ${ctx.id} ${ctx.mark}`)
        return draft
      },
      onWrite({ ctx, row }) {
        seen.push(
          `after ${ctx.object.name} ${(row as { ref: string }).ref} ${(row as { version: number }).version}`
        )
      },
    }
    const { db, runtime } = await marking(
      [...of(party, CHILD), ...of(deal, DEAL_2, DEAL_1)],
      {
        "Catalog.Deal": watch,
        "Catalog.Party": {
          ...watch,
          async onWrite(input) {
            await watch.onWrite!(input)
            // Фаза хука міняє контекст: перелік мусить поставити свій.
            if (input.ctx.id === ROOT) await input.ctx.run(assign(key(9)))
          },
        },
      }
    )
    const result = await runtime.run(session, mark())
    expect(db.calls).toEqual(
      committed(
        lockPhase("party", ROOT, "1"),
        markPhase("party", ROOT, "1"),
        assignPhase(key(9)),
        // Фаза `ctx.run` хука — не ціль: межі цілей вона не зменшує.
        listing(ROOT, MARK_TARGETS_MAX),
        // Версії ціль не має: її дає замок, і ядро звіряє вже її.
        lockPhase("party", CHILD, null),
        markPhase("party", CHILD, String(BEFORE)),
        lockPhase("deal", DEAL_2, null),
        markPhase("deal", DEAL_2, String(BEFORE)),
        lockPhase("deal", DEAL_1, null),
        markPhase("deal", DEAL_1, String(BEFORE))
      )
    )
    expect(seen).toEqual([
      `before Party ${ROOT} true`,
      `after Party ${ROOT} 2`,
      `before Party ${CHILD} true`,
      `after Party ${CHILD} ${AFTER}`,
      `before Deal ${DEAL_2} true`,
      `after Deal ${DEAL_2} ${AFTER}`,
      `before Deal ${DEAL_1} true`,
      `after Deal ${DEAL_1} ${AFTER}`,
    ])
    // Позиції — лише операції входу; версії кореня — з його фази.
    expect(result.operations).toEqual([
      {
        row: { ref: ROOT, version: 2, code: "A", company: COMPANY },
        previousVersion: 1,
        writtenVersion: 2,
      },
    ])
    expect(
      result.changes.map(({ object, id, version, operation }) => [
        object.name,
        id,
        version,
        operation,
      ])
    ).toEqual([
      ["Party", ROOT, 2, "markDeletion"],
      ["RoleAssignment", expect.any(String), 1, "create"],
      ["Party", CHILD, AFTER, "markDeletion"],
      ["Deal", DEAL_2, AFTER, "markDeletion"],
      ["Deal", DEAL_1, AFTER, "markDeletion"],
    ])
  })

  it("unmarks the targets with the same value", async () => {
    const { db, runtime } = await marking(of(deal, DEAL_1))
    await runtime.run(session, mark(ROOT, 1, false))
    expect(db.calls).toEqual(
      committed(
        markPhase("party", ROOT, "1", "false"),
        listing(ROOT, MARK_TARGETS_MAX, "false"),
        markPhase("deal", DEAL_1, null, "false")
      )
    )
  })

  it("starts no phase for an empty list, and asks no list of a catalog without subordinates", async () => {
    const { db, runtime } = await marking([])
    await runtime.run(session, [mark(), mark(DEAL_1, 1, true, DEAL)])
    expect(db.calls).toEqual(
      committed(
        markPhase("party", ROOT, "1"),
        listing(ROOT, MARK_TARGETS_MAX),
        markPhase("deal", DEAL_1, "1")
      )
    )
  })

  it("spreads from ctx.run(markDeletion), also inside a target phase", async () => {
    const { db, runtime } = await marking(
      (root) => (root === ROOT ? of(deal, DEAL_1) : of(deal, DEAL_2)),
      {
        "Catalog.Client": {
          async onWrite({ ctx }) {
            await ctx.run(mark())
          },
        },
        "Catalog.Deal": {
          async onWrite({ ctx }) {
            if (ctx.id === DEAL_1) await ctx.run(mark(ROOT_2))
          },
        },
      }
    )
    await runtime.run(session, {
      action: "markDeletion",
      object: CLIENT,
      id: key(8),
      expectedVersion: 1,
      mark: true,
    })
    expect(db.calls).toEqual(
      committed(
        markPhase("client", key(8), "1"),
        markPhase("party", ROOT, "1"),
        listing(ROOT, MARK_TARGETS_MAX),
        markPhase("deal", DEAL_1, null),
        markPhase("party", ROOT_2, "1"),
        listing(ROOT_2, MARK_TARGETS_MAX - 1),
        markPhase("deal", DEAL_2, null)
      )
    )
  })

  it("counts every target phase towards the signal merge", async () => {
    const { db, runtime } = await marking(
      of(deal, DEAL_1, DEAL_2),
      {},
      undefined,
      { signalMergeThreshold: 2 }
    )
    await runtime.run(session, mark())
    const order = texts(db.calls).flatMap((text) =>
      text.includes("'merge'")
        ? ["merge"]
        : text.includes("_mark_deletion")
          ? ["core"]
          : text.includes("signal_invalidate")
            ? ["invalidate"]
            : []
    )
    expect(order).toEqual(["core", "core", "merge", "core", "invalidate"])
  })

  it("refuses a list of another shape", async () => {
    const { db, runtime, log } = await marking([
      { object: deal.id, key: "not a key" },
    ])
    expect(await failureOf(runtime.run(session, mark()))).toStrictEqual({
      code: "command.internal",
      fate: "not_applied",
    })
    expect(cores(db.calls, "deal")).toEqual([])
    // Оператору — функція переліку, а не «рядок ядра», і без значень.
    const [record, ...rest] = recordsOf(log)
    expect(rest).toEqual([])
    expect(record!.event.code).toBe("runtime.save-shape-mismatch")
    expect(record!.cause!.message).toContain("party_mark_targets")
    expect(JSON.stringify(record)).not.toContain("not a key")
  })
})

describe("versions of target phases", () => {
  // `docs/architecture/posting.md` «Операції й пакет»: група й рядок, вибрані разом, інакше завжди давали б конфлікт.
  it.each([
    ["the version before the mark moves on", BEFORE, String(AFTER)],
    ["another version goes to the core as is", BEFORE - 1, String(BEFORE - 1)],
  ])("a later operation over a target: %s", async (_, own, sent) => {
    const { db, runtime } = await marking(of(deal, DEAL_1))
    await runtime.run(session, [mark(), mark(DEAL_1, own, true, DEAL)])
    expect(cores(db.calls, "deal")).toEqual([
      [DEAL_1, null, "true"],
      [DEAL_1, sent, "true"],
    ])
  })

  // Версію «до» цілі з хуком дає замок, а не відповідь ядра: та сама пара.
  it.each([
    ["the version before the mark moves on", BEFORE, String(AFTER)],
    ["another version goes to the lock as is", BEFORE - 1, String(BEFORE - 1)],
  ])(
    "a later operation over a target with beforeWrite: %s",
    async (_, own, sent) => {
      const { db, runtime } = await marking(of(deal, DEAL_1), {
        "Catalog.Deal": { beforeWrite: ({ draft }) => draft },
      })
      await runtime.run(session, [mark(), mark(DEAL_1, own, true, DEAL)])
      const locks = db.calls.flatMap((c) =>
        "text" in c && c.text.includes('"deal_lock"') ? [c.params[2]] : []
      )
      expect(locks).toEqual([null, sent])
      expect(cores(db.calls, "deal")).toEqual([
        [DEAL_1, String(BEFORE), "true"],
        [DEAL_1, sent, "true"],
      ])
    }
  )

  // Поза згорткою (`inChain`): ціль з ядром `delete` дає лише довідник
  // членства, тож шлях видалення тримає порт-фейк, а публікацію — ще й база.
  it.each([
    ["the version before the mark moves on", BEFORE, String(AFTER)],
    ["another version goes to the core as is", BEFORE - 1, String(BEFORE - 1)],
  ])("a later delete of a target: %s", async (_, own, sent) => {
    const { db, runtime } = await marking(of(deal, DEAL_1))
    await runtime.run(session, [
      mark(),
      { action: "delete", object: DEAL, id: DEAL_1, expectedVersion: own },
    ])
    expect(
      db.calls.flatMap((c) =>
        "text" in c && c.text.includes('"deal_delete"') ? [c.params] : []
      )
    ).toEqual([[DEAL_1, sent]])
  })

  it("refuses an operation without a version before the database", async () => {
    const { db, runtime } = await marking(of(deal, DEAL_1))
    const versionless = {
      action: "markDeletion",
      object: PARTY,
      id: ROOT,
      mark: true,
    } satisfies Operation
    expect(await failureOf(runtime.run(session, versionless))).toStrictEqual({
      code: "command.invalid",
      path: "expectedVersion",
      pathKind: "structural",
      object: PARTY,
      fate: "not_applied",
    })
    expect(db.calls).toEqual([])
  })

  it("the phase itself refuses an operation without a version", async () => {
    const db = fakeDatabase({
      query: (text, params) =>
        text.includes("_mark_deletion")
          ? markCore(params)
          : answer(text, markCatalog, params),
    })
    const state = {
      database: db.database,
      catalog: markCatalog,
      objectModules: {},
      maxAttempts: 1,
      budgetMs: 60_000,
      lockTimeoutMs: 5_000,
      signalMergeThreshold: 1_000,
    } as unknown as RuntimeState
    const op: PreparedOperation = {
      action: "markDeletion",
      object: DEAL,
      id: DEAL_1,
      mark: true,
      reconciliation: "version",
    }
    const sum = await inCall(recordingSink(), () =>
      inTransaction(
        state,
        "write",
        { claims: "{}" as ClaimsText, role: "command" },
        (tx) => runPhase(tx, op)
      )
    )
    expect(sum).toHaveProperty("terminal.failure.error", {
      code: "command.invalid",
      path: "expectedVersion",
      pathKind: "structural",
      object: DEAL,
    })
    expect(cores(db.calls, "deal")).toEqual([])
  })

  it("refuses a core that does not return the version before the mark", async () => {
    const { runtime, log } = await marking(
      of(deal, DEAL_1),
      {},
      (text, params) =>
        text.includes("deal_mark_deletion")
          ? {
              rows: [
                {
                  r: JSON.stringify({
                    id: params[0],
                    version: AFTER,
                    code: "A",
                    company_id: COMPANY,
                  }),
                },
              ],
            }
          : undefined
    )
    expect(await failureOf(runtime.run(session, mark()))).toStrictEqual({
      code: "command.internal",
      fate: "not_applied",
    })
    expect(recordsOf(log).map(({ event }) => event.code)).toContain(
      "runtime.save-shape-mismatch"
    )
  })
})

describe("the limit of targets and of spawned phases", () => {
  const TOO_MANY = {
    code: "command.invalid",
    reason: "subordinates-too-many",
    fate: "not_applied",
  }
  const deals = (count: number, from = 100) =>
    of(deal, ...Array.from({ length: count }, (_, i) => key(from + i)))
  const onClient = {
    action: "markDeletion",
    object: CLIENT,
    id: key(8),
    expectedVersion: 1,
    mark: true,
  } satisfies Operation
  /** Хук, що породжує `count` фаз `ctx.run`, які цілями не є. */
  const spawning = async (ctx: HookContext, count: number) => {
    for (let i = 0; i < count; i++) await ctx.run(assign(key(9)))
  }
  /** `p_limit` кожного переліку за порядком викликів. */
  const limits = (calls: Call[]) =>
    calls.flatMap((c) =>
      "text" in c && c.text.includes("party_mark_targets") ? [c.params[2]] : []
    )
  /** Відмова до першої зміни цілі: жодного ядра `Deal`. */
  const refusedBeforeTargets = async (
    { db, runtime }: Awaited<ReturnType<typeof marking>>,
    input: Operation
  ) => {
    expect(await failureOf(runtime.run(session, input))).toStrictEqual(TOO_MANY)
    expect(cores(db.calls, "deal")).toEqual([])
    expect(db.calls.slice(-2)).toEqual([ROLLBACK, { release: false }])
  }

  it("accepts 50 targets and refuses 51 before the first of them", async () => {
    const accepted = await marking(deals(50))
    const { changes } = await accepted.runtime.run(session, mark())
    expect(changes).toHaveLength(51)
    await refusedBeforeTargets(await marking(deals(51)), mark())
  })

  it("two roots of one batch share the limit", async () => {
    const both = (second: number) =>
      marking((root) => (root === ROOT ? deals(30) : deals(second, 200)))
    const accepted = await both(20)
    const { changes } = await accepted.runtime.run(session, [
      mark(ROOT),
      mark(ROOT_2),
    ])
    expect(changes).toHaveLength(52)
    expect(limits(accepted.db.calls)).toEqual(["50", "20"])
    const refused = await both(21)
    expect(
      await failureOf(refused.runtime.run(session, [mark(ROOT), mark(ROOT_2)]))
    ).toStrictEqual(TOO_MANY)
    // Цілі другого кореня не почато.
    expect(cores(refused.db.calls, "deal")).toHaveLength(30)
  })

  // Фази `ctx.run` одного хука йдуть по черзі, хоч хук і почав їх разом.
  it("two ctx.run(markDeletion) started together share the limit: the second gets the rest", async () => {
    const parallel = (each: number) =>
      marking((root) => deals(each, root === ROOT ? 100 : 200), {
        "Catalog.Client": {
          async onWrite({ ctx }) {
            await Promise.all([ctx.run(mark(ROOT)), ctx.run(mark(ROOT_2))])
          },
        },
      })
    const accepted = await parallel(25)
    const { changes } = await accepted.runtime.run(session, onClient)
    expect(changes).toHaveLength(53)

    const refused = await parallel(26)
    expect(
      await failureOf(refused.runtime.run(session, onClient))
    ).toStrictEqual(TOO_MANY)
    expect(limits(refused.db.calls)).toEqual(["50", "24"])
    expect(refused.db.calls.slice(-2)).toEqual([ROLLBACK, { release: false }])
  })

  // Ліки окремі: тут цілей разом 40, а фаз — понад `BATCH_MAX`.
  it("targets also count as spawned phases, and the smaller remainder is p_limit", async () => {
    const parallel = (each: number) =>
      marking((root) => deals(each, root === ROOT ? 100 : 200), {
        "Catalog.Client": {
          async onWrite({ ctx }) {
            await spawning(ctx, BATCH_MAX - 40)
            await Promise.all([ctx.run(mark(ROOT)), ctx.run(mark(ROOT_2))])
          },
        },
      })
    const accepted = await parallel(19)
    await accepted.runtime.run(session, onClient)
    const refused = await parallel(20)
    expect(
      await failureOf(refused.runtime.run(session, onClient))
    ).toStrictEqual(TOO_MANY)
    expect(limits(refused.db.calls)).toEqual(["38", "18"])
  })

  it("after the targets ctx.run has only the rest of BATCH_MAX", async () => {
    const after = async (count: number) => {
      const { runtime } = await marking(deals(50), {
        "Catalog.Client": {
          onWrite: ({ ctx }) => spawning(ctx, count),
        },
      })
      return runtime.run(session, [mark(), onClient])
    }
    expect((await after(BATCH_MAX - 50)).changes).toHaveLength(BATCH_MAX + 2)
    expect(await failureOf(after(BATCH_MAX - 49))).toStrictEqual({
      code: "command.depth",
      reason: "phases",
      fate: "not_applied",
    })
  })
})

const refused = (error: object): Answer => ({ error })
const FORBIDDEN = (detail: string) =>
  refused({ code: "42501", message: "command.forbidden", detail })

describe("a refusal of the list", () => {
  it.each([
    [
      "a target without the right",
      FORBIDDEN("subordinate"),
      {
        code: "command.forbidden",
        reason: "subordinate",
        operation: "markDeletion",
      },
    ],
    [
      "more targets than the limit",
      refused({
        code: "22023",
        message: "command.invalid",
        detail: "subordinates-too-many",
      }),
      { code: "command.invalid", reason: "subordinates-too-many" },
    ],
  ])("%s: no target phase and no hook of it", async (_, list, error) => {
    const hooks: string[] = []
    const { db, runtime } = await marking(list, {
      "Catalog.Deal": {
        beforeWrite({ ctx, draft }) {
          hooks.push(ctx.id)
          return draft
        },
      },
    })
    expect(await failureOf(runtime.run(session, mark()))).toStrictEqual({
      ...error,
      fate: "not_applied",
    })
    expect(hooks).toEqual([])
    expect(db.calls).toEqual(
      rolledBack(markPhase("party", ROOT, "1"), listing(ROOT, MARK_TARGETS_MAX))
    )
  })

  // Стара збірка хоста над новою базою.
  it.each([
    ["is not in the host catalog", key(77)],
    ["has no markDeletion in the host catalog", unmarkable.id],
  ])(
    "a target whose object %s refuses the command before any target phase",
    async (_, object) => {
      const { db, runtime, log } = await marking([
        ...of(deal, DEAL_1),
        { object, key: DEAL_2 },
      ])
      expect(await failureOf(runtime.run(session, mark()))).toStrictEqual({
        code: "command.internal",
        fate: "not_applied",
      })
      expect(db.calls).toEqual(
        rolledBack(
          markPhase("party", ROOT, "1"),
          listing(ROOT, MARK_TARGETS_MAX)
        )
      )
      const [record, ...rest] = recordsOf(log)
      expect(rest).toEqual([])
      expect(record!.event).toMatchObject({
        name: "runtime.database-error",
        code: "runtime.mark-target-unknown",
        object,
      })
      expect(record!.cause!.message).toContain(
        "Deploy the application build with the new metadata catalog"
      )
      expect(JSON.stringify(record)).not.toContain(DEAL_2)
    }
  )
})

type HookCase = (ctx: HookContext | PostingContext) => unknown

describe("a refusal inside a target phase", () => {
  /** Відмова останньої цілі: перша вже пройшла. */
  const TARGETS = of(deal, DEAL_1, DEAL_2)
  const last = (params: readonly (string | null)[]) => params[0] === DEAL_2

  const fails = async (
    options: { core?: Answer; hook?: HookCase; draft?: object },
    override: Override = () => undefined
  ) => {
    const env = await marking(
      TARGETS,
      {
        "Catalog.Deal": {
          beforeWrite: ({ ctx, draft }) =>
            ctx.id === DEAL_2 && options.draft !== undefined
              ? options.draft
              : draft,
          async onWrite({ ctx }) {
            if (ctx.id === DEAL_2) await options.hook?.(ctx)
          },
        },
      },
      (text, params) =>
        options.core !== undefined &&
        text.includes("deal_mark_deletion") &&
        last(params)
          ? options.core
          : override(text, params)
    )
    return { ...env, error: await failureOf(env.runtime.run(session, mark())) }
  }

  const coreOf = (error: object) => ({ core: refused(error) })
  const forbidden = { code: "command.forbidden", reason: "subordinate" }
  const nestedRights =
    (detail: string): Override =>
    (text) =>
      text.includes("rights_role_") ? FORBIDDEN(detail) : undefined
  const RIGHTS_ROW = { action: "create" as const, object: RIGHTS, id: key(9) }

  // Публічна помилка — рівно `code` і `reason` (і доля на виході `run`);
  // первинні `code` і `reason` — у журналі.
  it.each<
    [
      string,
      Parameters<typeof fails>,
      { code: string; reason?: string },
      { code: string; reason?: string },
    ]
  >([
    [
      "no right in the core",
      [{ core: FORBIDDEN("no-right") }],
      forbidden,
      { code: "command.forbidden", reason: "no-right" },
    ],
    [
      "a new carrier without the right",
      [{ core: FORBIDDEN("new-carrier") }],
      forbidden,
      { code: "command.forbidden", reason: "new-carrier" },
    ],
    [
      "RLS",
      [
        coreOf({
          code: "42501",
          message: "new row violates row-level security",
        }),
      ],
      forbidden,
      { code: "command.forbidden", reason: "rls" },
    ],
    [
      "a conflict with the current version",
      [
        coreOf({
          code: "P0001",
          message: "command.conflict",
          detail: "version",
          hint: "9",
        }),
      ],
      { code: "command.conflict", reason: "version" },
      { code: "command.conflict", reason: "version" },
    ],
    [
      "a predefined row",
      [
        coreOf({
          code: "22023",
          message: "command.invalid",
          detail: "predefined",
        }),
      ],
      { code: "command.invalid", reason: "predefined" },
      { code: "command.invalid", reason: "predefined" },
    ],
    [
      "a column of the target row",
      [coreOf({ code: "22023", message: "command.invalid", detail: "code" })],
      { code: "command.invalid" },
      { code: "command.invalid" },
    ],
    [
      "ctx.reject with a path",
      [{ hook: (ctx) => ctx.reject("deal.closed", { path: "code" }) }],
      { code: "command.rejected", reason: "deal.closed" },
      { code: "command.rejected", reason: "deal.closed" },
    ],
    [
      "ctx.reject with the word of a rights refusal",
      [{ hook: (ctx) => ctx.reject("no-right") }],
      { code: "command.rejected", reason: "no-right" },
      { code: "command.rejected", reason: "no-right" },
    ],
    [
      "ctx.read without the right",
      [
        { hook: (ctx) => ctx.read({ object: CLIENT, id: key(9) }) },
        (text) =>
          text.includes('FROM "public"."client"')
            ? refused({ code: "42501", message: "permission denied for table" })
            : undefined,
      ],
      forbidden,
      { code: "command.forbidden", reason: "rls" },
    ],
    [
      "ctx.read of an unknown attribute",
      [
        {
          hook: (ctx) =>
            ctx.read({
              object: CLIENT,
              where: { attribute: "nope", op: "eq", value: 1 },
              limit: 1,
            }),
        },
      ],
      { code: "command.invalid" },
      { code: "command.invalid" },
    ],
    [
      "a foreign key of the draft",
      [{ draft: { values: { code: "B" } } }],
      { code: "command.invalid" },
      { code: "command.invalid" },
    ],
    [
      "a nested ctx.run without the right",
      [
        { hook: (ctx) => ctx.run({ ...RIGHTS_ROW, values: { code: "R" } }) },
        nestedRights("no-right"),
      ],
      forbidden,
      { code: "command.forbidden", reason: "no-right" },
    ],
    [
      "an invalid input of a nested ctx.run",
      [{ hook: (ctx) => ctx.run({ ...RIGHTS_ROW, values: { nope: 1 } }) }],
      { code: "command.invalid" },
      { code: "command.invalid" },
    ],
    [
      "a second refusal after a caught one: the first decides, one event",
      [
        {
          hook: (ctx) => {
            try {
              ctx.reject("deal.first")
            } catch {
              ctx.reject("deal.second")
            }
          },
        },
      ],
      { code: "command.rejected", reason: "deal.first" },
      { code: "command.rejected", reason: "deal.first" },
    ],
    [
      "a refusal the hook has caught",
      [
        {
          hook: async (ctx) => {
            await ctx
              .run({ ...RIGHTS_ROW, values: { code: "R" } })
              .catch(() => undefined)
          },
        },
        nestedRights("no-right"),
      ],
      forbidden,
      { code: "command.forbidden", reason: "no-right" },
    ],
  ])("%s", async (_, args, error, primary) => {
    const { error: thrown, db, log } = await fails(...args)
    expect(thrown).toStrictEqual({ ...error, fate: "not_applied" })
    // Перша ціль відбулась, а команда відкочена.
    expect(cores(db.calls, "deal")[0]).toEqual([DEAL_1, String(BEFORE), "true"])
    expect(texts(db.calls)).not.toContain("COMMIT")
    expect(db.calls.slice(-2)).toEqual([ROLLBACK, { release: false }])

    const records = recordsOf(log)
    expect(
      records.map(({ event }) => ({
        name: event.name,
        severity: event.severity,
        attempt: event.attempt,
        object: event.object,
        phase: event.phase,
        code: event.code,
        ...(event.reason === undefined ? {} : { reason: event.reason }),
      }))
    ).toStrictEqual([
      {
        name: "runtime.target-refused",
        severity: "warn",
        attempt: 1,
        object: deal.id,
        // Корінь — 0, перша ціль — 1.
        phase: 2,
        ...primary,
      },
    ])
    expect(JSON.stringify(records)).not.toContain(DEAL_2)
  })

  it.each([
    ["no right", FORBIDDEN("no-right"), forbidden],
    [
      "another version",
      refused({
        code: "P0001",
        message: "command.conflict",
        detail: "version",
        hint: "9",
      }),
      { code: "command.conflict", reason: "version" },
    ],
  ])(
    "a refusal of the lock (%s) gives code and reason only, before the hook of the target",
    async (_, answer, error) => {
      const hooks: string[] = []
      const { db, runtime } = await marking(
        TARGETS,
        {
          "Catalog.Deal": {
            beforeWrite({ ctx, draft }) {
              hooks.push(ctx.id)
              return draft
            },
          },
        },
        (text, params) =>
          text.includes("deal_lock") && params[1] === DEAL_2
            ? answer
            : undefined
      )
      expect(await failureOf(runtime.run(session, mark()))).toStrictEqual({
        ...error,
        fate: "not_applied",
      })
      expect(hooks).toEqual([DEAL_1])
      expect(cores(db.calls, "deal")).toHaveLength(1)
    }
  )

  // Код — той самий, що в `problems`: іншого дріт не несе, а в журнал він ніс би
  // дані рядка.
  it("ctx.reject with a code outside its grammar is an anomaly of the hook", async () => {
    const { error, log } = await fails({
      hook: (ctx) => ctx.reject("борг клієнта"),
    })
    expect(error).toStrictEqual({
      code: "command.internal",
      fate: "not_applied",
    })
    const records = recordsOf(log)
    expect(records.map(({ event }) => [event.name, event.code])).toStrictEqual([
      ["runtime.target-refused", "command.internal"],
      ["runtime.hook-error", undefined],
    ])
    expect(records[1]!.cause!.message).toContain("reject-code")
    expect(JSON.stringify(records)).not.toContain("борг")
  })

  it("the root keeps the full error of its own hook", async () => {
    const { runtime, log } = await marking(TARGETS, {
      "Catalog.Party": {
        onWrite: ({ ctx }) => ctx.reject("party.closed", { path: "code" }),
      },
    })
    expect(await failureOf(runtime.run(session, mark()))).toStrictEqual({
      code: "command.rejected",
      reason: "party.closed",
      operation: "markDeletion",
      problems: [{ code: "party.closed", path: "code" }],
      object: PARTY,
      fate: "not_applied",
    })
    expect(log).not.toHaveBeenCalled()
  })

  it("an operation after the propagation keeps its full error", async () => {
    const { runtime } = await marking(of(deal, DEAL_1), {
      "Catalog.Client": {
        onWrite: ({ ctx }) => ctx.reject("client.closed", { path: "code" }),
      },
    })
    expect(
      await failureOf(
        runtime.run(session, [mark(), { ...mark(key(8)), object: CLIENT }])
      )
    ).toStrictEqual({
      code: "command.rejected",
      reason: "client.closed",
      operation: "markDeletion",
      problems: [{ code: "client.closed", path: "code" }],
      object: CLIENT,
      fate: "not_applied",
    })
  })

  it("a deadlock of a target phase repeats the whole transaction", async () => {
    let deadlocks = 0
    const { db, runtime, log } = await marking(TARGETS, {}, (text, params) =>
      text.includes("deal_mark_deletion") && last(params) && deadlocks++ === 0
        ? refused({ code: "40P01", message: "deadlock detected" })
        : undefined
    )
    const { changes } = await runtime.run(session, mark())
    expect(changes.map(({ id }) => id)).toEqual([ROOT, DEAL_1, DEAL_2])
    expect(
      texts(db.calls).filter((t) => t === "COMMIT" || t === "ROLLBACK")
    ).toEqual(["ROLLBACK", "COMMIT"])
    // Команда вдалась: події про відмову цілі немає.
    expect(log).not.toHaveBeenCalled()
  })

  it("a lost connection of a target phase is destroyed", async () => {
    const { error, db } = await fails(
      coreOf({ code: "57P01", message: "terminating connection" })
    )
    expect(error).toStrictEqual({
      code: "command.unavailable",
      fate: "not_applied",
    })
    expect(db.calls.at(-1)).toEqual({ release: true })
  })

  // Відмова, яку попросило саме тіло, лишається «попрошеною» й після
  // зведення: без цього пізня дія зникла б із журналу.
  it.each<[string, HookCase]>([
    ["ctx.reject", (ctx) => ctx.reject("deal.closed")],
    // Хук перехопив відмову кадру команди: далі її несе `callHook`.
    ["a nested runtime call", () => nested()],
  ])("%s keeps the late action in the journal", async (_, hook) => {
    let kept: HookContext | undefined
    const { log } = await fails(
      {
        hook: (ctx) => {
          kept = ctx as HookContext
          return hook(ctx)
        },
      },
      (text) => {
        if (text === "ROLLBACK") {
          void kept!.read({ object: CLIENT, id: key(9) }).catch(() => undefined)
        }
        return undefined
      }
    )
    expect(recordsOf(log).map(({ event }) => event.name)).toEqual([
      "runtime.target-refused",
      "runtime.late-action",
      "runtime.hook-error",
    ])
  })
  const nested = async () => {
    const { runtime } = await setup()
    await runtime.run(session, mark()).catch(() => undefined)
  }
})
