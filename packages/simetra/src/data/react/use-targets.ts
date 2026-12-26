import { useEffect, useMemo, useState } from "react"
import type { CoreSession } from "../store/core"
import type { RowView, ViewSnapshot, ViewSpec } from "../store/types"
import { useCoreSource } from "./provider"
import { viewKey } from "./view-key"
import { useViews } from "./views"

/** The rows of one object a host refers to. */
export interface UseTargetsInput {
  /** Logical object name `"<kind>.<name>"`. */
  readonly object: string
  /** The keys, in any order; repeats are ignored. */
  readonly keys: readonly string[]
}

/**
 * The row of a target: `"reading"` — its first read is on the way, `null` —
 * there is no row to show (missing, not readable, a failed read, a closed
 * runtime, or a key the input does not name).
 */
export type TargetOf = (
  object: string,
  key: string
) => RowView | null | "reading"

/** What the read of one object of {@link useTargetStates} says about a key. */
export interface TargetState {
  /** The row the store has; it may be `hidden` or `removed` and then has no values. */
  readonly row: RowView | undefined
  /**
   * The read of the set: `reading` — on the way; `read` — it succeeded, so a key
   * without a row has none to show; `failed` — it failed; `closed` — the runtime
   * is closed or the access is lost.
   */
  readonly read: "reading" | "read" | "failed" | "closed"
  /** This build is out of date for the object: its rows are hidden and not read. */
  readonly isStale: boolean
}

type KeySets = ReadonlyMap<string, readonly string[]>

/**
 * Скільки щойно доданих ключів тримає власна картка, доки читається новий
 * набір: людина вибирає по одному, а без межі велика вставка з'їла б вигляди
 * ядра (`viewsMax`), заради яких цей хук і є.
 */
const PICKED_MAX = 4

function keySets(input: readonly UseTargetsInput[]): KeySets {
  const sets = new Map<string, Set<string>>()
  for (const { object, keys } of input) {
    const set = sets.get(object) ?? new Set()
    for (const key of keys) set.add(key)
    if (set.size > 0) sets.set(object, set)
  }
  // Порядок рядків хоста — не інший набір: сортування дає ту саму форму вигляду.
  return new Map([...sets].map(([object, set]) => [object, [...set].sort()]))
}

const sameKeys = (a: readonly string[] | undefined, b: readonly string[]) =>
  a?.length === b.length && b.every((key, i) => key === a[i])

/**
 * Reads the rows that many references of a host point to, such as those of the
 * lines of a document: one view per object, however many keys there are, while a
 * `useRow` per reference would hold a view each and run into
 * `data.views-limit`. Name every object in one call.
 *
 * When the keys change, the rows already read stay until the new set is read,
 * and a row the store has, such as one just picked from a list, is there at
 * once. The rows come from the store on every render: one the user may no
 * longer see is gone in the same frame. A row that appears later, or that the
 * user may see again, is taken by the hook itself: there is no "show new rows"
 * for the host to offer.
 */
export function useTargets(input: readonly UseTargetsInput[]): TargetOf {
  const stateOf = useTargetStates(input)
  return useMemo(
    () => (object, key) => {
      const state = stateOf(object, key)
      return state?.row ?? (state?.read === "reading" ? "reading" : null)
    },
    [stateOf]
  )
}

/**
 * The body of {@link useTargets} that also tells why a key has no row: the same
 * views and reads. `undefined` — the input does not name the key.
 */
export function useTargetStates(
  input: readonly UseTargetsInput[]
): (object: string, key: string) => TargetState | undefined {
  const source = useCoreSource()
  const { core } = source
  const wanted = keySets(input)
  // Лише ключі прочитаних наборів. Рядки тут пережили б втрату доступу.
  const [read, setRead] = useState<KeySets>(() => new Map())
  const plan = [...wanted].map(([object, keys]) => {
    const before = read.get(object)
    return sameKeys(before, keys)
      ? { object, keys }
      : { object, keys, before: before ?? [] }
  })
  const planKey = viewKey("", plan)
  const specs = useMemo(
    () => (core === undefined ? [] : specsOf(core, plan)),
    // `plan` описує `planKey`.
    [core, planKey]
  )
  const { snapshots, handles } = useViews(source, () => specs, planKey)

  // `keys`-вигляд нового рядка сам не бере, щоб не міняти списку під рукою
  // людини; тут списку немає, і без цього ціль лишилась би ключем.
  useEffect(() => {
    for (const handle of handles) {
      // Знімок саме зараз: дію міг уже почати інший хост цих цілей. Після
      // збою чекаємо, доки вигляд знову прочитається, а не повторюємо самі.
      const { status, hasNewRows } = handle.getSnapshot()
      if (hasNewRows && status === "ready") handle.showNew()
    }
  }, [handles, snapshots])

  // Перші вигляди — бажані набори, по одному на об'єкт плану.
  const arrived =
    core !== undefined &&
    (plan.some(
      ({ before }, i) =>
        before !== undefined && snapshots[i]?.status === "ready"
    ) ||
      [...read.keys()].some((object) => !wanted.has(object)))
  if (arrived)
    setRead(
      new Map(
        plan.flatMap(({ object, keys, before }, i) => {
          const now =
            before === undefined || snapshots[i]?.status === "ready"
              ? keys
              : before
          return now.length === 0 ? [] : [[object, now] as const]
        })
      )
    )

  return useMemo(() => {
    const rows = new Map<string, Map<string, RowView>>()
    specs.forEach(({ object }, i) => {
      const of = rows.get(object) ?? new Map<string, RowView>()
      rows.set(object, of)
      for (const row of snapshots[i]?.rows ?? []) of.set(row.key, row)
    })
    const states = new Map(
      plan.map(({ object, keys }, i) => [
        object,
        {
          keys: new Set(keys),
          read: readOf(snapshots[i]),
          isStale: snapshots[i]?.isStale === true,
        },
      ])
    )
    return (object, key) => {
      const state = states.get(object)
      if (state?.keys.has(key) !== true) return undefined
      // Без ядра вигляд один на всі об'єкти: ще не відкрито чи вже закрито.
      if (core === undefined)
        return { row: undefined, read: readOf(snapshots[0]), isStale: false }
      const { read, isStale } = state
      return { row: rows.get(object)?.get(key), read, isStale }
    }
  }, [core, planKey, specs, snapshots])
}

function readOf(snapshot: ViewSnapshot | undefined): TargetState["read"] {
  if (snapshot?.status === "purged") return "closed"
  if (snapshot?.status === "error") return "failed"
  // Під `hasNewRows` набір уже прочитано: ключ без рядка так і стоїть ключем,
  // доки читаються нові рядки, а не блимає.
  return snapshot?.status === "loading" ||
    (snapshot?.status === "refreshing" && !snapshot.hasNewRows)
    ? "reading"
    : "read"
}

function specsOf(
  core: CoreSession,
  plan: readonly {
    readonly object: string
    readonly keys: readonly string[]
    readonly before?: readonly string[]
  }[]
): ViewSpec[] {
  const changed = plan.flatMap(({ object, keys, before }) =>
    before === undefined ? [] : [{ object, keys, before }]
  )
  return [
    ...plan.map(({ object, keys }) => ({
      kind: "keys" as const,
      object,
      keys,
    })),
    ...changed.flatMap(({ object, before }) =>
      before.length === 0
        ? []
        : [{ kind: "keys" as const, object, keys: before }]
    ),
    ...changed.flatMap(({ object, keys, before }) => {
      const had = new Set(before)
      return (
        keys
          .filter((key) => !had.has(key))
          .slice(-PICKED_MAX)
          .map((key) => ({ kind: "card" as const, object, key }))
          // Рядок, який сховище вже має: картка показує його без читання й
          // тримає, доки читається набір, бо список вибору вже закрився.
          .filter((spec) => core.view(spec).getSnapshot().rows.length > 0)
      )
    }),
  ]
}
