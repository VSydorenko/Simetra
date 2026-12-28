import {
  CommandFailure,
  REGISTER_READ_LIMIT_MAX,
  compileFilter,
  fieldInfoOfColumns,
  frozenValues,
  keyColumnAttribute,
  readQuerySchema,
  readQueryToWire,
  registerSource,
  type CatalogEntryAttribute,
  type CatalogIndex,
  type Filter,
  type FilterCollator,
  type OrderBy,
} from "simetra/model"
import { DataError, what, type DataStateCode } from "../errors"
import type { CommandError } from "simetra/model"
import { canonical } from "./forms"
import {
  completeIncluded,
  includeKeys,
  includeSteps,
  refsOf,
  type IncludeStep,
} from "./include"
import {
  applyIncluded,
  readGated,
  type GatedRead,
  type IncludeOwner,
  type ReaderHost,
} from "./readers"
import { equalValue } from "./snapshot"
import { requestOf, type RegisterPageQuery } from "./source"
import { bad, isRecord, ownValues, unknownFields } from "./snapshot-values"
import type { Flight } from "./sync/flight"
import type {
  CloseReason,
  GenerationToken,
  Key,
  ObjectName,
  RowView,
  Values,
} from "./types"

/*
 * Вигляд результату (ADR-0185): відповідь на один запит регістра, яка живе у
 * вигляді й замінюється цілком. Рядок регістра не має ні id, ні версії, тож
 * сховище рядків його не тримає. Життя цілі — утримання, вимоги, строк, шлюз —
 * спільне з виглядами об'єктів (`subsets.ts`); тут — лише форма, читання й
 * знімок.
 */

/** What a result view reads. */
export interface ResultSpec {
  readonly kind: "result"
  /** The logical name of the register, `"<kind>.<name>"`. */
  readonly object: ObjectName
  readonly source: RegisterPageQuery["source"]
  readonly where?: Filter
  readonly orderBy?: OrderBy
  /** Columns of a single-target `Ref` whose rows come as `refs`. */
  readonly include?: readonly string[]
}

/**
 * Скільки рядків показує вигляд: кожне «ще» людини — наступний крок одним
 * запитом, бо відповідь замінює все (ADR-0185). Крок подвоюється: сталий
 * додаток робив би дорогою саме довгу відповідь.
 */
const RESULT_STEPS = [
  200,
  400,
  800,
  1_600,
  REGISTER_READ_LIMIT_MAX,
] as const satisfies readonly number[]
export type ResultStep = (typeof RESULT_STEPS)[number]
export const FIRST_STEP: ResultStep = RESULT_STEPS[0]

/** The step after `step`; the last one stays. */
export const nextStep = (step: ResultStep): ResultStep =>
  RESULT_STEPS.find((next) => next > step) ?? step

/** The validated form of a result view; it has no {@link ObjectState}. */
export interface ResultForm {
  readonly spec: ResultSpec
  readonly specKey: string
  /** The register name: the target of every read of the view. */
  readonly register: ObjectName
  /** The columns of the source. */
  readonly columns: readonly CatalogEntryAttribute[]
  /** Without `limit`: the step belongs to the view, not to the form. */
  readonly query: Omit<RegisterPageQuery, "limit" | "offset">
  readonly include: readonly IncludeStep[]
  /**
   * The key string of a row: the key columns of the source, by their
   * attributes. `at` — the place in the answer: it tells keys with an unknown
   * value apart.
   */
  readonly keyOf: (values: Values, at: number) => string
}

/**
 * One row of a result: stable by `key` over re-reads, never edited. The key of
 * a row with an unknown value in a key column also holds its place.
 */
export interface ResultRow {
  readonly key: string
  readonly values: Values
  /** The rows of the `include` targets; `null` — empty or not visible. */
  readonly refs: Readonly<Record<string, RowView | null>>
}

export interface ResultSnapshot {
  readonly status: "loading" | "ready" | "refreshing" | "error" | "purged"
  readonly error?: CommandError | DataError<DataStateCode>
  readonly reason?: CloseReason | "access-changed"
  readonly rows: readonly ResultRow[]
  /** There are more rows, and a larger read brings them. */
  readonly hasMore: boolean
  /**
   * There are or may be more rows, but no larger read brings them: the view
   * shows `REGISTER_READ_LIMIT_MAX` rows, or the response budget cut the
   * answer. Never together with `hasMore`; neither — every row is shown.
   */
  readonly atLimit: boolean
  /**
   * The rows may have changed since they were read, and no newer read has
   * succeeded yet: a write or a signal of the register came, or the rows are
   * due by age. Only a successful read that started later lifts it; a failed
   * one does not. It is about the rows, while `isStale` is about the catalog:
   * an incompatible client. Look at `status` first: `loading` and `purged`
   * show nothing to judge. After `writeRecords` take a view as the answer of
   * the server only when it is `ready` and not `isUnconfirmed`: on a hidden
   * tab, or when an older read lands, it is `ready` with the rows from before
   * the write.
   */
  readonly isUnconfirmed: boolean
  /** As `ViewSnapshot.isStale`, for the register. */
  readonly isStale?: true
}

type HeldRow = Omit<ResultRow, "refs">

/** The rows a view holds, with the read that brought them. */
export interface HeldResult {
  readonly rows: readonly HeldRow[]
  /** How many rows the read asked to show. */
  readonly step: ResultStep
  readonly hasMore: boolean
  readonly atLimit: boolean
  /** The start epoch of the read, by which a loss of the right judges them. */
  readonly start: number
  /** The request that answered: the first rights snapshot spares its own. */
  readonly request: number | undefined
}

/** What a preload of a result has read, as `PreloadedView` of a view. */
export type PreloadedResult = Pick<ResultSnapshot, "status" | "rows">

/**
 * A ready held result in a core snapshot. The rows of its `include` targets are
 * in `objects`: which ones, the values of the rows say. The keys of the rows
 * are not sent: the form counts them again.
 */
export interface HeldResultSnapshot {
  readonly spec: ResultSpec
  readonly rows: readonly Values[]
  /** The names of the unknown values of a row, by its place. */
  readonly unknown?: Readonly<Record<string, readonly string[]>>
  readonly step: ResultStep
  readonly hasMore: boolean
  readonly atLimit: boolean
}

export function heldSnapshot(
  { spec }: ResultForm,
  { rows, step, hasMore, atLimit }: HeldResult
): HeldResultSnapshot {
  const unknown = rows.flatMap(({ values }, at) => {
    const names = unknownFields(values)
    return names.length === 0 ? [] : [[at, names] as const]
  })
  return {
    ...{ spec, rows: rows.map(({ values }) => values) },
    ...(unknown.length === 0 ? {} : { unknown: Object.fromEntries(unknown) }),
    ...{ step, hasMore, atLimit },
  }
}

/** The rows of a snapshot as the view holds them, before any write. */
export function parseHeld(
  form: ResultForm,
  raw: Record<string, unknown>
): Omit<HeldResult, "start"> {
  const { rows, unknown = {}, hasMore, atLimit } = raw
  const step = RESULT_STEPS.find((one) => one === raw.step)
  if (
    !Array.isArray(rows) ||
    !isRecord(unknown) ||
    step === undefined ||
    rows.length > step ||
    typeof hasMore !== "boolean" ||
    typeof atLimit !== "boolean" ||
    (hasMore && atLimit)
  )
    return bad(what`a result`)
  return {
    rows: Object.freeze(
      (rows as unknown[]).map((row, at) => {
        const values = isRecord(row)
          ? ownValues(
              form.columns,
              row,
              Object.hasOwn(unknown, at) ? unknown[at] : undefined
            )
          : undefined
        if (values === undefined) return bad(what`a result row`)
        return Object.freeze({ key: form.keyOf(values, at), values })
      })
    ),
    ...{ step, hasMore, atLimit, request: undefined },
  }
}

const NO_ROWS: readonly ResultRow[] = Object.freeze([])

const invalid = (path: string): CommandFailure =>
  new CommandFailure({ code: "command.invalid", path, pathKind: "structural" })

/**
 * Validates a spec, before any request: an unknown register is
 * `data.unknown-object`, any other refusal `command.invalid` with its path.
 */
export function resultFormOf(
  ctx: {
    readonly index: CatalogIndex
    readonly filterCollator: FilterCollator
  },
  spec: ResultSpec
): ResultForm {
  const entry = ctx.index.registerByRef.get(spec.object)
  if (entry === undefined)
    throw new DataError(
      "data.unknown-object",
      what`a result view names a register that is not in the client catalog`
    )
  const query: ResultForm["query"] = {
    register: { kind: entry.kind, name: entry.name },
    source: spec.source,
    ...(spec.where === undefined ? {} : { where: spec.where }),
    ...(spec.orderBy === undefined ? {} : { orderBy: spec.orderBy }),
  }
  const first: RegisterPageQuery = { ...query, limit: FIRST_STEP }
  const parsed = readQuerySchema.safeParse(first)
  if (!parsed.success)
    throw invalid(parsed.error.issues[0]?.path.join(".") ?? "")
  const source = registerSource(entry, spec.source)
  if (source === undefined)
    throw invalid(
      typeof spec.source === "string" ? "source" : "source.virtualTable"
    )
  const mapped = readQueryToWire(ctx.index, first)
  if (!mapped.ok) throw new CommandFailure(mapped.invalid)
  if (spec.where !== undefined)
    compileFilter(
      spec.where,
      fieldInfoOfColumns(source.columns),
      ctx.filterCollator
    )
  const include = includeSteps(
    { kind: entry.kind, name: entry.name, attributes: source.columns },
    ctx.index,
    spec.include
  )
  const keys = [
    ...new Set(
      source.key.map((column) => {
        const attribute = keyColumnAttribute<CatalogEntryAttribute>(
          source.columns,
          column
        )
        if (attribute === undefined)
          throw new Error("unreachable: a key column without an attribute")
        return attribute.name
      })
    ),
  ]
  return {
    spec,
    specKey: canonical([
      spec.kind,
      spec.object,
      spec.source,
      spec.where ?? null,
      spec.orderBy ?? [],
      include.map((step) => step.attribute).sort(),
    ]),
    register: spec.object,
    columns: source.columns,
    query,
    include,
    keyOf(values, at) {
      const key = keys.map((name) => values[name])
      // Невідоме каталогу (`undefined`) не порожнє й не дорівнює іншому
      // невідомому: без місця такі рядки мали б один ключ.
      return canonical(key.includes(undefined) ? [...key, { at }] : key)
    },
  }
}

/** What a read of a result tells its view. */
export interface ResultReader {
  /**
   * The rows came in this request: from here on the answer can be judged by
   * the first rights snapshot, though the targets of `include` still fly.
   */
  answered(request: number | undefined): void
  /** Inside the `commit`: takes the answer, whole; `false` — nobody wants it now. */
  hold(result: HeldResult): boolean
  /** The view, which owns the rows of the targets. */
  readonly owner: IncludeOwner
}

/**
 * What the count of the rows says of the rest, for a read of `step` rows.
 * `cut` — the budget cut the answer: a larger read would bring the same rows.
 */
function restOf(
  step: ResultStep,
  came: number,
  cut: boolean
): Pick<HeldResult, "hasMore" | "atLimit"> {
  const atLimit = cut || came >= REGISTER_READ_LIMIT_MAX
  return { hasMore: !atLimit && came > step, atLimit }
}

/**
 * Рядок, який не змінився, лишається тим самим об'єктом: відповідь приносить
 * усі рядки знову, а таблиця на дві тисячі рядків перебудовувала б кожен.
 */
export function keepEqualRows(
  held: HeldResult,
  before: HeldResult | undefined
): HeldResult {
  if (before === undefined) return held
  const known = new Map(before.rows.map((row) => [row.key, row]))
  const rows = held.rows.map((row) => {
    const was = known.get(row.key)
    return was !== undefined && equalValue(was.values, row.values) ? was : row
  })
  return { ...held, rows: Object.freeze(rows) }
}

/**
 * Reads `step` rows of a result and the targets the rows refer to. `spares` —
 * the read is a growth of a confirmed view: the targets the view already holds
 * are not read again.
 */
export function readResult(
  ctx: ReaderHost,
  form: ResultForm,
  {
    start,
    step,
    spares,
  }: Pick<HeldResult, "start" | "step"> & { readonly spares: boolean },
  token: GenerationToken,
  view: ResultReader,
  flight: Flight
): Promise<GatedRead> {
  return readGated(
    ctx,
    async (bound) => {
      const { source, limits } = bound
      const { items } = await source.read([
        // Зайвий рядок не показано: він лише каже, що далі щось є. На межі
        // сервера просити його не можна.
        {
          type: "result",
          query: {
            ...form.query,
            limit: Math.min(step + 1, REGISTER_READ_LIMIT_MAX),
          },
        },
      ])
      const item = items[0]!
      if (!item.ok) throw new CommandFailure(item.error)
      if (!("rows" in item))
        throw new CommandFailure({ code: "command.internal" })
      const request = requestOf(item)
      view.answered(request)
      const raw = item.rows.rows
      const rows = Object.freeze(
        raw.slice(0, step).map((values, at) => {
          const frozen = frozenValues(values)
          return Object.freeze({ key: form.keyOf(frozen, at), values: frozen })
        })
      )
      const rest = restOf(step, raw.length, item.rows.more === true)
      const wanted = includeKeys(
        form.include,
        rows.map((row) => row.values)
      )
      const kept = new Map(
        [...wanted].map(([object, keys]) => {
          const held = spares ? view.owner.included.get(object) : undefined
          return [object, new Set(keys.filter((key) => held?.has(key)))]
        })
      )
      // Тримані ключі не просять, а не лише пропускають: ключ, на який читання
      // відповіло без рядка, — зниклий.
      const asked = new Map(
        [...wanted].map(([object, keys]) => [
          object,
          keys.filter((key) => !kept.get(object)!.has(key)),
        ])
      )
      const included = token.valid
        ? await completeIncluded(
            source,
            form.include,
            asked,
            new Map(),
            limits.keysPerRequest
          )
        : new Map()
      return (scope) => {
        if (view.hold({ rows, step, ...rest, start, request }))
          applyIncluded(bound, scope, view.owner, included, start, kept)
      }
    },
    flight
  )
}

const NOTHING_MORE = { hasMore: false, atLimit: false } as const

/**
 * The snapshot of a held view; `stale` — the register is marked stale-client,
 * `unconfirmed` — the view has the requirement «composition not confirmed».
 * Equal to `prev` in everything — `prev` itself: a change of a target row no
 * row of the view shows is no change of the view.
 */
export function resultSnapshot(
  s: {
    readonly status: Exclude<ResultSnapshot["status"], "purged">
    readonly error: CommandError | DataError<DataStateCode> | undefined
    readonly held: HeldResult | undefined
    readonly result: ResultForm
  },
  { stale, unconfirmed }: { stale: boolean; unconfirmed: boolean },
  viewOf: (object: ObjectName, key: Key) => RowView | undefined,
  prev: ResultSnapshot | undefined
): ResultSnapshot {
  const { held, result } = s
  const before = new Map(prev?.rows.map((row) => [row.key, row]))
  const rows = (held?.rows ?? []).map(({ key, values }): ResultRow => {
    const refs = refsOf(result.include, values, viewOf)
    const was = before.get(key)
    return was !== undefined &&
      was.values === values &&
      Object.keys(refs).every((name) => was.refs[name] === refs[name])
      ? was
      : Object.freeze({ key, values, refs: Object.freeze(refs) })
  })
  const sameRows =
    prev !== undefined &&
    prev.rows.length === rows.length &&
    rows.every((row, i) => row === prev.rows[i])
  const next: ResultSnapshot = {
    status: s.status,
    ...(s.error === undefined ? {} : { error: s.error }),
    rows: sameRows ? prev.rows : Object.freeze(rows),
    hasMore: held?.hasMore ?? false,
    atLimit: held?.atLimit ?? false,
    isUnconfirmed: unconfirmed,
    ...(stale ? { isStale: true as const } : {}),
  }
  const names = Object.keys({ ...prev, ...next }) as (keyof ResultSnapshot)[]
  return prev !== undefined && names.every((name) => prev[name] === next[name])
    ? prev
    : Object.freeze(next)
}

export const RESULT_LOADING: ResultSnapshot = Object.freeze({
  status: "loading",
  rows: NO_ROWS,
  ...NOTHING_MORE,
  isUnconfirmed: false,
})

/** The snapshot after the close, with its reason. */
export const closedResult = (
  reason: ResultSnapshot["reason"]
): ResultSnapshot =>
  Object.freeze({
    status: "purged",
    ...(reason === undefined ? {} : { reason }),
    rows: NO_ROWS,
    ...NOTHING_MORE,
    isUnconfirmed: false,
  })
