import {
  BATCH_MAX,
  CommandFailure,
  TABULAR_LINES_MAX,
  causeOf,
  type DiagnosticRecord,
} from "simetra/model"
import type {
  BeforeWriteContext,
  HookContext,
  HookOperation,
  ObjectModule,
  Operation,
} from "simetra/model"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { currentCall } from "../call-scope"
import {
  batchesOf,
  fullSink,
  hookError,
  hookFailure,
  shape,
} from "./diagnostics-support"
import { prepareRead } from "../read"
import {
  createCommandRuntime,
  type CommandRuntime,
  type CommandRuntimeOptions,
} from "../runtime"
import { fakeDatabase, failureOf } from "./fake-database"
import {
  COMPANY,
  ID,
  LINK,
  PAGE,
  OTHER,
  TASK,
  catalog,
  commandObject,
  linkCatalog,
  pageCatalog,
  rootCatalog,
  sample,
  taskCatalog,
} from "./fixtures"
import {
  BRANCH,
  CLIENT,
  EPOCH,
  COMMIT,
  LOCK,
  MEMBER_ROW,
  OPEN,
  ORGANIZATION,
  ORG_MEMBER,
  ROOT,
  RIGHTS,
  ROLLBACK,
  SAVE,
  TICKET,
  USER,
  admitCreate,
  answer,
  assign,
  assignPhase,
  call,
  context,
  create,
  createOrganization,
  generatedIds,
  rootResult,
  session,
  setup,
  setupRoots,
  type Override,
  coreRow,
  fieldSave,
} from "./harness"
import { OTHER_DOC, STOCK, registerCatalog } from "./register-fixtures"

// Справжній `prepareRead`; кейс неочікуваного винятку підміняє один виклик.
vi.mock("../read", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../read")>()
  return { ...actual, prepareRead: vi.fn(actual.prepareRead) }
})

type Modules = Record<string, ObjectModule<object>>
type Row = Record<string, unknown>

const THIRD = "55555555-5555-4555-8555-555555555555"
const FOURTH = "66666666-6666-4666-8666-666666666666"
const rights = (id = OTHER, code = "R"): HookOperation => ({
  action: "create",
  object: RIGHTS,
  id,
  values: { code },
})
const rightsRolePhase = (id = OTHER, code = "R") => [
  context("administerRights", "rights_role", id),
  call("rights_role_save", SAVE, [JSON.stringify({ id, code }), null, null]),
]
const readOf = (table: string, id: string, columns = ["code"]) => ({
  text:
    `SELECT jsonb_build_object(${["id", "version", ...columns].map((c) => `'${c}', t."${c}"`).join(", ")})::text AS row FROM "public"."${table}" t` +
    ' WHERE t."id" = $1::uuid LIMIT 1',
  params: [id],
})
const readRights = (id: string) => readOf("rights_role", id)
const clientPhaseOf = (id: string) => [
  context("create", "client", id),
  call("client_save", SAVE, [
    JSON.stringify({ id, code: "A", company_id: COMPANY }),
    null,
    null,
  ]),
]
const clientPhase = clientPhaseOf(ID)
// Вкладена фаза об'єкта застосунку — для кейсів черги й повтору.
const createTicket = (id = OTHER, code = "R"): HookOperation => ({
  action: "create",
  object: TICKET,
  id,
  values: { code, company: COMPANY },
})
const ticketCreatePhase = (id = OTHER, code = "R") => [
  context("create", "ticket", id),
  call("ticket_save", SAVE, [
    JSON.stringify({ id, code, company_id: COMPANY }),
    null,
    null,
  ]),
]
/** `create` клієнта, що відмовив у своєму `beforeWrite`: допуск і відкат. */
const ADMITTED: unknown[] = [
  ...OPEN,
  admitCreate("client"),
  ROLLBACK,
  { release: false },
]
/** Замок рядка за версією `version` під контекстом операції `action`. */
const lockPhase = (
  table: string,
  action: string,
  version: string,
  keys: string | null = null
) => [
  context(action, table, ID),
  call(`${table}_lock`, LOCK, [action, ID, version, null, keys]),
]

/** Рядок ядра довідника прав — з ключем із `p_item` виклику. */
const rightsCore: Override = (text, params) =>
  text.includes("rights_role_save")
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

/** Відкладений сигнал: тест сам вирішує, коли продовження піде далі. */
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => (resolve = r))
  return { promise, resolve }
}

/** Рядок ядра `Ticket` — з ключем із `p_item` виклику. */
const ticketCore: Override = (text, params) =>
  text.includes("ticket_save")
    ? {
        rows: [
          {
            r: JSON.stringify({
              id: (JSON.parse(params[0]!) as { id: string }).id,
              version: 1,
              code: "R",
              company_id: COMPANY,
            }),
          },
        ],
      }
    : undefined

const withModules = (objectModules: Modules, override?: Override) =>
  setup(
    override ??
      ((text, params) => rightsCore(text, params) ?? ticketCore(text, params)),
    { objectModules }
  )

// Відхилений проміс, якого ніхто не чекав, — дефект T3, а не тесту.
const unhandled = vi.fn()
beforeEach(() => {
  unhandled.mockClear()
  process.on("unhandledRejection", unhandled)
})
afterEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 5))
  process.off("unhandledRejection", unhandled)
  expect(unhandled).not.toHaveBeenCalled()
})

describe("hook order", () => {
  it("sets the context of each phase right before its core: the row first, then the phase of ctx.run", async () => {
    const { db, runtime } = await withModules({
      "Catalog.Client": {
        async onWrite({ ctx }) {
          await ctx.run(createTicket())
        },
      },
    })
    const result = await runtime.run(session, create)
    // Інваріант 3: ядро кожної фази — одразу після свого контексту.
    expect(db.calls).toEqual([
      ...OPEN,
      ...clientPhase,
      ...ticketCreatePhase(),
      EPOCH,
      COMMIT,
      { release: false },
    ])
    // Набір змін — і фази `ctx.run`; рядки — лише операцій команди.
    expect(result.changes.map((c) => [c.object, c.id])).toEqual([
      [CLIENT, ID],
      [TICKET, OTHER],
    ])
    expect(result.operations.map(({ row: r }) => r!.ref)).toEqual([ID])
  })

  it("admits the row, runs beforeWrite, then sets the context and passes its draft to the core", async () => {
    const { db, runtime } = await withModules({
      "Catalog.Client": {
        beforeWrite: ({ draft }) => ({
          values: { ...draft.values, code: "B" },
        }),
      },
    })
    await runtime.run(session, create)
    expect(db.calls).toEqual([
      ...OPEN,
      admitCreate("client"),
      context("create", "client", ID),
      call("client_save", SAVE, [
        JSON.stringify({ id: ID, code: "B", company_id: COMPANY }),
        null,
        null,
      ]),
      EPOCH,
      COMMIT,
      { release: false },
    ])
  })

  /**
   * ADR-0204: звірка — факт входу, а не об'єкта. З `beforeWrite` поля судить
   * замок, і ядру йде його версія; без хука — саме ядро.
   */
  describe("CAS by fields", () => {
    const updateByFields: Operation = {
      action: "update",
      object: CLIENT,
      id: ID,
      expectedVersion: 2,
      values: { code: "B" },
      expectedValues: { code: "A" },
    }
    const saveOf = (expected: string) =>
      call("client_save", SAVE, [
        JSON.stringify({ id: ID, code: "B" }),
        "2",
        expected,
      ])

    it("with beforeWrite the lock judges the fields, and the core gets its version and no fields", async () => {
      const { db, runtime } = await withModules(
        { "Catalog.Client": { beforeWrite: ({ draft }) => draft } },
        (text) =>
          text.includes('"client_lock"')
            ? { rows: [{ r: coreRow(ID, 7) }] }
            : text.includes('"client_save"')
              ? { rows: [{ r: coreRow(ID, 8) }] }
              : undefined
      )
      const result = await runtime.run(session, updateByFields)
      expect(db.calls).toEqual([
        ...OPEN,
        context("update", "client", ID),
        call("client_lock", LOCK, [
          "update",
          ID,
          null,
          '{"code":"A"}',
          '{"id","code"}',
        ]),
        context("update", "client", ID),
        call("client_save", SAVE, [
          JSON.stringify({ id: ID, code: "B" }),
          "7",
          null,
        ]),
        EPOCH,
        COMMIT,
        { release: false },
      ])
      // Клієнт знав версію 2: «до» каже замок, а не вхід.
      expect(result.operations).toMatchObject([
        { previousVersion: 7, writtenVersion: 8 },
      ])
    })

    it("passes the base values for a module with onWrite only", async () => {
      const onWrite = vi.fn()
      const { db, runtime } = await withModules({
        "Catalog.Client": { onWrite },
      })
      await runtime.run(session, updateByFields)
      expect(db.calls[OPEN.length + 1]).toEqual(
        saveOf(JSON.stringify({ code: "A" }))
      )
      expect(onWrite).toHaveBeenCalledOnce()
    })

    it("passes the base values when another object has beforeWrite", async () => {
      const { db, runtime } = await withModules({
        "Catalog.Ticket": { beforeWrite: ({ draft }) => draft },
      })
      await runtime.run(session, updateByFields)
      expect(db.calls[OPEN.length + 1]).toEqual(
        saveOf(JSON.stringify({ code: "A" }))
      )
    })
  })

  // Обгортка `{ row, previousVersion }` ядра — справа фази: `onWrite` і
  // `ctx.run` хука отримують той самий рядок, що й без `expectedValues`.
  it("gives onWrite and ctx.run the bare row of an update by fields", async () => {
    const byFields = (id: string): HookOperation & Operation => ({
      action: "update",
      object: CLIENT,
      id,
      expectedVersion: 2,
      values: { code: "B" },
      expectedValues: { code: "A" },
    })
    const seen: unknown[] = []
    const returned: unknown[] = []
    let nested = false
    const { db, runtime } = await withModules(
      {
        "Catalog.Client": {
          async onWrite({ ctx, row }) {
            seen.push(row)
            if (nested) return
            nested = true
            returned.push(await ctx.run(byFields(OTHER)))
          },
        },
      },
      (text, params) =>
        text.includes('"client_save"')
          ? {
              rows: [
                {
                  r: fieldSave(
                    coreRow((JSON.parse(params[0]!) as { id: string }).id, 9),
                    4
                  ),
                },
              ],
            }
          : undefined
    )
    const result = await runtime.run(session, byFields(ID))
    // Обидві фази справді йшли за полями.
    const saves = db.calls.flatMap((c) =>
      "text" in c && c.text.includes('"client_save"') ? [c.params[2]] : []
    )
    expect(saves).toEqual(Array(2).fill(JSON.stringify({ code: "A" })))
    const rowOf = (id: string) => ({
      ref: id,
      version: 9,
      code: "A",
      company: COMPANY,
    })
    expect(seen).toEqual([rowOf(ID), rowOf(OTHER)])
    expect(returned).toEqual([rowOf(OTHER)])
    // Вкладена фаза позиції в результаті не має.
    expect(result.operations.map((o) => o.previousVersion)).toEqual([4])
    expect(result.changes).toHaveLength(2)
  })

  // І-3а: «після» — версія, яку лишила власна фаза операції. Хук записав той
  // самий рядок — клієнт з нею дістане чесний `conflict`, а не перекриє хук.
  describe("onWrite that writes the same row", () => {
    const OWN = 700000011
    const NESTED = 700000012
    const ownRow = (version: number) => ({
      ref: ID,
      version,
      code: "A",
      company: COMPANY,
    })
    const sameRow = async (
      operation: Operation,
      options: Partial<CommandRuntimeOptions> = {}
    ) => {
      const seen: unknown[] = []
      let saves = 0
      const made = await setup(
        (text) =>
          text.includes('"client_save"')
            ? { rows: [{ r: coreRow(ID, saves++ === 0 ? OWN : NESTED) }] }
            : undefined,
        {
          ...options,
          objectModules: {
            "Catalog.Client": {
              async onWrite({ ctx, row }) {
                seen.push(row)
                if (seen.length > 1) return
                ctx.afterCommit(() => {
                  throw new Error("after commit")
                })
                await ctx.run({
                  action: "update",
                  object: CLIENT,
                  id: ID,
                  expectedVersion: OWN,
                  values: { code: "H" },
                })
              },
            },
          },
        }
      )
      return {
        ...made,
        seen,
        result: await made.runtime.run(session, operation),
      }
    }
    const update: Operation = {
      action: "update",
      object: CLIENT,
      id: ID,
      expectedVersion: 5,
      values: { code: "B" },
    }

    it.each<[string, Operation]>([
      ["create", create],
      ["update", update],
    ])(
      "writtenVersion of %s is the version before the hook",
      async (_, operation) => {
        const { result } = await sameRow(operation)
        // Запис хука справді пішов далі: він у наборі змін.
        expect(result.changes.map((c) => c.version)).toEqual([OWN, NESTED])
        expect(result.operations.map((o) => o.writtenVersion)).toEqual([OWN])
      }
    )

    // Створення кореня — окрема фаза зі своїм `onWrite`.
    it("writtenVersion of a root create is the version before the hook", async () => {
      generatedIds(ROOT, MEMBER_ROW)
      let nested = false
      const { runtime } = await setupRoots(
        (text) =>
          text.includes('"organization_save"')
            ? {
                rows: [
                  { r: JSON.stringify({ id: ROOT, version: 5, code: "H" }) },
                ],
              }
            : undefined,
        {
          objectModules: {
            "Catalog.Organization": {
              async onWrite({ ctx }) {
                if (nested) return
                nested = true
                await ctx.run({
                  action: "update",
                  object: ORGANIZATION,
                  id: ROOT,
                  expectedVersion: 1,
                  values: { code: "H" },
                })
              },
            },
          },
        }
      )
      const result = await runtime.run(session, createOrganization)
      expect(result.changes.map((c) => c.version)).toEqual([1, 5])
      expect(result.operations.map((o) => o.writtenVersion)).toEqual([1])
    })

    // Поле — лише в результаті: ні рядок, ні зміна, ні аргумент хука, ні
    // оператор сигналу, ні подія журналу його не несуть.
    it("the version goes only to the result", async () => {
      const sink = fullSink()
      const { db, result, seen } = await sameRow(update, {
        diagnostics: sink,
        signalMergeThreshold: 1,
      })
      expect(result.operations.map(({ row }) => row)).toEqual([ownRow(OWN)])
      expect(seen).toEqual([ownRow(OWN), ownRow(NESTED)])
      expect(Object.keys(result.changes[0]!).sort()).toEqual([
        "id",
        "object",
        "operation",
        "scope",
        "scopeKind",
        "version",
      ])
      const signals = db.calls.filter(
        (c) => "text" in c && /signal/.test(c.text)
      )
      expect(signals.length).toBeGreaterThan(0)
      expect(JSON.stringify(signals)).not.toContain(String(OWN))
      const events = sink.mock.calls.flatMap(([records]) =>
        records.map(({ event }) => event)
      )
      expect(events.map((e) => e.name)).toEqual(
        expect.arrayContaining(["runtime.call", "runtime.after-commit-error"])
      )
      const journal = JSON.stringify(events)
      expect(journal).not.toContain(String(OWN))
      expect(journal).not.toMatch(/written/i)
    })
  })

  it("does not call hooks on delete", async () => {
    const beforeWrite = vi.fn()
    const onWrite = vi.fn()
    const { runtime } = await withModules({
      "Catalog.Client": { beforeWrite, onWrite },
    })
    await runtime.run(session, {
      action: "delete",
      object: CLIENT,
      id: ID,
      expectedVersion: 1,
    })
    expect(beforeWrite).not.toHaveBeenCalled()
    expect(onWrite).not.toHaveBeenCalled()
  })

  it("keeps the result row when onWrite changes its row", async () => {
    const { runtime } = await withModules({
      "Catalog.Client": {
        onWrite({ row }) {
          ;(row as Row).code = "Z"
        },
      },
    })
    const result = await runtime.run(session, create)
    expect(result.operations[0]!.row!.code).toBe("A")
  })
})

describe("tenant creation hooks", () => {
  let ids: ReturnType<typeof generatedIds>
  beforeEach(() => {
    ids = generatedIds(ROOT, MEMBER_ROW)
  })
  afterEach(() => {
    ids.mockRestore()
  })
  const isCore = (text: string) => text.includes("_create_root")

  it("runs both beforeWrite hooks, the core, then both onWrite hooks", async () => {
    const events: string[] = []
    const contexts: Record<string, unknown> = {}
    const { db, runtime } = await setupRoots(
      (text) => {
        if (text.includes("simetra.command")) events.push("context")
        if (text.includes("_admit")) events.push("admit")
        if (isCore(text)) events.push("core")
        return undefined
      },
      {
        objectModules: {
          "Catalog.Organization": {
            beforeWrite: ({ ctx, draft }) => {
              events.push("root.beforeWrite")
              contexts.root = { object: ctx.object, id: ctx.id }
              return draft
            },
            onWrite: ({ row }) => {
              events.push("root.onWrite")
              contexts.rootRow = row
            },
          },
          "Catalog.OrgMember": {
            beforeWrite: ({ ctx, draft }) => {
              events.push("member.beforeWrite")
              contexts.member = {
                object: ctx.object,
                id: ctx.id,
                isNew: ctx.isNew,
                action: ctx.action,
                draft,
              }
              return { values: { ...draft.values, title: "U" } }
            },
            onWrite: ({ row }) => {
              events.push("member.onWrite")
              contexts.memberRow = row
            },
          },
        },
      }
    )
    await runtime.run(session, createOrganization)
    expect(events).toEqual([
      "admit",
      "root.beforeWrite",
      "member.beforeWrite",
      "context",
      "core",
      "root.onWrite",
      "member.onWrite",
    ])
    expect(contexts).toEqual({
      root: { object: ORGANIZATION, id: ROOT },
      member: {
        object: ORG_MEMBER,
        id: MEMBER_ROW,
        isNew: true,
        action: "create",
        draft: { values: { title: "T" } },
      },
      rootRow: { ref: ROOT, version: 1, code: "A" },
      memberRow: {
        ref: MEMBER_ROW,
        version: 1,
        org: ROOT,
        user: USER,
        title: "T",
      },
    })
    // Чернетку хука членства бачить ядро.
    expect(db.calls.find((c) => "text" in c && isCore(c.text))).toMatchObject({
      params: [expect.any(String), '{"title":"U"}', MEMBER_ROW],
    })
  })

  it("operator model: root onWrite gets the invisible row as id and version", async () => {
    const onWrite = vi.fn()
    const { runtime } = await setupRoots(
      (text) =>
        isCore(text)
          ? { rows: [{ r: rootResult({ id: ROOT, version: "1" }, null) }] }
          : undefined,
      { objectModules: { "Catalog.Branch": { onWrite } } }
    )
    await runtime.run(session, { action: "create", object: BRANCH })
    expect(onWrite).toHaveBeenCalledWith(
      expect.objectContaining({ row: { ref: ROOT, version: 1 } })
    )
  })

  // Членство без права читання творцю невидиме й після гранту: ядро віддає
  // `{ключ, версія}` без скоупу, і це не аномалія (спека П4 §6.13).
  it("membership onWrite gets an invisible member row as id and version", async () => {
    const onWrite = vi.fn()
    const { runtime } = await setupRoots(
      (text) =>
        isCore(text)
          ? {
              rows: [
                {
                  r: rootResult(undefined, { id: MEMBER_ROW, version: "1" }),
                },
              ],
            }
          : undefined,
      { objectModules: { "Catalog.OrgMember": { onWrite } } }
    )
    const result = await runtime.run(session, createOrganization)
    expect(onWrite).toHaveBeenCalledWith(
      expect.objectContaining({ row: { ref: MEMBER_ROW, version: 1 } })
    )
    expect(result.changes.map((c) => c.object)).toEqual([ORGANIZATION])
  })

  it.each<[string, Modules, string, string]>([
    [
      "root beforeWrite returns tabularSections",
      {
        "Catalog.Organization": {
          beforeWrite: ({ draft }) => ({ ...draft, tabularSections: {} }),
        },
      },
      "tabularSections",
      "structural",
    ],
    [
      "membership beforeWrite returns tabularSections",
      {
        "Catalog.OrgMember": {
          beforeWrite: ({ draft }) => ({ ...draft, tabularSections: {} }),
        },
      },
      "creatorMember",
      "structural",
    ],
    [
      "membership beforeWrite returns a key outside the draft",
      {
        "Catalog.OrgMember": {
          beforeWrite: ({ draft }) => ({ ...draft, id: OTHER }),
        },
      },
      "creatorMember",
      "structural",
    ],
    [
      "membership beforeWrite writes the forced user",
      {
        "Catalog.OrgMember": {
          beforeWrite: () => ({ values: { user: OTHER } }),
        },
      },
      "creatorMember.user",
      "creatorMember",
    ],
  ])(
    "%s: command.invalid before the core",
    async (_, objectModules, path, pathKind) => {
      const { db, runtime } = await setupRoots(undefined, { objectModules })
      // Відмова чернетки членства — шлях `creatorMember` операції кореня.
      expect(await failureOf(runtime.run(session, createOrganization))).toEqual(
        {
          fate: "not_applied",
          code: "command.invalid",
          path,
          pathKind,
          object: ORGANIZATION,
        }
      )
      expect(db.calls.some((c) => "text" in c && isCore(c.text))).toBe(false)
      // Право на корінь судять раз, за корінь: скоупу ще немає.
      expect(db.calls).toEqual([
        ...OPEN,
        admitCreate("organization", null),
        ROLLBACK,
        { release: false },
      ])
    }
  )
})

describe("rights phases in a batch", () => {
  // Права команди тримає знімок бази на початок транзакції (Права-3):
  // хук членства, що призначає роль, не зупиняє наступні фази пакета.
  it("runs a second member of a batch when the membership onWrite assigns a role", async () => {
    const { db, runtime } = await withModules({
      // Довідник членства — дані застосунку, як `Client`.
      "Catalog.Client": {
        async onWrite({ ctx }) {
          await ctx.run(assign(THIRD))
        },
      },
    })
    await runtime.run(session, [create, { ...create, id: OTHER }])
    expect(db.calls).toEqual([
      ...OPEN,
      ...clientPhase,
      ...assignPhase(THIRD),
      ...clientPhaseOf(OTHER),
      ...assignPhase(THIRD),
      EPOCH,
      COMMIT,
      { release: false },
    ])
  })
})

describe("draft of beforeWrite", () => {
  const update: Operation = {
    action: "update",
    object: CLIENT,
    id: ID,
    expectedVersion: 1,
    values: { code: "A" },
  }
  const lines = commandObject({
    name: "Order",
    table: "order",
    tabularSections: sample.tabularSections,
  })

  it.each<[string, object, string, string]>([
    [
      "a key outside the grant",
      { values: { company: COMPANY } },
      "company",
      "attribute",
    ],
    ["the table key", { values: { ref: OTHER } }, "ref", "attribute"],
    [
      "an unknown section",
      { tabularSections: { nope: [] } },
      "nope",
      "attribute",
    ],
    [
      "a section among the values",
      { values: { lines: [] } },
      "lines",
      "attribute",
    ],
    [
      "a section row without id",
      { tabularSections: { lines: [{}] } },
      "lines.0.ref",
      "attribute",
    ],
    // `id` чернетки — ключ запису: у шляху `keyName`
    // (`docs/architecture/data-read.md` «Дві форми»); це голова чернетки, а не
    // реквізит, тож шлях структурний.
    ["an id", { id: OTHER }, "ref", "structural"],
    ["an undefined key", { values: undefined }, "values", "structural"],
  ])(
    "revalidates the draft returned by beforeWrite: %s",
    async (_, draft, path, pathKind) => {
      const { db, runtime } = await setup(rightsCore, {
        catalog: { ...catalog, objects: [...catalog.objects, lines] },
        objectModules: {
          "Catalog.Client": { beforeWrite: () => draft },
          "Catalog.Order": { beforeWrite: () => draft },
        },
      })
      const target = path.startsWith("lines")
        ? { ...update, object: { kind: "Catalog" as const, name: "Order" } }
        : update
      expect(await failureOf(runtime.run(session, target))).toEqual({
        fate: "not_applied",
        code: "command.invalid",
        path,
        pathKind,
        object: target.object,
      })
      expect(db.calls).toEqual([
        ...OPEN,
        ...lockPhase(
          target === update ? "client" : "order",
          "update",
          "1",
          '{"id","code"}'
        ),
        ROLLBACK,
        { release: false },
      ])
    }
  )

  it.each(["values", "tabularSections", "mark"])(
    "rejects a markDeletion draft with %s",
    async (key) => {
      const seen: unknown[] = []
      const { db, runtime } = await withModules({
        "Catalog.Client": {
          beforeWrite({ draft }) {
            seen.push(draft)
            return { [key]: {} }
          },
        },
      })
      const error = await failureOf(
        runtime.run(session, {
          action: "markDeletion",
          object: CLIENT,
          id: ID,
          expectedVersion: 1,
          mark: true,
        })
      )
      expect(error).toEqual({
        fate: "not_applied",
        code: "command.invalid",
        path: key,
        pathKind: "structural",
        object: CLIENT,
      })
      expect(seen).toEqual([{}])
      expect(db.calls).toEqual([
        ...OPEN,
        ...lockPhase("client", "markDeletion", "1"),
        ROLLBACK,
        { release: false },
      ])
    }
  )

  // Чернетка переходу публікації порожня, як у позначки (Р-D1-11).
  it.each(["publish", "unpublish"] as const)(
    "rejects a %s draft with values",
    async (action) => {
      const { db, runtime } = await setup(() => undefined, {
        catalog: pageCatalog,
        objectModules: {
          "Catalog.Page": {
            beforeWrite: () => ({ values: {} }),
          },
        },
      })
      expect(
        await failureOf(
          runtime.run(session, {
            action,
            object: PAGE,
            id: ID,
            expectedVersion: 1,
          })
        )
      ).toEqual({
        fate: "not_applied",
        code: "command.invalid",
        path: "values",
        pathKind: "structural",
        object: PAGE,
      })
      expect(db.calls).toEqual([
        ...OPEN,
        ...lockPhase("page", action, "1"),
        ROLLBACK,
        { release: false },
      ])
    }
  )

  it.each<[string, unknown]>([
    ["undefined", undefined],
    ["null", null],
    ["an array", []],
  ])(
    "fails with command.internal when beforeWrite returns %s",
    async (_, value) => {
      const { db, runtime, log } = await withModules({
        "Catalog.Client": { beforeWrite: () => value as object },
      })
      expect(await failureOf(runtime.run(session, create))).toEqual({
        fate: "not_applied",
        code: "command.internal",
      })
      expect(db.calls).toEqual(ADMITTED)
      expect(batchesOf(log)).toEqual([[hookFailure()]])
    }
  )

  it.each<[string, ProxyHandler<object>]>([
    [
      "a prototype trap",
      {
        getPrototypeOf() {
          throw new Error("trap")
        },
      },
    ],
    [
      "an own-keys trap",
      {
        ownKeys() {
          throw new Error("trap")
        },
      },
    ],
    [
      "a getter trap",
      {
        get() {
          throw new Error("trap")
        },
      },
    ],
  ])(
    "maps a draft with %s to a logged command.internal",
    async (_, handler) => {
      const { db, runtime, log } = await withModules({
        "Catalog.Client": {
          beforeWrite: () => new Proxy({ values: { code: "A" } }, handler),
        },
      })
      expect(await failureOf(runtime.run(session, create))).toEqual({
        fate: "not_applied",
        code: "command.internal",
      })
      expect(db.calls).toEqual(ADMITTED)
      expect(batchesOf(log)).toEqual([[hookFailure()]])
    }
  )

  it("maps a draft whose values getter throws, while then stays readable, to a logged command.internal", async () => {
    // Пастка лише на `values`: `await` читає `then` і не спрацьовує першим,
    // тож кидок трапляється саме в `checkDraft`.
    const trap = new Proxy(
      {},
      {
        get(_, key) {
          if (key === "values") throw new Error("trap")
          return undefined
        },
        ownKeys: () => ["values"],
        getOwnPropertyDescriptor: () => ({
          configurable: true,
          enumerable: true,
          value: undefined,
        }),
        getPrototypeOf: () => Object.prototype,
      }
    )
    const { db, runtime, log } = await withModules({
      "Catalog.Client": { beforeWrite: () => trap },
    })
    expect(await failureOf(runtime.run(session, create))).toEqual({
      fate: "not_applied",
      code: "command.internal",
    })
    expect(db.calls).toEqual(ADMITTED)
    expect(db.calls).not.toContainEqual(COMMIT)
    expect(batchesOf(log)).toEqual([[hookFailure()]])
  })

  it("gives each attempt the original input after a hook changed it", async () => {
    const seen: unknown[] = []
    let cores = 0
    const { runtime } = await withModules(
      {
        "Catalog.Client": {
          beforeWrite({ draft }) {
            const extra = (draft.values as { extra: { n: number } }).extra
            seen.push(extra.n)
            extra.n = 2
            return draft
          },
        },
      },
      (text) =>
        text.includes("client_save") && cores++ === 0
          ? { error: { code: "40001", message: "retry" } }
          : undefined
    )
    await runtime.run(session, {
      ...create,
      values: { code: "A", company: COMPANY, extra: { n: 1 } },
    })
    expect(seen).toEqual([1, 1])
  })
})

describe("hook failures", () => {
  // Відмову асинхронного sink рантайм ігнорує; sink сам обробляє свої збої,
  // а необробленої відмови немає.
  it("ignores the rejection of an async log sink: the refusal stands, no unhandled rejection", async () => {
    const unhandledHere = vi.fn()
    process.on("unhandledRejection", unhandledHere)
    try {
      const boom = new Error("hook defect")
      // Не `vi.fn`: шпигун сам чекає повернену обіцянку (`settledResults`) і
      // приховав би необроблену відмову.
      const entries: DiagnosticRecord[] = []
      const sink = async (records: readonly DiagnosticRecord[]) => {
        entries.push(...records)
        throw new Error("sink down")
      }
      const { runtime } = await setup(
        (text, params) => rightsCore(text, params) ?? ticketCore(text, params),
        {
          objectModules: {
            "Catalog.Client": {
              beforeWrite() {
                throw boom
              },
            },
          },
          diagnostics: sink,
        }
      )
      expect(await failureOf(runtime.run(session, create))).toEqual({
        fate: "not_applied",
        code: "command.internal",
      })
      // Подія завершення — остання в пакеті, і її відмова приймача теж не чіпає.
      expect(entries.map(({ event, cause }) => [event.name, cause])).toEqual([
        ["runtime.call", undefined], // start
        ["runtime.hook-error", causeOf(boom)],
        ["runtime.call", undefined],
      ])
      await new Promise((resolve) => setTimeout(resolve, 5))
      expect(unhandledHere).not.toHaveBeenCalled()
    } finally {
      process.off("unhandledRejection", unhandledHere)
    }
  })

  it.each(["beforeWrite", "onWrite"] as const)(
    "maps a thrown hook error to command.internal (%s)",
    async (key) => {
      const boom = new Error("secret row data")
      const action = vi.fn()
      const { db, runtime, log } = await withModules({
        "Catalog.Client": {
          [key]({ ctx }: { ctx: HookContext }) {
            if (key === "onWrite") ctx.afterCommit(action)
            throw boom
          },
        },
      })
      const thrown = await runtime.run(session, create).catch((e: unknown) => e)
      expect(thrown).toBeInstanceOf(CommandFailure)
      expect((thrown as CommandFailure).error).toEqual({
        fate: "not_applied",
        code: "command.internal",
      })
      expect((thrown as CommandFailure).message).toBe("command.internal")
      expect((thrown as CommandFailure).cause).toBeUndefined()
      expect(db.calls).toEqual([
        ...OPEN,
        ...(key === "onWrite" ? clientPhase : [admitCreate("client")]),
        ROLLBACK,
        { release: false },
      ])
      expect(batchesOf(log)).toEqual([[hookError(boom)]])
      expect(action).not.toHaveBeenCalled()
    }
  )

  it("fails with a ctx.run rejection the hook caught; later ctx.run never reaches the port", async () => {
    const action = vi.fn()
    const later: unknown[] = []
    const { db, runtime } = await withModules({
      "Catalog.Client": {
        async onWrite({ ctx }) {
          ctx.afterCommit(action)
          await ctx.run(rights()).catch(() => undefined)
          later.push(await failureOf(ctx.run(rights(THIRD))))
        },
      },
      "Catalog.RightsRole": {
        beforeWrite: ({ ctx }) => ctx.reject("busy"),
      },
    })
    expect(await failureOf(runtime.run(session, create))).toEqual({
      fate: "not_applied",
      code: "command.rejected",
      reason: "busy",
      operation: "create",
      object: RIGHTS,
      problems: [{ code: "busy" }],
    })
    expect(later).toEqual([
      {
        code: "command.rejected",
        reason: "busy",
        operation: "create",
        object: RIGHTS,
        problems: [{ code: "busy" }],
      },
    ])
    expect(db.calls).toEqual([
      ...OPEN,
      ...clientPhase,
      admitCreate("rights_role", null),
      ROLLBACK,
      { release: false },
    ])
    expect(action).not.toHaveBeenCalled()
  })

  it("stops a batch when onWrite caught a ctx.run rejection", async () => {
    const before: string[] = []
    const { db, runtime, log } = await withModules({
      "Catalog.Client": {
        beforeWrite({ ctx, draft }) {
          before.push(ctx.id)
          return draft
        },
        async onWrite({ ctx }) {
          await ctx.run(rights()).catch(() => undefined)
        },
      },
      "Catalog.RightsRole": {
        beforeWrite: ({ ctx }) => ctx.reject("busy"),
      },
    })
    const error = await failureOf(
      runtime.run(session, [create, { ...create, id: OTHER }])
    )
    expect(error).toEqual({
      fate: "not_applied",
      code: "command.rejected",
      reason: "busy",
      operation: "create",
      object: RIGHTS,
      problems: [{ code: "busy" }],
    })
    // Фаза з перехопленою відмовою не йде далі: `beforeWrite` op2 не викликано.
    expect(before).toEqual([ID])
    expect(db.calls).toEqual([
      ...OPEN,
      admitCreate("client"),
      ...clientPhase,
      admitCreate("rights_role", null),
      ROLLBACK,
      { release: false },
    ])
    expect(log).not.toHaveBeenCalled()
  })

  it("does not check the draft after beforeWrite caught a rejection", async () => {
    const { runtime, log } = await withModules({
      "Catalog.Client": {
        beforeWrite({ ctx }) {
          try {
            ctx.reject("busy")
          } catch {
            // Перехоплена відмова однаково зупиняє команду.
          }
          return undefined as unknown as object
        },
      },
    })
    expect(await failureOf(runtime.run(session, create))).toEqual({
      fate: "not_applied",
      code: "command.rejected",
      reason: "busy",
      operation: "create",
      object: CLIENT,
      problems: [{ code: "busy" }],
    })
    expect(log).not.toHaveBeenCalled()
  })

  // Зовнішня дія — `update`, вкладена — `create`: відмова називає фазу, що
  // відмовила, а не команду.
  it.each<[string, Modules, Override, object]>([
    [
      "a hook",
      {
        "Catalog.RightsRole": { beforeWrite: ({ ctx }) => ctx.reject("busy") },
      },
      rightsCore,
      {
        code: "command.rejected",
        reason: "busy",
        object: RIGHTS,
        problems: [{ code: "busy" }],
      },
    ],
    [
      "the kernel",
      {},
      (text) =>
        text.includes("rights_role_save")
          ? {
              error: {
                code: "42501",
                message: "command.forbidden",
                detail: "no-right",
              },
            }
          : undefined,
      { code: "command.forbidden", reason: "no-right" },
    ],
  ])(
    "a refusal of %s inside ctx.run names the operation of the inner phase",
    async (_, inner, override, refusal) => {
      const { runtime } = await withModules(
        {
          ...inner,
          "Catalog.Client": {
            async onWrite({ ctx }) {
              await ctx.run(rights())
            },
          },
        },
        override
      )
      expect(
        await failureOf(
          runtime.run(session, {
            action: "update",
            object: CLIENT,
            id: ID,
            values: { code: "B" },
            expectedVersion: 1,
          })
        )
      ).toEqual({ ...refusal, operation: "create", fate: "not_applied" })
    }
  )

  it("releases once and keeps the code when the sink throws", async () => {
    const { db, runtime } = await setup(rightsCore, {
      diagnostics: () => {
        throw new TypeError("log down")
      },
      objectModules: {
        "Catalog.Client": {
          beforeWrite() {
            throw new Error("boom")
          },
        },
      },
    })
    expect(await failureOf(runtime.run(session, create))).toEqual({
      fate: "not_applied",
      code: "command.internal",
    })
    expect(db.calls).toEqual(ADMITTED)
  })

  it("retries when a hook caught a 40001 from ctx.run", async () => {
    let cores = 0
    const { db, runtime } = await withModules(
      {
        "Catalog.Client": {
          async onWrite({ ctx }) {
            await ctx.run(createTicket()).catch(() => undefined)
          },
        },
      },
      (text, params) =>
        text.includes("ticket_save") && cores++ === 0
          ? { error: { code: "40001", message: "retry" } }
          : ticketCore(text, params)
    )
    await runtime.run(session, create)
    expect(db.calls).toEqual([
      ...OPEN,
      ...clientPhase,
      ...ticketCreatePhase(),
      ROLLBACK,
      { release: false },
      ...OPEN,
      ...clientPhase,
      ...ticketCreatePhase(),
      EPOCH,
      COMMIT,
      { release: false },
    ])
  })

  it.each([
    ["awaited and caught", true],
    ["not awaited", false],
  ])(
    "fails closed on a nested onWrite rejection the outer hook %s",
    async (_, awaited) => {
      const { db, runtime } = await withModules({
        "Catalog.Client": {
          async onWrite({ ctx }) {
            const nested = ctx.run(rights())
            if (awaited) await nested.catch(() => undefined)
          },
        },
        "Catalog.RightsRole": {
          onWrite: ({ ctx }) => ctx.reject("nope", { path: "code" }),
        },
      })
      // Об'єкт фази хука, а не операції команди, і без шляху: форма зовнішньої
      // команди поставила б його біля свого поля.
      expect(await failureOf(runtime.run(session, create))).toEqual({
        fate: "not_applied",
        code: "command.rejected",
        reason: "nope",
        operation: "create",
        object: RIGHTS,
        problems: [{ code: "nope" }],
      })
      expect(db.calls).toEqual([
        ...OPEN,
        ...clientPhase,
        ...rightsRolePhase(),
        ROLLBACK,
        { release: false },
      ])
    }
  )
})

describe("depth and queue", () => {
  it("gives command.depth past maxDepth", async () => {
    const { db, runtime } = await setup(rightsCore, {
      maxDepth: 1,
      objectModules: {
        "Catalog.Client": {
          async onWrite({ ctx }) {
            await ctx.run(rights())
          },
        },
        "Catalog.RightsRole": {
          async onWrite({ ctx }) {
            if (ctx.id === OTHER) await ctx.run(rights(THIRD))
          },
        },
      },
    })
    expect(await failureOf(runtime.run(session, create))).toEqual({
      fate: "not_applied",
      code: "command.depth",
    })
    expect(db.calls).toEqual([
      ...OPEN,
      ...clientPhase,
      ...rightsRolePhase(),
      ROLLBACK,
      { release: false },
    ])
  })

  it("gives command.depth phases past BATCH_MAX ctx.run phases of one transaction", async () => {
    let started = 0
    const { db, runtime } = await setup(rightsCore, {
      objectModules: {
        "Catalog.Client": {
          async onWrite({ ctx }) {
            for (let i = 0; i <= BATCH_MAX; i++) {
              started++
              await ctx.run(rights())
            }
          },
        },
      },
    })
    expect(await failureOf(runtime.run(session, create))).toEqual({
      fate: "not_applied",
      code: "command.depth",
      reason: "phases",
    })
    expect(started).toBe(BATCH_MAX + 1)
    // Перевищення — без оператора: остання фаза до бази не дійшла.
    const cores = db.calls.filter(
      (c) => "text" in c && c.text.includes("rights_role_save")
    )
    expect(cores).toHaveLength(BATCH_MAX)
    expect(db.calls.slice(-2)).toEqual([ROLLBACK, { release: false }])
  })

  it("does not count the phases of the input batch against BATCH_MAX", async () => {
    const half = BATCH_MAX / 2
    const { db, runtime } = await setup(rightsCore, {
      objectModules: {
        "Catalog.Client": {
          async onWrite({ ctx }) {
            for (let i = 0; i < half; i++) await ctx.run(rights())
          },
        },
      },
    })
    await runtime.run(session, [create, create])
    expect(db.calls.slice(-2)).toEqual([COMMIT, { release: false }])
  })

  // `maxBatch` — межа вхідного пакета `run`; фази хуків тримає лише `BATCH_MAX`.
  it("does not bound ctx.run phases by a reduced maxBatch", async () => {
    const { db, runtime } = await setup(rightsCore, {
      maxBatch: 1,
      objectModules: {
        "Catalog.Client": {
          async onWrite({ ctx }) {
            for (let i = 0; i < 3; i++) await ctx.run(rights())
          },
        },
      },
    })
    await runtime.run(session, create)
    expect(db.calls.slice(-2)).toEqual([COMMIT, { release: false }])
  })

  it("counts depth from the async context when a captured root ctx recurses", async () => {
    let root: HookContext | undefined
    let nested = 0
    const { runtime } = await setup(rightsCore, {
      maxDepth: 3,
      objectModules: {
        "Catalog.Client": {
          async onWrite({ ctx }) {
            root = ctx
            await ctx.run(rights())
          },
        },
        "Catalog.RightsRole": {
          async onWrite() {
            // Запобіжник тесту: глибина з `ctx` дала б нескінченну рекурсію.
            if (++nested > 10) throw new Error("runaway")
            await root!.run(rights())
          },
        },
      },
    })
    expect(await failureOf(runtime.run(session, create))).toEqual({
      fate: "not_applied",
      code: "command.depth",
    })
    expect(nested).toBe(3)
  })

  it("waits for a ctx.run the hook did not await", async () => {
    const { db, runtime } = await withModules({
      "Catalog.Client": {
        onWrite({ ctx }) {
          void ctx.run(createTicket())
        },
      },
      "Catalog.Ticket": {
        async beforeWrite({ ctx, draft }) {
          await ctx.read({ object: RIGHTS, id: OTHER })
          return draft
        },
      },
    })
    await runtime.run(session, create)
    expect(db.calls).toEqual([
      ...OPEN,
      ...clientPhase,
      admitCreate("ticket"),
      readRights(OTHER),
      ...ticketCreatePhase(),
      EPOCH,
      COMMIT,
      { release: false },
    ])
  })

  it("runs two ctx.run started together one after another", async () => {
    const { db, runtime } = await withModules({
      "Catalog.Client": {
        async onWrite({ ctx }) {
          await Promise.all([
            ctx.run(createTicket()),
            ctx.run(createTicket(THIRD)),
          ])
        },
      },
      "Catalog.Ticket": {
        async beforeWrite({ ctx, draft }) {
          await ctx.read({ object: RIGHTS, id: ctx.id })
          return draft
        },
      },
    })
    await runtime.run(session, create)
    expect(db.calls).toEqual([
      ...OPEN,
      ...clientPhase,
      admitCreate("ticket"),
      readRights(OTHER),
      ...ticketCreatePhase(),
      admitCreate("ticket"),
      readRights(THIRD),
      ...ticketCreatePhase(THIRD),
      EPOCH,
      COMMIT,
      { release: false },
    ])
  })

  // Черга `ctx.run` — на хук, тож виклик зі збереженого зовнішнього `ctx` іде
  // поруч із наступним викликом зовнішнього хука. Без неподільної пари ядро
  // однієї фази дістало б контекст іншої. Бар'єр зводить обидві фази до ядра.
  it("keeps each core call right after its context when phases of two hooks overlap", async () => {
    let outer: HookContext | undefined
    let late: Promise<unknown> | undefined
    const waiting: (() => void)[] = []
    const { db, runtime } = await withModules({
      "Catalog.Client": {
        async onWrite({ ctx }) {
          outer = ctx
          await Promise.all([
            ctx.run(createTicket()),
            ctx.run(createTicket(THIRD)),
          ])
          await late
        },
      },
      "Catalog.Ticket": {
        async beforeWrite({ ctx, draft }) {
          if (ctx.id === OTHER) return draft
          await new Promise<void>((resolve) => {
            waiting.push(resolve)
            if (waiting.length === 2) for (const go of waiting) go()
          })
          return draft
        },
        onWrite({ ctx }) {
          if (ctx.id === OTHER) late = outer!.run(createTicket(FOURTH))
        },
      },
    })
    await runtime.run(session, create)
    expect(db.calls).toEqual([
      ...OPEN,
      ...clientPhase,
      admitCreate("ticket"),
      ...ticketCreatePhase(),
      admitCreate("ticket"),
      admitCreate("ticket"),
      ...ticketCreatePhase(FOURTH),
      ...ticketCreatePhase(THIRD),
      EPOCH,
      COMMIT,
      { release: false },
    ])
  })

  it("ends with command.timeout when a nested hook awaits the outer call queued behind it", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout"] })
    try {
      let second: Promise<unknown> | undefined
      const { db, runtime } = await withModules({
        "Catalog.Client": {
          async onWrite({ ctx }) {
            const first = ctx.run(createTicket())
            second = ctx.run(createTicket(THIRD))
            await Promise.all([first, second])
          },
        },
        "Catalog.Ticket": {
          async onWrite() {
            await second
          },
        },
      })
      // Без межі `run` не відповів би ніколи, тож тест його не чекає.
      let failure: unknown
      void failureOf(runtime.run(session, create)).then((error) => {
        failure = error
      })
      await vi.advanceTimersByTimeAsync(120_000)
      expect(failure).toEqual({
        fate: "not_applied",
        code: "command.timeout",
      })
      expect(db.calls.slice(-3)).toEqual([
        ...ticketCreatePhase().slice(-1),
        ROLLBACK,
        { release: false },
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it("runs ctx.read in the command transaction and decodes its rows", async () => {
    const rows: unknown[] = []
    const { db, runtime } = await withModules(
      {
        "Catalog.Client": {
          async beforeWrite({ ctx, draft }) {
            rows.push(...(await ctx.read({ object: RIGHTS, id: OTHER })).rows)
            return draft
          },
        },
      },
      (text) =>
        text.includes(" AS row ")
          ? {
              rows: [
                { row: JSON.stringify({ id: OTHER, version: 2, code: "R" }) },
              ],
            }
          : undefined
    )
    await runtime.run(session, create)
    expect(db.calls).toEqual([
      ...OPEN,
      admitCreate("client"),
      readRights(OTHER),
      ...clientPhase,
      EPOCH,
      COMMIT,
      { release: false },
    ])
    expect(rows).toEqual([{ ref: OTHER, version: 2, code: "R" }])
  })

  it("runs ctx.read with include as two statements of the command transaction", async () => {
    const results: unknown[] = []
    const { db, runtime } = await setup(
      (text) =>
        text.includes('"public"."link"')
          ? {
              rows: [
                {
                  row: JSON.stringify({
                    id: OTHER,
                    version: 1,
                    region_id: THIRD,
                  }),
                },
              ],
            }
          : text.includes('"public"."region"')
            ? {
                rows: [
                  { row: JSON.stringify({ id: THIRD, version: 2, code: "N" }) },
                ],
              }
            : undefined,
      {
        catalog: linkCatalog,
        objectModules: {
          "Catalog.Client": {
            async beforeWrite({ ctx, draft }) {
              results.push(
                await ctx.read({ object: LINK, id: OTHER, include: ["region"] })
              )
              return draft
            },
          },
        },
      }
    )
    await runtime.run(session, create)
    expect(db.calls).toEqual([
      ...OPEN,
      admitCreate("client"),
      readOf("link", OTHER, [
        "code",
        "region_id",
        "backup_id",
        "ghost_id",
        "archive_id",
      ]),
      {
        text:
          `SELECT jsonb_build_object('id', t."id", 'version', t."version", 'code', t."code")::text` +
          ` AS row FROM "public"."region" t WHERE "id" = ANY(ARRAY[$1::uuid])`,
        params: [THIRD],
      },
      ...clientPhase,
      EPOCH,
      COMMIT,
      { release: false },
    ])
    expect(results).toEqual([
      {
        rows: [{ ref: OTHER, version: 1, region: THIRD }],
        included: { "Catalog.Region": [{ ref: THIRD, version: 2, code: "N" }] },
      },
    ])
  })

  it("runs ctx.read of the lines of an owner in the command transaction", async () => {
    const results: unknown[] = []
    const { runtime } = await setup(
      (text) =>
        text.includes("AS owner_version")
          ? {
              rows: [
                {
                  owner_version: "5",
                  tabular: JSON.stringify({
                    sample_lines: [
                      { id: THIRD, parent_id: OTHER, line_number: 1 },
                    ],
                  }),
                },
              ],
            }
          : undefined,
      {
        catalog: rootCatalog,
        objectModules: {
          "Catalog.Client": {
            async beforeWrite({ ctx, draft }) {
              results.push(
                await ctx.read({
                  object: ORGANIZATION,
                  tabularSection: "lines",
                  owner: OTHER,
                })
              )
              return draft
            },
          },
        },
      }
    )
    await runtime.run(session, create)
    expect(results).toEqual([
      {
        rows: [{ ref: THIRD, parent: OTHER, lineNumber: 1 }],
        ownerVersion: 5,
      },
    ])
  })

  it("runs a ctx.read count in the command transaction", async () => {
    const counts: unknown[] = []
    const { db, runtime } = await withModules(
      {
        "Catalog.Client": {
          async beforeWrite({ ctx, draft }) {
            counts.push(await ctx.read({ object: RIGHTS, count: true }))
            return draft
          },
        },
      },
      (text) => (text.includes(" AS n ") ? { rows: [{ n: "4" }] } : undefined)
    )
    await runtime.run(session, create)
    expect(db.calls).toEqual([
      ...OPEN,
      admitCreate("client"),
      {
        text: 'SELECT count(*) AS n FROM (SELECT 1 FROM "public"."rights_role" t LIMIT $1) c',
        params: ["10001"],
      },
      ...clientPhase,
      EPOCH,
      COMMIT,
      { release: false },
    ])
    expect(counts).toEqual([{ count: 4 }])
  })

  /** Створення клієнта, хук якого читає групи; база відповідає ключем `key`. */
  const groupsInHook = async (key: object) => {
    const groups: unknown[] = []
    const { runtime } = await withModules(
      {
        "Catalog.Client": {
          async beforeWrite({ ctx, draft }) {
            const result = await ctx.read({
              object: RIGHTS,
              groupBy: [{ attribute: "code" }],
            })
            groups.push(...result.groups)
            return draft
          },
        },
      },
      (text) =>
        text.includes(" AS key,")
          ? { rows: [{ key: JSON.stringify(key), n: "4" }] }
          : undefined
    )
    return { groups, done: runtime.run(session, create) }
  }

  it("reads groups through ctx.read", async () => {
    const { groups, done } = await groupsInHook({ code: "R" })
    await done
    expect(groups).toEqual([{ key: { code: "R" }, count: 4 }])
  })

  it("fails the command on a group of the wrong shape in ctx.read", async () => {
    const { groups, done } = await groupsInHook({ nope: 1 })
    expect(await failureOf(done)).toEqual({
      fate: "not_applied",
      code: "command.internal",
    })
    expect(groups).toEqual([])
  })

  // `57014` — межа часу читання й у транзакції команди (В7); сам `ctx.read`
  // `statement_timeout` не ставить — оператори нижче це фіксують.
  it.each([
    ["22P02", "command.invalid"],
    ["57014", "command.timeout"],
  ])("maps %s of ctx.read to %s", async (code, mapped) => {
    const { db, runtime, log } = await withModules(
      {
        "Catalog.Client": {
          async beforeWrite({ ctx, draft }) {
            await ctx.read({ object: RIGHTS, id: OTHER })
            return draft
          },
        },
      },
      (text) =>
        text.includes(" AS row ")
          ? { error: { code, message: "bad input" } }
          : undefined
    )
    expect(await failureOf(runtime.run(session, create))).toEqual({
      fate: "not_applied",
      code: mapped,
    })
    expect(db.calls).toEqual([
      ...OPEN,
      admitCreate("client"),
      readRights(OTHER),
      ROLLBACK,
      { release: false },
    ])
    expect(log).not.toHaveBeenCalled()
  })
})

describe("a ctx call rejected without a failure", () => {
  // Хук не чекає `ctx.read`: відхилений проміс без відмови в черзі інакше
  // дав би COMMIT.
  const readsSubject = (subject: unknown) =>
    setup(rightsCore, {
      catalog: taskCatalog,
      objectModules: {
        "Catalog.Client": {
          beforeWrite({ ctx, draft }) {
            void ctx.read({
              object: TASK,
              where: { attribute: "subject", op: "eq", value: subject },
              limit: 1,
            })
            return draft
          },
        },
      },
    })

  it("fails the command with a logged command.internal on an unexpected exception", async () => {
    const boom = new Error("boom")
    vi.mocked(prepareRead).mockImplementationOnce(() => {
      throw boom
    })
    const { db, runtime, log } = await readsSubject(null)
    expect(await failureOf(runtime.run(session, create))).toEqual({
      fate: "not_applied",
      code: "command.internal",
    })
    expect(db.calls).toEqual(ADMITTED)
    expect(db.calls).not.toContainEqual(COMMIT)
    expect(batchesOf(log)).toEqual([[hookError(boom)]])
  })

  it("fails the command when a where value getter throws", async () => {
    const subject = {
      id: OTHER,
      get type(): string {
        throw new Error("trap")
      },
    }
    const { db, runtime, log } = await readsSubject(subject)
    // Відмова `ctx.read` — об'єкт запиту.
    expect(await failureOf(runtime.run(session, create))).toEqual({
      fate: "not_applied",
      code: "command.invalid",
      path: "where.value",
      pathKind: "structural",
      object: TASK,
    })
    expect(db.calls).toEqual(ADMITTED)
    expect(db.calls).not.toContainEqual(COMMIT)
    expect(log).not.toHaveBeenCalled()
  })
})

describe("hook context", () => {
  // Ключі `HookContext` T0: `satisfies` ламає typecheck, коли контракт
  // змінюється, а перелік — ні.
  const KEYS = {
    object: true,
    id: true,
    action: true,
    isNew: true,
    mark: true,
    additionalProperties: true,
    user: true,
    act: true,
    at: true,
    run: true,
    read: true,
    reject: true,
    afterCommit: true,
    diagnose: true,
  } satisfies Record<keyof HookContext, true>

  it.each<[string, Operation, boolean, boolean | undefined]>([
    ["create", create, true, undefined],
    [
      "update",
      {
        action: "update",
        object: CLIENT,
        id: ID,
        expectedVersion: 1,
        values: { code: "A" },
      },
      false,
      undefined,
    ],
    [
      "markDeletion",
      {
        action: "markDeletion",
        object: CLIENT,
        id: ID,
        expectedVersion: 1,
        mark: true,
      },
      false,
      true,
    ],
  ])(
    "gives action, isNew, id and mark on %s",
    async (action, op, isNew, mark) => {
      const seen: BeforeWriteContext[] = []
      // Адреса документа агента, а не id: регістр шляху значить
      const act = { sub: "https://agent.example/Client/App.json" }
      const { runtime } = await withModules({
        "Catalog.Client": {
          beforeWrite({ ctx, draft }) {
            seen.push(ctx)
            return draft
          },
          onWrite({ ctx }) {
            seen.push(ctx)
          },
        },
      })
      await runtime.run({ ...session, act }, op)
      for (const ctx of seen) {
        expect({
          object: ctx.object,
          id: ctx.id,
          action: ctx.action,
          isNew: ctx.isNew,
          mark: ctx.mark,
          user: ctx.user,
          act: ctx.act,
        }).toEqual({
          object: CLIENT,
          id: ID,
          action,
          isNew,
          mark,
          user: USER,
          act,
        })
        // Інваріант 6: рівно ключі контракту — жодного клієнта бази.
        const expected = Object.keys(KEYS).filter(
          (k) => k !== "mark" || mark !== undefined
        )
        // `balances` є в кожному `ctx` часу виконання (поза проведенням —
        // зловживання), а типом дається лише проведенню
        // (`docs/architecture/posting.md` «Події й читання для контролю»).
        expect(Reflect.ownKeys(ctx).sort()).toEqual(
          [...expected, "balances"].sort()
        )
      }
      expect(seen).toHaveLength(2)
    }
  )

  it("has no act key without an agent", async () => {
    let keys: (string | symbol)[] = []
    const { runtime } = await withModules({
      "Catalog.Client": {
        beforeWrite({ ctx, draft }) {
          keys = Reflect.ownKeys(ctx)
          return draft
        },
      },
    })
    await runtime.run(session, create)
    expect(keys).not.toContain("act")
    expect(keys).not.toContain("mark")
  })

  it("shares additionalProperties within a phase only; a retry drops the failed attempt", async () => {
    const sizes: [string, number][] = []
    const seen: unknown[] = []
    const ran: number[] = []
    let attempt = 0
    let cores = 0
    const { runtime } = await withModules(
      {
        "Catalog.Client": {
          beforeWrite({ ctx, draft }) {
            attempt++
            const n = attempt
            sizes.push(["client", ctx.additionalProperties.size])
            ctx.additionalProperties.set("seen", n)
            return draft
          },
          async onWrite({ ctx }) {
            const n = ctx.additionalProperties.get("seen") as number
            seen.push(n)
            ctx.afterCommit(() => ran.push(n))
            await ctx.run(createTicket())
          },
        },
        "Catalog.Ticket": {
          beforeWrite({ ctx, draft }) {
            sizes.push(["ticket", ctx.additionalProperties.size])
            ctx.additionalProperties.set("seen", "ticket")
            return draft
          },
        },
      },
      (text) => {
        if (text.includes("ticket_save")) {
          if (cores++ === 0)
            return { error: { code: "40001", message: "retry" } }
          return {
            rows: [
              {
                r: JSON.stringify({
                  id: OTHER,
                  version: cores,
                  code: "R",
                  company_id: COMPANY,
                }),
              },
            ],
          }
        }
        return undefined
      }
    )
    const result = await runtime.run(session, create)
    // Інваріант 16: повтор — з порожніми `additionalProperties`.
    expect(sizes).toEqual([
      ["client", 0],
      ["ticket", 0],
      ["client", 0],
      ["ticket", 0],
    ])
    expect(seen).toEqual([1, 2])
    expect(ran).toEqual([2])
    expect(result.changes.map((c) => [c.id, c.version])).toEqual([
      [ID, 1],
      [OTHER, 2],
    ])
  })
})

describe("ctx lifetime", () => {
  it("rejects a ctx kept past its hook with command.internal", async () => {
    let kept: HookContext | undefined
    const { db, runtime, log } = await withModules({
      "Catalog.Client": {
        onWrite({ ctx }) {
          kept = ctx
        },
      },
    })
    await runtime.run(session, create)
    db.calls.splice(0)
    log.mockClear()
    // Виклик уже доставив пакет: запис зловживання йде нікуди, а відмова —
    // викликачеві.
    expect(await failureOf(kept!.read({ object: RIGHTS, id: OTHER }))).toEqual({
      code: "command.internal",
    })
    expect(await failureOf(kept!.run(rights()))).toEqual({
      code: "command.internal",
    })
    expect(() => kept!.reject("late")).toThrow("command.internal")
    expect(() => kept!.afterCommit(() => {})).toThrow("command.internal")
    // Невичеканий виклик — лише запис у журналі, без unhandled rejection.
    void kept!.run(rights())
    await Promise.resolve()
    expect(db.calls).toEqual([])
    expect(log).not.toHaveBeenCalled()
  })

  it("rejects a ctx of a running hook used from another command", async () => {
    let kept: BeforeWriteContext | undefined
    const a = fakeDatabase({
      query: (text) => (text.includes(" AS row ") ? undefined : answer(text)),
    })
    const first = await createCommandRuntime({
      database: a.database,
      catalog,
      diagnostics: () => {},
      objectModules: {
        "Catalog.Client": {
          async beforeWrite({ ctx, draft }) {
            kept = ctx
            await ctx.read({ object: RIGHTS, id: OTHER })
            return draft
          },
        },
      },
    })
    const { db: b, runtime: second } = await withModules({
      "Catalog.Client": {
        async beforeWrite({ draft }) {
          // Перехоплена відмова однаково закриває чергу команди B.
          await kept!.read({ object: RIGHTS, id: THIRD }).catch(() => undefined)
          return draft
        },
      },
    })
    a.calls.splice(0)
    const running = first.run(session, create)
    const read = await a.next()
    expect(await failureOf(second.run(session, create))).toEqual({
      fate: "not_applied",
      code: "command.internal",
    })
    expect(b.calls).toEqual(ADMITTED)
    read.answer()
    await running
    expect(a.calls).toEqual([
      ...OPEN,
      admitCreate("client"),
      readRights(OTHER),
      ...clientPhase,
      EPOCH,
      COMMIT,
      { release: false },
    ])
  })

  it("fails the command when a hook continuation calls ctx after the hook returned", async () => {
    const { db, runtime, log } = await withModules({
      "Catalog.Client": {
        beforeWrite({ ctx, draft }) {
          ctx
            .read({ object: RIGHTS, id: OTHER })
            .then(() => ctx.read({ object: RIGHTS, id: THIRD }))
            .catch(() => undefined)
          return draft
        },
      },
    })
    expect(await failureOf(runtime.run(session, create))).toEqual({
      fate: "not_applied",
      code: "command.internal",
    })
    // Без `opB` команда не комітить частково.
    expect(db.calls).toEqual([
      ...OPEN,
      admitCreate("client"),
      readRights(OTHER),
      ROLLBACK,
      { release: false },
    ])
    expect(batchesOf(log)).toEqual([[hookFailure()]])
  })

  it("fails a batch whose second hook uses the ctx kept by the first", async () => {
    let kept: BeforeWriteContext | undefined
    const { db, runtime } = await withModules({
      "Catalog.Client": {
        async beforeWrite({ ctx, draft }) {
          if (kept === undefined) kept = ctx
          else
            await kept
              .read({ object: RIGHTS, id: OTHER })
              .catch(() => undefined)
          return draft
        },
      },
    })
    const error = await failureOf(
      runtime.run(session, [create, { ...create, id: OTHER }])
    )
    expect(error).toEqual({ fate: "not_applied", code: "command.internal" })
    expect(db.calls).toEqual([
      ...OPEN,
      admitCreate("client"),
      ...clientPhase,
      admitCreate("client"),
      ROLLBACK,
      { release: false },
    ])
  })

  it("logs command.internal for ctx.run from afterCommit and keeps the result", async () => {
    const { runtime, log } = await withModules({
      "Catalog.Client": {
        onWrite({ ctx }) {
          ctx.afterCommit(() => ctx.run(rights()))
        },
      },
    })
    const result = await runtime.run(session, create)
    expect(result.operations).toHaveLength(1)
    // Зловживання `ctx` у дії — у пакеті `afterCommit` (Р-Ж2-13), разом з
    // відмовою самої дії.
    expect(batchesOf(log)).toEqual([
      [
        hookFailure(),
        shape("runtime.after-commit-error", {
          error: new CommandFailure({ code: "command.internal" }),
        }),
      ],
    ])
  })
})

describe("hook events", () => {
  const clientId = catalog.objects.find((o) => o.name === "Client")!.id

  it("name the object of the hook and the number of its phase in the attempt", async () => {
    const boom = new Error("second hook")
    const { runtime, log } = await withModules({
      "Catalog.Client": {
        beforeWrite({ ctx, draft }) {
          if (ctx.id === OTHER) throw boom
          return draft
        },
      },
    })
    expect(
      await failureOf(runtime.run(session, [create, { ...create, id: OTHER }]))
    ).toEqual({ fate: "not_applied", code: "command.internal" })
    expect(batchesOf(log)).toEqual([
      [hookError(boom, 1, { object: clientId, phase: 1 })],
    ])
  })

  // Фаза без хуків (видалення) теж бере номер: номер — на вході фази, а не
  // в будівнику фази хука.
  it("count a phase without hooks: a delete before the create takes number 0", async () => {
    const boom = new Error("hook after a delete")
    const { runtime, log } = await withModules({
      "Catalog.Client": {
        beforeWrite() {
          throw boom
        },
      },
    })
    expect(
      await failureOf(
        runtime.run(session, [
          { action: "delete", object: CLIENT, id: ID, expectedVersion: 1 },
          { ...create, id: OTHER },
        ])
      )
    ).toEqual({ fate: "not_applied", code: "command.internal" })
    expect(batchesOf(log)).toEqual([
      [hookError(boom, 1, { object: clientId, phase: 1 })],
    ])
  })

  // Корінь і його членство — одна фаза: хук членства має номер фази кореня.
  it("give the membership hook of a root creation the number of the root phase", async () => {
    const ids = generatedIds(ROOT, MEMBER_ROW)
    try {
      const boom = new Error("membership hook")
      const { runtime, log } = await setupRoots(undefined, {
        objectModules: {
          "Catalog.OrgMember": {
            beforeWrite() {
              throw boom
            },
          },
        },
      })
      expect(await failureOf(runtime.run(session, createOrganization))).toEqual(
        { fate: "not_applied", code: "command.internal" }
      )
      const memberId = rootCatalog.objects.find(
        (o) => o.name === "OrgMember"
      )!.id
      expect(batchesOf(log)).toEqual([
        [hookError(boom, 1, { object: memberId, phase: 0 })],
      ])
    } finally {
      ids.mockRestore()
    }
  })

  it("count phases anew on a retry", async () => {
    const boom = new Error("hook of attempt 2")
    let hooks = 0
    let saves = 0
    const { runtime, log } = await withModules(
      {
        "Catalog.Client": {
          beforeWrite({ draft }) {
            if (++hooks === 2) throw boom
            return draft
          },
        },
      },
      (text, params) =>
        text.includes("client_save") && saves++ === 0
          ? { error: { code: "40001", message: "retry" } }
          : (rightsCore(text, params) ?? ticketCore(text, params))
    )
    expect(await failureOf(runtime.run(session, create))).toEqual({
      fate: "not_applied",
      code: "command.internal",
    })
    expect(batchesOf(log)).toEqual([
      [hookError(boom, 2, { object: clientId, phase: 0 })],
    ])
  })
})

describe("afterCommit", () => {
  const registering = (actions: (() => unknown)[]): Modules => ({
    "Catalog.Client": {
      onWrite({ ctx }) {
        for (const action of actions) ctx.afterCommit(action)
      },
    },
  })

  // Дія переживає виклик (з `defer` — і його пакет): областю виклику на час
  // дії є її власний пакет того самого виклику (Р-Ж2-13), а не пакет виклику,
  // який може бути вже доставлений.
  it.each([
    ["without defer", undefined],
    [
      "with defer",
      (work: Promise<unknown>) => void work.catch(() => undefined),
    ],
  ] as const)(
    "runs actions in the packet scope of the call (%s)",
    async (_, defer) => {
      const seen: string[] = []
      let main: string | undefined
      const { runtime } = await setup(rightsCore, {
        objectModules: {
          "Catalog.Client": {
            onWrite({ ctx }) {
              main = currentCall().callId
              ctx.afterCommit(() => {
                seen.push(currentCall().callId)
              })
            },
          },
        },
        ...(defer === undefined ? {} : { defer }),
      })
      await runtime.run(session, create)
      await new Promise((resolve) => setImmediate(resolve))
      expect(seen).toEqual([main])
    }
  )

  it("runs actions in order before run resolves without defer", async () => {
    const order: string[] = []
    const { db, runtime } = await withModules(
      registering([
        () => order.push(`a:${db.calls.length}`),
        () => order.push("b"),
      ])
    )
    await runtime.run(session, create)
    // Після `COMMIT` і `release()`.
    expect(order).toEqual([`a:${OPEN.length + 5}`, "b"])
  })

  it("hands the actions to defer", async () => {
    const order: string[] = []
    const works: Promise<unknown>[] = []
    const gate = deferred()
    const { runtime } = await setup(rightsCore, {
      objectModules: registering([
        async () => {
          order.push("a")
          await gate.promise
          order.push("b")
        },
      ]),
      defer: (work) => works.push(work),
    })
    await runtime.run(session, create)
    // `run` повернувся, не чекаючи дії: її чекає платформа.
    expect(works).toHaveLength(1)
    expect(order).toEqual(["a"])
    gate.resolve()
    await works[0]
    expect(order).toEqual(["a", "b"])
  })

  it("keeps the result when defer throws", async () => {
    const boom = new Error("defer down")
    const { runtime, log } = await setup(rightsCore, {
      objectModules: registering([() => {}]),
      defer: () => {
        throw boom
      },
    })
    const result = await runtime.run(session, create)
    expect(result.operations).toHaveLength(1)
    // Пакет `afterCommit` — коли дія завершилась.
    await new Promise((resolve) => setImmediate(resolve))
    expect(batchesOf(log)).toEqual([
      [shape("runtime.after-commit-error", { error: boom })],
    ])
  })
})

describe("command.nested", () => {
  // Друга команда — окрема транзакція після звільнення з'єднання першої.
  const twoCommands = (...before: unknown[]) => [
    ...OPEN,
    ...before,
    ...clientPhase,
    EPOCH,
    COMMIT,
    { release: false },
    ...OPEN,
    ...rightsRolePhase(),
    EPOCH,
    COMMIT,
    { release: false },
  ]

  it.each(["the same", "another"])(
    "rejects run of %s runtime inside a hook and fails the command",
    async (which) => {
      const otherDb = fakeDatabase({ query: (text) => answer(text) })
      const other: CommandRuntime = await createCommandRuntime({
        database: otherDb.database,
        catalog,
      })
      const inner: unknown[] = []
      const { db, runtime } = await withModules({
        "Catalog.Client": {
          async beforeWrite({ draft }) {
            const target = which === "the same" ? runtime : other
            inner.push(await failureOf(target.run(session, rights())))
            return draft
          },
        },
      })
      otherDb.calls.splice(0)
      expect(await failureOf(runtime.run(session, create))).toEqual({
        fate: "not_applied",
        code: "command.nested",
      })
      expect(inner).toEqual([{ code: "command.nested", fate: "not_applied" }])
      expect(db.calls).toEqual(ADMITTED)
      expect(otherDb.calls).toEqual([])
    }
  )

  it("allows run from a continuation scheduled by a hook after the command", async () => {
    const gate = deferred()
    let continuation: Promise<unknown> | undefined
    const { db, runtime } = await withModules({
      "Catalog.Client": {
        beforeWrite({ draft }) {
          continuation ??= gate.promise.then(() =>
            runtime.run(session, rights())
          )
          return draft
        },
      },
    })
    await runtime.run(session, create)
    gate.resolve()
    await continuation
    expect(db.calls).toEqual(twoCommands(admitCreate("client")))
  })

  it("allows an afterCommit action to start a new command", async () => {
    let nested: Promise<unknown> | undefined
    const { db, runtime } = await withModules({
      "Catalog.Client": {
        onWrite({ ctx }) {
          ctx.afterCommit(() => {
            nested = runtime.run(session, rights())
            return nested
          })
        },
      },
    })
    await runtime.run(session, create)
    await nested
    expect(db.calls).toEqual(twoCommands())
  })
  // І7 (#896, Р-Ж4-9): вкладений виклик з хука не кличе приймача посеред
  // транзакції — його пакет іде в буфер зовнішнього виклику.
  it("delivers the packet of a run nested in a hook with the outer call, after its connection settled", async () => {
    const sink = fullSink()
    let callsInHook: number | undefined
    let dbCallsAtDelivery: number | undefined
    const { db, runtime } = await setup(
      (text, params) => rightsCore(text, params) ?? ticketCore(text, params),
      {
        diagnostics: sink,
        objectModules: {
          "Catalog.Client": {
            async beforeWrite({ draft }) {
              await failureOf(runtime.run(session, rights()))
              callsInHook = sink.mock.calls.length
              return draft
            },
          },
        },
      }
    )
    sink.mockClear()
    sink.mockImplementation(() => {
      dbCallsAtDelivery = db.calls.length
    })
    expect(await failureOf(runtime.run(session, create))).toEqual({
      code: "command.nested",
      fate: "not_applied",
    })
    expect(callsInHook).toBe(0)
    expect(sink).toHaveBeenCalledTimes(1)
    expect(dbCallsAtDelivery).toBe(db.calls.length)
    expect(db.calls).toEqual(ADMITTED)
    const completions = sink.mock.calls[0]![0].map(({ event }) => event).filter(
      ({ name }) => name === "runtime.call"
    )
    expect(completions).toMatchObject([
      { method: "run", code: "command.nested" },
      { method: "run", code: "command.nested" },
    ])
    expect(completions[0]!.callId).not.toBe(completions[1]!.callId)
  })

  // І7: виклик з дії `afterCommit` — незалежна команда з власною доставкою.
  it("delivers the packet of a run from an afterCommit action on its own, before the action ends", async () => {
    const sink = fullSink()
    let callsAtActionEnd: number | undefined
    const { runtime } = await setup(rightsCore, {
      diagnostics: sink,
      objectModules: {
        "Catalog.Client": {
          onWrite({ ctx }) {
            ctx.afterCommit(async () => {
              await runtime.run(session, rights())
              callsAtActionEnd = sink.mock.calls.length
            })
          },
        },
      },
    })
    sink.mockClear()
    await runtime.run(session, create)
    expect(callsAtActionEnd).toBe(1)
    const [fromAction, main] = sink.mock.calls.map(([records]) => records)
    expect(fromAction!.map(({ event }) => event.name)).toEqual(["runtime.call"])
    expect(main!.map(({ event }) => event.name)).toEqual(["runtime.call"])
    expect(fromAction![0]!.event.callId).not.toBe(main![0]!.event.callId)
  })
})

describe("tabular section arrays", () => {
  const ORDER = { kind: "Catalog" as const, name: "Order" }
  const LINE = "66666666-6666-4666-8666-666666666666"
  const order = commandObject({
    name: "Order",
    table: "order",
    tabularSections: sample.tabularSections,
  })
  const orderCatalog = { ...catalog, objects: [...catalog.objects, order] }
  const update = (extra: object = {}): HookOperation =>
    ({
      action: "update",
      object: ORDER,
      id: ID,
      expectedVersion: 1,
      tabularSections: { lines: [{ ref: LINE }] },
      ...extra,
    }) as HookOperation
  const ids = (n: number) =>
    n === 0
      ? "'{}'::uuid[]"
      : `ARRAY[${Array.from({ length: n }, (_, i) => `$${i + 2}::uuid`).join(", ")}]`
  const check = (rows: string[]) => ({
    text:
      'SELECT o."version"::text AS version, (SELECT s."id" FROM' +
      ' "public"."sample_lines" s WHERE s."parent_id" = o."id" AND' +
      ` s."id" <> ALL(${ids(rows.length)}) LIMIT 1) AS missing` +
      ' FROM "public"."order" o WHERE o."id" = $1::uuid',
    params: [ID, ...rows],
  })
  const orderContext = context("update", "order", ID)
  /** Замок замовлення, що несе лише ТЧ. */
  const orderLock = lockPhase("order", "update", "1", '{"id","tabular"}')
  const orderCore = (lines: string[]) =>
    call("order_save", SAVE, [
      JSON.stringify({
        id: ID,
        tabular: { sample_lines: lines.map((id) => ({ id })) },
      }),
      "1",
      null,
    ])
  /** Відповідь оператора перевірки; без рядка — власника не видно. */
  const checked =
    (row?: { version: string; missing: string | null }): Override =>
    (text) =>
      text.includes(" AS missing ")
        ? { rows: row === undefined ? [] : [row] }
        : undefined
  const fresh = checked({ version: "1", missing: null })
  const withOrder = (override: Override, objectModules: Modules = {}) =>
    setup(override, { catalog: orderCatalog, objectModules })

  it("checks the input arrays after the lock and before beforeWrite, in one unit with the context", async () => {
    let before = -1
    const { db, runtime } = await withOrder(fresh, {
      "Catalog.Order": {
        beforeWrite({ draft }) {
          before = db.calls.length
          return draft
        },
      },
    })
    await runtime.run(session, update({ deleteIds: { lines: [OTHER] } }))
    expect(db.calls).toEqual([
      ...OPEN,
      ...orderLock,
      orderContext,
      check([LINE, OTHER]),
      orderContext,
      orderCore([LINE]),
      EPOCH,
      COMMIT,
      { release: false },
    ])
    expect(before).toBe(OPEN.length + 4)
  })

  it.each<[string, Override]>([
    ["the owner is not visible", checked()],
    ["the version differs", checked({ version: "2", missing: OTHER })],
    ["no row is missing", fresh],
  ])("leaves the verdict to the core when %s", async (_, override) => {
    const { db, runtime } = await withOrder(override)
    await runtime.run(session, update())
    expect(db.calls).toEqual([
      ...OPEN,
      orderContext,
      check([LINE]),
      orderContext,
      orderCore([LINE]),
      EPOCH,
      COMMIT,
      { release: false },
    ])
  })

  // П3: одна форма рядка для читання й запису — ТЧ рядка результату йдуть у
  // `tabularSections`, як у картці, і в `runtime.run`, і в `ctx.run` хука.
  it("puts the sections of a result row under tabularSections", async () => {
    const core: Override = (text) =>
      text.includes("order_save")
        ? {
            rows: [
              {
                r: JSON.stringify({
                  id: ID,
                  version: 2,
                  company_id: COMPANY,
                  tabular: {
                    sample_lines: [{ id: LINE, parent_id: ID, line_number: 1 }],
                  },
                }),
              },
            ],
          }
        : undefined
    const row = {
      ref: ID,
      version: 2,
      company: COMPANY,
      tabularSections: {
        lines: [{ ref: LINE, parent: ID, lineNumber: 1 }],
      },
    }
    const both: Override = (text, params) =>
      fresh(text, params) ?? core(text, params)
    const direct = await withOrder(both)
    expect(
      (await direct.runtime.run(session, update())).operations.map(
        ({ row }) => row
      )
    ).toEqual([row])
    let nested: Record<string, unknown> | null | undefined
    const { runtime } = await withOrder(both, {
      "Catalog.Client": {
        async onWrite({ ctx }) {
          nested = await ctx.run(update())
        },
      },
    })
    await runtime.run(session, create)
    expect(nested).toEqual(row)
  })

  it("refuses an array that leaves out an existing row, before hooks and the core", async () => {
    const hook = vi.fn(({ draft }: { draft: object }) => draft)
    const { db, runtime } = await withOrder(
      checked({ version: "1", missing: OTHER }),
      { "Catalog.Order": { beforeWrite: hook } }
    )
    expect(
      await failureOf(
        runtime.run(session, update({ tabularSections: { lines: [] } }))
      )
    ).toEqual({
      fate: "not_applied",
      code: "command.invalid",
      reason: "tabular-rows-missing",
      path: "lines",
      pathKind: "attribute",
      object: ORDER,
    })
    expect(hook).not.toHaveBeenCalled()
    expect(db.calls).toEqual([
      ...OPEN,
      ...orderLock,
      orderContext,
      check([]),
      ROLLBACK,
      { release: false },
    ])
  })

  // Відповідь та сама, що й з хуком: право судять раніше за рядки ТЧ.
  it.each<[string, Override, object]>([
    [
      "with the right the rows are named",
      () => undefined,
      { code: "command.invalid", reason: "tabular-rows-missing" },
    ],
    [
      "without the right that refusal wins",
      (text) =>
        text.includes('"order_admit"')
          ? {
              error: {
                code: "42501",
                message: "command.forbidden",
                detail: "no-right",
              },
            }
          : undefined,
      { code: "command.forbidden", reason: "no-right" },
    ],
  ])(
    "judges the right of a refused array without a hook: %s",
    async (_, admit, error) => {
      const { db, runtime } = await withOrder(
        (text, params) =>
          admit(text, params) ??
          checked({ version: "1", missing: OTHER })(text, params)
      )
      expect(
        await failureOf(
          runtime.run(session, update({ tabularSections: { lines: [] } }))
        )
      ).toMatchObject(error)
      expect(db.calls).toEqual([
        ...OPEN,
        orderContext,
        check([]),
        { ...admitCreate("order"), params: ["update", ID, null] },
        ROLLBACK,
        { release: false },
      ])
    }
  )

  it("refuses an id both in the array and in deleteIds before the database", async () => {
    const { db, runtime } = await withOrder(fresh)
    expect(
      await failureOf(
        runtime.run(session, update({ deleteIds: { lines: [OTHER, LINE] } }))
      )
    ).toEqual({
      fate: "not_applied",
      code: "command.invalid",
      path: "deleteIds.lines.1",
      pathKind: "structural",
      object: ORDER,
    })
    expect(db.calls).toEqual([])
  })

  it("checks the input array, not the array a hook returns", async () => {
    const { db, runtime } = await withOrder(fresh, {
      "Catalog.Order": {
        beforeWrite: () => ({ tabularSections: { lines: [] } }),
      },
    })
    await runtime.run(session, update())
    expect(db.calls).toContainEqual(check([LINE]))
    expect(db.calls).toContainEqual(orderCore([]))
  })

  it("sends no check with fullTabularArrays", async () => {
    const { db, runtime } = await withOrder(fresh)
    await runtime.run(session, update(), { fullTabularArrays: true })
    expect(db.calls).toEqual([
      ...OPEN,
      orderContext,
      orderCore([LINE]),
      EPOCH,
      COMMIT,
      { release: false },
    ])
  })

  // Повний масив сам видаляє пропущені рядки, тож `deleteIds` поруч із ним
  // нічого б не значив: мовчазний ігнор сховав би помилку викликача.
  it("refuses deleteIds with fullTabularArrays before the database", async () => {
    const { db, runtime } = await withOrder(fresh)
    expect(
      await failureOf(
        runtime.run(session, update({ deleteIds: { lines: [OTHER] } }), {
          fullTabularArrays: true,
        })
      )
    ).toEqual({
      fate: "not_applied",
      code: "command.invalid",
      path: "deleteIds",
      pathKind: "structural",
      object: ORDER,
    })
    expect(db.calls).toEqual([])
  })

  it("checks a ctx.run phase even when run has fullTabularArrays", async () => {
    const { db, runtime } = await withOrder(fresh, {
      "Catalog.Client": {
        async onWrite({ ctx }) {
          await ctx.run(update())
        },
      },
    })
    await runtime.run(session, create, { fullTabularArrays: true })
    expect(db.calls).toEqual([
      ...OPEN,
      ...clientPhase,
      orderContext,
      check([LINE]),
      orderContext,
      orderCore([LINE]),
      EPOCH,
      COMMIT,
      { release: false },
    ])
  })

  it("does not check a create", async () => {
    const { db, runtime } = await withOrder(fresh)
    await runtime.run(session, {
      action: "create",
      object: ORDER,
      id: ID,
      values: { company: COMPANY },
      tabularSections: { lines: [{ ref: LINE }] },
    })
    expect(
      db.calls.some((c) => "text" in c && c.text.includes(" AS missing "))
    ).toBe(false)
  })

  it("shows beforeWrite the whole input array without deleteIds", async () => {
    const seen: unknown[] = []
    const { runtime } = await withOrder(fresh, {
      "Catalog.Order": {
        beforeWrite({ draft }) {
          seen.push(structuredClone(draft))
          return draft
        },
      },
    })
    await runtime.run(session, update({ deleteIds: { lines: [OTHER] } }))
    expect(seen).toEqual([{ tabularSections: { lines: [{ ref: LINE }] } }])
  })

  describe("reduced input limits", () => {
    const tooLarge = {
      code: "command.invalid",
      reason: "tabular-too-large",
      path: "lines",
      pathKind: "attribute",
      object: ORDER,
    }
    const twoLines = update({
      tabularSections: { lines: [{ ref: LINE }, { ref: OTHER }] },
    })

    it.each<[string, Partial<CommandRuntimeOptions>, unknown, object]>([
      [
        "a batch over maxBatch",
        { maxBatch: 2 },
        [create, create, create],
        { code: "command.invalid", reason: "batch-too-large" },
      ],
      [
        "a section over maxTabularLines",
        { maxTabularLines: 1 },
        twoLines,
        tooLarge,
      ],
      [
        "a section over maxTabularLines in the second operation of a batch",
        { maxTabularLines: 1 },
        [update(), twoLines],
        tooLarge,
      ],
    ])("refuses %s before the database", async (_, limits, input, error) => {
      const { db, runtime } = await setup(fresh, {
        catalog: orderCatalog,
        ...limits,
      })
      expect(await failureOf(runtime.run(session, input as Operation))).toEqual(
        { ...error, fate: "not_applied" }
      )
      expect(db.calls).toEqual([])
    })

    it("runs a batch and a section at the reduced limits", async () => {
      const { db, runtime } = await setup(fresh, {
        catalog: orderCatalog,
        maxBatch: 2,
        maxTabularLines: 1,
      })
      await runtime.run(session, [create, update()])
      expect(db.calls.slice(-2)).toEqual([COMMIT, { release: false }])
    })

    it("refuses a ctx.run section over maxTabularLines before its statements", async () => {
      const { db, runtime } = await setup(fresh, {
        catalog: orderCatalog,
        maxTabularLines: 1,
        objectModules: {
          "Catalog.Client": {
            async onWrite({ ctx }) {
              await ctx.run(twoLines)
            },
          },
        },
      })
      expect(await failureOf(runtime.run(session, create))).toEqual({
        ...tooLarge,
        fate: "not_applied",
      })
      expect(db.calls).toEqual([
        ...OPEN,
        ...clientPhase,
        ROLLBACK,
        { release: false },
      ])
    })

    // Оператор перевірки шле параметр на кожен id: масив і `deleteIds` на
    // сталій межі мусять уміститися в один оператор нижче межі Postgres.
    const rowId = (variant: string, i: number) =>
      `00000000-0000-4000-${variant}000-${String(i).padStart(12, "0")}`
    const full = (lines: number) =>
      update({
        tabularSections: {
          lines: Array.from({ length: lines }, (_, i) => ({
            ref: rowId("8", i),
          })),
        },
        deleteIds: {
          lines: Array.from({ length: TABULAR_LINES_MAX }, (_, i) =>
            rowId("9", i)
          ),
        },
      })

    it("checks TABULAR_LINES_MAX rows and as many deleteIds in one statement", async () => {
      const { db, runtime } = await withOrder(fresh)
      await runtime.run(session, full(TABULAR_LINES_MAX))
      const checks = db.calls.filter(
        (c) => "text" in c && c.text.includes(" AS missing ")
      )
      expect(checks).toHaveLength(1)
      const [statement] = checks as { params: readonly unknown[] }[]
      expect(statement!.params.length).toBeLessThanOrEqual(
        2 * TABULAR_LINES_MAX + 1
      )
    })

    it("refuses one row over TABULAR_LINES_MAX before the database", async () => {
      const { db, runtime } = await withOrder(fresh)
      expect(
        await failureOf(runtime.run(session, full(TABULAR_LINES_MAX + 1)))
      ).toEqual({ ...tooLarge, fate: "not_applied" })
      expect(db.calls).toEqual([])
    })
  })

  it("correlates the section with its owner on every column of the foreign key", async () => {
    const [lines] = sample.tabularSections
    const composite = commandObject({
      name: "Order",
      table: "order",
      tabularSections: [
        {
          ...lines!,
          constraints: [
            {
              name: lines!.parentConstraint,
              kind: "foreignKey",
              columns: ["parent_id", "company_id"],
              references: ["id", "company_id"],
            },
          ],
        },
      ],
    })
    const { db, runtime } = await setup(fresh, {
      catalog: { ...catalog, objects: [...catalog.objects, composite] },
    })
    await runtime.run(session, update())
    const plain = check([LINE])
    expect(db.calls).toContainEqual({
      ...plain,
      text: plain.text.replace(
        's."parent_id" = o."id"',
        's."parent_id" = o."id" AND s."company_id" = o."company_id"'
      ),
    })
  })
})

describe("ctx.read of a register", () => {
  const MOVEMENTS = '"public"."stock" t'
  const run = (
    read: (ctx: Pick<HookContext, "read">) => Promise<unknown>,
    override?: Override
  ) => {
    const seen: unknown[] = []
    return {
      seen,
      ready: setup(override, {
        catalog: registerCatalog,
        objectModules: {
          "Catalog.Client": {
            async beforeWrite({ ctx, draft }) {
              seen.push(await read(ctx))
              return draft
            },
          },
        },
      }),
    }
  }

  it("reads the source in the command transaction, before the phase, and decodes it strictly", async () => {
    const { seen, ready } = run(
      (ctx) =>
        ctx.read({
          register: STOCK,
          source: "movements",
          where: { attribute: "item", op: "eq", value: OTHER },
          limit: 5,
        }),
      (text) =>
        text.includes(MOVEMENTS)
          ? {
              rows: [
                {
                  row: JSON.stringify({
                    org_id: COMPANY,
                    recorder_type: "doc",
                    recorder_id: ID,
                    line_number: 1,
                    item_id: OTHER,
                    qty: "1.5000",
                  }),
                },
              ],
            }
          : undefined
    )
    const { db, runtime } = await ready
    await runtime.run(session, create)
    const texts = db.calls.flatMap((c) => ("text" in c ? [c.text] : []))
    const read = texts.findIndex((t) => t.includes(MOVEMENTS))
    expect(read).toBeGreaterThan(-1)
    expect(read).toBeLessThan(texts.findIndex((t) => t.includes("client_save")))
    expect(seen).toEqual([
      {
        rows: [
          {
            org: COMPANY,
            recorder: { type: "Document.Doc", id: ID },
            lineNumber: 1,
            item: OTHER,
            quantity: "1.5000",
          },
        ],
      },
    ])
  })

  it("a builder refusal of a register form fails the command with the register named", async () => {
    const { ready } = run((ctx) =>
      ctx.read({
        register: STOCK,
        source: {
          virtualTable: "balance",
          at: "2026-03-01T10:00:00Z",
          recorder: { object: OTHER_DOC, id: ID },
        },
        limit: 5,
      })
    )
    const { db, runtime } = await ready
    await expect(runtime.run(session, create)).rejects.toMatchObject({
      error: {
        code: "command.invalid",
        object: STOCK,
        path: "source.recorder.object",
      },
    })
    expect(db.calls.some((c) => "text" in c && c.text.includes("stock"))).toBe(
      false
    )
  })
})
