import {
  CommandFailure,
  rightsValueSchema,
  type ReadCells,
  type RightsSnapshot,
} from "simetra/model"
import { what, type What } from "../errors"
import type { Defects } from "./defects"
import { heldEpoch } from "./epoch"
import type { ForeignFields, Form, ObjectState } from "./forms"
import { includeKeys } from "./include"
import {
  rowOutdated,
  scopeOf,
  visibleRow,
  type RestoredRow,
  type RowEntry,
} from "./object-store"
import type { StoreOps } from "./readers"
import type { SectionEntry } from "./section-store"
import type { Scope, Session } from "./session"
import {
  heldSnapshot,
  parseHeld,
  type HeldResult,
  type ResultForm,
  type ResultSpec,
} from "./result-view"
import { bad, isRecord, ownValues, unknownFields } from "./snapshot-values"
import {
  resultViews,
  type AdoptedView,
  type Subset,
  type SubsetRegistry,
} from "./subsets"
import {
  keysOfPages,
  type WindowCursor,
  type WindowLower,
  type WindowState,
} from "./window"
import {
  type CellsSnapshot,
  type CoreLimits,
  type CoreSnapshot,
  type CursorSnapshot,
  type Key,
  type LowerSnapshot,
  type ObjectName,
  type ObjectSnapshot,
  type RowSlot,
  type RowSlotExtra,
  type SectionLine,
  type SectionSnapshot,
  type SubsetSnapshot,
  type WindowSnapshot,
} from "./types"

/*
 * SSR-знімок ядра (`docs/architecture/client-data.md` «SSR-гідратація»): що ядро віддає на сервері й що клієнт
 * бере до першого рендера. Знімок — довірча межа: усе, що потрапило в нього,
 * потрапляє в HTML. Тому він збирається від готових утриманих підмножин, а не
 * обходом сховища, а слот без значень (`removed`, `hidden`) не несе жодного.
 */

/** What the snapshot and the hydration need from the core. */
export interface SsrContext {
  readonly session: Pick<Session, "epochs" | "acceptEpoch" | "versions">
  readonly objects: ReadonlyMap<ObjectName, ObjectState>
  readonly registry: SubsetRegistry
  readonly ops: StoreOps
  readonly limits: CoreLimits
  /** Deliberate defects of the model test's self-check. */
  readonly defects: Defects
}

// ------------------------------------------------------------ знімок

// Готова утримана підмножина: завантажена, без помилки й без читання в
// польоті. `purged` показує знімок без рядків, тож у знімок не йде.
const isReady = (s: Subset) =>
  s.alive && !s.purged && s.loaded && s.status === "ready"

// Рядок, значень якого вигляд не показує: `removed`, схований позначкою чи
// гідрований слот без значень.
const hidesValues = (e: RowEntry) =>
  e.removed !== undefined || e.stale.hidden !== undefined || e.row === undefined

/**
 * Курсор несе значення сортувальних колонок рядка, що був на межі сторінки
 * під час читання. Рядок, чиїх значень вигляд уже не показує (схований,
 * `removed`, прибраний `purge`), цими значеннями в HTML не потрапляє.
 */
function leaksCursor(o: ObjectState, cursor: WindowCursor): boolean {
  const e = o.rows.get(cursor.key)
  return e === undefined || hidesValues(e)
}

/**
 * Те саме для поля через посилання: рядок показано, а його клітинка вже «немає
 * доступу» чи не прочитана, тож значення з курсора людина не бачить.
 */
function leaksCells(
  registry: SubsetRegistry,
  s: Subset,
  { key, values, hidden }: WindowCursor
): boolean {
  const shown = registry.cellsOf(s, key)
  return [...s.form.foreign.keys()].some(
    (name) =>
      values[name] !== null &&
      hidden?.includes(name) !== true &&
      (shown === undefined || shown.hidden?.includes(name) === true)
  )
}

function windowLeaks(registry: SubsetRegistry, s: Subset): boolean {
  const w = s.window
  if (w === undefined) return false
  const o = s.form.object
  // Межі, яку забрала втрата права, клієнт не відновив би: читає список сам.
  if (w.pages.some(({ lower }) => lower.kind === "unread")) return true
  const lowers = w.pages.flatMap(({ lower }) =>
    lower.kind === "after" || lower.kind === "from" ? [lower.cursor] : []
  )
  const frontier = [w.frontier.after, w.frontier.before].filter(
    (c): c is WindowCursor => c !== undefined
  )
  return [...lowers, ...frontier].some(
    (cursor) => leaksCursor(o, cursor) || leaksCells(registry, s, cursor)
  )
}

// Ряд індексів у пари `[початок, довжина, …]`: склад вікна — переважно
// послідовний, тож пари майже не додають байтів до рядків.
function runsOf(indices: readonly number[]): number[] {
  const runs: number[] = []
  for (const i of indices) {
    const last = runs.length - 2
    if (last >= 0 && runs[last]! + runs[last + 1]! === i) runs[last + 1]!++
    else runs.push(i, 1)
  }
  return runs
}

const cursorSnapshot = (cursor: WindowCursor): CursorSnapshot => ({
  values: cursor.values,
  key: cursor.key,
  ...(cursor.hidden === undefined ? {} : { hidden: cursor.hidden }),
})

/** Клітинки рядка, якого вигляд показує; решта йде без значень. */
function cellsSnapshot(cells: ReadCells | undefined): CellsSnapshot | null {
  if (cells === undefined) return null
  const unknown = unknownFields(cells.values)
  return { ...cells, ...(unknown.length === 0 ? {} : { unknown }) }
}

function lowerSnapshot(lower: WindowLower): LowerSnapshot {
  // Такого вигляду в знімку немає (`windowLeaks`).
  if (lower.kind === "unread")
    throw new CommandFailure({ code: "command.internal" })
  return lower.kind === "start"
    ? { kind: "start" }
    : { kind: lower.kind, cursor: cursorSnapshot(lower.cursor) }
}

function windowSnapshot(w: WindowState): WindowSnapshot {
  return {
    pages: w.pages.map((page) => ({
      size: page.keys.length,
      lower: lowerSnapshot(page.lower),
      generation: page.generation,
    })),
    chain: w.chain,
    target: w.target,
    atStart: w.atStart,
    generation: w.generation,
    frontier: {
      ...(w.frontier.after === undefined
        ? {}
        : { after: cursorSnapshot(w.frontier.after) }),
      ...(w.frontier.before === undefined
        ? {}
        : { before: cursorSnapshot(w.frontier.before) }),
    },
  }
}

function slotOf(
  o: ObjectState,
  key: Key,
  e: RowEntry,
  epoch: string | null,
  defects: Defects
): RowSlot {
  if (e.removed !== undefined) return { key, state: "removed", scope: e.scope }
  if (hidesValues(e)) {
    return {
      key,
      state: "hidden",
      scope: e.scope,
      // Дефект самотесту: слот `hidden` несе значення свого рядка.
      ...(defects.has("hidden-values-in-snapshot")
        ? { values: e.row?.values }
        : {}),
    }
  }
  const row = e.row!
  const { keyName, versionName } = o.entry
  // Ключ і версія рядка — поля його значень; розбіжність (не очікується)
  // виправляється тут, а не переноситься в знімок.
  const values =
    row.values[keyName] === key && row.values[versionName] === e.version
      ? row.values
      : { ...row.values, [keyName]: key, [versionName]: e.version }
  const lazy: Record<string, number> = {}
  const lazyIn: Record<string, string | null> = {}
  for (const [field, version] of e.lazyVersions) {
    lazy[field] = version
    const own = e.lazyEpochs.get(field) ?? null
    if (own !== e.versionEpoch) lazyIn[field] = own
  }
  const unknown = unknownFields(values)
  const extra: RowSlotExtra = {
    ...(e.versionEpoch === epoch ? {} : { epoch: e.versionEpoch }),
    ...(e.lazyVersions.size === 0 ? {} : { lazy }),
    ...(Object.keys(lazyIn).length === 0 ? {} : { lazyIn }),
    // Чотири позначки `stale` рядка (`client-data.md` «Сховища, власність рядка й версія», «Сховища») не переносяться — їхні епохи
    // належать серверній сесії; рядок іде з однією
    // ознакою «відомо, що є новіше»; розрив каналу її не ставить.
    ...(rowOutdated(e) ? { stale: true as const } : {}),
    ...(unknown.length === 0 ? {} : { unknown }),
  }
  return Object.keys(extra).length === 0 ? [values] : [values, extra]
}

/**
 * The snapshot of a core (`docs/architecture/client-data.md` «SSR-гідратація»): the ready held views with the
 * rows they own, in the composition they show. Rows nobody owns, the journal
 * of mutations, listeners and the epochs of the session stay out.
 */
export function dehydrate(ctx: SsrContext): CoreSnapshot {
  const ready = [...ctx.registry.subsets()].filter(
    (s) => isReady(s) && !windowLeaks(ctx.registry, s)
  )
  // Рядки по об'єктах у порядку першої появи: індекс слота — місце в масиві.
  const placed = new Map<ObjectName, Map<Key, number>>()
  const place = (o: ObjectState, key: Key): number | undefined => {
    if (o.rows.get(key) === undefined) return undefined
    const index = placed.get(o.name) ?? new Map<Key, number>()
    placed.set(o.name, index)
    const found = index.get(key)
    if (found !== undefined) return found
    index.set(key, index.size)
    return index.size - 1
  }
  const indicesOf = (o: ObjectState, keys: Iterable<Key>) =>
    [...keys].flatMap((key) => {
      const i = place(o, key)
      return i === undefined ? [] : [i]
    })

  const subsets: SubsetSnapshot[] = []
  const headers: { at: number; o: ObjectState; owner: Key }[] = []
  const sections: Record<ObjectName, SectionSnapshot[]> = {}
  for (const s of ready) {
    const { spec } = s.form
    const o = s.form.object
    if (spec.kind === "section") {
      const entry = o.sections.get(spec.owner, spec.section)
      const header = o.rows.get(spec.owner)
      // Власник `removed` чи схований рядків ТЧ не показує (правило
      // `ViewSnapshot`): вони можуть лишатись у сховищі, у знімок не йдуть.
      const shown = header === undefined || !hidesValues(header)
      if (entry !== undefined && shown) {
        const list = sections[o.name] ?? []
        sections[o.name] = list
        const unknown = entry.lines.flatMap((line) => {
          const fields = unknownFields(line.values)
          return fields.length === 0 ? [] : [[line.key, fields] as const]
        })
        list.push({
          owner: spec.owner,
          section: spec.section,
          lines: entry.lines.map((line) => line.values),
          ...(unknown.length === 0
            ? {}
            : { unknown: Object.fromEntries(unknown) }),
          ownerVersion: entry.ownerVersion,
          epoch: entry.versionEpoch,
          complete: entry.complete,
          scope: entry.scope,
          ...(entry.staleEpoch === true ? { stale: true as const } : {}),
        })
      }
      headers.push({ at: subsets.length, o, owner: spec.owner })
      subsets.push({ spec })
      continue
    }
    const layoutKeys =
      s.window === undefined ? s.layout : keysOfPages(s.window.pages)
    const layout = indicesOf(o, layoutKeys)
    const shownKeys = new Set(layoutKeys)
    const unshown = indicesOf(
      o,
      [...s.owned].filter((key) => !shownKeys.has(key))
    )
    // Лише індекси: значення місця — від рядка, якого користувач уже не бачить,
    // і в HTML їм не місце.
    const misplaced = indicesOf(
      o,
      layoutKeys.filter((key) => ctx.registry.misplaced(s, key))
    )
    // Цілі `include` — не окремий перелік: їх дають значення показаних
    // рядків, так само як `refs` вигляду, тож у знімок йдуть ті цілі, які
    // вигляд показує, а не ті, що він утримував на мить читання.
    if (s.form.include.length > 0) {
      const wanted = includeKeys(
        s.form.include,
        layoutKeys.flatMap((key) => {
          const e = o.rows.get(key)
          const values = e === undefined ? undefined : visibleRow(e)
          return values === undefined ? [] : [values]
        })
      )
      for (const [name, keys] of wanted) indicesOf(ctx.objects.get(name)!, keys)
    }
    subsets.push({
      spec,
      ...(layout.length === 0 ? {} : { layout: runsOf(layout) }),
      ...(unshown.length === 0 ? {} : { unshown: runsOf(unshown) }),
      ...(misplaced.length === 0 ? {} : { misplaced: runsOf(misplaced) }),
      ...(s.form.foreign.size === 0
        ? {}
        : {
            cells: layoutKeys
              .filter((key) => o.rows.get(key) !== undefined)
              .map((key) => cellsSnapshot(ctx.registry.cellsOf(s, key))),
          }),
      ...(s.window === undefined ? {} : { window: windowSnapshot(s.window) }),
      ...(spec.kind === "full" || spec.kind === "window"
        ? { atEnd: s.atEnd }
        : {}),
      ...(s.truncated ? { truncated: true as const } : {}),
    })
  }

  // Шапка, яку тримає не готовий вигляд, у знімок не йде: вигляд ТЧ несе
  // лише її стан, без значень, щоб `ownerState` збігався з серверним.
  for (const { at, o, owner } of headers) {
    const e = o.rows.get(owner)
    if (e === undefined || placed.get(o.name)?.has(owner) === true) continue
    subsets[at] = {
      ...subsets[at]!,
      ownerState:
        e.removed !== undefined
          ? "removed"
          : hidesValues(e) || rowOutdated(e)
            ? "stale"
            : "synced",
    }
  }

  // Рядків результату, чиє право втрачено чи чий регістр застарів, вигляд уже
  // не тримає (`held`), тож у розмітку вони не потрапляють.
  const results = resultViews(ctx.registry).flatMap(
    ({ status, held, result }) => {
      if (status !== "ready" || held === undefined) return []
      const wanted = includeKeys(
        result.include,
        held.rows.map(({ values }) => values)
      )
      for (const [name, keys] of wanted) indicesOf(ctx.objects.get(name)!, keys)
      return [heldSnapshot(result, held)]
    }
  )

  const objects: Record<ObjectName, ObjectSnapshot> = {}
  for (const [name, index] of placed) {
    const o = ctx.objects.get(name)!
    const entries = [...index.keys()].map(
      (key) => [key, o.rows.get(key)!] as const
    )
    // Епоха версій, у якій більшість рядків, не повторюється в кожному.
    const epoch =
      entries.find(([, e]) => e.removed === undefined)?.[1].versionEpoch ?? null
    objects[name] = {
      epoch,
      slots: entries.map(([key, e]) => slotOf(o, key, e, epoch, ctx.defects)),
    }
  }
  return { format: 1, objects, sections, subsets, results }
}

// ------------------------------------------------------------ гідратація

const isEpoch = (x: unknown): x is string | null =>
  x === null || typeof x === "string"

const isInt = (x: unknown): x is number =>
  typeof x === "number" && Number.isSafeInteger(x) && x >= 0

/** «Немає доступу» буває лише в полів через посилання й значення не несе. */
function parseHidden(
  allowed: ForeignFields,
  values: Record<string, unknown>,
  hidden: unknown,
  part: What
): Pick<ReadCells, "hidden"> {
  if (hidden === undefined) return {}
  const names: unknown[] = Array.isArray(hidden) ? hidden : bad(part)
  if (!names.every((n) => typeof n === "string" && allowed.has(n)))
    return bad(part)
  if (names.some((n) => values[n as string] !== null)) return bad(part)
  return { hidden: names as string[] }
}

function parseCursor(raw: unknown, { foreign }: Form): WindowCursor {
  const part = what`a window cursor`
  if (!isRecord(raw) || !isRecord(raw.values) || typeof raw.key !== "string")
    return bad(part)
  return {
    values: raw.values,
    key: raw.key,
    ...parseHidden(foreign, raw.values, raw.hidden, part),
  }
}

function parseCells(
  raw: unknown,
  { cellFields }: Form,
  layout: readonly Key[]
): ReadonlyMap<Key, ReadCells> {
  const part = what`the cells of a view`
  if (raw === undefined && cellFields.size === 0) return new Map()
  if (
    cellFields.size === 0 ||
    !Array.isArray(raw) ||
    raw.length !== layout.length
  )
    return bad(part)
  const fields = [...cellFields.values()].map(({ attribute }) => attribute)
  const out = new Map<Key, ReadCells>()
  for (const [i, one] of (raw as unknown[]).entries()) {
    if (one === null) continue
    if (!isRecord(one) || !isRecord(one.values)) return bad(part)
    const values = ownValues(fields, one.values, one.unknown)
    // Відсутнє значення стало б «невідомим цій збірці» і спинило б список.
    if (
      values === undefined ||
      !fields.every(({ name }) => Object.hasOwn(values, name))
    )
      return bad(part)
    out.set(
      layout[i]!,
      Object.freeze({
        values,
        ...parseHidden(cellFields, values, one.hidden, part),
      })
    )
  }
  return out
}

function parseLower(raw: unknown, form: Form): WindowLower {
  if (!isRecord(raw)) return bad(what`a page lower bound`)
  if (raw.kind === "start") return { kind: "start" }
  if (raw.kind === "after" || raw.kind === "from")
    return { kind: raw.kind, cursor: parseCursor(raw.cursor, form) }
  return bad(what`a page lower bound`)
}

/**
 * Частина прав знімка (`client-data.md` «SSR-гідратація»): та сама сувора схема, що й відповідь частини
 * `rights`, і обов'язковий `snapshot` — без нього знімка прав немає.
 */
export function parseRightsPart(
  raw: unknown
): { rightsVersion: string; snapshot: RightsSnapshot } | undefined {
  if (raw === undefined) return undefined
  const parsed = rightsValueSchema.safeParse(raw)
  if (!parsed.success || parsed.data.snapshot === undefined)
    return bad(what`rights`)
  return {
    rightsVersion: parsed.data.rightsVersion,
    snapshot: parsed.data.snapshot,
  }
}

/** A snapshot checked and resolved; nothing of the core is touched until it exists. */
export interface ParsedSnapshot {
  readonly rows: readonly (readonly [object: ObjectState, row: RestoredRow])[]
  readonly sections: readonly {
    readonly object: ObjectState
    readonly owner: Key
    readonly section: string
    readonly entry: SectionEntry
  }[]
  readonly subsets: readonly {
    readonly form: Form
    readonly state: Omit<AdoptedView, "at">
  }[]
  readonly results: readonly {
    readonly form: ResultForm
    readonly held: Omit<HeldResult, "start">
  }[]
}

function parseSlot(
  o: ObjectState,
  raw: unknown,
  epoch: string | null
): RestoredRow {
  const { keyName, versionName } = o.entry
  if (Array.isArray(raw)) {
    const [values, extra = {}] = raw as [unknown, unknown?]
    if (!isRecord(values) || !isRecord(extra)) return bad(what`a row slot`)
    const key = values[keyName]
    const version = values[versionName]
    if (typeof key !== "string" || typeof version !== "number")
      return bad(what`a row without its key or version`)
    const frozen = ownValues(o.entry.attributes, values, extra.unknown)
    if (frozen === undefined) return bad(what`a row slot`)
    const own = extra.epoch === undefined ? epoch : extra.epoch
    if (!isEpoch(own)) return bad(what`a row epoch`)
    const lazy = extra.lazy ?? {}
    const lazyIn = extra.lazyIn ?? {}
    if (!isRecord(lazy) || !isRecord(lazyIn)) return bad(what`lazy fields`)
    const lazyVersions = new Map<string, number>()
    const lazyOwn = new Map<string, string | null>()
    for (const [field, v] of Object.entries(lazy)) {
      if (typeof v !== "number") return bad(what`a lazy field version`)
      lazyVersions.set(field, v)
      const e = lazyIn[field]
      if (e !== undefined && !isEpoch(e)) return bad(what`a lazy field epoch`)
      lazyOwn.set(field, e === undefined ? own : e)
    }
    const restored: RestoredRow = {
      key,
      state: "row",
      row: { key, version, versionEpoch: heldEpoch(own), values: frozen },
      scope: scopeOf(o.entry, values),
      version,
      versionEpoch: heldEpoch(own),
      lazyVersions,
      lazyIn: lazyOwn,
      stale: extra.stale === true,
    }
    return restored
  }
  if (!isRecord(raw) || typeof raw.key !== "string")
    return bad(what`a row slot`)
  const scope = raw.scope
  if (scope !== null && typeof scope !== "string")
    return bad(what`a slot scope`)
  if (raw.state === "removed") {
    const restored: RestoredRow = {
      key: raw.key,
      state: "removed",
      row: undefined,
      scope,
      version: 0,
      versionEpoch: heldEpoch(null),
      lazyVersions: new Map(),
      lazyIn: new Map(),
      stale: false,
    }
    return restored
  }
  if (raw.state === "hidden") {
    // Слот лишає місце, а не факти рядка; значення, навіть дописані, не читаються.
    const restored: RestoredRow = {
      key: raw.key,
      state: "hidden",
      row: undefined,
      scope,
      version: 0,
      versionEpoch: heldEpoch(null),
      lazyVersions: new Map(),
      lazyIn: new Map(),
      stale: false,
    }
    return restored
  }
  return bad(what`a slot state`)
}

function parseRuns(raw: unknown, keys: readonly Key[], part: What): Key[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw) || raw.length % 2 !== 0) return bad(part)
  const out: Key[] = []
  for (let i = 0; i < raw.length; i += 2) {
    const start: unknown = raw[i]
    const length: unknown = raw[i + 1]
    if (!isInt(start) || !isInt(length) || start + length > keys.length)
      return bad(part)
    for (let at = start; at < start + length; at++) out.push(keys[at]!)
  }
  return out
}

function parseWindow(
  raw: unknown,
  layout: readonly Key[],
  form: Form
): WindowState {
  if (!isRecord(raw) || !Array.isArray(raw.pages)) return bad(what`a window`)
  let from = 0
  const pages = (raw.pages as unknown[]).map((page) => {
    if (!isRecord(page) || !isInt(page.size) || !isInt(page.generation))
      return bad(what`a window page`)
    const keys = layout.slice(from, from + page.size)
    from += page.size
    if (keys.length !== page.size) return bad(what`a window page size`)
    return {
      keys,
      lower: parseLower(page.lower, form),
      generation: page.generation,
    }
  })
  if (from !== layout.length) return bad(what`window pages and layout differ`)
  if (
    !isInt(raw.chain) ||
    !isInt(raw.generation) ||
    (raw.target !== "start" && raw.target !== "end" && raw.target !== "keep") ||
    typeof raw.atStart !== "boolean" ||
    !isRecord(raw.frontier)
  )
    return bad(what`a window`)
  const { after, before } = raw.frontier
  return {
    pages,
    chain: raw.chain,
    target: raw.target,
    atStart: raw.atStart,
    generation: raw.generation,
    frontier: {
      ...(after === undefined ? {} : { after: parseCursor(after, form) }),
      ...(before === undefined ? {} : { before: parseCursor(before, form) }),
    },
  }
}

/**
 * Checks a snapshot and resolves it against the catalog of the core; a
 * snapshot that is not one this core can take is `DataError` `data.snapshot-invalid`, thrown
 * before anything is written.
 */
export function parseSnapshot(
  ctx: SsrContext,
  snapshot: CoreSnapshot
): ParsedSnapshot {
  if (!isRecord(snapshot) || snapshot.format !== 1) return bad(what`format`)
  const { objects: rawObjects, sections: rawSections } = snapshot
  const { subsets, results: rawResults } = snapshot
  if (
    !isRecord(rawObjects) ||
    !isRecord(rawSections) ||
    !Array.isArray(subsets) ||
    !Array.isArray(rawResults)
  )
    return bad(what`shape`)
  if (subsets.length + rawResults.length > ctx.limits.viewsMax)
    return bad(what`too many views`)
  const objectOf = (name: string): ObjectState =>
    ctx.objects.get(name) ?? bad(what`an object outside the catalog`)

  const rows: [ObjectState, RestoredRow][] = []
  const keysOf = new Map<ObjectName, readonly Key[]>()
  for (const [name, group] of Object.entries(rawObjects)) {
    const o = objectOf(name)
    if (
      !isRecord(group) ||
      !isEpoch(group.epoch) ||
      !Array.isArray(group.slots)
    )
      return bad(what`object group`)
    const keys: Key[] = []
    const seen = new Set<Key>()
    for (const raw of group.slots as unknown[]) {
      const row = parseSlot(o, raw, group.epoch)
      if (seen.has(row.key))
        return bad(what`row slots (a key twice in an object)`)
      seen.add(row.key)
      keys.push(row.key)
      rows.push([o, row])
    }
    keysOf.set(name, keys)
  }

  const forms = new Map<string, { form: Form; raw: SubsetSnapshot }>()
  const parsedSubsets: {
    form: Form
    state: Omit<AdoptedView, "at">
  }[] = []
  for (const raw of subsets as unknown[]) {
    if (!isRecord(raw) || !isRecord(raw.spec)) return bad(what`a view`)
    const sub = raw as unknown as SubsetSnapshot
    let form: Form
    try {
      form = ctx.registry.formOf(sub.spec)
    } catch {
      return bad(what`a view form`)
    }
    if (forms.has(form.specKey)) return bad(what`a view twice`)
    forms.set(form.specKey, { form, raw: sub })
    const { spec } = form
    const keys = keysOf.get(form.object.name) ?? []
    const layout = parseRuns(sub.layout, keys, what`layout`)
    const unshown = parseRuns(sub.unshown, keys, what`unshown list`)
    if (
      new Set([...layout, ...unshown]).size !==
      layout.length + unshown.length
    )
      return bad(what`a row twice in a view`)
    const misplaced = new Set(
      parseRuns(sub.misplaced, keys, what`misplaced list`)
    )
    const shown = new Set(layout)
    if (spec.kind === "section" && (layout.length > 0 || unshown.length > 0))
      return bad(what`rows in a section view`)
    if (spec.kind === "card" && (unshown.length > 0 || layout.length > 1))
      return bad(what`a card with several rows`)
    if (spec.kind === "card" && layout.length === 1 && layout[0] !== spec.key)
      return bad(what`a card of another key`)
    const listed = spec.kind === "full" || spec.kind === "window"
    if (
      sub.misplaced !== undefined &&
      (!listed || [...misplaced].some((key) => !shown.has(key)))
    )
      return bad(what`misplaced list`)
    if (sub.window !== undefined && !listed)
      return bad(what`a window of a view`)
    if (spec.kind === "window" && sub.window === undefined)
      return bad(what`a window without pages`)
    if (listed && typeof sub.atEnd !== "boolean") return bad(what`atEnd`)
    const ownerStates = [
      "synced",
      "pending",
      "failed",
      "conflict",
      "unknown",
      "stale",
      "removed",
    ]
    if (
      sub.ownerState !== undefined &&
      (spec.kind !== "section" || !ownerStates.includes(sub.ownerState))
    )
      return bad(what`an owner state`)
    parsedSubsets.push({
      form,
      state: {
        ownerState: sub.ownerState,
        layout,
        unshown,
        misplaced,
        cells: parseCells(sub.cells, form, layout),
        window:
          sub.window === undefined
            ? undefined
            : parseWindow(sub.window, layout, form),
        atEnd: sub.atEnd === true,
        truncated: sub.truncated === true,
      },
    })
  }

  const sections: ParsedSnapshot["sections"][number][] = []
  for (const [name, list] of Object.entries(rawSections)) {
    const o = objectOf(name)
    if (!Array.isArray(list)) return bad(what`section group`)
    for (const raw of list as unknown[]) {
      if (!isRecord(raw)) return bad(what`a section`)
      const section = o.entry.tabularSections.find(
        (s) => s.name === raw.section
      )
      if (
        typeof raw.owner !== "string" ||
        section === undefined ||
        !Array.isArray(raw.lines) ||
        typeof raw.ownerVersion !== "number" ||
        !isEpoch(raw.epoch) ||
        typeof raw.complete !== "boolean" ||
        (raw.scope !== null && typeof raw.scope !== "string")
      )
        return bad(what`a section`)
      const owner = raw.owner
      const unknown = raw.unknown ?? {}
      if (!isRecord(unknown)) return bad(what`a section`)
      // Рядки ТЧ без вигляду, що їх тримає, лишились би в сховищі назавжди.
      const held = [...forms.values()].some(
        ({ form: { spec } }) =>
          spec.kind === "section" &&
          spec.object === name &&
          spec.owner === owner &&
          spec.section === section.name
      )
      if (!held) return bad(what`lines of a section nobody holds`)
      const lines: SectionLine[] = (raw.lines as unknown[]).map((values) => {
        const key = isRecord(values) ? values[section.keyName] : undefined
        if (!isRecord(values) || typeof key !== "string")
          return bad(what`a section line`)
        const frozen = ownValues(
          section.attributes,
          values,
          Object.hasOwn(unknown, key) ? unknown[key] : undefined
        )
        if (frozen === undefined) return bad(what`a section line`)
        return Object.freeze({ key, values: frozen })
      })
      sections.push({
        object: o,
        owner,
        section: section.name,
        entry: {
          ...(raw.stale === true ? { staleEpoch: true as const } : {}),
          lines: Object.freeze(lines),
          ownerVersion: raw.ownerVersion,
          versionEpoch: heldEpoch(raw.epoch),
          complete: raw.complete,
          scope: raw.scope,
        },
      })
    }
  }

  const seen = new Set<string>()
  const results = (rawResults as unknown[]).map((raw) => {
    if (!isRecord(raw) || !isRecord(raw.spec)) return bad(what`a result`)
    let form: ResultForm
    try {
      form = ctx.registry.resultFormOf(raw.spec as unknown as ResultSpec)
    } catch {
      return bad(what`a result form`)
    }
    if (seen.has(form.specKey)) return bad(what`a result twice`)
    seen.add(form.specKey)
    return { form, held: parseHeld(form, raw) }
  })
  return { rows, sections, subsets: parsedSubsets, results }
}

/**
 * Writes a parsed snapshot into an empty core, inside one `commit`: the
 * rows and lines first, then the views that own them. A key without a view
 * owning it is left without an owner for the caller's `sweep`.
 */
export function applySnapshot(
  ctx: SsrContext,
  scope: Scope,
  parsed: ParsedSnapshot
) {
  const at = ctx.session.epochs.next()
  for (const [object, row] of parsed.rows)
    ctx.ops.restore(scope, object, row, at)
  // Сесія бере епоху версій знімка: без неї перечитування після гідратації
  // не має `known` (умова `client-data.md` «Швидкодія», «`known`» — рядок прочитано за поточної епохи) і
  // повертає повні рядки. Лише коли епоха одна: знімок з рядками різних
  // епох (SSR зробив кілька читань, епоха змінилась між ними) не вгадує, яка
  // поточна, — тоді `known` не буде, а перша відповідь сервера скаже. Рядки ТЧ
  // рахуються теж: шапку новішої епохи знімок може не нести.
  const epochs = new Set(
    [
      ...parsed.rows.map(([, row]) => row.versionEpoch),
      ...parsed.sections.map(({ entry }) => entry.versionEpoch),
    ].flatMap((epoch) => epoch ?? [])
  )
  if (epochs.size === 1) ctx.session.acceptEpoch([...epochs][0]!, at)
  for (const { object, owner, section, entry } of parsed.sections)
    ctx.ops.restoreSection(scope, object, owner, section, entry)
  for (const { form, state } of parsed.subsets)
    ctx.registry.adopt(scope, form, { ...state, at })
  // Епоха — новіша за втрату права, яку ставить знімок прав тієї ж гідратації.
  for (const { form, held } of parsed.results)
    ctx.registry.adoptResult(scope, form, { ...held, start: at })
}
