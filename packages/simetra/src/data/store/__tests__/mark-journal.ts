import type { CatalogEntry } from "simetra/model"
import { coreInternals, type CoreSession } from "../core"
import { keyId, pairId, type Epochs, type PairBarrier } from "../epoch"
import { scopeFieldOf, type ObjectStore, type RowEntry } from "../object-store"
import type { OwnerScope, SectionStore } from "../section-store"
import type { Key, ObjectName, ServerRow, SectionLine } from "../types"

/*
 * Зовнішній спостерігач видимості (спека вердикту §6.1 «Властивість
 * видимості»): тіньовий журнал позначок прав, який не витісняється, і джерело
 * — епоха старту читання — кожного видимого значення. Значення з читання,
 * старшого за позначку, що його покриває, — порушення.
 *
 * Ядро він не змінює й предикатів `Epochs` для суду не кличе: помилка в них
 * сліпила б суд. Їх питають лише `held` у фактах запису — чи позначка ще в
 * `epochs`, — бо витіснення видно тільки звідти.
 *
 * Журнал бачить позначки, які код поставив. Пропущену постановку судить
 * `core-model.ts` (`deliveredSince`, `rightsBarrier`) з кроків моделі.
 */

/** Who placed a mark: a store method, or the core itself for the rest. */
export type MarkAuthor =
  | "hideKeys"
  | "purgeKeys"
  | "purgeScope"
  /** `remove` of a key without an entry. */
  | "remove"
  /** `disown` of a `removed` slot. */
  | "disown"
  /** `core.ts::replaceRights`: the owner of lines with unknown scope (А.3). */
  | "hideOwner"
  /** `core.ts::buryNarrowed`. */
  | "buryNarrowed"
  | "buryObject"
  | "barrier"

export interface Mark {
  /** The place of the mark in the order of observed events. */
  readonly seq: number
  readonly at: number
  readonly by: MarkAuthor
  /** The key or pair id; none for a whole object and a barrier. */
  readonly id?: string
  readonly object?: ObjectName
  readonly barrier?: PairBarrier
}

/** What a write met: the facts the classes of known violations judge. */
export interface WriteFacts {
  readonly before: "none" | "removed" | "hidden" | "live"
  /**
   * The marks of the key and of the pairs (before and after the write) newer
   * than the read; `held` — `epochs` still has the mark, not only its horizon.
   */
  readonly under: readonly { readonly mark: Mark; readonly held: boolean }[]
}

/** Where a value or the lines of a section came from. */
export interface Source {
  readonly seq: number
  /** The start epoch of the read (of the attempt for a write-back). */
  readonly at: number
  readonly by: "put" | "writeBack" | "restore"
  readonly scope: OwnerScope
  readonly write?: WriteFacts
}

export interface Violation {
  readonly kind:
    | "older-than-mark"
    /** A visible value or lines no observed write brought. */
    | "no-source"
    /** `e.row` was replaced outside the observed methods. */
    | "unobserved-write"
  readonly object: ObjectName
  readonly key: Key
  readonly field?: string
  readonly section?: string
  readonly source?: Source
  readonly mark?: Mark
  /**
   * The last read that lifted `hidden` or `removed` of the row and the fields
   * it carried: a lazy value outside them outlived the mark (Р20).
   */
  readonly lifted?: { readonly at: number; readonly fields: readonly string[] }
}

/** The part of an object the journal observes: of a core or of a harness. */
export interface ObservedObject {
  readonly name: ObjectName
  readonly entry: CatalogEntry
  readonly rows: Pick<
    ObjectStore,
    | "get"
    | "keys"
    | "put"
    | "writeBack"
    | "restore"
    | "hideKeys"
    | "purgeKeys"
    | "purgeScope"
    | "remove"
    | "disown"
  >
  readonly sections: Pick<
    SectionStore,
    "get" | "owners" | "put" | "restore" | "clearOwner"
  >
}

export interface MarkJournal {
  readonly marks: readonly Mark[]
  /** Every violation once, in the order found; the journal never throws. */
  readonly violations: readonly Violation[]
  /** The windows of the root-create exception, in the order of events. */
  readonly windows: readonly RootWindow[]
  /** What was judged: a run without rows, lines or marks proves nothing. */
  readonly counts: {
    checks: number
    values: number
    lines: number
  }
  /** Judges the state now; a harness without a core calls it after a write. */
  check(): void
}

export interface RootWindow {
  readonly scope: string
  readonly opened: number
  closed?: number
}

interface RowRecord {
  row: ServerRow
  readonly sources: Map<string, Source>
  /** The read that moved the row into its current scope. */
  movedAt?: number
  lifted?: Violation["lifted"]
}

/** Starts the journal; marks placed before it are unknown to it. */
export function journalOf(
  epochs: Epochs,
  objects: readonly ObservedObject[],
  /** Called after every observed call: marks may land outside a `commit`. */
  observed: () => void = () => {}
): MarkJournal {
  const marks: Mark[] = []
  const violations: Violation[] = []
  const found = new Set<string>()
  const windows: RootWindow[] = []
  const counts = { checks: 0, values: 0, lines: 0 }
  const rowsOf = new WeakMap<RowEntry, RowRecord>()
  const linesOf = new Map<
    string,
    { readonly lines: readonly SectionLine[]; readonly source: Source }
  >()
  let seq = 0
  let author: MarkAuthor | undefined
  let barrier: PairBarrier | undefined

  // ── Вікна винятку кореня ──
  // Реєстр вікон закритий у ядрі; бар'єр читає його наживо, тож журнал питає
  // бар'єр на кожній події й пам'ятає переходи: мітку судить вікно її миті, а
  // не нинішнє. Скоуп, якого журнал ще не бачив, вікна не має — помилка в бік
  // зайвого порушення, а не пропущеного.
  const scopes = new Set<string>()
  const learn = (scope: OwnerScope) => {
    if (scope !== null && scope !== "unknown") scopes.add(scope)
  }
  const open = new Map<string, RootWindow>()
  const sample = () => {
    for (const scope of scopes) {
      const window = open.get(scope)
      const isOpen = barrier?.exempts(scope) === true
      if (isOpen && window === undefined) {
        const opened: RootWindow = { scope, opened: seq }
        windows.push(opened)
        open.set(scope, opened)
      }
      if (!isOpen && window !== undefined) {
        window.closed = seq
        open.delete(scope)
      }
    }
  }
  const openAt = (scope: string | null, at: number) =>
    windows.some(
      (w) =>
        w.scope === scope &&
        w.opened <= at &&
        (w.closed === undefined || at < w.closed)
    )

  /** One observed event: its number orders marks, writes and windows. */
  const event = () => {
    seq++
    sample()
    return seq
  }

  // ── Покриття ──
  // Вікно на мить прийняття знімає лише позначки, що вже стояли: новий бар'єр
  // зняття судить пару кореня звичайно.
  const excused = (mark: Mark, scope: string | null, source: Source) =>
    openAt(scope, mark.seq) ||
    (mark.seq < source.seq && openAt(scope, source.seq))

  const coversPair = (
    mark: Mark,
    object: ObjectName,
    scope: string | null,
    source: Source
  ) =>
    mark.id !== undefined
      ? mark.id === pairId(object, scope)
      : (mark.barrier === undefined
          ? mark.object === object
          : mark.barrier.denies(object, scope)) && !excused(mark, scope, source)

  // Невідомий скоуп пари не називає: покриває будь-яке поховання пари об'єкта.
  const coversUnknown = (mark: Mark, object: ObjectName) =>
    mark.id !== undefined
      ? mark.id.startsWith(pairId(object, null))
      : mark.barrier === undefined
        ? mark.object === object
        : mark.barrier.guards(object)

  const coversValue = (
    mark: Mark,
    o: ObservedObject,
    key: Key,
    field: string,
    scope: string | null,
    record: RowRecord,
    source: Source
  ) => {
    // Мітка власника ТЧ адресована рядкам ТЧ, а не шапці (А.3).
    if (mark.id === keyId(o.name, key)) return mark.by !== "hideOwner"
    const from = source.scope as string | null
    if (from === scope || !lazy(o.entry, field))
      return coversPair(mark, o.name, scope, source)
    // Ліниве поле, що пережило переїзд, судить скоуп його читання й лише за
    // позначками до читання, яке перенесло шапку (Р-953-11): пізніша втрата
    // старого скоупу його не покриває, а втрата нового ховає рядок цілком —
    // її судять поля шапки.
    return (
      mark.at <= (record.movedAt ?? Infinity) &&
      coversPair(mark, o.name, from, source)
    )
  }

  const coversLines = (
    mark: Mark,
    o: ObservedObject,
    owner: Key,
    source: Source
  ) => {
    if (mark.id === keyId(o.name, owner)) return true
    const { scope } = source
    if (
      scope === "unknown"
        ? coversUnknown(mark, o.name)
        : coversPair(mark, o.name, scope, source)
    )
      return true
    const header = o.rows.get(owner)
    return (
      header !== undefined && coversPair(mark, o.name, header.scope, source)
    )
  }

  // ── Суд ──
  function report(v: Violation) {
    const id = [
      v.kind,
      v.object,
      v.key,
      v.field ?? v.section,
      v.source?.seq,
      v.mark?.seq,
    ].join()
    if (found.has(id)) return
    found.add(id)
    violations.push(v)
  }

  /**
   * The record of an entry, after a check that `e.row` is the one an observed
   * write left. The epoch switch re-creates the row with the same values
   * (`onSwitch`), which is the only change outside the methods.
   */
  function recordOf(o: ObservedObject, key: Key, e: RowEntry) {
    const record = rowsOf.get(e)
    if (e.row === undefined) {
      rowsOf.delete(e)
      return undefined
    }
    if (record?.row === e.row) return record
    if (
      record !== undefined &&
      record.row.values === e.row.values &&
      record.row.version === e.row.version
    ) {
      record.row = e.row
      return record
    }
    report({ kind: "unobserved-write", object: o.name, key })
    return record
  }

  function judgeValues(o: ObservedObject, key: Key, e: RowEntry) {
    const record = recordOf(o, key, e)
    if (e.row === undefined) return
    if (e.removed !== undefined || e.stale.hidden !== undefined) return
    for (const field of Object.keys(e.row.values)) {
      counts.values++
      const source = record?.sources.get(field)
      const at = { object: o.name, key, field }
      if (record === undefined || source === undefined) {
        report({ kind: "no-source", ...at })
        continue
      }
      for (const mark of marks)
        if (
          mark.at > source.at &&
          coversValue(mark, o, key, field, e.scope, record, source)
        )
          report({
            kind: "older-than-mark",
            ...at,
            source,
            mark,
            ...(record.lifted === undefined ? {} : { lifted: record.lifted }),
          })
    }
  }

  // ТЧ не має слота для схованих рядків: що лежить у сховищі, те й показано.
  function judgeLines(o: ObservedObject, owner: Key, section: string) {
    const e = o.sections.get(owner, section)
    if (e === undefined) return
    counts.lines++
    const at = { object: o.name, key: owner, section }
    const known = linesOf.get(sectionId(o, owner, section))
    // Запис ТЧ перестворюють і без читання (`resetCompleteness`, `staleEpoch`,
    // перемикання епохи); самі рядки приносить лише воно.
    if (known === undefined || known.lines !== e.lines) {
      report({ kind: "no-source", ...at })
      return
    }
    const { source } = known
    for (const mark of marks)
      if (mark.at > source.at && coversLines(mark, o, owner, source))
        report({ kind: "older-than-mark", ...at, source, mark })
  }

  function check() {
    counts.checks++
    // Вікно, закрите після останньої події, стояло ще на її мить.
    event()
    for (const o of objects) {
      for (const key of o.rows.keys()) judgeValues(o, key, o.rows.get(key)!)
      for (const owner of o.sections.owners())
        for (const { name } of o.entry.tabularSections)
          judgeLines(o, owner, name)
    }
  }

  // ── Обгортки: позначки ──
  const by = <T>(who: MarkAuthor, run: () => T): T => {
    const outer = author
    author = who
    try {
      return run()
    } finally {
      author = outer
      observed()
    }
  }
  const place = (mark: Omit<Mark, "seq">) => {
    marks.push({ seq: event(), ...mark })
    observed()
  }

  const { bury, buryPair, buryObject, hide, setBarrier } = epochs
  epochs.bury = (id, at) => {
    bury(id, at)
    place({ at: at ?? epochs.now(), by: author ?? "buryNarrowed", id })
  }
  epochs.buryPair = (object, scope) => {
    buryPair(object, scope)
    learn(scope)
    place({
      at: epochs.now(),
      by: author ?? "purgeScope",
      id: pairId(object, scope),
    })
  }
  epochs.buryObject = (object, at) => {
    buryObject(object, at)
    place({ at, by: "buryObject", object })
  }
  epochs.hide = (id) => {
    const at = hide(id)
    place({ at, by: author ?? "hideOwner", id })
    return at
  }
  epochs.setBarrier = (next) => {
    setBarrier(next)
    barrier = next
    if (next !== undefined)
      place({ at: next.appliedEpoch, by: "barrier", barrier: next })
  }

  // ── Обгортки: записи ──
  function stateOf(e: RowEntry | undefined): WriteFacts["before"] {
    if (e === undefined) return "none"
    if (e.removed !== undefined) return "removed"
    return e.stale.hidden === undefined ? "live" : "hidden"
  }

  /** Is the mark itself still in `epochs`: a horizon answers for a bucket. */
  const heldNow = (mark: Mark) =>
    mark.id === undefined ||
    (mark.by === "hideKeys" || mark.by === "hideOwner"
      ? epochs.hiddenSince(mark.id, mark.at - 1)
      : epochs.buriedSince(mark.id, mark.at - 1))

  function observeRows(o: ObservedObject) {
    const { rows } = o
    const field = scopeFieldOf(o.entry)

    function write<T>(
      how: "put" | "writeBack",
      row: ServerRow,
      at: number,
      run: () => T
    ): T {
      const e = rows.get(row.key)
      const before = stateOf(e)
      const scopeBefore = e?.scope
      // Чужа заміна рядка перед цим записом сховалась би за ним.
      if (e !== undefined) recordOf(o, row.key, e)
      const held = e?.row
      if (field !== undefined && typeof row.values[field] === "string")
        learn(row.values[field])
      const result = run()
      const now = rows.get(row.key)
      if (now?.row !== undefined && (now !== e || now.row !== held))
        accept(now, now.row)
      observed()
      return result

      function accept(entry: RowEntry, stored: ServerRow) {
        const old =
          entry === e && before !== "removed" ? rowsOf.get(entry) : undefined
        const record: RowRecord = old ?? { row: stored, sources: new Map() }
        record.row = stored
        rowsOf.set(entry, record)
        const order = event()
        const pairs = new Set([entry.scope, scopeBefore ?? entry.scope])
        const probe: Source = { seq: order, at, by: how, scope: entry.scope }
        const source: Source = {
          ...probe,
          write: {
            before,
            under: marks
              .filter(
                (m) =>
                  m.at > at &&
                  (m.id === keyId(o.name, row.key) ||
                    [...pairs].some((s) => coversPair(m, o.name, s, probe)))
              )
              .map((mark) => ({ mark, held: heldNow(mark) })),
          },
        }
        // Джерело — лише в поля, яке справді тримає значення відповіді.
        for (const [name, value] of Object.entries(row.values))
          if (Object.is(stored.values[name], value))
            record.sources.set(name, source)
        if (old !== undefined && scopeBefore !== entry.scope)
          record.movedAt = at
        if (
          (before === "hidden" || before === "removed") &&
          stateOf(entry) === "live"
        )
          record.lifted = { at, fields: Object.keys(row.values) }
      }
    }

    const { put, writeBack, restore } = rows
    rows.put = (scope, row, readEpoch, lazyRead) =>
      // Маркер не несе запису: сховище кличе `put` ще раз зі справжнім рядком.
      row.marker !== undefined
        ? put(scope, row, readEpoch, lazyRead)
        : write("put", row, readEpoch, () =>
            put(scope, row, readEpoch, lazyRead)
          )
    rows.writeBack = (scope, row, readEpoch, created) =>
      write("writeBack", row, readEpoch, () =>
        writeBack(scope, row, readEpoch, created)
      )
    // Гідратація поза властивістю (борг §2 спеки): чи значення старші за
    // знімок прав, що вже стоїть, не судиться. Її епоха новіша за кожну
    // позначку, тож значення судять лише наступні.
    rows.restore = (scope, init, at) => {
      restore(scope, init, at)
      const e = rows.get(init.key)
      if (e?.row !== undefined) {
        learn(e.scope)
        const source: Source = {
          seq: event(),
          at,
          by: "restore",
          scope: e.scope,
        }
        rowsOf.set(e, {
          row: e.row,
          sources: new Map(
            Object.keys(e.row.values).map((name) => [name, source])
          ),
        })
      }
      observed()
    }

    const { hideKeys, purgeKeys, purgeScope, remove, disown } = rows
    rows.hideKeys = (...args) => by("hideKeys", () => hideKeys(...args))
    rows.purgeKeys = (...args) => by("purgeKeys", () => purgeKeys(...args))
    rows.purgeScope = (...args) => by("purgeScope", () => purgeScope(...args))
    rows.remove = (...args) => by("remove", () => remove(...args))
    rows.disown = (...args) => by("disown", () => disown(...args))
  }

  const sectionId = (o: ObservedObject, owner: Key, section: string) =>
    `${o.name}\u0000${owner}\u0000${section}`

  function observeSections(o: ObservedObject) {
    const { sections } = o
    const { put, restore, clearOwner } = sections
    sections.put = (...args) => {
      const result = put(...args)
      const [, owner, section, lines, , , at, scope] = args
      learn(scope)
      if (result === "written")
        linesOf.set(sectionId(o, owner, section), {
          lines,
          source: { seq: event(), at, by: "put", scope },
        })
      observed()
      return result
    }
    sections.restore = (scope, owner, section, entry) => {
      restore(scope, owner, section, entry)
      learn(entry.scope)
      linesOf.set(sectionId(o, owner, section), {
        lines: entry.lines,
        source: {
          seq: event(),
          at: epochs.now(),
          by: "restore",
          scope: entry.scope,
        },
      })
      observed()
    }
    sections.clearOwner = (scope, owner) => {
      clearOwner(scope, owner)
      for (const { name } of o.entry.tabularSections)
        linesOf.delete(sectionId(o, owner, name))
      observed()
    }
  }

  for (const o of objects) {
    observeRows(o)
    observeSections(o)
  }
  return { marks, violations, windows, counts, check }
}

const lazy = (entry: CatalogEntry, field: string) =>
  entry.attributes.some((a) => a.name === field && a.load === "lazy")

/**
 * The journal of a core, judged by itself: synchronously after every `commit`,
 * before its listeners, so a leak that the next synchronous `commit` repairs
 * is still seen. The microtask adds the marks placed outside a `commit`.
 */
export function journalOfCore(core: CoreSession): MarkJournal {
  const { epochs, objects, registry } = coreInternals(core)
  let queued = false
  const journal = journalOf(epochs, [...objects.values()], () => {
    if (queued) return
    queued = true
    queueMicrotask(() => {
      queued = false
      journal.check()
    })
  })
  const { afterCommit } = registry
  registry.afterCommit = (closing) => {
    const notify = afterCommit(closing)
    journal.check()
    return notify
  }
  return journal
}
