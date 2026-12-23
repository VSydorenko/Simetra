import { expect } from "vitest"
import { coreInternals, type CoreSession } from "../core"
import { keyId, pairId, type Epochs, type PairBarrier } from "../epoch"
import type { ObjectState } from "../forms"
import type { RowEntry } from "../object-store"
import type { OwnerScope } from "../section-store"
import type { Key, ObjectName, SectionLine, ServerRow, Values } from "../types"

/*
 * Зовнішній спостерігач видимості (спека вердикту §6.1): журнал позначок прав,
 * який не витісняється, і джерело — старт читання — кожного видимого значення.
 * Значення, старше за позначку, що його покриває, — порушення. Предикатів
 * `Epochs` суд не кличе: помилка в них сліпила б його; їх питає лише `held`.
 * Пропущену постановку позначки судить `core-model.ts`.
 */

const HIDING = ["hideKeys"] as const
const BURYING = ["purgeKeys", "purgeScope", "remove", "disown"] as const

/** Who placed a mark: a method of the row store or, for the last ones, the core. */
export type MarkAuthor =
  | (typeof HIDING | typeof BURYING)[number]
  // `core.ts::replaceRights` над рядками ТЧ з невідомим скоупом (А.3).
  | "hideOwner"
  | ("buryNarrowed" | "buryObject" | "barrier")

export interface Mark {
  /** The place in the order of observed marks and writes. */
  readonly seq: number
  readonly at: number
  readonly by: MarkAuthor
  /** The key or pair id; none for a whole object and a barrier. */
  readonly id?: string
  covers(object: ObjectName, scope: OwnerScope): boolean
  /** The mark is still in `epochs`; a horizon answers only for a bucket. */
  held(): boolean
}

/** The write that brought a value or the lines of a section. */
export interface Source {
  readonly seq: number
  /** The start epoch of the read (of the attempt for a write-back). */
  readonly at: number
  readonly by: "put" | "writeBack" | "restore"
  readonly scope: OwnerScope
  /** The write that first took the row out of `scope` (its `seq`). */
  left?: number
  /** The state of the entry before the write; none for lines. */
  readonly before?: "none" | "removed" | "hidden" | "live"
  /** The pair of the entry before the write; none without an entry. */
  readonly from?: OwnerScope
  /** The write itself left its row shown. */
  readonly shown?: boolean
  /**
   * The newer marks over the written row; `held` — not evicted yet, `evicted` —
   * only a horizon newer than the read stands for the mark.
   */
  readonly under?: readonly {
    readonly mark: Mark
    readonly held: boolean
    readonly evicted: boolean
  }[]
}

export interface Violation {
  readonly object: ObjectName
  readonly key: Key
  /** The field of the row, or the tabular section. */
  readonly field: string
  /** Neither `source` nor `mark`: no observed write brought what is shown. */
  readonly source?: Source
  readonly mark?: Mark
}

/** The part of an object the journal observes: of a core or of a harness. */
export type ObservedObject = Pick<
  ObjectState,
  "name" | "entry" | "rows" | "sections"
>

export function stateOf(e: RowEntry | undefined): Source["before"] {
  if (e === undefined) return "none"
  if (e.removed !== undefined) return "removed"
  return e.stale.hidden === undefined ? "live" : "hidden"
}

/** Starts the journal; `placed` hears every mark. */
export function journalOf(
  epochs: Epochs,
  objects: readonly ObservedObject[],
  placed: () => void = () => {}
) {
  const marks: Mark[] = []
  // Кожне порушення раз; журнал не кидає — `commit` ковтнув би виняток.
  const violations: Violation[] = []
  const reported = new Set<string>()
  /**
   * What was judged: a run without values proves nothing. `met` — a value and a
   * mark that covers its key or pair, whichever of the two is newer. `outlived` —
   * a read answered an older row over a shown one, and of the newer marks over
   * the key or the stored pair only the horizon is left: written or refused.
   */
  const counts = { values: 0, lines: 0, met: 0, outlived: 0 }
  // Джерела тримає сам об'єкт значень і масив рядків ТЧ: перемикання епохи й
  // зміна запису ТЧ їх лишають, а чужа заміна приносить нові — без джерела.
  const sourcesOf = new WeakMap<Values, Map<string, Source>>()
  const linesFrom = new WeakMap<readonly SectionLine[], Source>()
  /** The write that brought a header into the pair it has now (its `seq`). */
  const arrived = new WeakMap<RowEntry, number>()
  let author: MarkAuthor | undefined

  // Вікна винятку кореня: бар'єр читає їхній реєстр наживо, а позначку судить
  // вікно її миті, тож журнал пам'ятає відкриті скоупи кожної події. Скоуп, якого
  // він ще не бачив, вікна не має: це зайве порушення, не пропущене.
  let barrier: PairBarrier | undefined
  const scopes = new Set<OwnerScope>()
  const open: ReadonlySet<OwnerScope>[] = []
  /** One observed event: its number orders marks and writes. */
  function event(scope: OwnerScope = null) {
    scopes.add(scope)
    const exempt = (s: OwnerScope) => barrier?.exempts(s) === true
    return open.push(new Set([...scopes].filter(exempt))) - 1
  }

  function coversPair(
    mark: Mark,
    { name }: ObservedObject,
    scope: OwnerScope,
    source: Source
  ) {
    // Вікно на мить прийняття знімає лише позначки, що вже стояли: новий бар'єр
    // зняття судить пару кореня звичайно.
    const excused =
      open[mark.seq]!.has(scope) ||
      (mark.seq < source.seq && open[source.seq]!.has(scope))
    return !(mark.id === undefined && excused) && mark.covers(name, scope)
  }

  type Covers = (m: Mark, o: ObservedObject, key: Key, from: Source) => boolean

  const coversValue: Covers = (mark, o, key, source) => {
    // Мітка власника ТЧ адресована рядкам ТЧ, а не шапці (А.3).
    if (mark.id === keyId(o.name, key)) return mark.by !== "hideOwner"
    // Скоуп джерела — скоуп рядка, доки той не переїхав. Переїзд переживає
    // лише ліниве поле (решту несе шапка): його судять позначки до запису, що
    // вивів рядок звідти, а втрату нового скоупу показує шапка (Р-953-11).
    const { scope, left = Infinity } = source
    return mark.seq < left && coversPair(mark, o, scope, source)
  }

  const coversLines: Covers = (mark, o, key, source) => {
    if (mark.id === keyId(o.name, key)) return true
    if (coversPair(mark, o, source.scope, source)) return true
    const header = o.rows.get(key)
    if (header === undefined) return false
    // Право на нову пару довела новіша за позначку шапка, тож рядки, збережені
    // до її переїзду, позначки до нього не покривають (Р-953-11). Відповідь,
    // що прийшла після переїзду, судить і пара чинної шапки.
    const came = arrived.get(header) ?? -1
    const kept = mark.seq < came && source.seq < came
    return !kept && coversPair(mark, o, header.scope, source)
  }

  function judge(
    covers: Covers,
    o: ObservedObject,
    at: Pick<Violation, "key" | "field">,
    source: Source | undefined
  ) {
    const report = (mark?: Mark) => {
      const id = [o.name, at.key, at.field, source?.seq, mark?.seq].join()
      if (reported.has(id)) return
      reported.add(id)
      violations.push({ object: o.name, ...at, source, mark })
    }
    if (source === undefined) return report()
    for (const mark of marks)
      if (covers(mark, o, at.key, source)) {
        counts.met++
        if (mark.at > source.at) report(mark)
      }
  }

  /** Judges the state now; a harness without a core calls it after a write. */
  function check() {
    for (const o of objects) {
      for (const key of o.rows.keys()) {
        const e = o.rows.get(key)
        if (stateOf(e) !== "live" || e?.row === undefined) continue
        const { values } = e.row
        for (const field of Object.keys(values)) {
          counts.values++
          const source = sourcesOf.get(values)?.get(field)
          judge(coversValue, o, { key, field }, source)
        }
      }
      // ТЧ не має слота для схованих рядків: що у сховищі, те й показано.
      for (const key of o.sections.owners())
        for (const { name: field } of o.entry.tabularSections) {
          const shown = o.sections.get(key, field)?.lines
          if (shown === undefined) continue
          counts.lines++
          judge(coversLines, o, { key, field }, linesFrom.get(shown))
        }
    }
  }

  const place = (mark: Omit<Mark, "seq">) => {
    marks.push({ seq: event(), ...mark })
    placed()
  }
  const { bury, buryPair, buryObject, hide, setBarrier } = epochs
  const { hiddenSince, buriedSince, evictedSince } = epochs
  // Невідомий скоуп ТЧ пари не називає: покриває поховання будь-якої.
  const byId = (by: MarkAuthor, id: string, at: number, since = buriedSince) =>
    place({
      at,
      by,
      id,
      held: () => since(id, at - 1),
      covers: (object, scope) =>
        scope === "unknown"
          ? id.startsWith(pairId(object, null))
          : id === pairId(object, scope),
    })
  epochs.bury = (id, at) => {
    bury(id, at)
    byId(author ?? "buryNarrowed", id, at ?? epochs.now())
  }
  epochs.buryPair = (object, scope) => {
    buryPair(object, scope)
    byId("purgeScope", pairId(object, scope), epochs.now())
  }
  epochs.hide = (id) => {
    const at = hide(id)
    byId(author ?? "hideOwner", id, at, hiddenSince)
    return at
  }
  const held = () => true
  epochs.buryObject = (buried, at) => {
    buryObject(buried, at)
    place({ at, by: "buryObject", covers: (name) => name === buried, held })
  }
  epochs.setBarrier = (next) => {
    setBarrier(next)
    barrier = next
    if (next === undefined) return
    const covers: Mark["covers"] = (object, scope) =>
      scope === "unknown" ? next.guards(object) : next.denies(object, scope)
    place({ at: next.appliedEpoch, by: "barrier", covers, held })
  }

  function observeRows(o: ObservedObject) {
    const { rows } = o

    /** Only the horizon refuses an answer started at `at` over this row. */
    function onlyHorizon(key: Key, at: number) {
      const e = rows.get(key)
      // `hiddenAt` запису переживає мітку `hide`, тож горизонт там не один.
      if (e === undefined || stateOf(e) !== "live" || (e.hiddenAt ?? -1) > at)
        return false
      const ids = [keyId(o.name, key), pairId(o.name, e.scope)]
      const newer = marks.filter(
        ({ id, at: placed, covers }) =>
          placed > at &&
          (id === undefined ? covers(o.name, e.scope) : ids.includes(id))
      )
      return newer.length > 0 && newer.every((mark) => !mark.held())
    }

    function write<T>(
      by: Source["by"],
      key: Key,
      brought: ServerRow | undefined,
      at: number,
      run: () => T
    ): T {
      const before = stateOf(rows.get(key))
      const held = rows.get(key)?.row
      const from = rows.get(key)?.scope
      const result = run()
      const now = rows.get(key)
      if (!brought || !now?.row || now.row === held) return result

      const { scope } = now
      const base = { seq: event(scope), at, by, scope, before }
      if (from !== scope) arrived.set(now, base.seq)
      const under = marks
        .filter((mark) => mark.at > at && coversValue(mark, o, key, base))
        .map((mark) => {
          const { id } = mark
          const held = mark.held()
          const evicted = !held && id !== undefined && evictedSince(id, at)
          return { mark, held, evicted }
        })
      const shown = stateOf(now) === "live"
      const source: Source = { ...base, from, shown, under }
      // Джерело — лише в поля, яке справді тримає значення відповіді.
      const sources = new Map(held && sourcesOf.get(held.values))
      for (const [name, value] of Object.entries(brought.values))
        if (Object.is(now.row.values[name], value)) sources.set(name, source)
      for (const kept of sources.values())
        if (kept.scope !== scope) kept.left ??= source.seq
      sourcesOf.set(now.row.values, sources)
      return result
    }

    const { put, writeBack, restore } = rows
    rows.put = (scope, row, at, lazyRead) => {
      const run = () => put(scope, row, at, lazyRead)
      // До запису: відкинута відповідь сліду в сховищі не лишає.
      if (!row.marker && onlyHorizon(row.key, at)) counts.outlived++
      // Маркер значень не несе: сховище кличе `put` ще раз зі справжнім рядком.
      return row.marker ? run() : write("put", row.key, row, at, run)
    }
    rows.writeBack = (scope, row, at, created) =>
      write("writeBack", row.key, row, at, () =>
        writeBack(scope, row, at, created)
      )
    // Гідратація поза властивістю (борг §2 спеки): її епоха новіша за кожну
    // позначку, що вже стоїть, тож значення судять лише наступні.
    rows.restore = (scope, init, at) =>
      write("restore", init.key, init.row, at, () => restore(scope, init, at))

    for (const name of [...HIDING, ...BURYING]) {
      const real = rows[name] as (...args: unknown[]) => unknown
      const marked = (...args: unknown[]) => {
        author = name
        const result = real(...args)
        author = undefined
        return result
      }
      Object.assign(rows, { [name]: marked })
    }
  }

  function observeSections({ sections, entry }: ObservedObject) {
    const { put, restore, clearOwner } = sections
    type Lines = readonly SectionLine[]
    const bring = (value: Lines, source: Omit<Source, "seq">) =>
      linesFrom.set(value, { seq: event(source.scope), ...source })
    sections.put = (...args) => {
      const [, , , value, , , at, scope] = args
      const result = put(...args)
      if (result === "written") bring(value, { at, by: "put", scope })
      return result
    }
    sections.restore = (scope, owner, name, e) => {
      restore(scope, owner, name, e)
      bring(e.lines, { at: epochs.now(), by: "restore", scope: e.scope })
    }
    sections.clearOwner = (scope, owner) => {
      for (const { name } of entry.tabularSections)
        linesFrom.delete(sections.get(owner, name)?.lines ?? [])
      clearOwner(scope, owner)
    }
  }

  for (const o of objects) {
    observeRows(o)
    observeSections(o)
  }
  return { marks, violations, counts, check }
}

export type MarkJournal = ReturnType<typeof journalOf>

/**
 * The journal of a core judges after every `commit`, before its listeners: a
 * leak that the next synchronous `commit` repairs is still seen. The microtask
 * adds the marks placed outside a `commit`.
 */
export function journalOfCore(core: CoreSession): MarkJournal {
  const { epochs, objects, registry } = coreInternals(core)
  const journal: MarkJournal = journalOf(epochs, [...objects.values()], () =>
    queueMicrotask(() => journal.check())
  )
  const { afterCommit } = registry
  registry.afterCommit = (closing) => {
    const notify = afterCommit(closing)
    journal.check()
    return notify
  }
  return journal
}

/** The end of every run with a journal: it judged, and found nothing. */
export function expectClean(journal: MarkJournal) {
  journal.check()
  expect(journal.violations).toEqual([])
  expect(journal.counts.values, "no value was judged").toBeGreaterThan(0)
  expect(journal.marks.length, "no mark was placed").toBeGreaterThan(0)
}
