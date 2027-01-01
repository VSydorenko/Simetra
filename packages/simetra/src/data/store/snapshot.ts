import { keyId } from "./epoch"
import {
  lazyFieldStale,
  rowOutdated,
  visibleRow,
  type RowEntry,
} from "./object-store"
import type { OwnMutation } from "./overlay"
import type {
  CloseReason,
  FieldMutation,
  Key,
  ObjectName,
  RowMutation,
  RowView,
  Values,
  ViewSnapshot,
  WritePolicy,
} from "./types"

/*
 * Знімки виглядів (`docs/architecture/client-data.md` «Публічний API читання», «Стани рядка й правило
 * стабільності»):
 * спільний `RowView` рядка з кешем за ревізією, `refs` вигляду поверх нього
 * і збирання знімка вигляду зі структурним спільним використанням.
 */

const EMPTY_VALUES: Values = Object.freeze({})
const NO_FIELDS: readonly string[] = Object.freeze([])
const NO_ROWS: readonly RowView[] = Object.freeze([])

/** The snapshot of a view that has no data and no subset yet. */
export const LOADING: ViewSnapshot = Object.freeze({
  status: "loading",
  rows: NO_ROWS,
  hasNewRows: false,
  needsRefresh: false,
})

/**
 * The stable empty snapshot of a closed core (`client-data.md` «Сесія й рантайм», «Закриття з причиною»),
 * which every handle returns, or of a view whose key was purged (`client-data.md` «Стани рядка й правило стабільності», «Виняток безпеки»).
 */
export const purgedSnapshot = (
  reason: CloseReason | "access-changed"
): ViewSnapshot =>
  Object.freeze({
    status: "purged",
    reason,
    rows: NO_ROWS,
    hasNewRows: false,
    needsRefresh: false,
  })

/**
 * Структурна рівність значень поля; значення, яке не читається, не дорівнює
 * нічому. Глибину значення `Json` задає відповідь сервера, тож обхід може
 * вичерпати стек, а виняток посеред `commit` зірвав би перечитування.
 */
export function equalValue(a: unknown, b: unknown): boolean {
  try {
    return equalTree(a, b)
  } catch {
    return false
  }
}

// Значення з декодера — дерева простих об'єктів і масивів: структурна
// рівність дає ту саму посилку після перечитування без змін.
function equalTree(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (
    typeof a !== "object" ||
    typeof b !== "object" ||
    a === null ||
    b === null
  )
    return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const ka = Object.keys(a)
  const kb = Object.keys(b)
  if (ka.length !== kb.length) return false
  return ka.every(
    (k) =>
      Object.hasOwn(b, k) &&
      equalTree(
        (a as Record<string, unknown>)[k],
        (b as Record<string, unknown>)[k]
      )
  )
}

const sameList = <T>(a: readonly T[], b: readonly T[]) =>
  a.length === b.length && a.every((x, i) => x === b[i])

/**
 * The values a row shows under the write mode of its own mutation (the seam of #208): `await` shows the confirmed row of the store.
 */
const SHOWN: Readonly<
  Record<WritePolicy, (e: RowEntry) => Values | undefined>
> = { await: visibleRow }

/**
 * A frozen record of field mutations without a prototype: an attribute may be
 * named `constructor` or `toString`, and a lookup by its name must not find an
 * inherited member.
 */
const fieldRecord = (
  fields: Readonly<Record<string, FieldMutation>> = {}
): Readonly<Record<string, FieldMutation>> => {
  const record = Object.create(null) as Record<string, FieldMutation>
  for (const [name, mutation] of Object.entries(fields)) record[name] = mutation
  return Object.freeze(record)
}

/** The `fields` of a row without a live mutation carrying a field. */
export const NO_FIELD_MUTATIONS = fieldRecord()

/** `next` when it holds other mutations than `prev`, else `prev` itself. */
function shareFields(
  prev: Readonly<Record<string, FieldMutation>> | undefined,
  next: Readonly<Record<string, FieldMutation>>
): Readonly<Record<string, FieldMutation>> {
  const names = Object.keys(next)
  if (names.length === 0) return NO_FIELD_MUTATIONS
  if (
    prev !== undefined &&
    Object.keys(prev).length === names.length &&
    names.every((name) => prev[name] === next[name])
  )
    return prev
  return Object.isFrozen(next) ? next : fieldRecord(next)
}

// Варіант `hidden` не несе `stale`, а `writable` рядка з позначкою
// застарілості — `stale-row`: позначка мусить дати новий знімок тієї
// самої форми, інакше хук лишить відповідь попереднього знімка.
const OUTDATED_HIDDEN = new WeakSet<RowView>()

/**
 * The view of a store entry, sharing `prev` (and its
 * parts) while nothing shown changed. The variant follows the priority
 * `removed` > `hidden` > the state of the own mutation > `stale` > `synced`;
 * `removed` and `hidden` carry only the key and the mutation, never a value
 * of the row. `staleFields` are the lazy fields read with an older row
 * version (`client-data.md` «Сховища, власність рядка й версія», «Часткове злиття»). The shown values come through the write mode
 * `policy` of the mutation; `fields` are the field mutations of the key
 * queue (`Overlay.mutationOf`).
 */
export function computeRowView(
  key: Key,
  e: RowEntry,
  lazyFields: readonly string[],
  prev: RowView | undefined,
  mutation?: RowMutation,
  policy: WritePolicy = "await",
  fields: Readonly<Record<string, FieldMutation>> = NO_FIELD_MUTATIONS
): RowView {
  // Мутацію будує журнал за тими самими фактами запису (`removed`,
  // `hidden`), тож її варіант збігається з варіантом рядка.
  if (e.removed !== undefined) {
    return prev?.state === "removed" && prev.mutation === mutation
      ? prev
      : Object.freeze({
          key,
          state: "removed",
          ...(mutation === undefined
            ? {}
            : { mutation: mutation as RowMutation<"removed"> }),
        })
  }
  if (e.stale.hidden !== undefined) {
    const outdated = rowOutdated(e)
    if (
      prev?.state === "hidden" &&
      prev.mutation === mutation &&
      OUTDATED_HIDDEN.has(prev) === outdated
    )
      return prev
    const view: RowView = Object.freeze({
      key,
      state: "hidden",
      ...(mutation === undefined
        ? {}
        : { mutation: mutation as RowMutation<"hidden"> }),
    })
    if (outdated) OUTDATED_HIDDEN.add(view)
    return view
  }
  const shown = SHOWN[policy](e)
  const values = shown ?? EMPTY_VALUES
  // Факт, а не показ: стан мутації затуляє `stale`, а відоме новіше — нижча
  // версія чи зміна епохи — мусить лишатись видимим.
  const outdated = rowOutdated(e)
  const live = mutation as RowMutation<"live"> | undefined
  const state = live?.state ?? (outdated ? "stale" : "synced")
  const stale =
    shown === undefined
      ? NO_FIELDS
      : lazyFields.filter(
          (f) => Object.hasOwn(shown, f) && lazyFieldStale(e, f)
        )
  const base =
    prev === undefined || prev.state === "removed" || prev.state === "hidden"
      ? undefined
      : prev
  const nextValues =
    base !== undefined && equalValue(base.values, values) ? base.values : values
  const staleFields =
    base !== undefined && sameList(base.staleFields, stale)
      ? base.staleFields
      : stale.length === 0
        ? NO_FIELDS
        : Object.freeze(stale)
  const nextFields = shareFields(base?.fields, fields)
  const versionEpoch = e.versionEpoch ?? undefined
  if (
    base !== undefined &&
    base.version === e.version &&
    // Відновлення бази може дати ті самі значення й номер в іншій епосі:
    // старий вигляд лишив би хосту базу, якої на сервері вже немає.
    base.versionEpoch === versionEpoch &&
    base.state === state &&
    base.stale === outdated &&
    base.values === nextValues &&
    base.staleFields === staleFields &&
    base.fields === nextFields &&
    (base.state === "stale" || base.state === "synced"
      ? live === undefined
      : base.mutation === live) &&
    base.refs === undefined
  )
    return base
  return Object.freeze({
    key,
    version: e.version,
    ...(versionEpoch === undefined ? {} : { versionEpoch }),
    values: nextValues === values ? Object.freeze({ ...values }) : nextValues,
    state,
    stale: outdated,
    staleFields,
    fields: nextFields,
    ...(live === undefined ? {} : { mutation: live }),
  }) as RowView
}

/**
 * The row view with the `refs` of a view's `include`, sharing `prev`. A row
 * without values (`removed`, `hidden`) gets no `refs`: a target key is a
 * value of the row.
 */
export function withRefs(
  base: RowView,
  refs: Readonly<Record<string, RowView | null>> | undefined,
  prev: RowView | undefined
): RowView {
  if (base.state === "removed" || base.state === "hidden" || refs === undefined)
    return base
  if (
    prev !== undefined &&
    prev.state !== "removed" &&
    prev.state !== "hidden" &&
    prev.key === base.key &&
    prev.version === base.version &&
    prev.versionEpoch === base.versionEpoch &&
    prev.state === base.state &&
    prev.stale === base.stale &&
    prev.values === base.values &&
    prev.staleFields === base.staleFields &&
    prev.fields === base.fields &&
    mutationOfView(prev) === mutationOfView(base) &&
    prev.refs !== undefined &&
    Object.keys(refs).every((name) => prev.refs?.[name] === refs[name])
  )
    return prev
  return Object.freeze({ ...base, refs: Object.freeze({ ...refs }) })
}

/** The own mutation of a view, `undefined` for a variant without one. */
const mutationOfView = (view: RowView): RowMutation | undefined =>
  "mutation" in view ? view.mutation : undefined

/**
 * The shared `RowView` cache of the core. A revision and a cached view live
 * only for a key that has a store entry: `get` of a missing entry and
 * `settle` drop both, so the maps never outgrow the store.
 */
export interface RowViews {
  /** Marks a key changed in this `commit`. */
  touch(object: ObjectName, key: Key): void
  /**
   * Marks the view of a key out of date in this `commit` without a new
   * revision: the projection changed (the key queue), the row did not, so a
   * reader of the revision (the header of a card or a section) sees no change.
   */
  invalidate(object: ObjectName, key: Key): void
  /** The revision of a key: a fresh value of one core-wide counter on every touch; 0 — untouched. */
  revision(object: ObjectName, key: Key): number
  get(
    object: ObjectName,
    key: Key,
    e: RowEntry | undefined,
    lazyFields: readonly string[]
  ): RowView | undefined
  /** Keys touched since the last `settle`, by object. */
  dirty(): ReadonlyMap<ObjectName, ReadonlySet<Key>>
  /** Drops revisions and views of touched keys without an entry; clears `dirty`. */
  settle(exists: (object: ObjectName, key: Key) => boolean): void
  /** Ids of every revision and cached view (inspection). */
  ids(): Iterable<{ object: ObjectName; key: Key }>
  /** Sizes of the revision map and the view cache (inspection). */
  sizes(): { revisions: number; views: number }
  clear(): void
}

/**
 * The own mutation a row view shows for a store entry, with its write mode;
 * its `view` is the same object while it is unchanged, so a view stays shared.
 */
export type MutationOf = (
  object: ObjectName,
  key: Key,
  e: RowEntry
) => OwnMutation | undefined

export function createRowViews(
  mutationOf: MutationOf = () => undefined
): RowViews {
  let clock = 0
  const revisions = new Map<string, number>()
  const cache = new Map<string, { rev: number; view: RowView }>()
  const parts = new Map<string, { object: ObjectName; key: Key }>()
  const touched = new Map<ObjectName, Set<Key>>()
  // Вигляди, застарілі без нової ревізії: ревізію читає `subsets.ts` як
  // зміну шапки, а зміна проєкції (черга ключа) шапки не змінює.
  const outdated = new Set<string>()

  const drop = (id: string) => {
    revisions.delete(id)
    cache.delete(id)
    parts.delete(id)
    outdated.delete(id)
  }
  const mark = (object: ObjectName, key: Key, id: string) => {
    parts.set(id, { object, key })
    const keys = touched.get(object) ?? new Set<Key>()
    keys.add(key)
    touched.set(object, keys)
  }

  return {
    touch(object, key) {
      const id = keyId(object, key)
      // Один лічильник на всі ключі: після `settle` ревізія ключа не
      // повторює записаної раніше, тож перевірка дочитування не хибить.
      revisions.set(id, ++clock)
      mark(object, key, id)
    },
    invalidate(object, key) {
      const id = keyId(object, key)
      outdated.add(id)
      mark(object, key, id)
    },
    revision: (object, key) => revisions.get(keyId(object, key)) ?? 0,
    get(object, key, e, lazyFields) {
      const id = keyId(object, key)
      if (e === undefined) {
        drop(id)
        return undefined
      }
      const rev = revisions.get(id) ?? 0
      const cached = cache.get(id)
      if (cached !== undefined && cached.rev === rev && !outdated.has(id))
        return cached.view
      outdated.delete(id)
      const own = mutationOf(object, key, e)
      const view = computeRowView(
        key,
        e,
        lazyFields,
        cached?.view,
        own?.view,
        own?.policy,
        own?.fields
      )
      cache.set(id, { rev, view })
      parts.set(id, { object, key })
      return view
    },
    dirty: () => touched,
    settle(exists) {
      for (const [object, keys] of touched) {
        for (const key of keys) {
          if (!exists(object, key)) drop(keyId(object, key))
        }
      }
      touched.clear()
    },
    ids: () => parts.values(),
    sizes: () => ({ revisions: revisions.size, views: cache.size }),
    clear() {
      revisions.clear()
      cache.clear()
      parts.clear()
      touched.clear()
      outdated.clear()
    },
  }
}

/** The parts of a view snapshot before sharing (`client-data.md` «Знімок для хоста»). */
export type SnapshotParts = Omit<ViewSnapshot, "rows"> & {
  readonly rows: readonly RowView[]
}

const sameEntries = <K, V>(
  a: ReadonlyMap<K, V> | undefined,
  b: ReadonlyMap<K, V> | undefined
): boolean =>
  a === b ||
  (a !== undefined &&
    b !== undefined &&
    a.size === b.size &&
    [...b].every(([key, value]) => a.get(key) === value))

/**
 * Builds the next snapshot of a view: `prev` itself when nothing changed, and
 * `prev.rows`, `prev.section`, `prev.cells` when those did not change.
 */
export function shareSnapshot(
  prev: ViewSnapshot | undefined,
  next: SnapshotParts
): ViewSnapshot {
  const rows =
    prev !== undefined && sameList(prev.rows, next.rows)
      ? prev.rows
      : next.rows.length === 0
        ? NO_ROWS
        : Object.freeze([...next.rows])
  const section =
    next.section !== undefined &&
    prev?.section !== undefined &&
    prev.section.ownerVersion === next.section.ownerVersion &&
    prev.section.complete === next.section.complete &&
    prev.section.ownerState === next.section.ownerState &&
    prev.section.lines === next.section.lines
      ? prev.section
      : next.section && Object.freeze(next.section)
  const cells = sameEntries(prev?.cells, next.cells) ? prev?.cells : next.cells
  if (
    prev !== undefined &&
    prev.status === next.status &&
    prev.error === next.error &&
    prev.reason === next.reason &&
    prev.rows === rows &&
    prev.hasNewRows === next.hasNewRows &&
    prev.needsRefresh === next.needsRefresh &&
    prev.isStale === next.isStale &&
    prev.section === section &&
    prev.cells === cells &&
    prev.strategy === next.strategy &&
    prev.truncated === next.truncated &&
    prev.atEnd === next.atEnd &&
    prev.atStart === next.atStart &&
    prev.chain === next.chain &&
    prev.target === next.target
  )
    return prev
  const out: Record<string, unknown> = { ...next, rows, section, cells }
  for (const name of Object.keys(out)) {
    if (out[name] === undefined) delete out[name]
  }
  return Object.freeze(out) as unknown as ViewSnapshot
}
