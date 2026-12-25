import {
  CommandFailure,
  READ_LIMIT_MAX,
  READ_OFFSET_MAX,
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
import { requestOf, type RegisterPageQuery } from "./source"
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
  readonly limit: number
}

/** The validated form of a result view; it has no {@link ObjectState}. */
export interface ResultForm {
  readonly spec: ResultSpec
  readonly specKey: string
  /** The register name: the target of every read of the view. */
  readonly register: ObjectName
  readonly query: RegisterPageQuery
  readonly include: readonly IncludeStep[]
  /**
   * The key string of a row: the key columns of the source, by their
   * attributes. `at` — the place on the page: it tells keys with an unknown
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
  /** The place of the shown page. */
  readonly offset: number
  /** There is a row after the page, and it can be read. */
  readonly hasNext: boolean
  readonly hasPrevious: boolean
  /** The next page would start past `READ_OFFSET_MAX`. */
  readonly atOffsetLimit: boolean
  /** As `ViewSnapshot.isStale`, for the register. */
  readonly isStale?: true
}

/** The rows a view holds, with the read that brought them. */
export interface HeldResult {
  readonly rows: readonly Omit<ResultRow, "refs">[]
  readonly offset: number
  /** A row after the page exists: one more came, or the budget cut the answer. */
  readonly more: boolean
  /** The start epoch of the read, by which a loss of the right judges them. */
  readonly start: number
  /** The request that answered: the first rights snapshot spares its own. */
  readonly request: number | undefined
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
  const query: RegisterPageQuery = {
    register: { kind: entry.kind, name: entry.name },
    source: spec.source,
    ...(spec.where === undefined ? {} : { where: spec.where }),
    ...(spec.orderBy === undefined ? {} : { orderBy: spec.orderBy }),
    limit: spec.limit,
  }
  // Межа менша за межу сервера на рядок: наступну сторінку показує зайвий.
  if (!(spec.limit < READ_LIMIT_MAX)) throw invalid("limit")
  const parsed = readQuerySchema.safeParse(query)
  if (!parsed.success)
    throw invalid(parsed.error.issues[0]?.path.join(".") ?? "")
  const source = registerSource(entry, spec.source)
  if (source === undefined)
    throw invalid(
      typeof spec.source === "string" ? "source" : "source.virtualTable"
    )
  const mapped = readQueryToWire(ctx.index, query)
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
      spec.limit,
    ]),
    register: spec.object,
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

/** What a read of a page tells its view. */
export interface ResultReader {
  /**
   * The page answered in this request: from here on the answer can be judged by
   * the first rights snapshot, though the targets of `include` still fly.
   */
  answered(request: number | undefined): void
  /** Inside the `commit`: takes the page, whole; `false` — nobody wants it now. */
  hold(result: HeldResult): boolean
  /** The view, which owns the rows of the targets. */
  readonly owner: IncludeOwner
}

/** Reads one page of a result and the targets its rows refer to. */
export function readResult(
  ctx: ReaderHost,
  form: ResultForm,
  { start, offset }: Pick<HeldResult, "start" | "offset">,
  token: GenerationToken,
  view: ResultReader,
  flight: Flight
): Promise<GatedRead> {
  const { limit } = form.query
  return readGated(
    ctx,
    async (bound) => {
      const { source, limits } = bound
      const { items } = await source.read([
        // Зайвий рядок не показано: він лише каже, що далі щось є.
        { type: "result", query: { ...form.query, offset, limit: limit + 1 } },
      ])
      const item = items[0]!
      if (!item.ok) throw new CommandFailure(item.error)
      if (!("rows" in item))
        throw new CommandFailure({ code: "command.internal" })
      const request = requestOf(item)
      view.answered(request)
      const raw = item.rows.rows
      const rows = Object.freeze(
        raw.slice(0, limit).map((values, at) => {
          const frozen = frozenValues(values)
          return Object.freeze({ key: form.keyOf(frozen, at), values: frozen })
        })
      )
      const more = raw.length > limit || item.rows.more === true
      const wanted = includeKeys(
        form.include,
        rows.map((row) => row.values)
      )
      const included = token.valid
        ? await completeIncluded(
            source,
            form.include,
            wanted,
            new Map(),
            limits.keysPerRequest
          )
        : new Map()
      return (scope) => {
        if (view.hold({ rows, offset, more, start, request }))
          applyIncluded(bound, scope, view.owner, included, start)
      }
    },
    flight
  )
}

/** The offset after the page: a page the budget cut goes on from its last row. */
export const nextOffset = (held: HeldResult): number =>
  held.offset + held.rows.length

const NOWHERE = {
  offset: 0,
  hasNext: false,
  hasPrevious: false,
  atOffsetLimit: false,
} as const

function placeOf(held: HeldResult) {
  const beyond = nextOffset(held) > READ_OFFSET_MAX
  return {
    offset: held.offset,
    hasNext: held.more && !beyond,
    hasPrevious: held.offset > 0,
    atOffsetLimit: held.more && beyond,
  }
}

/**
 * The snapshot of a held view; `stale` — the register is marked stale-client.
 * Equal to `prev` in everything — `prev` itself: a change of a target row no
 * row of the page shows is no change of the view.
 */
export function resultSnapshot(
  s: {
    readonly status: Exclude<ResultSnapshot["status"], "purged">
    readonly error: CommandError | DataError<DataStateCode> | undefined
    readonly held: HeldResult | undefined
    readonly result: ResultForm
  },
  stale: boolean,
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
    ...(held === undefined ? NOWHERE : placeOf(held)),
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
  ...NOWHERE,
})

/** The snapshot after the close, with its reason. */
export const closedResult = (
  reason: ResultSnapshot["reason"]
): ResultSnapshot =>
  Object.freeze({
    status: "purged",
    ...(reason === undefined ? {} : { reason }),
    rows: NO_ROWS,
    ...NOWHERE,
  })
