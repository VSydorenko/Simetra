import {
  CommandFailure,
  READ_LIMIT_MAX,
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
import { readGated, type GatedRead, type ReaderHost } from "./readers"
import { requestOf, type RegisterPageQuery } from "./source"
import type { Flight } from "./sync/flight"
import type { CloseReason, ObjectName, Values } from "./types"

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
  readonly limit: number
}

/** The validated form of a result view; it has no {@link ObjectState}. */
export interface ResultForm {
  readonly spec: ResultSpec
  readonly specKey: string
  /** The register name: the target of every read of the view. */
  readonly register: ObjectName
  readonly query: RegisterPageQuery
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
}

export interface ResultSnapshot {
  readonly status: "loading" | "ready" | "refreshing" | "error" | "purged"
  readonly error?: CommandError | DataError<DataStateCode>
  readonly reason?: CloseReason | "access-changed"
  readonly rows: readonly ResultRow[]
  /** As `ViewSnapshot.isStale`, for the register. */
  readonly isStale?: true
}

/** The rows a view holds, with the read that brought them. */
export interface HeldResult {
  readonly rows: readonly ResultRow[]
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
      spec.limit,
    ]),
    register: spec.object,
    query,
    keyOf(values, at) {
      const key = keys.map((name) => values[name])
      // Невідоме каталогу (`undefined`) не порожнє й не дорівнює іншому
      // невідомому: без місця такі рядки мали б один ключ.
      return canonical(key.includes(undefined) ? [...key, { at }] : key)
    },
  }
}

/** What a read of a result gives the settle of its load. */
export interface ResultRead extends GatedRead {
  /** The request that answered: the first rights snapshot spares its own. */
  readonly request: number | undefined
}

/** Reads the page of a result; `write` puts it into the view, whole. */
export async function readResult(
  ctx: ReaderHost,
  form: ResultForm,
  start: number,
  hold: (result: HeldResult) => void,
  flight: Flight
): Promise<ResultRead> {
  let request: number | undefined
  const read = await readGated(
    ctx,
    async ({ source }) => {
      const { items } = await source.read([
        { type: "result", query: form.query },
      ])
      const item = items[0]!
      if (!item.ok) throw new CommandFailure(item.error)
      if (!("rows" in item))
        throw new CommandFailure({ code: "command.internal" })
      request = requestOf(item)
      const rows = Object.freeze(
        item.rows.rows.map((raw, at): ResultRow => {
          const values = frozenValues(raw)
          return Object.freeze({ key: form.keyOf(values, at), values })
        })
      )
      return () => hold({ rows, start, request })
    },
    flight
  )
  return { ...read, request }
}

/** The snapshot of a held view; `stale` — the register is marked stale-client. */
export function resultSnapshot(
  s: {
    readonly status: Exclude<ResultSnapshot["status"], "purged">
    readonly error: CommandError | DataError<DataStateCode> | undefined
    readonly held: HeldResult | undefined
  },
  stale: boolean
): ResultSnapshot {
  return Object.freeze({
    status: s.status,
    ...(s.error === undefined ? {} : { error: s.error }),
    rows: s.held?.rows ?? NO_ROWS,
    ...(stale ? { isStale: true as const } : {}),
  })
}

export const RESULT_LOADING: ResultSnapshot = Object.freeze({
  status: "loading",
  rows: NO_ROWS,
})

/** The snapshot after the close, with its reason. */
export const closedResult = (
  reason: ResultSnapshot["reason"]
): ResultSnapshot =>
  Object.freeze({
    status: "purged",
    ...(reason === undefined ? {} : { reason }),
    rows: NO_ROWS,
  })
