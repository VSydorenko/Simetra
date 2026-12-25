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

/**
 * Версія в пакеті й фази документа (`docs/architecture/posting.md` «Операції й
 * пакет»): замок, повторне відкриття, `post`/`unpost`, носій версій. Рівень
 * unit: доводиться порядок і параметри операторів та вердикти T3, а не робота
 * ядер у базі.
 */

const DOC = { kind: "Document" as const, name: "Doc" }
const SAVE_SQL = "$1::jsonb, $2::bigint, $3::jsonb"
const PAIR = "$1::uuid, $2::bigint"

const target = (fn: string, ctx: StandardAction) => ({
  function: { schema: "public", name: `doc_${fn}` },
  context: ctx,
})
const operations: RuntimeObject["operations"] = {
  create: target("save", "create"),
  update: { ...target("save", "update"), lock: target("lock", "update") },
  markDeletion: {
    ...target("mark_deletion", "markDeletion"),
    lock: target("mark_lock", "markDeletion"),
  },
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
    const version = fn === "save" ? params[1] : params[1]
    // `lock` і `save` за полями версії не звіряють, коли вона `NULL`.
    const byFields = fn === "save" && params[2] !== null
    if (!byFields && version !== null && Number(version) !== row.version) {
      return conflict()
    }
    if (fn === "lock" || fn === "mark_lock") return result()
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
  }) as Operation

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
      call("doc_lock", PAIR, [ID, "10"]),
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
    expect(kernelParams(db, "lock")).toEqual([[ID, "10"]])
    expect(kernelParams(db, "reopen")).toEqual([[ID, "10"]])
    expect(kernelParams(db, "save").map((p) => p[1])).toEqual(["11"])
    expect(kernelParams(db, "post")).toEqual([[ID, "12"]])
    const contexts = phases(db)
      .filter((c) => c.text.includes("simetra.command"))
      .map((c) => JSON.parse(c.params[0]!).action)
    expect(contexts).toEqual(["update", "unpost", "update", "post"])
  })

  it("refuses a posted row without a later post before reopening", async () => {
    const w = world({ version: 10, posted: true })
    const { db, result } = await run(w, upd())
    expect(await failureOf(result)).toEqual({
      fate: "not_applied",
      code: "command.invalid",
      reason: "reopen-without-post",
      object: DOC,
    })
    expect(w.log).toEqual(["lock"])
    expect(kernelParams(db, "reopen")).toEqual([])
  })

  it("does not reopen a post of another key as the later post", async () => {
    const w = world({ version: 10, posted: true })
    const other = { ...act("post", 3), id: OTHER }
    const { result } = await run(w, [upd(), other])
    expect(await failureOf(result)).toMatchObject({
      reason: "reopen-without-post",
    })
  })

  it("skips the version check in the lock only for a by-fields update", async () => {
    const w = world({ version: 10, posted: false })
    const { db, result } = await run(
      w,
      upd({ expectedValues: { code: "A" } }, 3)
    )
    await result
    expect(kernelParams(db, "lock")).toEqual([[ID, null]])
  })

  it("checks the version in the lock for an object with beforeWrite and expectedValues", async () => {
    const w = world({ version: 10, posted: false })
    const { result } = await run(w, upd({ expectedValues: { code: "A" } }, 3), {
      "Document.Doc": { beforeWrite: ({ draft }) => draft },
    })
    expect(await failureOf(result)).toMatchObject({
      code: "command.conflict",
    })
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
      "mark_lock",
      "unpost",
      "undoPosting",
      "beforeWrite",
      "mark_deletion",
      "onWrite",
    ])
    expect(seen).toEqual([["unpost", false], ["markDeletion"]])
    // Кожна фаза йде від версії попередньої: замок 10, скасування 10 → 11.
    expect(kernelParams(db, "mark_lock")).toEqual([[ID, "10"]])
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
      "mark_lock",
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
    expect(w.log).toEqual(["mark_lock", "mark_deletion"])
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
    expect(w.log).toEqual(["unpost", "mark_lock", "mark_deletion"])
    expect(undone).toBe(1)
    expect(changes.map((c) => c.operation)).toEqual(["unpost", "markDeletion"])
  })

  it.each([
    ["unpost", "unpost"],
    ["mark_lock", "markDeletion"],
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
    expect(w.log).toEqual(["post", "mark_lock", "unpost", "mark_deletion"])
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
      values: { code: "A" },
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
  const refusal = (input: unknown, hooks = {}) => {
    try {
      prepareInput(docCatalog, input, { ...PREPARE, objectModules: hooks })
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
      [{ action: "create", object: DOC, id: ID }, act("post")],
    ],
  ])("accepts %s", (_, input) => {
    expect(refusal(input)).toBeUndefined()
  })

  it("treats expectedValues with beforeWrite as the version kind", () => {
    const hooks = { "Document.Doc": { beforeWrite: () => ({}) } }
    expect(refusal([fields, act("post")], hooks)).toBeUndefined()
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
      postFollows: false,
    } as PreparedOperation
    const found = { object: doc, target: operations.update! }
    await expect(
      checkTabularRows(tx, found, op, undefined)
    ).rejects.toMatchObject({ error: { code: "command.invalid" } })
    expect(enqueued).toEqual([])
  })
})
