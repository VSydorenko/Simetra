import {
  CommandFailure,
  type CatalogEntry,
  type CommandError,
} from "simetra/model"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  catalogEntryAttribute,
  catalogEntrySection,
} from "../../../model/runtime/__tests__/entries"
import { DataError } from "../../errors"
import { coreInternals } from "../core"
import { DISCARDS_MAX } from "../session"
import type { ServerPort } from "../source"
import { mutationStatus, statusSourceOf } from "../mutation-status"
import type {
  Mutation,
  MutationResult,
  RowView,
  Values,
  ViewHandle,
  ViewSpec,
} from "../types"
import {
  S,
  TASK,
  key,
  org,
  task,
  seed,
  settle,
  setup,
  taskValues,
  watch,
  type CoreHarness,
  mutationOf,
  isValued,
  type AnyMutationStatus,
} from "./core-support"

/*
 * Дельти рядка ТЧ (`docs/architecture/client-write.md` «Дельта ТЧ», «Спроба й write-back»):
 * справжнє ядро над фейковим сервером, чий масив ТЧ — повна заміна (рядок
 * поза масивом видаляється), тож неповний масив чи чужа версія губили б
 * дані. Вимогу «ТЧ підтверджено перед записом» читає планувальник ядра, тож
 * час фейковий.
 */

const EPOCH = "e".repeat(64)
const OTHER_EPOCH = "f".repeat(64)
const K = key(1)
const L1 = key(901)
const L2 = key(902)
const C = key(903)
const D = key(904)
const SECTION: ViewSpec = {
  kind: "section",
  object: TASK,
  owner: K,
  section: "lines",
}

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

interface Port {
  /** The wire operations of every `run`, in order. */
  readonly runs: Record<string, unknown>[]
  /** The `versionEpoch` of every `run`, in order. */
  readonly epochs: (string | undefined)[]
  /** Refuses each `run` with this error instead of serving it. */
  refuse: CommandError | undefined
  /** A foreign change on the server right before it serves a `run`. */
  before: (() => void) | undefined
}

/** Таймер планувальника і відповіді фейка (мікрозадачі) — кілька кругів. */
const pump = async (rounds = 4) => {
  for (let i = 0; i < rounds; i++) {
    await vi.advanceTimersByTimeAsync(0)
    await settle()
  }
}

/*
 * ТЧ, як у скоупленого об'єкта: `stamp` читається, але не вставляється й не
 * змінюється (як колонка скоупу рядка), `origin` вставляється, але не
 * змінюється. T3 (і фейк) приймає на рядку лише ключ і реквізити вставки.
 */
const scopedTask: CatalogEntry = {
  ...task,
  tabularSections: [
    catalogEntrySection({
      attributes: [
        ...task.tabularSections[0]!.attributes,
        catalogEntryAttribute({
          name: "stamp",
          column: "stamp",
          insert: false,
          update: false,
        }),
        catalogEntryAttribute({
          name: "origin",
          column: "origin",
          insert: true,
          update: false,
        }),
      ],
    }),
  ],
}

/** Реквізит рядка, однойменний з полем шапки `title`. */
const titledTask: CatalogEntry = {
  ...scopedTask,
  tabularSections: scopedTask.tabularSections.map((section) => ({
    ...section,
    attributes: [
      ...section.attributes,
      catalogEntryAttribute({ name: "title", column: "title" }),
    ],
  })),
}

/** Рядок, як його тримає сервер: зі `stamp`, якого клієнт не шле. */
const line = (ref: string, qty: number, comment: string): Values => ({
  ref,
  qty,
  comment,
  stamp: `s${ref.slice(-3)}`,
})

/** Задача 1 з рядками ТЧ `lines` і утриманим прочитаним виглядом ТЧ. */
async function owner(
  options: {
    lines?: readonly Values[]
    card?: boolean
    view?: boolean
    /** The version epoch of the server; `null` — a database without one. */
    epoch?: string | null
    entry?: CatalogEntry
  } = {}
) {
  const port: Port = {
    runs: [],
    epochs: [],
    refuse: undefined,
    before: undefined,
  }
  const h = setup({
    ...(options.epoch === null ? {} : { epoch: options.epoch ?? EPOCH }),
    now: () => Date.now(),
    objects: [options.entry ?? scopedTask, org],
    server: (fake): ServerPort => ({
      run(request) {
        port.runs.push(request.operation as Record<string, unknown>)
        port.epochs.push(request.versionEpoch)
        if (port.refuse !== undefined)
          return Promise.reject(new CommandFailure(port.refuse))
        port.before?.()
        return fake.server.run(request)
      },
      read: (items) => fake.server.read(items),
    }),
  })
  seed(h.fake, 1, 1)
  h.fake.setLines(
    TASK,
    K,
    "lines",
    options.lines ?? [line(L1, 1, "a"), line(L2, 2, "b")]
  )
  const section = h.core.view(SECTION)
  const seen = options.view === false ? undefined : watch(section)
  if (options.card === true)
    watch(h.core.view({ kind: "card", object: TASK, key: K }))
  await pump()
  return { ...h, port, section, seen }
}

type Owner = Awaited<ReturnType<typeof owner>>

const linesOf = (h: CoreHarness) => h.fake.linesOf(TASK, K, "lines")
const shownLines = (section: ViewHandle) =>
  section.getSnapshot().section?.lines.map((l) => l.values)
const version = (h: CoreHarness) => h.fake.row(TASK, K)!.version

/** Записує в сховище поточну шапку сервера, як її приносить перечитування приймача. */
const headerFromServer = (h: Owner) =>
  h.core.commit(
    (w) =>
      w.apply(
        TASK,
        {
          rows: [{ ...h.fake.row(TASK, K)!, versionEpoch: EPOCH }],
          absent: [],
        },
        coreInternals(h.core).epochs.next(),
        EPOCH
      ),
    h.core.token()
  )

describe("a line delta goes as the full array with the confirmed ownerVersion", () => {
  // Масив — повна заміна: під рівним номером іншої епохи він стер би чужі
  // рядки. Відновлення стає між перечитуванням ТЧ і записом.
  it("the section restored in another epoch under the same owner version: conflict, the foreign lines are kept", async () => {
    const h = await owner()
    const v = version(h)
    const theirs = [line(L1, 1, "a"), line(C, 9, "theirs")]
    h.port.before = () => {
      h.fake.restore(OTHER_EPOCH, TASK, K, {}, { lines: theirs })
      expect(version(h)).toBe(v)
      expect(linesOf(h)).toEqual(theirs)
    }
    const m = h.core.updateLine(
      TASK,
      K,
      "lines",
      L1,
      { qty: 5 },
      { baseValues: { qty: 1 } }
    )
    let result: MutationResult | undefined
    void m.settled.then((r) => (result = r))
    await pump()
    // Спершу сервер: прийнятий запис стер би чужі рядки ще до осідання.
    expect(linesOf(h)).toEqual(theirs)
    expect(version(h)).toBe(v)
    expect(h.port.runs).toMatchObject([{ expectedVersion: v }])
    expect(h.port.epochs).toEqual([EPOCH])
    expect(result).toMatchObject({
      ok: false,
      error: { code: "command.conflict", reason: "version" },
    })
  })

  it("updateLine: the whole array with expectedVersion = ownerVersion; the section is re-read before it settles", async () => {
    const h = await owner()
    const v = version(h)
    const m = h.core.updateLine(
      TASK,
      K,
      "lines",
      L1,
      { qty: 5 },
      { baseValues: { qty: 1 } }
    )
    let atSettle: unknown
    void m.settled.then(() => (atSettle = shownLines(h.section)))
    await pump()
    expect(await m.settled).toMatchObject({
      ok: true,
      // Версія рядка-власника.
      writtenVersions: [v + 1],
    })
    expect(h.port.runs).toHaveLength(1)
    expect(h.port.runs[0]).toMatchObject({ expectedVersion: v })
    expect(h.port.runs[0]).not.toHaveProperty("expectedValues")
    expect(linesOf(h)).toEqual([line(L1, 5, "a"), line(L2, 2, "b")])
    // Підтверджені рядки показано вже в мить осідання: ТЧ перечитано до нього.
    expect(atSettle).toEqual([line(L1, 5, "a"), line(L2, 2, "b")])
    expect(h.inspect.keyBusy(TASK, K)).toBe(false)
  })

  it("a line another session added after the load is not lost: the array is built from the confirmed section", async () => {
    const h = await owner()
    // Чужий рядок і чужа зміна іншого рядка — після завантаження клієнта.
    h.fake.setLines(TASK, K, "lines", [
      line(L1, 1, "a"),
      line(L2, 7, "theirs"),
      line(C, 3, "c"),
    ])
    const m = h.core.updateLine(
      TASK,
      K,
      "lines",
      L1,
      { qty: 5 },
      { baseValues: { qty: 1 } }
    )
    await pump()
    expect(await m.settled).toMatchObject({ ok: true })
    expect(h.port.runs).toHaveLength(1)
    expect(linesOf(h)).toEqual([
      line(L1, 5, "a"),
      line(L2, 7, "theirs"),
      line(C, 3, "c"),
    ])
  })

  it("addLine appends the line, removeLine drops only its line", async () => {
    const h = await owner()
    const added = h.core.addLine(TASK, K, "lines", C, { qty: 3, comment: "c" })
    const removed = h.core.removeLine(TASK, K, "lines", L1)
    await pump(8)
    expect(await added.settled).toMatchObject({ ok: true })
    expect(await removed.settled).toMatchObject({ ok: true })
    expect(h.port.runs).toHaveLength(2)
    // Доданий рядок несе лише ключ і реквізити вставки.
    expect(linesOf(h)).toEqual([
      line(L2, 2, "b"),
      { ref: C, qty: 3, comment: "c" },
    ])
  })

  it("an incomplete subset at the start is no base: conflict without a run", async () => {
    const h = await owner()
    const o = coreInternals(h.core).objects.get(TASK)!
    h.fake.setLines(TASK, K, "lines", [
      line(L1, 1, "a"),
      line(L2, 2, "b"),
      line(C, 3, "c"),
    ])
    // Підмножина не з форми «ТЧ власника» (`client-data.md` «Сховища, власність рядка й версія», «Повнота ТЧ») тієї самої версії
    // з'являється після доказу, у сповіщенні того самого `commit`: старт
    // мусить її побачити.
    let injected = false
    h.section.subscribe(() => {
      const entry = o.sections.get(K, "lines")
      if (injected || entry?.lines.length !== 3) return
      injected = true
      o.sections.put(
        { assert: () => {} },
        K,
        "lines",
        entry.lines.slice(0, 1),
        entry.ownerVersion,
        entry.versionEpoch,
        h.core.readEpoch(),
        entry.scope,
        "other"
      )
    })
    const m = h.core.removeLine(TASK, K, "lines", L1)
    await pump()
    expect(injected).toBe(true)
    expect(await m.settled).toMatchObject({
      ok: false,
      error: {
        code: "command.conflict",
        reason: "section-unconfirmed",
        fate: "not_applied",
      },
    })
    expect(h.port.runs).toHaveLength(0)
    expect(linesOf(h).map((l) => l.ref)).toEqual([L1, L2, C])
  })

  it("a header that moved after the proof is judged at the start: conflict without a run, the foreign line kept (the start equality ownerVersion = header version)", async () => {
    const h = await owner({ card: true })
    h.fake.setLines(TASK, K, "lines", [
      line(L1, 1, "a"),
      line(L2, 2, "b"),
      line(C, 3, "c"),
    ])
    // Після доказу (рядки й шапка однієї версії) чужа зміна додає рядок D, а
    // пізніша відповідь у тому ж сповіщенні приносить новішу шапку.
    let moved = false
    h.section.subscribe(() => {
      if (moved || shownLines(h.section)?.length !== 3) return
      moved = true
      h.fake.setLines(TASK, K, "lines", [
        line(L1, 1, "a"),
        line(L2, 2, "b"),
        line(C, 3, "c"),
        line(D, 4, "d"),
      ])
      headerFromServer(h)
    })
    const m = h.core.updateLine(
      TASK,
      K,
      "lines",
      L1,
      { qty: 5 },
      { baseValues: { qty: 1 } }
    )
    await pump()
    expect(moved).toBe(true)
    expect(await m.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict", reason: "section-unconfirmed" },
    })
    expect(h.port.runs).toHaveLength(0)
    expect(linesOf(h).map((l) => l.ref)).toEqual([L1, L2, C, D])
  })
})

describe("the start pre-check of the line", () => {
  it("a diverged cell of the line: conflict without a run; the foreign value stays", async () => {
    const h = await owner()
    h.fake.setLines(TASK, K, "lines", [line(L1, 9, "theirs"), line(L2, 2, "b")])
    const m = h.core.updateLine(
      TASK,
      K,
      "lines",
      L1,
      { qty: 5 },
      { baseValues: { qty: 1 } }
    )
    await pump()
    expect(await m.settled).toMatchObject({
      ok: false,
      error: {
        code: "command.conflict",
        reason: "fields",
        fate: "not_applied",
      },
    })
    expect(h.port.runs).toHaveLength(0)
    expect(linesOf(h)).toEqual([line(L1, 9, "theirs"), line(L2, 2, "b")])
    expect(h.inspect.keyBusy(TASK, K)).toBe(false)
  })

  it("a line removed in parallel: updateLine and removeLine settle conflict without a run; addLine of a present line too", async () => {
    const h = await owner()
    h.fake.setLines(TASK, K, "lines", [line(L2, 2, "b")])
    const updated = h.core.updateLine(
      TASK,
      K,
      "lines",
      L1,
      { qty: 5 },
      { baseValues: { qty: 1 } }
    )
    const removed = h.core.removeLine(TASK, K, "lines", L1)
    const added = h.core.addLine(TASK, K, "lines", L2, { qty: 1, comment: "x" })
    await pump(12)
    for (const [m, reason] of [
      [updated, "line-missing"],
      [removed, "line-missing"],
      [added, "line-present"],
    ] as const)
      expect(await m.settled).toMatchObject({
        ok: false,
        error: { code: "command.conflict", reason, fate: "not_applied" },
      })
    expect(h.port.runs).toHaveLength(0)
    expect(linesOf(h)).toEqual([line(L2, 2, "b")])
  })

  it("two quick edits of one field of a line: a stale base behind the own ok delta settles conflict without a run", async () => {
    const h = await owner()
    const first = h.core.updateLine(
      TASK,
      K,
      "lines",
      L1,
      { qty: 2 },
      { baseValues: { qty: 1 } }
    )
    const second = h.core.updateLine(
      TASK,
      K,
      "lines",
      L1,
      { qty: 3 },
      { baseValues: { qty: 1 } }
    )
    await pump(12)
    expect(await first.settled).toMatchObject({ ok: true })
    expect(await second.settled).toMatchObject({
      ok: false,
      error: {
        code: "command.conflict",
        reason: "fields",
        fate: "not_applied",
      },
    })
    expect(h.port.runs).toHaveLength(1)
    expect(linesOf(h)).toEqual([line(L1, 2, "a"), line(L2, 2, "b")])
  })

  it("a delta with a field of the same name is no header edit: it neither takes the base of a refused one nor stops it (#1144)", async () => {
    const h = await owner({
      entry: titledTask,
      lines: [{ ...line(L1, 1, "a"), title: "b" }],
    })
    const edit = (title: string, base: string) =>
      h.core.update(
        TASK,
        K,
        { title },
        { expectedVersion: version(h), baseValues: { title: base } }
      )
    h.port.refuse = { code: "command.busy", fate: "not_applied" }
    const refused = edit("b", "t1")
    await pump()
    const delta = h.core.updateLine(
      TASK,
      K,
      "lines",
      L1,
      { title: "z" },
      { baseValues: { title: "b" } }
    )
    await pump(8)
    expect(h.inspect.mutations().map((m) => [m.id, m.state])).toEqual([
      [refused.id, "failed"],
      [delta.id, "failed"],
    ])
    h.port.refuse = undefined
    const newer = edit("c", "b")
    await pump()
    expect(await newer.settled).toMatchObject({ ok: true })
    expect(h.port.runs.at(-1)).toMatchObject({
      values: { title: "c" },
      expectedValues: { title: "t1" },
    })
    expect(h.fake.row(TASK, K)!.values.title).toBe("c")
  })

  it("a delta and a header update of the owner go one after another through its key queue", async () => {
    const h = await owner()
    const delta = h.core.updateLine(
      TASK,
      K,
      "lines",
      L1,
      { comment: "x" },
      { baseValues: { comment: "a" } }
    )
    const header = h.core.update(
      TASK,
      K,
      { title: "new" },
      { expectedVersion: version(h), baseValues: { title: "t1" } }
    )
    await pump(12)
    expect(await delta.settled).toMatchObject({ ok: true })
    expect(await header.settled).toMatchObject({ ok: true })
    expect(h.fake.row(TASK, K)!.values.title).toBe("new")
    expect(linesOf(h)[0]).toEqual(line(L1, 1, "x"))
  })

  it("a mark behind a delta of the owner sends the header version the delta wrote (client-write.md «Черга ключа запису й доказ бази»)", async () => {
    const h = await owner()
    const seen = version(h)
    const delta = h.core.updateLine(
      TASK,
      K,
      "lines",
      L1,
      { comment: "x" },
      { baseValues: { comment: "a" } }
    )
    // Дельта йде шляхом версії від версії шапки, яку бачив викликач.
    const mark = h.core.markDeletion(TASK, K, true, { expectedVersion: seen })
    await pump(12)
    expect(await delta.settled).toMatchObject({ ok: true })
    expect(await mark.settled).toMatchObject({ ok: true })
    expect(h.fake.row(TASK, K)!.values.deletionMark).toBe(true)
  })
})

describe("refusals of a line delta", () => {
  it("a version refusal is a conflict without a retry; the foreign line stays", async () => {
    const h = await owner()
    // Чужа зміна ТЧ між підтвердженням і обслуговуванням `run`.
    h.port.before = () => {
      h.port.before = undefined
      h.fake.setLines(TASK, K, "lines", [
        line(L1, 1, "a"),
        line(L2, 2, "b"),
        line(C, 3, "c"),
      ])
    }
    const m = h.core.removeLine(TASK, K, "lines", L2)
    await pump(12)
    expect(await m.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict", reason: "version" },
    })
    expect(h.port.runs).toHaveLength(1)
    expect(linesOf(h).map((l) => l.ref)).toEqual([L1, L2, C])
  })

  it("without a full subset and a held section view: data.tabular-incomplete, synchronously, without the transport", async () => {
    const h = setup({ epoch: EPOCH, now: () => Date.now() })
    seed(h.fake, 1, 1)
    watch(h.core.view({ kind: "card", object: TASK, key: K }))
    await pump()
    let thrown: unknown
    try {
      h.core.removeLine(TASK, K, "lines", L1)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(DataError)
    expect(thrown).toMatchObject({ code: "data.tabular-incomplete" })
    expect(h.inspect.serviceSizes().journal).toBe(0)
  })

  it("a name outside the catalog or values naming the line id: a DataError before the journal", async () => {
    const h = await owner()
    expect(() => h.core.addLine(TASK, K, "nope", C, { qty: 1 })).toThrow(
      expect.objectContaining({ code: "data.unknown-section" })
    )
    expect(() => h.core.addLine(TASK, K, "lines", C, { nope: 1 })).toThrow(
      expect.objectContaining({ code: "data.unknown-attribute" })
    )
    expect(() =>
      h.core.addLine(TASK, K, "lines", C, { ref: C, qty: 1 })
    ).toThrow(expect.objectContaining({ code: "data.field-not-writable" }))
    expect(() =>
      h.core.updateLine(TASK, K, "lines", L1, { qty: 1 }, { baseValues: {} })
    ).toThrow(expect.objectContaining({ code: "data.base-values-incomplete" }))
    // Реквізит не вставки T3 на рядку не приймає; не зміни — не змінює.
    expect(() =>
      h.core.addLine(TASK, K, "lines", C, { qty: 1, stamp: "x" })
    ).toThrow(expect.objectContaining({ code: "data.field-not-writable" }))
    expect(() =>
      h.core.updateLine(
        TASK,
        K,
        "lines",
        L1,
        { origin: "x" },
        { baseValues: { origin: null } }
      )
    ).toThrow(expect.objectContaining({ code: "data.field-not-writable" }))
    expect(h.inspect.serviceSizes().journal).toBe(0)
    // Та сама дельта з чесними значеннями — не помилка викликача.
    const m = h.core.addLine(TASK, K, "lines", C, { qty: 1, origin: "o" })
    await pump()
    expect(await m.settled).toMatchObject({ ok: true })
  })

  // Список полів, які рядок бере, дає агентові точне виправлення без
  // повторного читання каталогу; зміна бере менше, ніж вставка.
  it("field-not-writable of a line names the field and the fields the line takes", async () => {
    const h = await owner()
    const messageOf = (fn: () => unknown) => {
      try {
        fn()
      } catch (error) {
        expect(error).toMatchObject({ code: "data.field-not-writable" })
        return (error as DataError).message
      }
      throw new Error("no error")
    }
    expect(
      messageOf(() => h.core.addLine(TASK, K, "lines", C, { ref: C, qty: 1 }))
    ).toContain(
      "addLine on Catalog.Task.lines: values name ref, the key, the owner or the number of a line; the line takes: qty, comment, origin."
    )
    expect(
      messageOf(() =>
        h.core.addLine(TASK, K, "lines", C, { qty: 1, stamp: "x" })
      )
    ).toContain(
      "addLine on Catalog.Task.lines: values name stamp, which the line does not take; the line takes: qty, comment, origin."
    )
    expect(
      messageOf(() =>
        h.core.updateLine(
          TASK,
          K,
          "lines",
          L1,
          { origin: "x" },
          { baseValues: { origin: null } }
        )
      )
    ).toContain(
      "updateLine on Catalog.Task.lines: values name origin, which the line does not take; the line takes: qty, comment."
    )
  })

  it("removeLine after the owner became removed: conflict with a reason, not a developer error", async () => {
    const h = await owner({ card: true })
    h.fake.remove(TASK, K)
    void h.core.revalidate(TASK, { visibleOnly: false })
    await pump()
    const m = h.core.removeLine(TASK, K, "lines", L1)
    expect(await m.settled).toMatchObject({
      ok: false,
      error: {
        code: "command.conflict",
        reason: "owner-removed",
        fate: "not_applied",
      },
    })
    expect(h.port.runs).toHaveLength(0)
  })

  it("removeLine of a removed owner without a section view: conflict, not data.tabular-incomplete", async () => {
    const h = await owner({ card: true, view: false })
    h.fake.remove(TASK, K)
    void h.core.revalidate(TASK, { visibleOnly: false })
    await pump()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(coreInternals(h.core).registry.find(SECTION)?.alive).not.toBe(true)
    const m = h.core.removeLine(TASK, K, "lines", L1)
    expect(await m.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict", reason: "owner-removed" },
    })
    expect(h.port.runs).toHaveLength(0)
  })

  it("the gate refuses the section read at once (discard bound): conflict without a run, the key free", async () => {
    const h = await owner()
    h.fake.insert(TASK, taskValues(2))
    const other = h.core.view({ kind: "keys", object: TASK, keys: [key(2)] })
    watch(other)
    await pump()
    h.fake.epoch = OTHER_EPOCH
    other.refresh()
    await settle()
    h.fake.epoch = EPOCH
    other.refresh()
    for (let i = 0; i < DISCARDS_MAX + 1; i++) {
      await settle()
      await vi.advanceTimersByTimeAsync(60_000)
    }
    await settle()
    expect(h.inspect.versionEpochs()).toMatchObject({ unavailable: true })
    const m = h.core.removeLine(TASK, K, "lines", L1)
    await pump()
    expect(await m.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict", reason: "section-unconfirmed" },
    })
    expect(h.port.runs).toHaveLength(0)
    expect(h.inspect.keyBusy(TASK, K)).toBe(false)
  })

  it("a section read that keeps failing: past the budget conflict without a run", async () => {
    const h = await owner()
    h.fake.hold = (read) =>
      read.query !== undefined && "tabularSection" in read.query
    const m = h.core.removeLine(TASK, K, "lines", L1)
    let result: unknown
    void m.settled.then((r) => (result = r))
    for (let i = 0; i < 6; i++) {
      await pump()
      while (h.fake.pending.length > 0)
        h.fake.take().fail("command.unavailable")
      await vi.advanceTimersByTimeAsync(2_000)
    }
    await pump()
    expect(result).toMatchObject({
      ok: false,
      error: { code: "command.conflict", reason: "section-unconfirmed" },
    })
    expect(h.port.runs).toHaveLength(0)
    expect(h.inspect.keyBusy(TASK, K)).toBe(false)
  })

  it("the proof and the start agree: without a known version epoch no read lifts the requirement, so the delta reads its whole budget before the conflict", async () => {
    // Старт не приймає ТЧ без відомої епохи версій (`rowConfirmed`); доказ,
    // що зняв би вимогу там, дав би `conflict` одразу після першого читання.
    const h = await owner({ epoch: null })
    const sectionReads = () =>
      h.fake.log.filter(
        (r) => r.query !== undefined && "tabularSection" in r.query
      ).length
    const loaded = sectionReads()
    const m = h.core.updateLine(
      TASK,
      K,
      "lines",
      L1,
      { qty: 5 },
      { baseValues: { qty: 1 } }
    )
    let result: unknown
    void m.settled.then((r) => (result = r))
    for (let i = 0; i < 6 && result === undefined; i++) {
      await pump()
      await vi.advanceTimersByTimeAsync(2_000)
    }
    expect(result).toMatchObject({
      ok: false,
      error: { code: "command.conflict", reason: "section-unconfirmed" },
    })
    // Бюджет «мінімальної версії»: перше читання й три повтори.
    expect(sectionReads() - loaded).toBe(4)
    expect(h.port.runs).toHaveLength(0)
  })

  it("the re-read after the run past its budget: ok from the server's answer, and the section stays behind its header until read", async () => {
    const h = await owner()
    const isLines = (read: { query: unknown }) =>
      typeof read.query === "object" &&
      read.query !== null &&
      "tabularSection" in read.query
    h.port.before = () => {
      h.fake.hold = isLines
    }
    const m = h.core.removeLine(TASK, K, "lines", L1)
    let result: unknown
    void m.settled.then((r) => (result = r))
    for (let i = 0; i < 8; i++) {
      await pump()
      while (h.fake.pending.length > 0)
        h.fake.take().fail("command.unavailable")
      await vi.advanceTimersByTimeAsync(2_000)
    }
    await pump()
    expect(h.port.runs).toHaveLength(1)
    expect(result).toMatchObject({ ok: true, rows: [{ version: version(h) }] })
    // Не «свіжа»: рядки старші за шапку, і їх читатиме наявна вимога.
    expect(h.section.getSnapshot().section).toMatchObject({
      ownerVersion: version(h) - 1,
      lines: [{ key: L1 }, { key: L2 }],
    })
    const requirements = () =>
      h.inspect
        .sync()
        .find(
          (t) => t.target.kind === "view" && t.target.spec.kind === "section"
        )?.requirements
    // Читання йшли за вимогою, тож їхній збій лишає ще й вимогу складу.
    expect(requirements()).toEqual([
      { kind: "composition-unconfirmed", epoch: expect.any(Number) },
      { kind: "target-behind-header" },
    ])
    h.fake.hold = undefined
    await vi.advanceTimersByTimeAsync(60_000)
    await pump()
    expect(shownLines(h.section)).toEqual([line(L2, 2, "b")])
    // Одне застосоване читання знімає обидві.
    expect(requirements()).toEqual([])
  })
})

describe("the header of a delta's run lands in the commit that settles it (client-write.md «Спроба й write-back»)", () => {
  const isLines = (read: { query: unknown }) =>
    typeof read.query === "object" &&
    read.query !== null &&
    "tabularSection" in read.query
  const CARD: ViewSpec = { kind: "card", object: TASK, key: K }
  /** Frames of the card that show the run's version with the mutation pending. */
  const runFramesPending = (
    frames: readonly { rows: readonly RowView[] }[],
    runVersion: number
  ) =>
    frames.filter((f) =>
      f.rows.some(
        (r) =>
          isValued(r) &&
          r.version === runVersion &&
          mutationOf(r)?.state === "pending"
      )
    )

  it("while the section is re-read the card shows the old header with pending, not the row of the run", async () => {
    const h = await owner()
    const card = watch(h.core.view(CARD))
    await pump()
    const before = version(h)
    // Перечитування ТЧ після `run` висить — і рядки, і шапка пачки: кадр між
    // `run` і осіданням бачить версію `run` лише з її відповіді.
    h.port.before = () => {
      h.port.before = undefined
      h.fake.hold = () => true
    }
    const m = h.core.updateLine(
      TASK,
      K,
      "lines",
      L1,
      { qty: 5 },
      { baseValues: { qty: 1 } }
    )
    await pump()
    expect(h.port.runs).toHaveLength(1)
    const after = version(h)
    expect(after).toBeGreaterThan(before)
    const waiting = card.seen.at(-1)!.rows[0]
    expect(waiting).toMatchObject({
      version: before,
      mutation: { state: "pending" },
    })
    // Версію `run` до осідання приносить лише її відповідь: жодного кадру з
    // нею й мутацією `pending` (перечитування з шапкою нової версії потім —
    // доставлене читання, свій шлях).
    expect(runFramesPending(card.seen, after)).toEqual([])
    h.fake.hold = undefined
    h.fake.deliverAll()
    await pump()
    expect(await m.settled).toMatchObject({
      ok: true,
      rows: [{ version: after }],
    })
    const shown = card.seen.at(-1)!.rows[0]
    expect(shown).toMatchObject({ version: after })
    expect(mutationOf(shown)).toBeUndefined()
  })

  it("the re-read past its budget: the confirmed header is written with the settle, not lost", async () => {
    const h = await owner()
    const card = watch(h.core.view(CARD))
    await pump()
    h.port.before = () => {
      h.fake.hold = isLines
    }
    const m = h.core.removeLine(TASK, K, "lines", L1)
    let result: MutationResult | undefined
    void m.settled.then((r) => (result = r))
    for (let i = 0; i < 8 && result === undefined; i++) {
      await pump()
      while (h.fake.pending.length > 0)
        h.fake.take().fail("command.unavailable")
      await vi.advanceTimersByTimeAsync(2_000)
    }
    const after = version(h)
    expect(result).toMatchObject({ ok: true, rows: [{ version: after }] })
    expect(runFramesPending(card.seen, after)).toEqual([])
    expect(card.seen.at(-1)!.rows[0]).toMatchObject({ version: after })
    expect(mutationOf(card.seen.at(-1)!.rows[0])).toBeUndefined()
    h.fake.hold = undefined
    h.fake.deliverAll()
    await pump()
  })

  it("stale-client while the section is re-read: no frame shows the run's header with values — the settle writes it into the slot the mark hid, ok without a row", async () => {
    const h = await owner()
    const card = watch(h.core.view(CARD))
    await pump()
    h.port.before = () => {
      h.port.before = undefined
      h.fake.hold = isLines
    }
    const m = h.core.updateLine(
      TASK,
      K,
      "lines",
      L1,
      { qty: 5 },
      { baseValues: { qty: 1 } }
    )
    await pump()
    expect(h.port.runs).toHaveLength(1)
    const after = version(h)
    h.core.staleClient(TASK)
    await pump()
    expect(await m.settled).toMatchObject({ ok: true, rows: [undefined] })
    // Значень об'єкта після позначки не показано: рядок шапки `run` ліг у
    // схований слот тим самим правилом `hide` — варіант `hidden` без версії.
    for (const frame of card.seen)
      for (const r of frame.rows)
        expect(isValued(r) && r.version === after).toBe(false)
    const last = card.seen.at(-1)!.rows[0]
    expect(last?.state === "removed" || last?.state === "hidden").toBe(true)
    h.fake.hold = undefined
    h.fake.deliverAll()
    await pump()
  })

  it("the own-write judge of a lone delta judges its run's header in the settle commit: a title changed on the server leaves the filtered view (#626)", async () => {
    const h = await owner()
    const filtered = h.core.view({
      kind: "full",
      object: TASK,
      where: { attribute: "title", op: "eq", value: "t1" },
    })
    watch(filtered)
    await pump()
    expect(filtered.getSnapshot().rows.map((r) => r.key)).toEqual([K])
    // Чужа зміна заголовка до старту дельти: читання старту приносить її, і
    // склад вигляду чужа зміна не міняє; судить лише власний запис — шапка
    // відповіді `run` дельти з тим самим заголовком.
    h.fake.edit(TASK, K, { title: "zz" })
    const delta = h.core.updateLine(
      TASK,
      K,
      "lines",
      L1,
      { comment: "x" },
      { baseValues: { comment: "a" } }
    )
    let atSettle: readonly string[] | undefined
    const source = statusSourceOf(delta)!
    source.subscribe(() => {
      if (source.status().state === "settled" && atSettle === undefined)
        atSettle = filtered.getSnapshot().rows.map((r) => r.key)
    })
    await pump(12)
    expect(await delta.settled).toMatchObject({ ok: true })
    expect(h.port.runs).toHaveLength(1)
    expect(atSettle).toEqual([])
    expect(filtered.getSnapshot().rows.map((r) => r.key)).toEqual([])
  })

  it("the own-write judge runs in the delta's settle commit: a header update queued before it leaves the filtered view only when the queue empties (#626)", async () => {
    const h = await owner()
    const filtered = h.core.view({
      kind: "full",
      object: TASK,
      where: { attribute: "title", op: "eq", value: "t1" },
    })
    watch(filtered)
    await pump()
    expect(filtered.getSnapshot().rows.map((r) => r.key)).toEqual([K])
    // Перечитування ТЧ після `run` дельти (другий `run`) висить.
    h.port.before = () => {
      if (h.port.runs.length === 2) h.fake.hold = isLines
    }
    const header = h.core.update(
      TASK,
      K,
      { title: "zz" },
      { expectedVersion: version(h), baseValues: { title: "t1" } }
    )
    const delta = h.core.updateLine(
      TASK,
      K,
      "lines",
      L1,
      { comment: "x" },
      { baseValues: { comment: "a" } }
    )
    let atSettle: readonly string[] | undefined
    const source = statusSourceOf(delta)!
    source.subscribe(() => {
      if (source.status().state === "settled" && atSettle === undefined)
        atSettle = filtered.getSnapshot().rows.map((r) => r.key)
    })
    await pump(12)
    expect(await header.settled).toMatchObject({ ok: true })
    expect(h.port.runs).toHaveLength(2)
    // Черга ключа не спорожніла: суд чекає дельти, рядок лишається.
    expect(filtered.getSnapshot().rows.map((r) => r.key)).toEqual([K])
    h.fake.hold = undefined
    h.fake.deliverAll()
    await pump()
    expect(await delta.settled).toMatchObject({ ok: true })
    expect(atSettle).toEqual([])
    expect(filtered.getSnapshot().rows.map((r) => r.key)).toEqual([])
  })
})

// Випадкова модель Ж1–Ж4 дельт не судить, тож покриття дельти — тут.
describe("a newer delta covers a refused one of the same line (field-refusal spec §5.4)", () => {
  const BUSY: CommandError = { code: "command.busy", fate: "not_applied" }
  const change = (h: Owner, ref: string, values: Values, base: Values) =>
    h.core.updateLine(TASK, K, "lines", ref, values, { baseValues: base })
  const stateOf = (m: Mutation) => statusSourceOf(m)!.status().state

  it.each([
    { name: "its field", ref: L1, values: { qty: 4 }, leaves: true },
    {
      name: "its field and one more",
      ref: L1,
      values: { qty: 4, comment: "z" },
      leaves: true,
    },
    {
      name: "another field",
      ref: L1,
      values: { comment: "z" },
      leaves: false,
    },
    {
      name: "the field of another line",
      ref: L2,
      values: { qty: 4 },
      leaves: false,
    },
  ])(
    "a refusal that settles behind a delta of $name: leaves $leaves",
    async ({ ref, values, leaves }) => {
      const h = await owner()
      h.port.refuse = BUSY
      const older = change(h, L1, { qty: 3 }, { qty: 1 })
      // База — показане в дельті, що ще летить: її дельтам не передають.
      const shownLine = ref === L1 ? { qty: 3, comment: "a" } : { qty: 2 }
      const newer = change(h, ref, values, shownLine)
      expect(stateOf(newer)).toBe("queued")
      await pump(12)
      expect(stateOf(older)).toBe(leaves ? "settled" : "failed")
      expect(h.inspect.mutations().map((m) => m.id)).toEqual(
        leaves ? [newer.id] : [older.id, newer.id]
      )
      expect(stateOf(newer)).toBe(leaves ? "conflict" : "failed")
      expect(h.port.runs).toHaveLength(leaves ? 1 : 2)
    }
  )

  it("a refusal erased with its queue leaves for any newer mutation", async () => {
    const h = await owner()
    h.port.refuse = BUSY
    const older = change(h, L1, { qty: 3 }, { qty: 1 })
    const newer = change(h, L2, { qty: 4 }, { qty: 2 })
    await pump(12)
    expect(h.inspect.mutations().map((m) => m.id)).toEqual([older.id, newer.id])
    h.core.commit((w) => w.purge(TASK, { keys: [K] }), h.core.token())
    expect(stateOf(older)).toBe("settled")
    expect(h.inspect.mutations()).toMatchObject([
      { id: newer.id, state: "failed", erased: true },
    ])
  })

  /** A refused header edit, then a started delta that waits for its section; `purge` erases the key. */
  const behindWaiting = async (error: CommandError) => {
    const h = await owner({ view: false })
    h.port.refuse = error
    const refused = h.core.update(
      TASK,
      K,
      { title: "b" },
      { expectedVersion: version(h), baseValues: { title: "t1" } }
    )
    // Перечитування підтвердження відмови доходить до кінця: ключ вільний.
    await pump(12)
    h.port.refuse = undefined
    h.fake.hold = () => true
    const seen = watch(h.core.view(SECTION))
    await pump()
    const delta = change(h, L1, { qty: 3 }, { qty: 1 })
    await pump()
    expect(stateOf(delta)).toBe("pending")
    expect(h.port.runs).toHaveLength(1)
    const older = stateOf(refused)
    h.core.commit((w) => w.purge(TASK, { keys: [K] }), h.core.token())
    const requirements = h.inspect
      .sync()
      .flatMap((t) => t.requirements)
      .filter((r) => r.kind === "section-unconfirmed")
    expect(requirements).toEqual([])
    expect(await delta.settled).toMatchObject({
      ok: false,
      error: { code: "data.mutation-erased" },
    })
    expect(h.port.runs).toHaveLength(1)
    return { h, refused, older, seen }
  }

  it("an erased refusal leaves for a started delta that waits for its section: the journal is empty, the key free", async () => {
    const { h, refused, older, seen } = await behindWaiting(BUSY)
    expect(older).toBe("failed")
    expect(stateOf(refused)).toBe("settled")
    expect(h.inspect.mutations()).toEqual([])
    expect(h.inspect.keyBusy(TASK, K)).toBe(false)
    h.fake.hold = undefined
    h.fake.deliverAll()
    const next = h.core.update(
      TASK,
      K,
      { title: "next" },
      { expectedVersion: version(h) }
    )
    expect(stateOf(next)).toBe("pending")
    expect(await next.settled).toMatchObject({ ok: true })
    expect(h.port.runs).toHaveLength(2)
    seen.unsubscribe()
  })

  it("an erased unknown stays behind the same delta: nobody has shown its fate", async () => {
    const { h, refused, older, seen } = await behindWaiting({
      code: "command.unavailable",
      fate: "unknown",
    })
    expect(older).toBe("unknown")
    expect(h.inspect.mutations()).toMatchObject([
      { id: refused.id, state: "unknown", erased: true },
    ])
    expect(h.inspect.keyBusy(TASK, K)).toBe(false)
    seen.unsubscribe()
  })
})

describe("the queue actions act on a delta like on any entry", () => {
  /**
   * Власник стає `removed`, поки дельта чекає вимоги ТЧ; хост у сповіщенні
   * того самого `commit` бачить «Скасувати» і тисне її. Повертає зайнятість
   * ключа й стан мутації одразу після `cancel`: осідання не чекає наслідку
   * вимоги.
   */
  async function cancelWhileWaiting(h: Owner, m: Mutation) {
    let after: { busy: boolean; state: AnyMutationStatus["state"] } | undefined
    const source = statusSourceOf(m)!
    source.subscribe(() => {
      const status: AnyMutationStatus = source.status()
      const cancel = status.cancel
      if (cancel === undefined || after !== undefined) return
      cancel()
      after = {
        busy: h.inspect.keyBusy(TASK, K),
        state: source.status().state,
      }
    })
    h.core.commit(
      (w) =>
        w.apply(
          TASK,
          { rows: [], absent: [K] },
          coreInternals(h.core).epochs.next(),
          EPOCH
        ),
      h.core.token()
    )
    await pump()
    return after
  }

  it("the owner removed while a delta waits for its section before the run: erased in the removal commit — «Скасувати» is never offered, the key free at once", async () => {
    // Стирання до відправлення `run` осідає спробу одразу (`client-data.md` «Стани рядка й правило стабільності», «Дії мутації в рядку»; спека ядра §5.2 —
    // вимога знімається зі стертою спробою): чекати «Скасувати» нема чого.
    const h = await owner({ card: true })
    h.fake.hold = () => true
    const m = h.core.removeLine(TASK, K, "lines", L1)
    await pump()
    expect(h.inspect.keyBusy(TASK, K)).toBe(true)
    const source = statusSourceOf(m)!
    const offered: boolean[] = []
    source.subscribe(() => {
      const status: AnyMutationStatus = source.status()
      offered.push(status.cancel !== undefined)
    })
    h.core.commit(
      (w) =>
        w.apply(
          TASK,
          { rows: [], absent: [K] },
          coreInternals(h.core).epochs.next(),
          EPOCH
        ),
      h.core.token()
    )
    expect(h.inspect.keyBusy(TASK, K)).toBe(false)
    await pump()
    expect(offered).not.toContain(true)
    expect(await m.settled).toMatchObject({
      ok: false,
      error: { code: "data.mutation-erased" },
    })
    expect(h.port.runs).toHaveLength(0)
    // Вийшла з журналу без дії користувача.
    expect(source.status()).toMatchObject({
      state: "dropped",
      error: { code: "data.mutation-erased" },
    })
    h.fake.hold = undefined
    h.fake.deliverAll()
    await pump()
  })

  it("cancel of a delta before its run, its section already confirmed: erased, nothing sent, the key free", async () => {
    // Поки вимога стоїть, `removed` осідає дельту саме (тест вище), тож до
    // `run` «Скасувати» досягає лише цього вікна: наслідок вимоги вже
    // прозвучав, а `commit` старту ще не настав.
    const h = await owner({ card: true })
    const m = h.core.removeLine(TASK, K, "lines", L1)
    let reached = false
    h.section.subscribe(() => {
      const waits = h.inspect
        .sync()
        .some((t) =>
          t.requirements.some((r) => r.kind === "section-unconfirmed")
        )
      if (reached || waits) return
      h.core.commit(
        (w) =>
          w.apply(
            TASK,
            { rows: [], absent: [K] },
            coreInternals(h.core).epochs.next(),
            EPOCH
          ),
        h.core.token()
      )
      const status: AnyMutationStatus = mutationStatus(m)
      if (status.cancel === undefined) return
      reached = true
      status.cancel()
    })
    await pump()
    expect(reached).toBe(true)
    expect(await m.settled).toMatchObject({
      ok: false,
      error: { code: "data.mutation-erased" },
    })
    expect(mutationStatus(m).state).toBe("settled")
    expect(h.port.runs).toHaveLength(0)
    expect(h.inspect.mutations()).toEqual([])
    expect(h.inspect.keyBusy(TASK, K)).toBe(false)
  })

  it("cancel of a delta with its run in flight: the key is held until the answer, whose ok is the outcome", async () => {
    const h = await owner({ card: true })
    let atCancel: { busy: boolean; state: string } | undefined
    const m = h.core.removeLine(TASK, K, "lines", L1)
    // Запит уже в сервера, відповіді ще немає.
    h.port.before = () => {
      h.core.commit(
        (w) =>
          w.apply(
            TASK,
            { rows: [], absent: [K] },
            coreInternals(h.core).epochs.next(),
            EPOCH
          ),
        h.core.token()
      )
      const status: AnyMutationStatus = mutationStatus(m)
      status.cancel!()
      atCancel = {
        busy: h.inspect.keyBusy(TASK, K),
        state: mutationStatus(m).state,
      }
    }
    await pump()
    expect(atCancel).toEqual({ busy: true, state: "pending" })
    expect(await m.settled).toMatchObject({ ok: true, rows: [undefined] })
    expect(linesOf(h)).toEqual([line(L2, 2, "b")])
    expect(h.inspect.keyBusy(TASK, K)).toBe(false)
  })

  it("an older cancel of a delta whose owner came back, waiting for the re-read after its run, does nothing: the delta settles by the re-read", async () => {
    // Дію взято, поки власник був `removed`; нинішній стан її вже не дає
    // (#1066).
    const h = await owner({ card: true })
    const m = h.core.removeLine(TASK, K, "lines", L1)
    let cancel: (() => void) | undefined
    h.port.before = () => {
      h.core.commit(
        (w) =>
          w.apply(
            TASK,
            { rows: [], absent: [K] },
            coreInternals(h.core).epochs.next(),
            EPOCH
          ),
        h.core.token()
      )
      cancel = (mutationStatus(m) as AnyMutationStatus).cancel
      headerFromServer(h)
      h.fake.hold = () => true
    }
    await pump()
    // Стан: `run` відповів, вимога ТЧ стоїть, «Скасувати» вже не пропонують.
    expect(h.port.runs).toHaveLength(1)
    expect(h.inspect.keyBusy(TASK, K)).toBe(true)
    const waits: AnyMutationStatus = mutationStatus(m)
    expect([waits.state, waits.cancel]).toEqual(["pending", undefined])
    cancel!()
    expect(mutationStatus(m)).toBe(waits)
    expect(h.inspect.keyBusy(TASK, K)).toBe(true)
    h.fake.hold = undefined
    h.fake.deliverAll()
    await pump()
    expect(await m.settled).toMatchObject({ ok: true, rows: [{ key: K }] })
    expect(h.inspect.keyBusy(TASK, K)).toBe(false)
  })

  it("cancel of a delta waiting for the re-read after its run: ok, the key free in the same commit", async () => {
    const h = await owner({ card: true })
    // Перечитування ТЧ після `run` висить.
    h.port.before = () => {
      h.fake.hold = () => true
    }
    const m = h.core.removeLine(TASK, K, "lines", L1)
    await pump()
    expect(h.port.runs).toHaveLength(1)
    expect(h.inspect.keyBusy(TASK, K)).toBe(true)
    expect(await cancelWhileWaiting(h, m)).toEqual({
      busy: false,
      state: "settled",
    })
    expect(await m.settled).toMatchObject({ ok: true, rows: [undefined] })
    expect(linesOf(h)).toEqual([line(L2, 2, "b")])
    h.fake.hold = undefined
    h.fake.deliverAll()
    await pump()
  })

  it("the owner removed while the delta waits for its section: erased at once, the key free", async () => {
    const h = await owner({ card: true })
    h.fake.hold = () => true
    const m = h.core.removeLine(TASK, K, "lines", L1)
    await pump()
    expect(h.fake.pending.length).toBeGreaterThan(0)
    expect(h.inspect.keyBusy(TASK, K)).toBe(true)
    // Картка дізнається, що власника немає (`removed`), а читання ТЧ ще висить.
    h.fake.hold = undefined
    h.fake.remove(TASK, K)
    void h.core.revalidate(TASK, { visibleOnly: false })
    await pump()
    expect(await m.settled).toMatchObject({
      ok: false,
      error: { code: "data.mutation-erased" },
    })
    expect(h.port.runs).toHaveLength(0)
    expect(h.inspect.keyBusy(TASK, K)).toBe(false)
    h.fake.deliverAll()
    await pump()
  })

  it("a purge that erases a delta waiting for its section before the run: erased at once, the requirement lifted, the queued header update erased too, nothing sent", async () => {
    // Шапки в сховищі немає (скоуп спроби невідомий, її стирає будь-який
    // `purge` скоупу), а ТЧ ще не прочитано: `purge` не робить ТЧ
    // непрочитною, тож наслідку вимоги немає — її знімає лише стирання.
    const h = await owner({ view: false })
    h.fake.hold = () => true
    const seen = watch(h.core.view(SECTION))
    await pump()
    const first = h.core.addLine(TASK, K, "lines", C, { qty: 3 })
    // Наступник — запис шапки: стирання осідає й його, і жодного `run` немає.
    const second = h.core.update(
      TASK,
      K,
      { title: "new" },
      { expectedVersion: version(h) }
    )
    await pump()
    expect(h.inspect.keyBusy(TASK, K)).toBe(true)
    h.core.commit((w) => w.purge(TASK, { scope: S }), h.core.token())
    const outcomes: MutationResult[] = []
    for (const m of [first, second])
      void m.settled.then((r) => outcomes.push(r))
    await pump()
    expect(outcomes).toHaveLength(2)
    for (const result of outcomes)
      expect(result).toMatchObject({
        ok: false,
        error: { code: "data.mutation-erased" },
      })
    expect(h.inspect.keyBusy(TASK, K)).toBe(false)
    const requirements = h.inspect
      .sync()
      .find((t) => t.target.kind === "view" && t.target.spec.kind === "section")
      ?.requirements.filter((r) => r.kind === "section-unconfirmed")
    expect(requirements).toEqual([])
    // Вимога ТЧ не перечитує ТЧ (R19) ні одразу, ні після пауз збоїв, аж до
    // бюджету: її знято зі спробою. Хвіст R15, обіцяний вимозі, поки летіло
    // перше завантаження, іде ще раз — стирання його не відкликає.
    h.fake.hold = undefined
    h.fake.deliverAll()
    await vi.advanceTimersByTimeAsync(60_000)
    await pump()
    expect(h.reads.events.filter((e) => e.site === "R19")).toEqual([])
    expect(h.port.runs).toHaveLength(0)
    // Ключ вільний: наступний виклик стартує одразу, а не стає в чергу.
    const next = h.core.update(
      TASK,
      K,
      { title: "next" },
      { expectedVersion: version(h) }
    )
    expect(statusSourceOf(next)!.status().state).toBe("pending")
    expect(h.inspect.keyBusy(TASK, K)).toBe(true)
    await pump()
    expect(await next.settled).toMatchObject({ ok: true })
    expect(h.port.runs).toHaveLength(1)
    seen.unsubscribe()
  })

  it("the section view released while deltas wait: the started one gives up, the queued one starts without a view — both conflict without a run", async () => {
    const h = await owner()
    h.fake.hold = () => true
    const first = h.core.removeLine(TASK, K, "lines", L1)
    const second = h.core.removeLine(TASK, K, "lines", L2)
    await pump()
    h.seen!.unsubscribe()
    await vi.advanceTimersByTimeAsync(60_000)
    await pump()
    for (const m of [first, second])
      expect(await m.settled).toMatchObject({
        ok: false,
        error: { code: "command.conflict", reason: "section-unconfirmed" },
      })
    expect(h.port.runs).toHaveLength(0)
    expect(h.inspect.keyBusy(TASK, K)).toBe(false)
    h.fake.hold = undefined
    h.fake.deliverAll()
    await pump()
  })

  it("close settles a waiting delta with the close reason; nothing is sent", async () => {
    const h = await owner()
    const m = h.core.removeLine(TASK, K, "lines", L1)
    h.core.close("disposed")
    expect(await m.settled).toEqual({
      ok: false,
      error: {
        code: "command.unavailable",
        reason: "disposed",
        fate: "not_applied",
      },
    })
    await pump()
    expect(h.port.runs).toHaveLength(0)
  })

  it("close over a delta whose run answered ok and waits for the re-read of its section: dropped with fate applied", async () => {
    const h = await owner({ card: true })
    // Перечитування ТЧ після `run` висить: `ok` прийшов, підтвердження ні.
    h.port.before = () => {
      h.fake.hold = () => true
    }
    const m = h.core.removeLine(TASK, K, "lines", L1)
    await pump()
    expect(h.port.runs).toHaveLength(1)
    expect(h.inspect.keyBusy(TASK, K)).toBe(true)
    h.core.close("disposed")
    expect(await m.settled).toEqual({
      ok: false,
      error: {
        code: "command.unavailable",
        reason: "disposed",
        fate: "applied",
      },
    })
    expect(mutationStatus(m)).toMatchObject({
      state: "dropped",
      error: { fate: "applied" },
    })
  })
})

describe("RowView.fields of the owner", () => {
  it("a line delta carries no header field: the owner shows its mutation with empty fields", async () => {
    const h = await owner({ card: true })
    h.port.refuse = { code: "command.busy", fate: "not_applied" }
    const m = h.core.updateLine(
      TASK,
      K,
      "lines",
      L1,
      { qty: 5 },
      { baseValues: { qty: 1 } }
    )
    await pump()
    expect((await m.settled).ok).toBe(false)
    const row = h.core
      .view({ kind: "card", object: TASK, key: K })
      .getSnapshot().rows[0]!
    expect(mutationOf(row)).toMatchObject({ id: m.id, state: "failed" })
    expect(isValued(row) && row.fields).toEqual({})
  })
})
