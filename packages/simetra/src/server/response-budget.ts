import {
  issueRowSchemaOf,
  jsonBytes,
  keyColumnAttribute,
  LIMIT_REASONS,
  objectColumns,
  registerSource,
  type RegisterTableSource,
  REQUEST_ID_MAX,
  RESPONSE_BUDGET_BYTES,
  type CatalogIndex,
  type CommandError,
  type Filter,
  type RunOperationResult,
  type WireChange,
  type WireCommandError,
  type WireOperation,
  type WireReadParts,
  type WireServerReadQuery,
  type WireReadResult,
  type WireRow,
  type rightsValueSchema,
} from "simetra/model"
import type { z } from "zod"

/**
 * Бюджет відповіді (`docs/architecture/data-read.md` «Конверт і обробник»).
 * Міряється вся відповідь `DataResponse`, як її серіалізує обробник —
 * `{ ok: true, value, serverHash }`, — мірою `jsonBytes`. Розмір рахується
 * лінійно: база (відповідь без рядків і рядків `included`) — один раз, далі
 * кожен рядок — раз, з комами між елементами масиву.
 */

const TOO_LARGE: CommandError = {
  code: "command.invalid",
  reason: LIMIT_REASONS.responseTooLarge,
}

/**
 * Обробник додає до відповіді `requestId` (до 64 символів): міра несе поле
 * найбільшої довжини, тож відповідь упритул з ним не виходить за межу.
 */
const REQUEST_ID_RESERVE = "x".repeat(REQUEST_ID_MAX)

const responseBytes = (value: unknown, serverHash: string): number =>
  jsonBytes({ ok: true, value, serverHash, requestId: REQUEST_ID_RESERVE })

/** Байти елементів масиву без дужок: самі елементи й коми між ними. */
const itemsBytes = (sizes: readonly number[]): number =>
  sizes.reduce((sum, size) => sum + size, 0) + Math.max(0, sizes.length - 1)

type RowsResult = Extract<WireReadResult, { rows: unknown }>

/** `included` з тими самими ключами цілей, але без рядків. */
const emptyIncluded = (
  included: RowsResult["included"]
): RowsResult["included"] =>
  included === undefined
    ? undefined
    : Object.fromEntries(Object.keys(included).map((id) => [id, []]))

const hasKeyCondition = (
  filter: Filter,
  key: string,
  negated = false
): boolean => {
  if ("not" in filter) return hasKeyCondition(filter.not, key, !negated)
  if ("and" in filter) {
    return filter.and.some((f) => hasKeyCondition(f, key, negated))
  }
  if ("or" in filter) {
    return filter.or.some((f) => hasKeyCondition(f, key, negated))
  }
  if (filter.attribute !== key) return false
  // Порожнє — звичайне значення ключа регістра, а «непорожній» рядків не
  // називає: це сторінка.
  return (
    filter.op === "eq" ||
    filter.op === "in" ||
    (filter.op === "isNull" && !negated)
  )
}

type QueryShape = Partial<{
  object: string
  register: string
  source: RegisterTableSource | { virtualTable: string }
  id: string
  owner: string
  limit: number
  tabularSection: string
  where: Filter
  include: string[]
}>

/**
 * Сторінка: форма списку чи сторінки ТЧ (`limit`), фільтр якої
 * ніде в дереві не має `eq`, `in` чи `isNull` за ключем цілі (`isNull` під `not` —
 * не така умова, `hasKeyCondition`). Fail-closed: умова за
 * ключем будь-де — читання за ключами, а його обрізаний префікс клієнт
 * прийняв би за відсутність рядків. Невідомий об'єкт чи ТЧ — теж не сторінка.
 */
function isPage(index: CatalogIndex, query: QueryShape): boolean {
  if (query.limit === undefined || "id" in query || "owner" in query) {
    return false
  }
  if (query.register !== undefined) return isSourcePage(index, query)
  const entry = index.byId.get(query.object!)
  if (entry === undefined) return false
  const key =
    query.tabularSection === undefined
      ? entry.key
      : entry.tabularSections.find((s) => s.id === query.tabularSection)?.key
  if (key === undefined) return false
  return query.where === undefined || !hasKeyCondition(query.where, key)
}

/**
 * Сторінка джерела регістра: ключ джерела складений, тож читання за ключами —
 * лише коли кожна його колонка має `eq`, `in` чи `isNull` у фільтрі. Колонку мітки пари
 * запит не називає: її покриває умова за колонкою пари (значення пари несе
 * мітку). Порожній ключ — завжди сторінка: умови за ключем немає. Невідомий
 * регістр чи джерело — не сторінка (fail-closed).
 */
function isSourcePage(index: CatalogIndex, query: QueryShape): boolean {
  const register = index.registerById.get(query.register!)
  const source = query.source
  if (register === undefined || source === undefined) return false
  const table = registerSource(register, source)
  if (table === undefined) return false
  if (table.key.length === 0 || query.where === undefined) return true
  const where = query.where
  return !table.key.every((column) => {
    const addressed =
      keyColumnAttribute(table.columns, column)?.column ?? column
    return hasKeyCondition(where, addressed)
  })
}

/** Колонка `include` і рядки її цілі за значенням ключа. */
interface Reference {
  column: string
  target: string
  byKey: ReadonlyMap<unknown, readonly number[]>
}

function references(
  index: CatalogIndex,
  query: QueryShape,
  included: NonNullable<RowsResult["included"]>
): Reference[] {
  const entry = index.byId.get(query.object!)
  if (entry === undefined) return []
  const out: Reference[] = []
  for (const column of query.include ?? []) {
    const target = entry.attributes.find((a) => a.column === column)?.ref
      ?.object
    const targetEntry =
      target === undefined ? undefined : index.byId.get(target)
    if (
      target === undefined ||
      targetEntry === undefined ||
      !Object.hasOwn(included, target)
    ) {
      continue
    }
    const byKey = new Map<unknown, number[]>()
    included[target]!.forEach((row, i) => {
      const value = row[targetEntry.key]
      const list = byKey.get(value)
      if (list === undefined) byKey.set(value, [i])
      else list.push(i)
    })
    out.push({ column, target, byKey })
  }
  return out
}

/** Результат без рядків, клітинок і рядків `included`: база міри. */
const emptyRows = (result: RowsResult): RowsResult => ({
  ...result,
  rows: [],
  ...(result.cells === undefined ? {} : { cells: [] }),
  included: emptyIncluded(result.included),
})

/** Розміри результату рядків: значення цілком, кожен рядок і рядок `included`. */
interface Measured {
  bytes: number
  rowSizes: readonly number[]
  /** Клітинки рядка за місцем; порожньо — їх результат не несе. */
  cellSizes: readonly number[]
  includedSizes: ReadonlyMap<string, readonly number[]>
}

function measure(result: RowsResult): Measured {
  const rowSizes = result.rows.map((row) => jsonBytes(row))
  const cellSizes = (result.cells ?? []).map((one) => jsonBytes(one))
  const includedSizes = new Map(
    Object.entries(result.included ?? {}).map(([id, rows]) => [
      id,
      rows.map((row) => jsonBytes(row)),
    ])
  )
  const bytes =
    jsonBytes(emptyRows(result)) +
    itemsBytes(rowSizes) +
    itemsBytes(cellSizes) +
    [...includedSizes.values()].reduce((sum, s) => sum + itemsBytes(s), 0)
  return { bytes, rowSizes, cellSizes, includedSizes }
}

type RightsValue = z.infer<typeof rightsValueSchema>

/**
 * Результат, що вміщується в `room` байтів значення: сам результат, обрізана
 * сторінка чи `undefined`. Fail-closed: читання за ключами,
 * картка, «ТЧ власника» й сторінка без жодного рядка в межі не ріжуться.
 * Групи теж: обрізаний набір клієнт прийняв би за повний підсумок.
 */
function fitQuery(
  index: CatalogIndex,
  query: WireServerReadQuery,
  result: WireReadResult,
  room: number
): WireReadResult | undefined {
  if ("count" in result || "groups" in result) {
    return jsonBytes(result) <= room ? result : undefined
  }
  const measured = measure(result)
  if (measured.bytes <= room) return result
  const shape = query as QueryShape
  if (!isPage(index, shape)) return undefined
  return cutPage(index, shape, result, measured, room)
}

function cutPage(
  index: CatalogIndex,
  query: QueryShape,
  result: RowsResult,
  { rowSizes, cellSizes, includedSizes }: Measured,
  room: number
): WireReadResult | undefined {
  const included = result.included ?? {}
  const refs = references(index, query, included)
  // База — з `more`: обрізана відповідь його несе, і саме це поле може
  // перетнути межу.
  let total = jsonBytes({ ...emptyRows(result), more: true })
  const taken = new Map<string, Set<number>>()
  let kept = 0
  for (const [i, row] of result.rows.entries()) {
    const comma = i > 0 ? 1 : 0
    let cost = rowSizes[i]! + comma
    // Клітинки стоять місце в місце з рядками: ідуть і ріжуться разом із ними.
    if (result.cells !== undefined) cost += cellSizes[i]! + comma
    const pending = new Map<string, Set<number>>()
    // Маркер-позиція колонок не має: цілей `include` він не тягне.
    const record = typeof row === "object" ? row : undefined
    for (const { column, target, byKey } of refs) {
      if (record === undefined || !Object.hasOwn(record, column)) continue
      const done = taken.get(target)
      const fresh = pending.get(target) ?? new Set<number>()
      for (const j of byKey.get(record[column]) ?? []) {
        if (done?.has(j) === true || fresh.has(j)) continue
        // Кома — коли в масиві цілі вже є рядок, лишений чи щойно доданий.
        const before = (done?.size ?? 0) + fresh.size
        cost += includedSizes.get(target)![j]! + (before > 0 ? 1 : 0)
        fresh.add(j)
      }
      pending.set(target, fresh)
    }
    if (total + cost > room) break
    total += cost
    kept++
    for (const [target, fresh] of pending) {
      const done = taken.get(target) ?? new Set<number>()
      for (const j of fresh) done.add(j)
      taken.set(target, done)
    }
  }
  if (kept === 0) return undefined
  const out: RowsResult = { ...result, rows: result.rows.slice(0, kept) }
  if (result.cells !== undefined) out.cells = result.cells.slice(0, kept)
  if (result.included !== undefined) {
    out.included = Object.fromEntries(
      Object.entries(included).map(([id, rows]) => [
        id,
        rows.filter((_, j) => taken.get(id)?.has(j) === true),
      ])
    )
  }
  out.more = true
  return out
}

/** One outcome of a `read` request in wire form. */
export type WireReadItem = WireReadParts["items"][number]

/**
 * A position of a `read` request for {@link fitParts}: an outcome the
 * handler already has (a refused part, a `version` part), a query part the
 * runtime reads or the `rights` part (all or nothing: it is never cut).
 */
export type ReadSlot =
  { item: WireReadItem } | { query: WireServerReadQuery } | { rights: true }

/** The budget of one `read` response, see {@link fitParts}. */
export interface PartsBudget {
  /**
   * Decides the outcome of runtime part `part` (its position among the query
   * and `rights` slots) from its encoded result, before the next part runs:
   * `"overflow"` — the parts after it must not run.
   */
  fit(part: number, result: WireReadResult | RightsValue): "accept" | "overflow"
  /**
   * The value of the response: the decided outcomes, `failed` errors for
   * the parts without one. A response still over the budget is
   * `response-too-large` whole. Throws for a query part with neither — a
   * server defect.
   */
  finish(
    epoch: string | null,
    failed: ReadonlyMap<number, WireCommandError>
  ): WireReadParts | CommandError
}

// Епоха — 64 hex чи `null`: до кінця транзакції бюджет міряє довшу форму.
const EPOCH_PLACEHOLDER = "0".repeat(64)
// Частина, ще не виконана, отримає хіба помилку: код, причину, UUID об'єкта
// й короткий шлях. Резерв тримає для неї місце; що його перевищить, ловить
// остаточна міра `finish`.
const PENDING_RESERVE_BYTES = 1024
// `{"ok":true,"value":…}` понад саме значення.
const OK_ITEM_OVERHEAD = jsonBytes({ ok: true, value: null }) - jsonBytes(null)

const BATCH_BUDGET: WireCommandError = {
  code: "command.unavailable",
  reason: "batch-budget",
}
const TOO_LARGE_ITEM: WireReadItem = {
  ok: false,
  error: { code: "command.invalid", reason: LIMIT_REASONS.responseTooLarge },
}

/**
 * The response budget of a `read` request (`docs/architecture/data-read.md`
 * «Конверт і обробник»): measures the whole `DataResponse` `{ ok: true, value:
 * { epoch, items }, serverHash }` as the handler serializes it. A part fits
 * into what the outcomes before it, the ready outcomes and a reserve for every
 * part not yet run leave. A part over that remainder: a page is cut to its
 * longest non-empty prefix that fits, with `more: true`; otherwise, if it would
 * fit in a response alone, it is `command.unavailable` `reason: "batch-budget"`
 * (the client rereads it apart). Either way the parts after it are
 * `batch-budget` and `fit` answers `"overflow"`. A part that does not fit even
 * alone is `command.invalid` `reason: "response-too-large"`, and the parts
 * after it still run.
 */
export function fitParts(
  index: CatalogIndex,
  slots: readonly ReadSlot[],
  serverHash: string
): PartsBudget {
  const queries: (WireServerReadQuery | "rights")[] = []
  const fixedBytes: number[] = []
  for (const slot of slots) {
    if ("query" in slot) queries.push(slot.query)
    else if ("rights" in slot) queries.push("rights")
    else fixedBytes.push(jsonBytes(slot.item))
  }
  const decided: (WireReadItem | undefined)[] = queries.map(() => undefined)
  const decidedBytes: number[] = queries.map(() => 0)
  let overflowed = false
  const baseOf = (epoch: string | null) =>
    responseBytes({ epoch, items: [] }, serverHash) +
    Math.max(0, slots.length - 1)
  const base = baseOf(EPOCH_PLACEHOLDER)
  const fixed = fixedBytes.reduce((sum, size) => sum + size, 0)
  // Байти, що лишаються значенню частини `part` поміж інших елементів.
  const room = (part: number): number => {
    let used = base + fixed
    queries.forEach((_, p) => {
      if (p === part) return
      used +=
        decided[p] === undefined ? PENDING_RESERVE_BYTES : decidedBytes[p]!
    })
    return RESPONSE_BUDGET_BYTES - used - OK_ITEM_OVERHEAD
  }
  const decide = (part: number, item: WireReadItem) => {
    decided[part] = item
    decidedBytes[part] = jsonBytes(item)
  }
  // Сама в відповіді: без інших елементів і без ком між ними.
  const alone =
    RESPONSE_BUDGET_BYTES -
    responseBytes({ epoch: EPOCH_PLACEHOLDER, items: [] }, serverHash) -
    OK_ITEM_OVERHEAD

  return {
    fit(part, result) {
      const query = queries[part]
      if (query === undefined || decided[part] !== undefined) {
        throw new Error(`read part ${part} fitted twice or out of range`)
      }
      // Знімок не ріжеться: вміщується цілим чи відмовляє, як не-сторінка.
      const fitValue = (
        room: number
      ): WireReadResult | RightsValue | undefined =>
        query === "rights" || "rightsVersion" in result
          ? jsonBytes(result) <= room
            ? result
            : undefined
          : fitQuery(index, query, result, room)
      if (overflowed) {
        decide(part, { ok: false, error: BATCH_BUDGET })
        return "overflow"
      }
      const value = fitValue(room(part))
      if (value === result) {
        decide(part, { ok: true, value })
        return "accept"
      }
      if (value !== undefined) {
        decide(part, { ok: true, value })
        overflowed = true
        return "overflow"
      }
      if (fitValue(alone) !== undefined) {
        decide(part, { ok: false, error: BATCH_BUDGET })
        overflowed = true
        return "overflow"
      }
      decide(part, TOO_LARGE_ITEM)
      return "accept"
    },
    finish(epoch, failed) {
      let part = 0
      let total = baseOf(epoch)
      const items = slots.map((slot): WireReadItem => {
        if ("item" in slot) return slot.item
        const p = part++
        // Відмова пакета (`COMMIT` відповів не `COMMIT`) старша за вже
        // вирішені частини: значення, що не стоїть, клієнт не бачить.
        const error = failed.get(p)
        const done = error === undefined ? decided[p] : undefined
        if (done !== undefined) {
          total += decidedBytes[p]!
          return done
        }
        if (error === undefined) {
          throw new Error(`read part ${p} has no outcome`)
        }
        const item: WireReadItem = { ok: false, error }
        total += jsonBytes(item)
        return item
      })
      if (total + fixed > RESPONSE_BUDGET_BYTES) return TOO_LARGE
      return { epoch, items }
    },
  }
}

/** The result of one operation in wire form. */
type WireRunOperation = RunOperationResult<WireRow>

/** What a `run` response carries whatever its size. */
interface WireRunRest {
  changes: WireChange[]
  /** The row version epoch of the command transaction (`CommandResult.epoch`). */
  epoch: string | null
}

/** The value of a `run` response in wire form. */
export type WireRunResult =
  | (WireRunRest & { operations: WireRunOperation[] })
  | (WireRunRest & {
      /** Over the budget: no element has `row`. */
      operations: Omit<WireRunOperation, "row">[]
      rowsOmitted: true
    })

// Ключ ТЧ закодованого рядка (`encodeRow`): рядок `run` їх не несе.
const SECTIONS = "tabularSections"

/**
 * Whether a value fits the response budget whole. For a value that is never
 * cut: part of a report would be read as full totals, and part of the changes
 * of `filling` would leave a price without its amount.
 */
export const fitsWhole = (value: unknown, serverHash: string): boolean =>
  responseBytes(value, serverHash) <= RESPONSE_BUDGET_BYTES

/**
 * Fits a `run` result into the response budget (`docs/architecture/data-read.md` «Конверт і обробник»):
 * rows lose their lazy columns and tabular sections; if the whole
 * `DataResponse` still exceeds the budget, the result carries
 * `rowsOmitted: true`, no element has `row`, and the client rereads by key. A
 * batch with an issue operation (`ISSUE_ROW_SCHEMAS`: `issueInvitation`,
 * `issuePrincipalKey`) keeps its rows instead: the issue row whole (its secret
 * or key cannot be read again), every catalog row cut to its key and version
 * (invitations spec §4, principal keys spec §5.3). A `null` row — an operation
 * without a visible row (principals spec §5.2) — is never cut or re-encoded.
 * `changes`, `epoch` and both versions of every element always go. Element `i`
 * belongs to `operations[i]` of the request; their number is judged by
 * `wireRunResultFor`.
 *
 * `changes` never exceed the budget: there are at most `BATCH_MAX` batch
 * phases plus `BATCH_MAX` phases the server starts itself (`ctx.run` phases
 * and deletion-mark targets together), each a fixed set of short fields, so
 * they are always sent whole.
 *
 * Throws when a row's object is outside the catalog — a server defect the
 * handler reports as `command.internal`.
 */
export function fitRunResult(
  index: CatalogIndex,
  operations: readonly WireOperation[],
  result: WireRunRest & { operations: WireRunOperation[] },
  serverHash: string
): WireRunResult {
  const lazy = new Map<string, ReadonlySet<string>>()
  const lazyOf = (object: string): ReadonlySet<string> => {
    const known = lazy.get(object)
    if (known !== undefined) return known
    const entry = index.byId.get(object)
    if (entry === undefined) {
      throw new Error("run result row of an object outside the catalog")
    }
    const columns = new Set(objectColumns(entry).lazy)
    lazy.set(object, columns)
    return columns
  }
  // Рядок видачі — не рядок каталогу (спека запрошень §4, спека ключів
  // §5.3): його колонки не фільтруються, і бюджет його не урізає.
  const issues = operations.map(
    (op) => issueRowSchemaOf(op.action) !== undefined
  )
  // Позиція без рядка (`null`) іде як є: ні колонок, ні урізання в неї немає.
  const written = result.operations.map((item, i) => {
    const { row } = item
    if (issues[i] || row === null) return item
    const skip = lazyOf(operations[i]!.object)
    return {
      ...item,
      row: Object.fromEntries(
        Object.entries(row).filter(
          ([key]) => key !== SECTIONS && !skip.has(key)
        )
      ),
    }
  })
  // Епоха — у мірі, як у читанні: вона частина відповіді, що серіалізується.
  const { changes, epoch } = result
  // Поля, які бюджет не урізає: одні й ті самі на кожному виході.
  const kept = { changes, epoch }
  const value = { operations: written, ...kept }
  if (responseBytes(value, serverHash) <= RESPONSE_BUDGET_BYTES) return value
  if (!issues.includes(true)) {
    return {
      operations: written.map(({ previousVersion, writtenVersion }) => ({
        previousVersion,
        writtenVersion,
      })),
      rowsOmitted: true,
      ...kept,
    }
  }
  // Секрет чи ключ видачі не повторити (повторна видача — новий), тож рядки
  // лишаються на своїх позиціях: рядок каталогу — лише ключ і версія, тобто
  // неповний рядок, який ядро перечитує за ключем (`docs/architecture/client-write.md` «Спроба й write-back»), а рядок
  // видачі — цілий. Такий результат вміщується завжди: ≤ `BATCH_MAX` коротких
  // рядків.
  return {
    operations: written.map((item, i) => {
      const { row } = item
      if (issues[i] || row === null) return item
      const entry = index.byId.get(operations[i]!.object)!
      return {
        ...item,
        row: Object.fromEntries(
          Object.entries(row).filter(
            ([key]) => key === entry.key || key === entry.versionColumn
          )
        ),
      }
    }),
    ...kept,
  }
}
