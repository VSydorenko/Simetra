import {
  columnsOf,
  listField,
  objectColumns,
  registerSource,
  reportFields,
  reportNamedRefs,
  reportPathNames,
  type CatalogEntryAttribute,
  type DataRequest,
  type ObjectFilter,
  type CatalogEntry,
  type CatalogIndex,
  type ObjectColumns,
  type WireCommandError,
  type WireOperation,
  type WireReadPart,
  type WireServerReadQuery,
} from "simetra/model"
import { operationOfFill } from "./fill-wire"

type Request = DataRequest["request"]
type RunRequest = Extract<Request, { type: "run" }>
type FillRequest = Extract<Request, { type: "fill" }>
type ReportRequest = Extract<Request, { type: "report" }>

/**
 * Звірка сумісності (`docs/architecture/client-data.md` «Звірка сумісності й
 * контракт сесії», крок 3 обробника `docs/architecture/data-read.md` «Конверт і
 * обробник»): запит форми передачі проти каталогу сервера до перекладу й до
 * бази.
 *
 * Результат — помилка форми передачі, а не `CommandError`: невідомий UUID
 * об'єкта не має `MetadataRef`, а клієнту потрібен саме UUID із запиту для
 * `onStaleClient(object)`. Обробник віддає її як є.
 *
 * Звірка суворіша за мапінг або рівна йому: що вона пропускає, мапінг уже не
 * назве `unknown` (там це дефект сервера, `command.internal`).
 *
 * `__proto__` у `values`, рядках ТЧ чи `creatorMember` сюди не доходить:
 * `z.record` Zod викидає цей ключ під час розбору конверта, тож звірка й
 * мапінг (`model/runtime/mapping.ts`) бачать той самий розібраний вхід —
 * ключ ігнорується розбором в обох місцях.
 */

const stale = (object: string): WireCommandError => ({
  code: "command.stale-client",
  object,
})

/** Запис каталогу й його переліки колонок. */
interface Contract {
  entry: CatalogEntry
  columns: ObjectColumns
}

// Переліки виводяться із запису раз на його життя: індекс обробник будує раз
// при створенні, тож звірка запиту не повторює виведення для кожного запиту.
const columnsCache = new WeakMap<CatalogEntry, ObjectColumns>()

function contractOf(index: CatalogIndex, id: string): Contract | undefined {
  const entry = index.byId.get(id)
  if (entry === undefined) return undefined
  let columns = columnsCache.get(entry)
  if (columns === undefined) {
    columns = objectColumns(entry)
    columnsCache.set(entry, columns)
  }
  return { entry, columns }
}

/** Чи всі ключі запису — у дозволеному наборі; ключі — лише власні. */
const within = (record: object, allowed: ReadonlySet<string>): boolean =>
  Object.keys(record).every((key) => allowed.has(key))

/**
 * Checks a request in wire form against the server catalog before mapping
 * (`docs/architecture/client-data.md` «Звірка сумісності й контракт сесії»): an
 * unknown object UUID; for `run` — a missing or different `kernelHash` of any
 * operation's object, a column outside the insert or update list of the action
 * (`expectedValues` of an update included), an unknown section id; for `write` —
 * the same of the register, with a column its records do not have; for `fill` —
 * the same as for the operation its content belongs to, an unknown place in
 * `changed` and an unknown source; for a query
 * part of `read` — a filter, sort, group, sum or `include` column outside the
 * regular and lazy read lists (pair type columns excluded: a read never names them)
 * that is also no path through references of a list or a count (a path refused for
 * another reason than an unknown step is left to the read),
 * an unknown section id; for a register read part — an unknown register
 * UUID, virtual table or recorder document UUID, a filter, sort, group or sum column
 * outside the columns of its source; for `report` — a path to a field with a step
 * the catalog does not know. Returns `command.stale-client` with the request's object (or
 * register) UUID, or `undefined` when compatible; one incompatible operation
 * refuses the whole batch, a read part refuses only itself. Never throws on
 * hostile names.
 */
export function checkCompatibility(
  index: CatalogIndex,
  request: RunRequest | FillRequest | ReportRequest | WireReadPart
): WireCommandError | undefined {
  if (request.type === "version" || request.type === "rights") return undefined
  if (request.type === "query") return checkRead(index, request.query)
  if (request.type === "fill") return checkFill(index, request)
  if (request.type === "report") return checkReport(index, request)
  return checkRun(index, request)
}

// ------------------------------------------------------------------- run

function checkRun(
  index: CatalogIndex,
  request: RunRequest
): WireCommandError | undefined {
  const operations =
    request.batch ??
    (request.operation === undefined ? [] : [request.operation])
  for (const op of operations) {
    const refused = checkOperation(index, op, request.kernels)
    if (refused !== undefined) return refused
  }
  return undefined
}

function checkOperation(
  index: CatalogIndex,
  op: WireOperation,
  kernels: RunRequest["kernels"]
): WireCommandError | undefined {
  const hash =
    kernels !== undefined && Object.hasOwn(kernels, op.object)
      ? kernels[op.object]
      : undefined
  if (op.action === "write")
    return recordSetFits(index, op, hash) ? undefined : stale(op.object)
  const contract = contractOf(index, op.object)
  return contract !== undefined &&
    hash === contract.entry.kernelHash &&
    operationFits(index, contract, op)
    ? undefined
    : stale(op.object)
}

/**
 * Вміст `fill` звіряється як операція, якою форма його запише. Місце в `changed`
 * — лише відомий реквізит: запису воно не каже нічого. Хешу ядра джерела немає:
 * його рядок лише читають.
 */
function checkFill(
  index: CatalogIndex,
  request: FillRequest
): WireCommandError | undefined {
  const refused = checkOperation(
    index,
    operationOfFill(request),
    request.kernels
  )
  if (refused !== undefined) return refused
  const { object, cause, source } = request
  const entry = index.byId.get(object)!
  const known =
    cause.type === "new" ||
    cause.changed.every((change) => {
      const attributes =
        "section" in change
          ? entry.tabularSections.find((s) => s.id === change.section)
              ?.attributes
          : entry.attributes
      const attribute = attributes?.find((a) => a.column === change.attribute)
      return (
        attribute !== undefined &&
        within(change.previous ?? {}, new Set(columnsOf(attribute)))
      )
    })
  if (!known) return stale(object)
  return source !== undefined && !index.byId.has(source.object)
    ? stale(source.object)
    : undefined
}

/**
 * Звірка `write` за записом регістра: `kernelHash` і колонки `filter`,
 * `records` та `expected`. Регістр без `kernelHash` операції не має, тож
 * неназваний хеш йому не рівня. Чи колонка належить ключу, судить T3.
 */
function recordSetFits(
  index: CatalogIndex,
  op: Extract<WireOperation, { action: "write" }>,
  hash: string | undefined
): boolean {
  const register = index.registerById.get(op.object)
  if (
    register?.kernelHash === undefined ||
    register.records === undefined ||
    hash !== register.kernelHash
  )
    return false
  const columns = new Set(register.records.columns.flatMap(columnsOf))
  return [op.filter, ...op.records, ...(op.expected ?? [])].every((record) =>
    within(record, columns)
  )
}

function operationFits(
  index: CatalogIndex,
  { entry, columns }: Contract,
  op: WireOperation
): boolean {
  if (op.action !== "create" && op.action !== "update") return true
  // Переліки шапки й членства — колонки `headerWriteFields` (T0): той самий
  // перелік, за яким T4 відмовляє полю `TypeError` до транспорту.
  const header = new Set(
    op.action === "create" ? columns.insert : columns.update
  )
  if (op.values !== undefined && !within(op.values, header)) return false
  // База CAS за полями — ті самі колонки зміни, що й `values` (читання даних
  // «Дві форми»): колонка поза переліком — застарілий клієнт так само.
  if (
    op.action === "update" &&
    op.expectedValues !== undefined &&
    !within(op.expectedValues, header)
  ) {
    return false
  }
  if (op.tabularSections !== undefined) {
    for (const id of Object.keys(op.tabularSections)) {
      const section = columns.tabularSections.get(id)
      if (section === undefined) return false
      // Рядок ТЧ на будь-якій дії записується заново цілком, і T3 звіряє його
      // з ключами вставки (`encodeRows` у `values.ts`): той самий набір тут,
      // інакше звірка відхилила б рядок, який сервер приймає.
      const allowed = new Set(section.insert)
      if (!op.tabularSections[id]!.every((line) => within(line, allowed))) {
        return false
      }
    }
  }
  if (op.action === "create" && op.creatorMember !== undefined) {
    // Без довідника членства `creatorMember` відхиляє мапінг як `invalid` —
    // це вада входу, а не застарілий клієнт.
    if (entry.creatorMembership === undefined) return true
    const membership = contractOf(index, entry.creatorMembership)
    if (membership === undefined) return false
    if (!within(op.creatorMember, new Set(membership.columns.insert))) {
      return false
    }
  }
  return true
}

// ------------------------------------------------------------------ read

type QueryShape = Partial<{
  object: string
  tabularSection: string
  tabularSections: true | string[]
  where: ObjectFilter
  orderBy: { attribute: string }[]
  groupBy: { attribute: string }[]
  sum: string[]
  include: string[]
  values: string[]
}>

// Колонка мітки пари є в переліку читання (рядок її несе), але запит її не
// називає: мапінг читання адресує пару її `column`. Без цього вирахування
// звірка пропустила б колонку, яку мапінг назве `unknown`.
const addressable = (
  lists: Pick<ObjectColumns, "read" | "lazy">,
  attributes: readonly CatalogEntryAttribute[]
): ReadonlySet<string> => {
  const typeColumns = new Set(
    attributes.flatMap((a) => (a.pair === undefined ? [] : [a.pair.typeColumn]))
  )
  return new Set(
    [...lists.read, ...lists.lazy].filter((c) => !typeColumns.has(c))
  )
}

function filterColumns(filter: ObjectFilter, out: string[]): string[] {
  if ("not" in filter) return filterColumns(filter.not, out)
  if ("and" in filter) {
    for (const f of filter.and) filterColumns(f, out)
    return out
  }
  if ("or" in filter) {
    for (const f of filter.or) filterColumns(f, out)
    return out
  }
  out.push(filter.attribute)
  return out
}

/** Колонки, які запит називає за ціллю: спільні для об'єкта й регістра. */
function namedColumns(
  query: Pick<QueryShape, "where" | "orderBy" | "groupBy" | "sum" | "values">
): string[] {
  return [
    ...(query.where === undefined ? [] : filterColumns(query.where, [])),
    ...(query.orderBy ?? []).map((item) => item.attribute),
    ...(query.groupBy ?? []).map((item) => item.attribute),
    ...(query.sum ?? []),
    ...(query.values ?? []),
  ]
}

function checkRead(
  index: CatalogIndex,
  wire: WireServerReadQuery
): WireCommandError | undefined {
  if ("register" in wire) return checkRegisterRead(index, wire)
  const query = wire as QueryShape
  const object = query.object!
  const contract = contractOf(index, object)
  if (contract === undefined) return stale(object)
  const { entry, columns } = contract
  const header = addressable(columns, entry.attributes)
  let target = header
  if (query.tabularSection !== undefined) {
    const lists = columns.tabularSections.get(query.tabularSection)
    const section = entry.tabularSections.find(
      (s) => s.id === query.tabularSection
    )
    if (lists === undefined || section === undefined) return stale(object)
    target = addressable(lists, section.attributes)
  }
  if (
    Array.isArray(query.tabularSections) &&
    !query.tabularSections.every((id) => columns.tabularSections.has(id))
  ) {
    return stale(object)
  }
  // Шлях через посилання мають лише список, лічильник і значення за ключами. Застарілий клієнт — той,
  // чийого кроку каталог не знає; решту відмов каже саме читання.
  const mayPath =
    query.tabularSection === undefined && query.groupBy === undefined
  const isKnown = (column: string) => {
    if (target.has(column)) return true
    if (!mayPath || reportPathNames(column).length === 1) return false
    const field = listField(entry, column, "wire", [...index.byId.values()])
    return !("refused" in field) || field.refused !== "unknown"
  }
  if (!namedColumns(query).every(isKnown)) return stale(object)
  // `include` є лише в картці й списку об'єкта: ціль — шапка.
  if (!(query.include ?? []).every((column) => header.has(column))) {
    return stale(object)
  }
  return undefined
}

/**
 * Звірка читання регістра (client-data «Звірка сумісності й контракт сесії») —
 * як об'єктна: невідомий UUID регістра, джерело, якого регістр не має (як
 * невідома ТЧ) чи колонка фільтра, сортування, групи або суми поза колонками
 * джерела —
 * `command.stale-client` з UUID регістра. Колонку мітки пари запит не називає:
 * пару адресує її `column`.
 */
function checkRegisterRead(
  index: CatalogIndex,
  wire: Extract<WireServerReadQuery, { register: unknown }>
): WireCommandError | undefined {
  const register = index.registerById.get(wire.register)
  if (register === undefined) return stale(wire.register)
  const { source } = wire
  const columns = registerSource(register, source)?.columns
  if (columns === undefined) return stale(wire.register)
  // Документ-реєстратор — об'єкт каталогу: невідомий UUID мапінг назвав би
  // `unknown`, а після звірки це вже дефект сервера.
  if (
    typeof source !== "string" &&
    "recorder" in source &&
    source.recorder !== undefined &&
    !index.byId.has(source.recorder.object)
  ) {
    return stale(wire.register)
  }
  const addressable = new Set(columns.map((c) => c.column))
  return namedColumns(wire).every((column) => addressable.has(column))
    ? undefined
    : stale(wire.register)
}

/**
 * Звірка шляхів звіту. Хеш форми звіту несе лише оголошені поля, тож шлях людини
 * міг утратити реквізит, а хеш лишитися тим самим. Помилка називає звіт: за `id`
 * об'єкта клієнт сховав би всі його списки. Ім'я без кроків судить уже звіт.
 */
function checkReport(
  index: CatalogIndex,
  { report: id, settings }: ReportRequest
): WireCommandError | undefined {
  const report = index.reportById.get(id)?.entry
  if (report === undefined) return stale(id)
  const fields = reportFields(
    report,
    index.registerById.get(report.sources[0]!.register)!,
    [...index.byId.values()]
  )
  const isUnknown = (ref: string) => {
    if (reportPathNames(ref).length === 1) return false
    const path = fields.path(ref)
    return "refused" in path && path.refused === "unknown"
  }
  return [...reportNamedRefs(settings)].some(isUnknown) ? stale(id) : undefined
}
