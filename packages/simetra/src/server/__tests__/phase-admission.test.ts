import {
  runtimeCatalogSchema,
  type BeforeWriteContext,
  type HookContext,
  type HookOperation,
  type ObjectModule,
  type Operation,
} from "simetra/model"
import { describe, expect, it } from "vitest"
import { recordsOf } from "./diagnostics-support"
import { failureOf } from "./fake-database"
import {
  COMPANY,
  ID,
  OTHER,
  PAGE,
  pageCatalog,
  region,
  rootCatalog,
} from "./fixtures"
import {
  CLIENT,
  COMMIT,
  EPOCH,
  LOCK,
  OPEN,
  ROLLBACK,
  TICKET,
  admitCreate,
  call,
  context,
  coreRow,
  create,
  createOrganization,
  session,
  setup,
  type Override,
} from "./harness"

/*
 * Перша дія фази (ADR-0204): перед кодом застосунку база судить право, а наявний
 * рядок іще й замикає. Unit бачить порядок операторів; що саме відмовляє ядро,
 * доводять DB-тести.
 */

type Modules = Record<string, ObjectModule<object>>

const THIRD = "55555555-5555-4555-8555-555555555555"
const MARK = "secret-value"
const DONE = [EPOCH, COMMIT, { release: false }]
const REFUSED = [ROLLBACK, { release: false }]

const page = { object: PAGE, id: ID, expectedVersion: 3 }
const CHANGES: [Operation, string, (string | null)[]][] = [
  [
    { ...page, action: "update", values: { code: "B" } },
    "page_save",
    ["update", ID, "3", null, '{"id","code"}'],
  ],
  [
    { ...page, action: "markDeletion", mark: true },
    "page_mark_deletion",
    ["markDeletion", ID, "3", null, null],
  ],
  [
    { ...page, action: "publish" },
    "page_publish",
    ["publish", ID, "3", null, null],
  ],
  [
    { ...page, action: "unpublish" },
    "page_unpublish",
    ["unpublish", ID, "3", null, null],
  ],
]
const changes = CHANGES.map(
  ([op, core, lock]) => [op.action, op, core, lock] as const
)

const noRight = {
  error: { code: "42501", message: "command.forbidden", detail: "no-right" },
}
/** Рядок сторінки: замок бачить версію 3, а ядро лишає 4. */
const pageRow: Override = (text) =>
  text.includes('"page_')
    ? { rows: [{ r: coreRow(ID, text.includes("_lock") ? 3 : 4) }] }
    : undefined
const onPages = (objectModules: Modules, override: Override = pageRow) =>
  setup(override, { catalog: pageCatalog, objectModules })
const textsOf = (calls: readonly unknown[]) =>
  (calls as { text?: string }[]).flatMap(({ text }) =>
    text === undefined ? [] : [text]
  )

describe("the first action of a phase", () => {
  it.each(changes)(
    "%s without beforeWrite goes straight to the core",
    async (_, op, core) => {
      const { db, runtime } = await onPages({
        "Catalog.Page": { onWrite() {} },
        // Хук іншого об'єкта цій фазі замка не додає.
        "Catalog.Client": { beforeWrite: ({ draft }) => draft },
      })
      const { operations } = await runtime.run(session, op)
      expect(db.calls).toEqual([
        ...OPEN,
        context(op.action, "page", ID),
        expect.objectContaining({
          text: expect.stringContaining(`"${core}"`) as string,
        }),
        ...DONE,
      ])
      expect(operations).toMatchObject([
        { previousVersion: 3, writtenVersion: 4 },
      ])
    }
  )

  it.each(changes)(
    "%s with beforeWrite locks the row before the hook",
    async (_, op, core, lock) => {
      let before = -1
      const { db, runtime } = await onPages({
        "Catalog.Page": {
          beforeWrite({ draft }) {
            before = db.calls.length
            return draft
          },
        },
      })
      const { operations } = await runtime.run(session, op)
      const phase = [
        context(op.action, "page", ID),
        call("page_lock", LOCK, lock),
      ]
      expect(db.calls).toEqual([
        ...OPEN,
        ...phase,
        context(op.action, "page", ID),
        expect.objectContaining({
          text: expect.stringContaining(`"${core}"`) as string,
        }),
        ...DONE,
      ])
      expect(before).toBe(OPEN.length + phase.length)
      expect(operations).toMatchObject([
        { previousVersion: 3, writtenVersion: 4 },
      ])
    }
  )

  it.each([
    ...changes.map(([action, op]) => [action, op] as const),
    ["create", { ...create, object: PAGE }] as const,
  ])("%s without the right runs no hook and no core", async (action, op) => {
    const seen: string[] = []
    const { db, runtime } = await onPages(
      {
        "Catalog.Page": {
          beforeWrite({ draft }) {
            seen.push("beforeWrite")
            return draft
          },
        },
      },
      (text) => (/_(lock|admit)"\(/.test(text) ? noRight : pageRow(text, []))
    )
    expect(await failureOf(runtime.run(session, op))).toEqual({
      code: "command.forbidden",
      reason: "no-right",
      operation: action,
      fate: "not_applied",
    })
    expect(seen).toEqual([])
    expect(textsOf(db.calls).filter((t) => t.endsWith("AS r"))).toHaveLength(
      action === "create" ? 0 : 1
    )
    expect(db.calls.slice(-2)).toEqual(REFUSED)
  })

  it.each(["Catalog.Organization", "Catalog.OrgMember"])(
    "a root create is judged once, before the hook of %s",
    async (key) => {
      const seen: string[] = []
      const { db, runtime } = await setup(
        (text) => (text.includes("_admit") ? noRight : undefined),
        {
          catalog: rootCatalog,
          objectModules: {
            [key]: {
              beforeWrite({ draft }) {
                seen.push(key)
                return draft
              },
            },
          },
        }
      )
      expect(
        await failureOf(runtime.run(session, createOrganization))
      ).toMatchObject({ code: "command.forbidden", reason: "no-right" })
      expect(seen).toEqual([])
      expect(db.calls).toEqual([
        ...OPEN,
        // Скоупу ще немає: право судять на корінь, а не на членство.
        admitCreate("organization", null),
        ...REFUSED,
      ])
    }
  )
})

describe("the scope of a new row", () => {
  const noScope = (values: object): Operation => ({
    action: "create",
    object: CLIENT,
    id: ID,
    values: { code: "A", ...values },
  })
  const refusal = {
    code: "command.invalid",
    path: "company",
    pathKind: "attribute",
    object: CLIENT,
    fate: "not_applied",
  }

  it.each<[string, object, Modules]>([
    ["absent", {}, {}],
    ["null", { company: null }, {}],
    [
      "absent, though a hook would give it",
      {},
      {
        "Catalog.Client": {
          beforeWrite: ({ draft }) => ({
            values: { ...draft.values, company: COMPANY },
          }),
        },
      },
    ],
  ])("%s: refused before the database", async (_, values, objectModules) => {
    const { db, runtime } = await setup(undefined, { objectModules })
    expect(await failureOf(runtime.run(session, noScope(values)))).toEqual(
      refusal
    )
    expect(db.calls).toEqual([])
  })

  it("is not asked of a scope root and of an object without a scope", async () => {
    const catalog = runtimeCatalogSchema.parse({
      ...rootCatalog,
      objects: [...rootCatalog.objects, region],
    })
    const { runtime } = await setup(
      (text) =>
        text.includes("region_save")
          ? { rows: [{ r: JSON.stringify({ id: ID, version: 1 }) }] }
          : text.includes("_create_root")
            ? {
                rows: [
                  {
                    r: JSON.stringify({
                      root: { id: ID, version: 1 },
                      member: {
                        id: OTHER,
                        version: 1,
                        org_id: ID,
                        user_id: OTHER,
                      },
                    }),
                  },
                ],
              }
            : undefined,
      { catalog }
    )
    await runtime.run(session, createOrganization)
    const { changes } = await runtime.run(session, {
      action: "create",
      object: { kind: "Catalog", name: "Region" },
      id: ID,
      values: { code: "A" },
    })
    expect(changes).toHaveLength(1)
  })
})

const ticket = (id = OTHER, code = "R"): HookOperation => ({
  action: "create",
  object: TICKET,
  id,
  values: { code, company: COMPANY },
})
const ticketCore: Override = (text, params) =>
  text.includes('"ticket_save"')
    ? {
        rows: [
          { r: coreRow((JSON.parse(params[0]!) as { id: string }).id, 1) },
        ],
      }
    : undefined
/** Ключі рядків, які дійшли до ядра `Ticket`, за порядком. */
const ticketsOf = (calls: readonly unknown[]) =>
  (calls as { text?: string; params?: string[] }[]).flatMap((c) =>
    c.text?.includes('"ticket_save"')
      ? [(JSON.parse(c.params![0]!) as { id: string; code: string }).id]
      : []
  )

describe("beforeWrite only reads", () => {
  const idOf = (name: string) =>
    rootCatalog.objects.find((o) => o.name === name)!.id
  const writes: [string, (ctx: HookContext) => unknown, string][] = [
    [
      "run",
      (ctx) => ctx.run(ticket(OTHER, MARK.slice(0, 10))),
      "a batch whose first operation creates it",
    ],
    ["afterCommit", (ctx) => ctx.afterCommit(() => MARK), "onWrite"],
  ]

  it.each(writes)(
    "its own ctx.%s fails the command, also when the hook catches the refusal",
    async (method, write, fix) => {
      const { db, runtime, log } = await setup(ticketCore, {
        objectModules: {
          "Catalog.Client": {
            async beforeWrite({ ctx, draft }) {
              try {
                await write(ctx as HookContext)
              } catch {
                // Перехоплена відмова однаково закриває команду.
              }
              return draft
            },
          },
        },
      })
      expect(await failureOf(runtime.run(session, create))).toEqual({
        code: "command.internal",
        fate: "not_applied",
      })
      expect(db.calls).toEqual([...OPEN, admitCreate("client"), ...REFUSED])
      const [record, ...rest] = recordsOf(log)
      expect(rest).toEqual([])
      expect(record!.event).toMatchObject({
        name: "runtime.hook-error",
        object: idOf("Client"),
        phase: 0,
      })
      const { message } = record!.cause!
      expect(message).toMatch(/^before-write-reads: /)
      expect(message).toContain(`ctx.${method}`)
      expect(message).toContain("Catalog.Client")
      expect(message).toContain(fix)
      expect(JSON.stringify(record)).not.toContain(MARK.slice(0, 10))
    }
  )

  // Судить кадр: `ctx` зовнішнього `onWrite` писати вміє, але зараз іде
  // `beforeWrite` вкладеного об'єкта.
  it.each(writes)(
    "ctx.%s kept from an outer onWrite is refused while a nested beforeWrite runs",
    async (_, write) => {
      let outer: HookContext | undefined
      const { db, runtime, log } = await setup(ticketCore, {
        objectModules: {
          "Catalog.Client": {
            async onWrite({ ctx }) {
              outer = ctx
              await ctx.run(ticket(THIRD))
            },
          },
          "Catalog.Ticket": {
            async beforeWrite({ draft }) {
              await write(outer!)
              return draft
            },
          },
        },
      })
      expect(await failureOf(runtime.run(session, create))).toEqual({
        code: "command.internal",
        fate: "not_applied",
      })
      expect(ticketsOf(db.calls)).toEqual([])
      // Подія називає хук, що писав, а не той, чий це `ctx`.
      expect(recordsOf(log)[0]!.event).toMatchObject({
        name: "runtime.hook-error",
        object: idOf("Ticket"),
        phase: 1,
      })
    }
  )

  it("a refused ctx.run waits for no phase already in the queue", async () => {
    let outer: HookContext | undefined
    const order: string[] = []
    const { runtime } = await setup(ticketCore, {
      objectModules: {
        "Catalog.Client": {
          async onWrite({ ctx }) {
            outer = ctx
            await Promise.all([ctx.run(ticket(THIRD)), ctx.run(ticket())])
          },
        },
        "Catalog.Ticket": {
          async beforeWrite({ draft }) {
            await outer!.run(ticket()).catch(() => order.push("refused"))
            order.push("hook ends")
            return draft
          },
        },
      },
    })
    await failureOf(runtime.run(session, create))
    expect(order).toEqual(["refused", "hook ends"])
  })

  it("has neither method in its type", () => {
    const never = (ctx: BeforeWriteContext) => [
      // @ts-expect-error `run` є лише в подіях після ядра
      ctx.run,
      // @ts-expect-error `afterCommit` є лише в подіях після ядра
      ctx.afterCommit,
    ]
    expect(never).toBeTypeOf("function")
  })
})

describe("the queue of ctx.run", () => {
  const onClient = (onWrite: ObjectModule<object>["onWrite"], rest = {}) =>
    setup(ticketCore, {
      objectModules: { "Catalog.Client": { onWrite }, ...rest },
    })

  it("a phase takes the operation as it was at the call", async () => {
    const { db, runtime } = await onClient(async ({ ctx }) => {
      const second = ticket(THIRD) as { id: string } & HookOperation
      const started = [ctx.run(ticket()), ctx.run(second)]
      second.id = ID
      await Promise.all(started)
    })
    await runtime.run(session, create)
    expect(ticketsOf(db.calls)).toEqual([OTHER, THIRD])
  })

  it("a refused phase stops those after it", async () => {
    const seen: string[] = []
    const { db, runtime } = await onClient(
      async ({ ctx }) => {
        await Promise.allSettled([ctx.run(ticket()), ctx.run(ticket(THIRD))])
      },
      {
        "Catalog.Ticket": {
          onWrite({ ctx }: { ctx: HookContext }) {
            seen.push(ctx.id)
            ctx.reject("busy")
          },
        },
      }
    )
    expect(await failureOf(runtime.run(session, create))).toMatchObject({
      code: "command.rejected",
      reason: "busy",
    })
    expect(seen).toEqual([OTHER])
    expect(ticketsOf(db.calls)).toEqual([OTHER])
  })

  // Черга на `ctx`, а не на кадр: фаза чекала б на себе саму.
  it("a nested hook that calls the ctx of the outer one does not wait for itself", async () => {
    let outer: HookContext | undefined
    const { db, runtime } = await onClient(
      async ({ ctx }) => {
        outer = ctx
        await ctx.run(ticket())
      },
      {
        "Catalog.Ticket": {
          async onWrite({ ctx }: { ctx: HookContext }) {
            if (ctx.id === OTHER) await outer!.run(ticket(THIRD))
          },
        },
      }
    )
    const outcome = await Promise.race([
      runtime.run(session, create).then(() => "done"),
      new Promise((resolve) => setTimeout(resolve, 1000, "waits for itself")),
    ])
    expect(outcome).toBe("done")
    expect(ticketsOf(db.calls)).toEqual([OTHER, THIRD])
  })
})
