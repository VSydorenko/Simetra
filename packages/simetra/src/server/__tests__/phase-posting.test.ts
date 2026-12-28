import {
  SIGNAL_INVALIDATE_FUNCTION_NAME,
  SIGNAL_MODE_SETTING,
  runtimeCatalogSchema,
  type ObjectModule,
  type HookOperation,
  type Operation,
  type RuntimeObject,
  type StandardAction,
} from "simetra/model"
import { describe, expect, it } from "vitest"
import { failureOf, type Answer } from "./fake-database"
import {
  COMPANY,
  ID,
  OTHER,
  PREPARE,
  catalog,
  commandObject,
  sample,
} from "./fixtures"
import {
  BEGIN,
  OPEN,
  call,
  context,
  fieldSave,
  session,
  setup,
  type Override,
} from "./harness"
import { CommandFailure } from "simetra/model"
import {
  checkTabularRows,
  prepareInput,
  type PreparedOperation,
} from "../phase"
import type { TransactionHandle } from "../db-transaction"
import type { RowOperation } from "../values"

/**
 * Версія в пакеті й фази документа (`docs/architecture/posting.md` «Операції й
 * пакет»): замок, повторне відкриття, `post`/`unpost`, носій версій. Рівень
 * unit: доводиться порядок і параметри операторів та вердикти T3, а не робота
 * ядер у базі.
 */

const DOC = { kind: "Document" as const, name: "Doc" }
const SAVE_SQL = "$1::jsonb, $2::bigint, $3::jsonb"
const LOCK_SQL = "$1::text, $2::uuid, $3::bigint, $4::jsonb, $5::text[]"
/** Замок зміни `code` за версією — вхід більшості кейсів. */
const lockBy = (version: number, keys = '{"id","code"}') => [
  "update",
  ID,
  String(version),
  null,
  keys,
]
/** Замок зміни `code` за полями з базою `{ code: "A" }`: версії немає. */
const LOCK_BY_FIELDS = ["update", ID, null, '{"code":"A"}', '{"id","code"}']

const target = (fn: string, ctx: StandardAction) => ({
  function: { schema: "public", name: `doc_${fn}` },
  context: ctx,
})
const operations: RuntimeObject["operations"] = {
  create: target("save", "create"),
  update: target("save", "update"),
  markDeletion: target("mark_deletion", "markDeletion"),
  post: { ...target("post", "post"), recorderForeignKeys: [], registers: [] },
  unpost: { ...target("unpost", "unpost"), reopen: target("reopen", "unpost") },
}
const posted = {
  name: "posted",
  column: "posted",
  pgType: "boolean",
  castType: "boolean",
  type: "Boolean" as const,
  required: false,
  insert: false,
  update: false,
}
const base = commandObject({ name: "Doc", table: "doc", operations })
const doc = runtimeObjectSchema(base)
function runtimeObjectSchema(o: RuntimeObject): RuntimeObject {
  return {
    ...o,
    kind: "Document",
    attributes: [...o.attributes, posted],
    tabularSections: sample.tabularSections,
  }
}
const docCatalog = runtimeCatalogSchema.parse({
  ...catalog,
  objects: [...catalog.objects, doc],
})

/** Рядок бази як його бачать ядра: версія росте на кожен запис. */
function world(initial: { version: number; posted: boolean }) {
  const row = { ...initial }
  const log: string[] = []
  const conflict = (): Answer => ({
    error: {
      code: "P0001",
      message: "command.conflict",
      detail: "version",
      hint: String(row.version),
    },
  })
  const result = () => ({
    rows: [
      {
        r: JSON.stringify({
          id: ID,
          version: row.version,
          posted: row.posted,
          code: "A",
          company_id: COMPANY,
        }),
      },
    ],
  })
  const override: Override = (text, params) => {
    const fn = /"public"\."doc_(\w+)"/.exec(text)?.[1]
    if (fn === undefined) return undefined
    log.push(fn)
    const version = fn === "lock" ? params[2] : params[1]
    // `lock` і `save` за полями версії не звіряють.
    const byFields = fn === "save" && params[2] !== null
    if (!byFields && version !== null && Number(version) !== row.version) {
      return conflict()
    }
    if (fn === "lock") return result()
    // Страховка ядра позначки: проведеного рядка воно не позначає.
    if (fn === "mark_deletion" && row.posted) {
      return { error: { code: "P0001", message: "document.posted" } }
    }
    if (fn === "reopen" || fn === "unpost") row.posted = false
    if (fn === "post") row.posted = true
    const before = row.version
    row.version += 1
    if (!byFields) return result()
    return { rows: result().rows.map(({ r }) => ({ r: fieldSave(r, before) })) }
  }
  return { row, log, override }
}

const upd = (extra: object = {}, version: number | null = 10) =>
  ({
    action: "update",
    object: DOC,
    id: ID,
    values: { code: "B" },
    ...(version === null ? {} : { expectedVersion: version }),
    ...extra,
  }) as HookOperation
const act = (action: "post" | "unpost" | "markDeletion", version?: number) =>
  ({
    action,
    object: DOC,
    id: ID,
    ...(action === "markDeletion" ? { mark: true } : {}),
    ...(version === undefined ? {} : { expectedVersion: version }),
  }) as RowOperation

const run = async (
  w: ReturnType<typeof world>,
  input: Operation | Operation[],
  objectModules: Record<string, ObjectModule<object>> = {}
) => {
  const { db, runtime } = await setup(w.override, {
    catalog: docCatalog,
    objectModules,
  })
  return { db, runtime, result: runtime.run(session, input) }
}
const phases = (db: { calls: unknown[] }) =>
  (db.calls.slice(OPEN.length) as { text?: string; params: string[] }[]).filter(
    (c): c is { text: string; params: string[] } => c.text !== undefined
  )
const kernelParams = (db: { calls: unknown[] }, fn: string) =>
  phases(db)
    .filter((c) => c.text?.includes(`"doc_${fn}"`))
    .map((c) => c.params)

describe("lock and reopen phases of a document update", () => {
  it("locks an unposted row with the client version, then saves", async () => {
    const w = world({ version: 10, posted: false })
    const { db, result } = await run(w, upd())
    await result
    expect(db.calls[1]).toEqual(BEGIN)
    expect(db.calls.slice(OPEN.length, OPEN.length + 4)).toEqual([
      context("update", "doc", ID),
      call("doc_lock", LOCK_SQL, lockBy(10)),
      context("update", "doc", ID),
      call("doc_save", SAVE_SQL, [
        JSON.stringify({ id: ID, code: "B" }),
        "10",
        null,
      ]),
    ])
  })

  it("reopens a posted row for [update, post]: versions follow the results", async () => {
    const w = world({ version: 10, posted: true })
    const { db, result } = await run(w, [upd(), act("post")])
    await result
    expect(w.log).toEqual(["lock", "reopen", "save", "post"])
    // lock 10 → (10), reopen на версії замка → 11, save на версії reopen → 12, post → 13.
    expect(kernelParams(db, "lock")).toEqual([lockBy(10)])
    expect(kernelParams(db, "reopen")).toEqual([[ID, "10"]])
    expect(kernelParams(db, "save").map((p) => p[1])).toEqual(["11"])
    expect(kernelParams(db, "post")).toEqual([[ID, "12"]])
    const contexts = phases(db)
      .filter((c) => c.text.includes("simetra.command"))
      .map((c) => JSON.parse(c.params[0]!).action)
    expect(contexts).toEqual(["update", "unpost", "update", "post"])
  })

  // Поля звіряє замок, ще до повторного відкриття: `save` дістає вже версію й
  // відповідає самим рядком, а версія «до» — із замка.
  it.each([
    ["a draft", false, "10", ["lock", "save"]],
    ["a posted row", true, "11", ["lock", "reopen", "save", "post"]],
  ])(
    "the lock judges a by-fields update of %s; the save gets the version",
    async (_, isPosted, version, log) => {
      const w = world({ version: 10, posted: isPosted })
      const { db, result } = await run(
        w,
        upd({ expectedValues: { code: "A" } }, 3) as Operation
      )
      const { operations } = await result
      expect(w.log).toEqual(log)
      expect(kernelParams(db, "lock")).toEqual([LOCK_BY_FIELDS])
      expect(kernelParams(db, "save")).toEqual([
        [JSON.stringify({ id: ID, code: "B" }), version, null],
      ])
      expect(operations[0]!.previousVersion).toBe(10)
    }
  )

  it("other fields refuse in the lock: the document is not reopened", async () => {
    const w = world({ version: 10, posted: true })
    const { result } = await run(
      {
        ...w,
        override: (text, params) => {
          const answer = w.override(text, params)
          return text.includes('"doc_lock"')
            ? {
                error: {
                  code: "P0001",
                  message: "command.conflict",
                  detail: "fields",
                  hint: "10",
                },
              }
            : answer
        },
      },
      upd({ expectedValues: { code: "X" } }, 3) as Operation
    )
    expect(await failureOf(result)).toMatchObject({
      code: "command.conflict",
      reason: "fields",
      currentVersion: 10,
    })
    expect(w.log).toEqual(["lock"])
  })

  it("the keys of the lock name the tabular part of the input", async () => {
    const w = world({ version: 10, posted: false })
    const { db, result } = await run(
      {
        ...w,
        override: (text, params) =>
          text.includes(" AS missing ")
            ? { rows: [] }
            : w.override(text, params),
      },
      upd({
        tabularSections: { lines: [{ ref: OTHER, qty: 1 }] },
      }) as Operation
    )
    await result
    expect(kernelParams(db, "lock")).toEqual([
      lockBy(10, '{"id","code","tabular"}'),
    ])
  })

  it("the lock judges the fields of an object with beforeWrite too: a stale version is no conflict", async () => {
    const w = world({ version: 10, posted: false })
    const { db, result } = await run(
      w,
      upd({ expectedValues: { code: "A" } }, 3),
      {
        "Document.Doc": { beforeWrite: ({ draft }) => draft },
      }
    )
    const { operations } = await result
    expect(kernelParams(db, "lock")).toEqual([LOCK_BY_FIELDS])
    expect(operations).toMatchObject([
      { previousVersion: 10, writtenVersion: 11 },
    ])
  })
})

describe("update of a posted document posts it again itself (#1449)", () => {
  const again = upd({ values: { code: "C" } }, null) as Operation
  const unmark = { ...act("markDeletion"), mark: false } as Operation
  /** Хуки документа, що пишуть свої імена в журнал ядер. */
  const logging = (w: ReturnType<typeof world>) => ({
    "Document.Doc": {
      beforeWrite: ({ draft }: { draft: object }) => {
        w.log.push("beforeWrite")
        return draft
      },
      onWrite: () => {
        w.log.push("onWrite")
      },
      posting: () => {
        w.log.push("posting")
      },
      undoPosting: () => {
        w.log.push("undoPosting")
      },
    } as ObjectModule<object>,
  })
  const REOPENED = ["lock", "reopen", "save"]

  it("lock, reopen, the save with its hooks, then post with posting; one result and one change", async () => {
    const w = world({ version: 10, posted: true })
    const { db, result } = await run(w, upd() as Operation, logging(w))
    const { operations, changes } = await result
    expect(w.log).toEqual([
      "lock",
      "reopen",
      "beforeWrite",
      "save",
      "onWrite",
      "post",
      "posting",
    ])
    // Кожна фаза йде від версії попередньої: 10, відкриття 11, запис 12.
    expect(kernelParams(db, "lock")).toEqual([lockBy(10)])
    expect(kernelParams(db, "reopen")).toEqual([[ID, "10"]])
    expect(kernelParams(db, "save").map((p) => p[1])).toEqual(["11"])
    expect(kernelParams(db, "post")).toEqual([[ID, "12"]])
    const contexts = phases(db)
      .filter((c) => c.text.includes("simetra.command"))
      .map((c) => JSON.parse(c.params[0]!).action)
    expect(contexts).toEqual(["update", "unpost", "update", "post"])
    expect(operations).toMatchObject([
      {
        row: { posted: true, version: 13 },
        previousVersion: 10,
        writtenVersion: 13,
      },
    ])
    expect(operations).toHaveLength(1)
    expect(changes).toMatchObject([
      { id: ID, version: 13, operation: "update" },
    ])
    expect(changes).toHaveLength(1)
  })

  it("an update by fields: the posting takes the version of the save", async () => {
    const w = world({ version: 10, posted: true })
    const { db, result } = await run(
      w,
      upd({ expectedValues: { code: "A" } }, 3) as Operation
    )
    const { operations } = await result
    expect(kernelParams(db, "lock")).toEqual([LOCK_BY_FIELDS])
    expect(kernelParams(db, "post")).toEqual([[ID, "12"]])
    expect(operations).toMatchObject([
      { previousVersion: 10, writtenVersion: 13 },
    ])
  })

  it.each<[string, Operation[], boolean, string[]]>([
    [
      "[update, update]: once, after the last one",
      [upd() as Operation, again],
      true,
      [...REOPENED, "lock", "save", "post"],
    ],
    [
      "[update, update] of a draft: never",
      [upd() as Operation, again],
      false,
      ["lock", "save", "lock", "save"],
    ],
    [
      "[update, post, update]: the client's post, then the server",
      [upd() as Operation, act("post"), again],
      true,
      [...REOPENED, "post", ...REOPENED, "post"],
    ],
    [
      "[update, unmark, post]: only the client's post",
      [upd() as Operation, unmark, act("post")],
      true,
      [...REOPENED, "mark_deletion", "post"],
    ],
    [
      "[update, unpost] of another document",
      [upd() as Operation, { ...act("unpost", 13), id: OTHER } as Operation],
      true,
      [...REOPENED, "post", "unpost"],
    ],
  ])("%s", async (_, batch, posted, log) => {
    const w = world({ version: 10, posted })
    const { result } = await run(w, batch)
    await result
    expect(w.log).toEqual(log)
  })

  it("an update that only leaves the debt answers its own saved row", async () => {
    const w = world({ version: 10, posted: true })
    const { result } = await run(w, [upd() as Operation, again])
    const { operations, changes } = await result
    expect(operations).toMatchObject([
      {
        row: { posted: false, version: 12 },
        previousVersion: 10,
        writtenVersion: 12,
      },
      {
        row: { posted: true, version: 14 },
        previousVersion: 12,
        writtenVersion: 14,
      },
    ])
    expect(changes.map((c) => [c.operation, c.version])).toEqual([
      ["update", 12],
      ["update", 14],
    ])
  })

  it.each<[string, Operation[]]>([
    ["[update, unpost]", [upd() as Operation, act("unpost")]],
    ["[update, markDeletion]", [upd() as Operation, act("markDeletion")]],
    ["[update, update, unpost]", [upd() as Operation, again, act("unpost")]],
    ["[update, unmark, unpost]", [upd() as Operation, unmark, act("unpost")]],
  ])("%s is refused before the reopening", async (_, batch) => {
    const w = world({ version: 10, posted: true })
    const { result } = await run(w, batch, logging(w))
    expect(await failureOf(result)).toEqual({
      fate: "not_applied",
      code: "command.invalid",
      reason: "reopen-without-post",
      object: DOC,
    })
    expect(w.log).toEqual(["lock"])
  })

  it("the change keeps its place: changes nested in its hooks come after it", async () => {
    const w = world({ version: 10, posted: true })
    const client = { kind: "Catalog" as const, name: "Client" }
    const { result } = await run(w, upd() as Operation, {
      "Document.Doc": {
        async posting({ ctx }) {
          await ctx.run({
            action: "markDeletion",
            object: client,
            id: OTHER,
            mark: true,
            expectedVersion: 1,
          })
        },
      },
    })
    const { changes } = await result
    expect(changes.map((c) => [c.object.name, c.operation])).toEqual([
      ["Doc", "update"],
      ["Client", "markDeletion"],
    ])
    expect(changes[0]!.version).toBe(13)
  })

  // Проведення — ще одна сигнальна фаза (docs/architecture/realtime.md
  // «Злиття»): на порозі 2 режим злиття вмикає збереження, тож пару повідомляє
  // вже `invalidate` після ядра `post`.
  it("the reopening, the save and the posting count as signal phases", async () => {
    const w = world({ version: 10, posted: true })
    const { db, runtime } = await setup(w.override, {
      catalog: docCatalog,
      signalMergeThreshold: 2,
    })
    await runtime.run(session, upd() as Operation)
    const order = phases(db).flatMap(({ text }) => {
      const kernel = /"public"\."doc_(\w+)"/.exec(text)?.[1]
      if (kernel !== undefined) return [kernel]
      if (text.includes(SIGNAL_MODE_SETTING)) return ["merge"]
      return text.includes(SIGNAL_INVALIDATE_FUNCTION_NAME)
        ? ["invalidate"]
        : []
    })
    expect(order).toEqual([
      "lock",
      "reopen",
      "save",
      "merge",
      "post",
      "invalidate",
    ])
  })

  /** `save` відповідає й рядками ТЧ, `post` — лише шапкою, як у ядер. */
  const withLines = (w: ReturnType<typeof world>): Override => {
    return (text, params) => {
      const answer = w.override(text, params) as
        { rows?: { r: string }[] } | undefined
      if (!text.includes('"doc_save"') || answer?.rows === undefined)
        return answer as Answer | undefined
      const row = JSON.parse(answer.rows[0]!.r) as object
      const lines = [{ id: OTHER, line_number: 1, qty_col: 7 }]
      return {
        rows: [
          { r: JSON.stringify({ ...row, tabular: { sample_lines: lines } }) },
        ],
      }
    }
  }
  const LINES = { lines: [{ ref: OTHER, lineNumber: 1, qty: 7 }] }

  it.each([true, false])(
    "the answer has the saved lines, posted before: %s",
    async (posted) => {
      const w = world({ version: 10, posted })
      const { result } = await run(
        { ...w, override: withLines(w) },
        upd() as Operation
      )
      const { operations } = await result
      expect(operations[0]!.row).toEqual({
        ref: ID,
        version: posted ? 13 : 11,
        posted,
        code: "A",
        company: COMPANY,
        tabularSections: LINES,
      })
    }
  )

  it("ctx.run gives the same row: the header after the posting, the saved lines", async () => {
    const w = world({ version: 10, posted: true })
    const rows: unknown[] = []
    const { runtime } = await setup(withLines(w), {
      catalog: docCatalog,
      objectModules: {
        "Catalog.Client": {
          async onWrite({ ctx }) {
            rows.push(await ctx.run(upd()))
          },
        },
      },
    })
    await runtime.run(session, {
      action: "markDeletion",
      object: { kind: "Catalog", name: "Client" },
      id: OTHER,
      mark: true,
      expectedVersion: 1,
    })
    expect(rows).toMatchObject([
      { posted: true, version: 13, tabularSections: LINES },
    ])
  })

  // Рядок від замка тримає ця транзакція, тож змінити його міг лише її хук:
  // проведення йде від його версії, а не від версії збереження.
  it("onWrite that updates its own row: posted from the last own version, the answer has no lines", async () => {
    const w = world({ version: 10, posted: true })
    const { db, runtime } = await setup(withLines(w), {
      catalog: docCatalog,
      objectModules: {
        "Document.Doc": {
          async onWrite({ ctx, row }) {
            const { version } = row as { version?: number }
            if (version === 12) await ctx.run(upd({}, 12))
          },
        },
      },
    })
    const { operations, changes } = await runtime.run(
      session,
      upd() as Operation
    )
    expect(w.log).toEqual([...REOPENED, "lock", "save", "post"])
    expect(kernelParams(db, "post")).toEqual([[ID, "13"]])
    expect(operations).toEqual([
      {
        row: {
          ref: ID,
          version: 14,
          posted: true,
          code: "A",
          company: COMPANY,
        },
        previousVersion: 10,
        writtenVersion: 14,
      },
    ])
    // Запис операції стоїть раніше за вкладений і має пізнішу версію.
    expect(changes.map((c) => [c.operation, c.version])).toEqual([
      ["update", 14],
      ["update", 13],
    ])
  })

  // Рядок іншого об'єкта під тим самим id — не власна зміна документа.
  it("onWrite that changes another row: posted from the save, the lines stay", async () => {
    const w = world({ version: 10, posted: true })
    const { db, runtime } = await setup(withLines(w), {
      catalog: docCatalog,
      objectModules: {
        "Document.Doc": {
          async onWrite({ ctx }) {
            await ctx.run({
              action: "markDeletion",
              object: { kind: "Catalog", name: "Client" },
              id: ID,
              mark: true,
              expectedVersion: 1,
            })
          },
        },
      },
    })
    const { operations, changes } = await runtime.run(
      session,
      upd() as Operation
    )
    expect(changes.map((c) => [c.object.name, c.id])).toEqual([
      ["Doc", ID],
      ["Client", ID],
    ])
    expect(kernelParams(db, "post")).toEqual([[ID, "12"]])
    expect(operations[0]!.row).toMatchObject({ tabularSections: LINES })
  })

  it.each([
    ["lock", "update"],
    ["reopen", "unpost"],
    ["post", "post"],
  ])("a refused right in %s names the operation %s", async (fn, operation) => {
    const w = world({ version: 10, posted: true })
    const { result } = await run(
      {
        ...w,
        override: (text, params) =>
          text.includes(`"doc_${fn}"`)
            ? {
                error: {
                  code: "42501",
                  message: "command.forbidden",
                  detail: "no-right",
                },
              }
            : w.override(text, params),
      },
      upd() as Operation
    )
    expect(await failureOf(result)).toMatchObject({
      code: "command.forbidden",
      reason: "no-right",
      operation,
    })
  })

  it("a rejection in posting keeps its reason and names post", async () => {
    const w = world({ version: 10, posted: true })
    const { result } = await run(w, upd() as Operation, {
      "Document.Doc": {
        // `post` тут — фаза самої команди, а не `ctx.run`: шлях лишається.
        posting: ({ ctx }) => ctx.reject("period-closed", { path: "period" }),
      },
    })
    expect(await failureOf(result)).toEqual({
      fate: "not_applied",
      code: "command.rejected",
      reason: "period-closed",
      operation: "post",
      problems: [{ code: "period-closed", path: "period" }],
      object: DOC,
    })
  })
})

describe("update of a document whose posting runs (#1449)", () => {
  const IN_PROGRESS = {
    fate: "not_applied",
    code: "command.invalid",
    reason: "posting-in-progress",
    object: DOC,
  }

  it.each<[string, Operation, string[]]>([
    ["post", act("post", 10), ["post"]],
    ["update", upd() as Operation, ["lock", "reopen", "save", "post"]],
  ])(
    "its own update from posting of a plain %s is refused before the lock",
    async (action, operation, log) => {
      const w = world({ version: 10, posted: action === "update" })
      const { result } = await run(w, operation, {
        "Document.Doc": {
          async posting({ ctx, row }) {
            await ctx.run(
              upd({}, (row as { version?: number }).version!) as HookOperation
            )
          },
        },
      })
      expect(await failureOf(result)).toEqual(IN_PROGRESS)
      expect(w.log).toEqual(log)
    }
  )

  // Рядок світу один на всі ключі: версії обох документів ідуть одним рядом.
  it("also through the posting of a second document, whatever the case of the id", async () => {
    const first = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
    const w = world({ version: 10, posted: false })
    const { result } = await run(
      w,
      { ...act("post", 10), id: first } as Operation,
      {
        "Document.Doc": {
          async posting({ ctx }) {
            await ctx.run(
              ctx.id === first
                ? upd({ id: OTHER }, 11)
                : upd({ id: first.toUpperCase() }, 14)
            )
          },
        },
      }
    )
    expect(await failureOf(result)).toEqual(IN_PROGRESS)
    expect(w.log).toEqual(["post", "lock", "reopen", "save", "post"])
  })

  it("the ban ends with the event: an update after the post passes", async () => {
    const w = world({ version: 10, posted: false })
    const { result } = await run(
      w,
      [act("post", 10), upd({}, null) as Operation],
      { "Document.Doc": { posting: () => undefined } }
    )
    await result
    expect(w.log).toEqual(["post", "lock", "reopen", "save", "post"])
  })

  // Забороняє лише `posting`: після скасування документ — чернетка, і зміна з
  // `undoPosting` його не проводить.
  it("undoPosting may update its own document", async () => {
    const w = world({ version: 10, posted: true })
    const { result } = await run(w, act("unpost", 10), {
      "Document.Doc": {
        async undoPosting({ ctx }) {
          await ctx.run(upd({}, 11))
        },
      },
    })
    const { operations } = await result
    expect(w.log).toEqual(["unpost", "lock", "save"])
    expect(w.row).toEqual({ version: 12, posted: false })
    expect(operations.map((o) => o.writtenVersion)).toEqual([11])
  })
})

describe("markDeletion of a document unposts it itself (#1409)", () => {
  const unmark = { ...act("markDeletion", 10), mark: false } as Operation

  it("a posted row: lock, unpost with undoPosting, then the mark; one result and one change", async () => {
    const w = world({ version: 10, posted: true })
    const seen: unknown[] = []
    const { db, result } = await run(w, act("markDeletion", 10), {
      "Document.Doc": {
        undoPosting: ({ ctx, row }) => {
          w.log.push("undoPosting")
          seen.push([ctx.action, (row as { posted?: boolean }).posted])
        },
        beforeWrite: ({ ctx, draft }) => {
          w.log.push("beforeWrite")
          seen.push([ctx.action])
          return draft
        },
        onWrite: () => {
          w.log.push("onWrite")
        },
      },
    })
    const { operations, changes } = await result
    expect(w.log).toEqual([
      "lock",
      "unpost",
      "undoPosting",
      "beforeWrite",
      "mark_deletion",
      "onWrite",
    ])
    expect(seen).toEqual([["unpost", false], ["markDeletion"]])
    // Кожна фаза йде від версії попередньої: замок 10, скасування 10 → 11.
    expect(kernelParams(db, "lock")).toEqual([
      ["markDeletion", ID, "10", null, null],
    ])
    expect(kernelParams(db, "unpost")).toEqual([[ID, "10"]])
    expect(kernelParams(db, "mark_deletion")).toEqual([[ID, "11", "true"]])
    const contexts = phases(db)
      .filter((c) => c.text.includes("simetra.command"))
      .map((c) => JSON.parse(c.params[0]!).action)
    expect(contexts).toEqual(["markDeletion", "unpost", "markDeletion"])
    expect(operations).toMatchObject([
      { row: { posted: false }, previousVersion: 10, writtenVersion: 12 },
    ])
    expect(changes).toMatchObject([
      { id: ID, version: 12, operation: "markDeletion" },
    ])
    expect(changes).toHaveLength(1)
  })

  // Зняття позначки проведення не чіпає, але хук стоїть за замком і тут.
  it.each([
    ["with beforeWrite takes the lock and does not unpost", true],
    ["without a hook goes straight to the core", false],
  ])("a removal of the mark %s", async (_, hooked) => {
    const w = world({ version: 10, posted: false })
    const { result } = await run(
      w,
      unmark,
      hooked
        ? {
            "Document.Doc": {
              beforeWrite: ({ draft }) => {
                w.log.push("beforeWrite")
                return draft
              },
            },
          }
        : {}
    )
    const { operations } = await result
    expect(w.log).toEqual([
      ...(hooked ? ["lock", "beforeWrite"] : []),
      "mark_deletion",
    ])
    expect(operations).toMatchObject([
      { previousVersion: 10, writtenVersion: 11 },
    ])
  })

  it("a removal of the mark of a posted row with beforeWrite is judged by the core, not unposted", async () => {
    const w = world({ version: 10, posted: true })
    const { result } = await run(w, unmark, {
      "Document.Doc": { beforeWrite: ({ draft }) => draft },
    })
    expect(await failureOf(result)).toMatchObject({ code: "command.invalid" })
    expect(w.log).toEqual(["lock", "mark_deletion"])
  })

  // Скасування — сигнальна фаза (docs/architecture/realtime.md «Злиття»), хоч
  // запису в наборі змін і не дає: на порозі 1 режим злиття вмикає вже воно,
  // тож пару повідомляє `invalidate` після ядра позначки.
  it("the unposting counts as a signal phase, the lock does not", async () => {
    const w = world({ version: 10, posted: true })
    const { db, runtime } = await setup(w.override, {
      catalog: docCatalog,
      signalMergeThreshold: 1,
    })
    await runtime.run(session, act("markDeletion", 10))
    const order = phases(db).flatMap(({ text }) => {
      const kernel = /"public"\."doc_(\w+)"/.exec(text)?.[1]
      if (kernel !== undefined) return [kernel]
      if (text.includes(SIGNAL_MODE_SETTING)) return ["merge"]
      return text.includes(SIGNAL_INVALIDATE_FUNCTION_NAME)
        ? ["invalidate"]
        : []
    })
    expect(doc.signal).toBe(true)
    expect(order).toEqual([
      "lock",
      "unpost",
      "merge",
      "mark_deletion",
      "invalidate",
    ])
  })

  it("an unposted row: the lock, then the mark", async () => {
    const w = world({ version: 10, posted: false })
    const { result } = await run(w, act("markDeletion", 10))
    await result
    expect(w.log).toEqual(["lock", "mark_deletion"])
  })

  it("mark false: no lock phase; the kernel refuses a posted row", async () => {
    const draft = world({ version: 10, posted: false })
    await (
      await run(draft, unmark)
    ).result
    expect(draft.log).toEqual(["mark_deletion"])

    const w = world({ version: 10, posted: true })
    const { result } = await run(w, unmark)
    expect(await failureOf(result)).toMatchObject({
      code: "command.invalid",
      reason: "posted",
    })
    expect(w.log).toEqual(["mark_deletion"])
  })

  it("[unpost, markDeletion]: undoPosting runs once, a change per operation", async () => {
    const w = world({ version: 10, posted: true })
    let undone = 0
    const { result } = await run(w, [act("unpost", 10), act("markDeletion")], {
      "Document.Doc": {
        undoPosting: () => {
          undone++
        },
      },
    })
    const { changes } = await result
    expect(w.log).toEqual(["unpost", "lock", "mark_deletion"])
    expect(undone).toBe(1)
    expect(changes.map((c) => c.operation)).toEqual(["unpost", "markDeletion"])
  })

  it.each([
    ["unpost", "unpost"],
    ["lock", "markDeletion"],
  ])("a refused right in %s names the operation %s", async (fn, operation) => {
    const w = world({ version: 10, posted: true })
    const { result } = await run(
      {
        ...w,
        override: (text, params) =>
          text.includes(`"doc_${fn}"`)
            ? {
                error: {
                  code: "42501",
                  message: "command.forbidden",
                  detail: "no-right",
                },
              }
            : w.override(text, params),
      },
      act("markDeletion", 10)
    )
    expect(await failureOf(result)).toMatchObject({
      code: "command.forbidden",
      reason: "no-right",
      operation,
    })
    expect(w.log).not.toContain("mark_deletion")
  })
})

describe("previousVersion and writtenVersion of the document phases", () => {
  it("an update by fields gives the locked version, not the client one", async () => {
    const w = world({ version: 10, posted: false })
    const { result } = await run(w, upd({ expectedValues: { code: "A" } }, 3))
    const { operations } = await result
    expect(operations).toEqual([
      {
        row: {
          ref: ID,
          version: 11,
          posted: false,
          code: "A",
          company: COMPANY,
        },
        previousVersion: 10,
        writtenVersion: 11,
      },
    ])
  })

  // Обидва види звірки: повторне відкриття піднімає версію до 11 ще до
  // `save`, а «до» операції — версія під замком.
  it.each<[string, Operation[]]>([
    ["by version", [upd() as Operation, act("post")]],
    [
      "by fields",
      [upd({ expectedValues: { code: "A" } }, 3) as Operation, act("post", 12)],
    ],
  ])("reopening does not change it: %s", async (_, batch) => {
    const w = world({ version: 10, posted: true })
    const { result } = await run(w, batch)
    const { operations } = await result
    expect(w.log).toEqual(["lock", "reopen", "save", "post"])
    expect(operations.map((o) => o.previousVersion)).toEqual([10, 12])
    // «Після» `update` — версія `save`, а не замка (10) чи повторного відкриття (11).
    expect(operations.map((o) => o.writtenVersion)).toEqual([12, 13])
  })

  it("unpost and markDeletion give the version of their phase", async () => {
    const w = world({ version: 10, posted: true })
    const { result } = await run(w, [act("unpost", 10), act("markDeletion")])
    const { operations } = await result
    expect(operations.map((o) => o.previousVersion)).toEqual([10, 11])
    expect(operations.map((o) => o.writtenVersion)).toEqual([11, 12])
  })

  // Подія проведення може писати свій документ: версія вкладеної фази —
  // не версія операції, інакше клієнт перекрив би запис події без `conflict`.
  it("a posting event that writes the same document does not change the written version", async () => {
    const w = world({ version: 10, posted: false })
    const { result } = await run(w, act("post", 10), {
      "Document.Doc": {
        async posting({ ctx }) {
          await ctx.run(act("markDeletion", 11) as HookOperation)
        },
      },
    })
    const { operations, changes } = await result
    // Позначка проведеного спершу скасовує проведення (12), тоді пише себе (13).
    expect(w.log).toEqual(["post", "lock", "unpost", "mark_deletion"])
    expect(changes.map((c) => c.version)).toEqual([11, 13])
    expect(operations.map((o) => o.writtenVersion)).toEqual([11])
  })
})

describe("the version carrier", () => {
  it("[update v, post] sends the update result to post", async () => {
    const w = world({ version: 10, posted: false })
    const { db, result } = await run(w, [upd(), act("post")])
    await result
    expect(kernelParams(db, "post")).toEqual([[ID, "11"]])
  })

  it("[update v, post v] conflicts: the own version takes precedence", async () => {
    const w = world({ version: 10, posted: false })
    const { db, result } = await run(w, [upd(), act("post", 10)])
    expect(await failureOf(result)).toMatchObject({ code: "command.conflict" })
    expect(kernelParams(db, "post")).toEqual([[ID, "10"]])
  })

  it("[create, post] addresses the created id", async () => {
    const w = world({ version: 1, posted: false })
    const create = {
      action: "create",
      object: DOC,
      id: ID,
      values: { code: "A", company: COMPANY },
    } as Operation
    const { db, result } = await run(w, [create, act("post")])
    await result
    expect(kernelParams(db, "post")).toEqual([[ID, "2"]])
  })

  // Id з літерами a–f: без них верхній регістр збігається з нижнім і тест
  // нічого б не доводив.
  const LETTERED = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"

  it("a lower-case key matches an upper-case id", async () => {
    const w = world({ version: 10, posted: false })
    const { db, result } = await run(w, [
      upd({ id: LETTERED.toUpperCase() }),
      { ...act("post"), id: LETTERED },
    ])
    await result
    expect(kernelParams(db, "post")).toEqual([[LETTERED, "11"]])
  })

  it("finds the later post of a mixed-case key on a posted row", async () => {
    const w = world({ version: 10, posted: true })
    const { result } = await run(w, [
      upd({ id: LETTERED.toUpperCase() }),
      { ...act("post"), id: LETTERED },
    ])
    await result
    expect(w.log).toEqual(["lock", "reopen", "save", "post"])
  })

  it("the tabular check of a posted row gets the version of reopen", async () => {
    const w = world({ version: 10, posted: true })
    const { result } = await run(
      {
        ...w,
        override: (text, params) =>
          text.includes(" AS missing ")
            ? // Версія власника — після reopen (11); рядок «пропущено».
              {
                rows: [
                  {
                    version: String(w.row.version),
                    missing: "44444444-4444-4444-8444-444444444441",
                  },
                ],
              }
            : w.override(text, params),
      },
      [
        upd({ tabularSections: { lines: [{ ref: OTHER, qty: 1 }] } }),
        act("post"),
      ]
    )
    expect(await failureOf(result)).toMatchObject({
      reason: "tabular-rows-missing",
    })
    expect(w.log).toEqual(["lock", "reopen"])
  })

  it("the version of an inheriting update reaches the tabular check", async () => {
    const w = world({ version: 10, posted: false })
    const row = "44444444-4444-4444-8444-444444444441"
    const { result } = await run(
      {
        ...w,
        override: (text, params) =>
          text.includes(" AS missing ")
            ? // Версія власника збігається з ефективною: рядок «пропущено».
              { rows: [{ version: String(w.row.version), missing: row }] }
            : w.override(text, params),
      },
      [
        upd(),
        {
          action: "update",
          object: DOC,
          id: ID,
          tabularSections: { lines: [{ ref: OTHER, qty: 1 }] },
        } as Operation,
      ]
    )
    expect(await failureOf(result)).toMatchObject({
      reason: "tabular-rows-missing",
    })
  })

  it("ctx.run does not feed the outer chain", async () => {
    const w = world({ version: 10, posted: false })
    let nested = false
    const { db, result } = await run(w, [upd(), act("post")], {
      "Document.Doc": {
        async onWrite({ ctx }) {
          // Вкладений запуск піднімає версію рядка ще раз (один раз: його
          // власна фаза теж піднімає `onWrite`).
          if (nested) return
          nested = true
          await ctx.run(upd({}, 11))
        },
      },
    })
    expect(await failureOf(result)).toMatchObject({ code: "command.conflict" })
    // post несе версію зовнішнього update (11), а не вкладеного (12).
    expect(kernelParams(db, "post")).toEqual([[ID, "11"]])
  })

  it("a nested update without a version is refused", async () => {
    const w = world({ version: 10, posted: false })
    const { result } = await run(w, upd(), {
      "Document.Doc": {
        async onWrite({ ctx }) {
          await ctx.run(upd({}, null))
        },
      },
    })
    expect(await failureOf(result)).toMatchObject({
      code: "command.invalid",
      path: "expectedVersion",
    })
  })
})

describe("static refusals of the batch rule", () => {
  const refusal = (input: unknown) => {
    try {
      prepareInput(docCatalog, input, PREPARE)
    } catch (e) {
      if (e instanceof CommandFailure) return e.error
      throw e
    }
    return undefined
  }
  const fields = upd({ expectedValues: { code: "A" } }, 3)
  it.each<[string, unknown]>([
    ["an update without a version, no earlier operation", upd({}, null)],
    ["a post without a version, no earlier operation", act("post")],
    [
      "expectedValues without an own version",
      [upd(), upd({ expectedValues: { code: "A" } }, null)],
    ],
    ["[update by fields, markDeletion]", [fields, act("markDeletion")]],
    ["[update by fields, post]", [fields, act("post")]],
    ["[update by fields, unpost]", [fields, act("unpost")]],
    ["[update by fields, update without version]", [fields, upd({}, null)]],
  ])("refuses %s as command.invalid of expectedVersion", (_, input) => {
    expect(refusal(input)).toMatchObject({
      code: "command.invalid",
      path: "expectedVersion",
      pathKind: "structural",
    })
  })

  it.each<[string, unknown]>([
    ["[update v, post]", [upd(), act("post")]],
    ["[update by fields, post v]", [fields, act("post", 4)]],
    ["[update by fields, update by fields]", [fields, fields]],
    [
      "[create, post]",
      [
        {
          action: "create",
          object: DOC,
          id: ID,
          values: { company: COMPANY },
        },
        act("post"),
      ],
    ],
  ])("accepts %s", (_, input) => {
    expect(refusal(input)).toBeUndefined()
  })

  it("[update by fields, post] is refused also with beforeWrite, before the database", async () => {
    const w = world({ version: 3, posted: false })
    const { db, result } = await run(w, [fields, act("post")] as Operation[], {
      "Document.Doc": { beforeWrite: ({ draft }) => draft },
    })
    expect(await failureOf(result)).toMatchObject({
      code: "command.invalid",
      path: "expectedVersion",
    })
    expect(db.calls).toEqual([])
  })

  it("refuses post and unpost on an object without them before the database", () => {
    const client = { kind: "Catalog" as const, name: "Client" }
    expect(
      refusal({ action: "post", object: client, id: ID, expectedVersion: 1 })
    ).toMatchObject({ code: "command.invalid", path: "action" })
  })
})

describe("the command context of the posting phases", () => {
  it("resets the number prefix in lock, reopen, post and unpost", async () => {
    const numbered = runtimeCatalogSchema.parse({
      ...docCatalog,
      objects: docCatalog.objects.map((o) =>
        o.name === "Doc" ? { ...o, numbering: { attribute: "code" } } : o
      ),
    })
    const w = world({ version: 10, posted: true })
    const { db, runtime } = await setup(w.override, {
      catalog: numbered,
      objectModules: {
        "Document.Doc": {
          beforeWrite: ({ draft }) => ({ ...draft, numberPrefix: "AB-" }),
        },
      },
    })
    await runtime.run(session, [upd(), act("post")])
    await runtime.run(session, act("unpost", 13))
    const prefixes = phases(db)
      .filter((c) => c.text.includes("simetra.command"))
      .map((c) => [JSON.parse(c.params[0]!).action, c.params[1]])
    expect(prefixes).toEqual([
      ["update", ""],
      ["unpost", ""],
      ["update", "AB-"],
      ["post", ""],
      ["unpost", ""],
    ])
  })
})

describe("checkTabularRows without a version", () => {
  it("refuses instead of returning silently", async () => {
    const enqueued: unknown[] = []
    const tx = {
      enqueue: (unit: unknown) => {
        enqueued.push(unit)
        return Promise.resolve({ rows: [] })
      },
      abort: (error: unknown) => {
        throw new CommandFailure(error as never)
      },
    } as unknown as TransactionHandle
    const op = {
      ...upd({ tabularSections: { lines: [{ ref: OTHER, qty: 1 }] } }, null),
      reconciliation: "version",
      reposting: "now",
    } as PreparedOperation
    const found = { object: doc, target: operations.update! }
    await expect(
      checkTabularRows(tx, found, op, undefined)
    ).rejects.toMatchObject({ error: { code: "command.invalid" } })
    expect(enqueued).toEqual([])
  })
})
