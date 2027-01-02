import type {
  CatalogEntry,
  CatalogEntryAttribute,
  CatalogEntrySection,
} from "./catalog"
import { columnsOf } from "./columns"
import type { WireReadCells, WireReadResult } from "./envelope"
import type { CellField, ReferenceKind } from "./field-path"
import type { ReadCells, ReadGroups, ReferenceCell } from "./read"
import { UUID_TEXT, isWithinType, normalDateTime } from "../schemas/value-type"
import {
  INTEGER_TEXT,
  encodeItemValue,
  isNonNegativeInteger,
  isPlainObject,
} from "./values"

/**
 * Кодек форми передачі (`docs/architecture/data-read.md` «Кодек»): рядок
 * рантайму за логічними іменами ↔ рядок за фізичними колонками. Живе в T0, бо
 * `encodeRow` кличе T3, а `decodeRow` — обидва адаптери T4 (і T3 в обробнику
 * конверта, читання даних «Конверт і обробник»): одна семантика значень з обох
 * боків.
 *
 * Ключі виходу беруться лише з каталогу, а не з даних, і збираються через
 * `Map` → `Object.fromEntries`: ключ `__proto__` чи `constructor` у рядку не
 * змінює прототипу й не дає поля.
 */

/** A row keyed by physical columns, as it travels between server and client. */
export type WireRow = Record<string, unknown>

/** A row keyed by logical names, as in `RunOperationResult.row`. */
export type LogicalRow = Record<string, unknown>

/**
 * Key of a logical row, a wire row and a generated entity type that holds the
 * tabular sections; no attribute may take this name.
 */
export const SECTIONS_KEY = "tabularSections"

/**
 * A runtime row value the codec cannot put on the wire: a server defect or a
 * database value outside the logical type, not an input error.
 */
// Не помилка входу: рядок рантайму вже пройшов валідацію.
export class WireEncodeError extends Error {
  /** Logical path of the value: `<name>` or `<section>.<index>.<name>`. */
  readonly path: string

  constructor(path: string) {
    super(`cannot encode ${path} for the wire`)
    this.name = "WireEncodeError"
    this.path = path
  }
}

/** A wire value of the wrong form for its catalog column. */
export class WireDecodeError extends Error {
  /** The physical column whose value is malformed. */
  readonly column: string

  constructor(column: string) {
    super(`malformed wire value in ${column}`)
    this.name = "WireDecodeError"
    this.column = column
  }
}

const own = (row: Record<string, unknown>, key: string): boolean =>
  Object.hasOwn(row, key)

// ---------------------------------------------------------------- encode

function encodeInteger(value: unknown, path: string): string {
  // Версія й номер рядка — `number` рантайму; рядком, бо PostgREST віддає
  // їх текстом (`::text`), і форма передачі однакова для обох джерел.
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new WireEncodeError(path)
  }
  return String(value)
}

function encodeKey(value: unknown): unknown {
  // Ключ — UUID чи ціле: ціле йде рядком цілого, як версія.
  return typeof value === "number" || typeof value === "bigint"
    ? String(value)
    : value
}

function encodeValues(
  attributes: readonly CatalogEntryAttribute[],
  row: LogicalRow,
  prefix: string,
  out: Map<string, unknown>
): void {
  for (const attribute of attributes) {
    if (!own(row, attribute.name)) continue
    const value = row[attribute.name]
    const path = `${prefix}${attribute.name}`
    if (attribute.type === "Raw") {
      // Копію носія прав `scalar` відхиляє як вхід команди, а читання її
      // віддає: на дріт вона йде як є.
      out.set(attribute.column, value)
      continue
    }
    const encoded = encodeItemValue(attribute, value, path, "attribute")
    if ("error" in encoded) throw new WireEncodeError(path)
    if (attribute.type === "DateTime") {
      out.set(attribute.column, encodeDateTime(encoded.value, path))
      continue
    }
    if (attribute.pair !== undefined) {
      const columns = encoded.value as Record<string, unknown>
      out.set(attribute.pair.typeColumn, columns[attribute.pair.typeColumn])
      out.set(attribute.column, columns[attribute.column])
    } else {
      out.set(attribute.column, encoded.value)
    }
  }
}

/**
 * Encodes a row of columns that are not a catalog object's header (a register
 * source row) by the same value rules as {@link encodeRow}: names become
 * physical columns, a pair two columns, a `BigInt` integer text. Fields the
 * columns do not name are dropped. Throws {@link WireEncodeError} as
 * `encodeRow` does.
 */
export function encodeColumns(
  attributes: readonly CatalogEntryAttribute[],
  row: LogicalRow
): WireRow {
  if (!isPlainObject(row)) throw new WireEncodeError("row")
  const out = new Map<string, unknown>()
  encodeValues(attributes, row, "", out)
  return Object.fromEntries(out)
}

function encodeDateTime(value: unknown, path: string): unknown {
  // Вхід приймає будь-який зсув і дріб, а дріт — лише фіксовану ширину UTC:
  // інакше порядок рядків на клієнті не збігався б із часовим.
  const normal = (item: unknown) => {
    if (item === null) return null
    const text = normalDateTime(item as string)
    if (text === undefined) throw new WireEncodeError(path)
    return text
  }
  return Array.isArray(value) ? value.map(normal) : normal(value)
}

function encodeLine(
  section: CatalogEntrySection,
  line: unknown,
  prefix: string
): WireRow {
  if (!isPlainObject(line)) throw new WireEncodeError(prefix.slice(0, -1))
  const out = new Map<string, unknown>()
  if (own(line, section.keyName)) {
    out.set(section.key, encodeKey(line[section.keyName]))
  }
  if (own(line, section.parentName)) {
    out.set(section.parent, line[section.parentName])
  }
  if (own(line, section.lineNumberName)) {
    out.set(
      section.lineNumber,
      encodeInteger(
        line[section.lineNumberName],
        `${prefix}${section.lineNumberName}`
      )
    )
  }
  encodeValues(section.attributes, line, prefix, out)
  return Object.fromEntries(out)
}

/**
 * Encodes a runtime row (logical names) into its wire form (physical
 * columns): values go through `encodeItemValue` (a pair becomes two columns,
 * an enumeration its label, a `BigInt` integer text); the key, the version
 * and the line number become integer text; a card's `tabularSections` are
 * keyed by section id instead of logical name. Fields the entry does not
 * know are dropped; `Raw` values pass as is.
 *
 * A `DateTime` becomes UTC `YYYY-MM-DDTHH:MM:SS.ffffffZ`, as `decodeRow`
 * gives it.
 *
 * Throws {@link WireEncodeError} for a value `encodeItemValue` rejects —
 * including database values outside the logical type, such as `infinity`
 * for `Date`/`DateTime` or `NaN` for `Numeric` — and for a `DateTime` with
 * more than six fraction digits or outside years 1–9999 in UTC.
 */
export function encodeRow(entry: CatalogEntry, row: LogicalRow): WireRow {
  const out = new Map<string, unknown>()
  if (own(row, entry.keyName)) out.set(entry.key, encodeKey(row[entry.keyName]))
  if (own(row, entry.versionName)) {
    out.set(
      entry.versionColumn,
      encodeInteger(row[entry.versionName], entry.versionName)
    )
  }
  encodeValues(entry.attributes, row, "", out)
  if (own(row, SECTIONS_KEY)) {
    const sections = row[SECTIONS_KEY]
    if (!isPlainObject(sections)) throw new WireEncodeError(SECTIONS_KEY)
    const wire = new Map<string, unknown>()
    for (const section of entry.tabularSections) {
      if (!own(sections, section.name)) continue
      const lines = sections[section.name]
      if (!Array.isArray(lines)) throw new WireEncodeError(section.name)
      wire.set(
        section.id,
        lines.map((line: unknown, index) =>
          encodeLine(section, line, `${section.name}.${index}.`)
        )
      )
    }
    out.set(SECTIONS_KEY, Object.fromEntries(wire))
  }
  return Object.fromEntries(out)
}

// ---------------------------------------------------------------- decode

function decodeInteger(value: unknown, column: string): number {
  // Лише рядок цілого: число JSON означало б, що джерело не привело
  // колонку до тексту, і понад 2^53 воно вже спотворене.
  if (typeof value !== "string" || !INTEGER_TEXT.test(value)) {
    throw new WireDecodeError(column)
  }
  const number = Number(value)
  if (!Number.isSafeInteger(number)) throw new WireDecodeError(column)
  return number
}

/** Позначка «прислано, але каталог значення не знає»: новіша мітка сервера. */
const UNKNOWN = Symbol("unknown")

function decodeScalar(
  attribute: CatalogEntryAttribute,
  value: unknown,
  column: string
): unknown {
  const fail = () => {
    throw new WireDecodeError(column)
  }
  switch (attribute.type) {
    case "Integer":
    case "SmallInt":
      return typeof value === "number" && Number.isSafeInteger(value)
        ? value
        : fail()
    case "BigInt":
      return typeof value === "string" && INTEGER_TEXT.test(value)
        ? BigInt(value)
        : fail()
    case "Boolean":
      return typeof value === "boolean" ? value : fail()
    case "DateTime":
      return (typeof value === "string" && normalDateTime(value)) || fail()
    case "Ref":
      if (typeof value !== "string") return fail()
      if (attribute.enumValues !== undefined) {
        return (
          attribute.enumValues.find((v) => v.label === value)?.name ?? UNKNOWN
        )
      }
      return value
    case "Json":
    case "RichText":
    case "Raw":
      return value
    default:
      // `Numeric`, `Date`, `Bytes`, рядки й `UUID` — той самий рядок:
      // масштаб `Numeric` не губиться, перетворення — межа полів T5.
      return typeof value === "string" ? value : fail()
  }
}

function decodeValue(attribute: CatalogEntryAttribute, raw: WireRow): unknown {
  const value = raw[attribute.column]
  if (attribute.pair !== undefined) {
    const { typeColumn, targets } = attribute.pair
    const label = raw[typeColumn]
    if (label === null && value === null) return null
    if (typeof label !== "string") throw new WireDecodeError(typeColumn)
    if (typeof value !== "string") throw new WireDecodeError(attribute.column)
    const target = targets.find((t) => t.label === label)
    if (target === undefined) return UNKNOWN
    return { type: `${target.object.kind}.${target.object.name}`, id: value }
  }
  if (value === null) return null
  if (attribute.array === true) {
    if (!Array.isArray(value)) throw new WireDecodeError(attribute.column)
    const items = value.map((item: unknown) =>
      item === null ? null : decodeScalar(attribute, item, attribute.column)
    )
    // Масив з невідомою міткою не відтворити частково: невідоме все поле.
    return items.includes(UNKNOWN) ? UNKNOWN : items
  }
  return decodeScalar(attribute, value, attribute.column)
}

function decodeInto(
  attributes: readonly CatalogEntryAttribute[],
  raw: WireRow,
  out: Map<string, unknown>,
  strict: boolean
): void {
  for (const attribute of attributes) {
    const present =
      own(raw, attribute.column) ||
      (attribute.pair !== undefined && own(raw, attribute.pair.typeColumn))
    // Відсутній ключ — відсутнє поле, не `null`: ядро лишає старе значення.
    if (!present) continue
    const value = decodeValue(attribute, raw)
    if (value !== UNKNOWN) out.set(attribute.name, value)
    else if (strict) {
      throw new WireDecodeError(attribute.pair?.typeColumn ?? attribute.column)
    }
    // Не пропуск: без ключа ядро лишило б старе значення під новою версією
    // рядка, і збереження мовчки затерло б чуже.
    else out.set(attribute.name, undefined)
  }
}

/**
 * Decodes wire values of `attributes` into logical names. Physical keys
 * outside `attributes` are ignored. A field has three states: no key — the
 * column was not sent; an own key with `undefined` — it was sent, but its
 * enumeration label or pair target is not in `attributes` (with `strict` this
 * throws); `null` — empty. Throws {@link WireDecodeError} for a value of the
 * wrong form.
 */
export function decodeValues(
  attributes: readonly CatalogEntryAttribute[],
  raw: WireRow,
  options: { strict?: boolean } = {}
): LogicalRow {
  const out = new Map<string, unknown>()
  decodeInto(attributes, raw, out, options.strict === true)
  return Object.fromEntries(out)
}

function decodeLine(
  section: CatalogEntrySection,
  line: unknown,
  strict: boolean
): LogicalRow {
  if (!isPlainObject(line)) throw new WireDecodeError(section.id)
  const out = new Map<string, unknown>()
  if (own(line, section.key)) out.set(section.keyName, line[section.key])
  if (own(line, section.parent)) {
    out.set(section.parentName, line[section.parent])
  }
  if (own(line, section.lineNumber)) {
    out.set(
      section.lineNumberName,
      decodeInteger(line[section.lineNumber], section.lineNumber)
    )
  }
  decodeInto(section.attributes, line, out, strict)
  return Object.fromEntries(out)
}

/**
 * Decodes a raw row of any source (Server Function or PostgREST) into a
 * collection row by the catalog entry (`docs/architecture/data-read.md`
 * «Кодек»): `BigInt` becomes a JS `bigint`; the version and the line number
 * accept only integer text and become a safe integer; `DateTime` becomes UTC
 * `YYYY-MM-DDTHH:MM:SS.ffffffZ`; an enumeration label becomes the value's
 * logical name and a pair `{ type: "<Kind>.<Name>", id }`; `Numeric`, `Date`,
 * `Bytes`, `Json` and `Raw` stay as they are. A card's `tabularSections` are
 * keyed by logical name instead of section id. Unknown keys and sections are
 * ignored so an older client survives a model extension. A sent value whose
 * enumeration label or pair target the entry does not know becomes an own key
 * with `undefined`, never a missing key (not sent) and never `null` (empty);
 * with `options.strict` it throws.
 *
 * Throws {@link WireDecodeError} with the physical column for a value of the
 * wrong form, and with `strict` also for an unknown label or target.
 */
export function decodeRow(
  entry: CatalogEntry,
  raw: WireRow,
  options: { strict?: boolean } = {}
): LogicalRow {
  // Сервер читає рядок своєї ж бази: невідома мітка там — дефект моделі, а
  // не новіша модель, тож позначити її невідомою не можна (В9 — лише клієнт).
  const strict = options.strict === true
  if (!isPlainObject(raw)) throw new WireDecodeError(entry.key)
  const out = new Map<string, unknown>()
  if (own(raw, entry.key)) out.set(entry.keyName, raw[entry.key])
  if (own(raw, entry.versionColumn)) {
    out.set(
      entry.versionName,
      decodeInteger(raw[entry.versionColumn], entry.versionColumn)
    )
  }
  decodeInto(entry.attributes, raw, out, strict)
  if (own(raw, SECTIONS_KEY)) {
    const sections = raw[SECTIONS_KEY]
    if (!isPlainObject(sections)) throw new WireDecodeError(SECTIONS_KEY)
    const logical = new Map<string, unknown>()
    for (const section of entry.tabularSections) {
      if (!own(sections, section.id)) continue
      const lines = sections[section.id]
      if (!Array.isArray(lines)) throw new WireDecodeError(section.id)
      logical.set(
        section.name,
        lines.map((line: unknown) => decodeLine(section, line, strict))
      )
    }
    out.set(SECTIONS_KEY, Object.fromEntries(logical))
  }
  return Object.fromEntries(out)
}

// Набір колонок дорівнює запиту: група без однієї колонки ключа злилась би з
// сусідньою, а зайва колонка означає, що сторони групують по-різному.
function exactColumns(
  raw: unknown,
  columns: readonly string[],
  name: string
): Record<string, unknown> {
  if (!isPlainObject(raw)) throw new WireDecodeError(name)
  const wrong =
    columns.find((c) => !own(raw, c)) ??
    Object.keys(raw).find((c) => !columns.includes(c))
  if (wrong !== undefined) throw new WireDecodeError(wrong)
  return raw
}

/**
 * Decodes a key: a record whose physical columns equal those of `attributes`.
 * Unlike {@link decodeValues} it refuses a missing or extra column and an
 * enumeration label or pair target the catalog does not know. Throws
 * {@link WireDecodeError}.
 */
export function decodeKey(
  attributes: readonly CatalogEntryAttribute[],
  raw: unknown
): LogicalRow {
  const key = exactColumns(raw, attributes.flatMap(columnsOf), "key")
  // Суворо з обох боків: два ключі з новими мітками без поля стали б однаковими.
  return decodeValues(attributes, key, { strict: true })
}

// ---------------------------------------------------------------- groups

/** One group of {@link ReadGroups} by logical names. */
export type ReadGroup = ReadGroups["groups"][number]

/** One group in wire form: key and sums by physical columns, sums as text. */
export type WireReadGroup = Extract<
  WireReadResult,
  { groups: unknown }
>["groups"][number]

// `Numeric` без меж точності й масштабу: сума ширша за тип реквізиту.
// `NaN` і `Infinity` не є десятковим дробом.
const isDecimalText = (value: unknown): value is string =>
  typeof value === "string" && isWithinType({ type: "Numeric" }, value)

function encodeSum(
  attribute: CatalogEntryAttribute,
  value: unknown,
  path: string
): string | null {
  if (value === null) return null
  if (attribute.type === "Numeric") {
    if (!isDecimalText(value)) throw new WireEncodeError(path)
    return value
  }
  // Сума цілих ширша за тип реквізиту, тож `number` її не несе.
  if (typeof value !== "bigint") throw new WireEncodeError(path)
  return String(value)
}

function decodeSum(
  attribute: CatalogEntryAttribute,
  value: unknown
): bigint | string | null {
  if (value === null) return null
  if (attribute.type === "Numeric") {
    if (!isDecimalText(value)) throw new WireDecodeError(attribute.column)
    return value
  }
  if (typeof value !== "string" || !INTEGER_TEXT.test(value)) {
    throw new WireDecodeError(attribute.column)
  }
  return BigInt(value)
}

/**
 * Encodes one group of a read into its wire form: the key by the value rules of
 * {@link encodeColumns}, each sum as text or `null`; `keys` are the grouped
 * attributes and `sums` the summed ones, and `sum` is absent without them.
 * Throws {@link WireEncodeError} for a key or sum without its attribute, a
 * value outside the type (a `NaN` or `Infinity` sum among them) or a count that
 * is not a non-negative safe integer.
 */
export function encodeGroup(
  keys: readonly CatalogEntryAttribute[],
  sums: readonly CatalogEntryAttribute[],
  group: ReadGroup
): WireReadGroup {
  if (!isNonNegativeInteger(group.count)) throw new WireEncodeError("count")
  if (!isPlainObject(group.key)) throw new WireEncodeError("key")
  // `encodeColumns` мовчки пропускає відсутнє поле, а ключ групи буває лише
  // повний.
  const missing = keys.find((a) => !own(group.key, a.name))
  if (missing !== undefined) throw new WireEncodeError(`key.${missing.name}`)
  const out: WireReadGroup = {
    key: encodeColumns(keys, group.key),
    count: group.count,
  }
  if (sums.length === 0) return out
  const sum = group.sum
  if (!isPlainObject(sum)) throw new WireEncodeError("sum")
  out.sum = Object.fromEntries(
    sums.map((a) => {
      const path = `sum.${a.name}`
      if (!own(sum, a.name)) throw new WireEncodeError(path)
      return [a.column, encodeSum(a, sum[a.name], path)]
    })
  )
  return out
}

/**
 * Decodes one wire group into logical names, for a client response and a
 * database row alike. The physical columns of the key and of the sums equal
 * those of `keys` and `sums`, an enumeration label or pair target the catalog
 * does not know is refused, an integer sum is a `bigint` from integer text and
 * a `Numeric` sum is finite decimal text. Throws {@link WireDecodeError}.
 */
export function decodeGroup(
  keys: readonly CatalogEntryAttribute[],
  sums: readonly CatalogEntryAttribute[],
  wire: WireReadGroup
): ReadGroup {
  if (!isPlainObject(wire)) throw new WireDecodeError("groups")
  if (!isNonNegativeInteger(wire.count)) throw new WireDecodeError("count")
  const out: ReadGroup = {
    key: decodeKey(keys, wire.key),
    count: wire.count,
  }
  if (sums.length === 0) {
    if (wire.sum !== undefined) throw new WireDecodeError("sum")
    return out
  }
  const sum = exactColumns(
    wire.sum,
    sums.map((a) => a.column),
    "sum"
  )
  out.sum = Object.fromEntries(
    sums.map((a) => [a.name, decodeSum(a, sum[a.column])])
  )
  return out
}

// ----------------------------------------------------------------- cells

/** What the codec reads of a field: see {@link cellFields}. */
type CellColumn = Pick<CellField<CatalogEntryAttribute>, "attribute" | "kinds">

const kindRef = ({ object }: ReferenceKind<CatalogEntryAttribute>) =>
  `${object.kind}.${object.name}`

/**
 * Частини клітинки-посилання, однакові в обох формах: вид у них різний, тож його
 * судить викликач. Назву й дату має той вид, у якого вони є.
 */
function referenceParts(
  { label, main, date }: ReferenceKind<CatalogEntryAttribute>,
  cell: Record<string, unknown>,
  fail: () => never
): Omit<ReferenceCell, "type"> {
  const { id, name } = cell
  const names = [
    ...(label === undefined ? [] : ["type"]),
    ...["id", "name"],
    ...(date === undefined ? [] : ["date"]),
  ]
  if (
    Object.keys(cell).length !== names.length ||
    !names.every((one) => own(cell, one)) ||
    typeof id !== "string" ||
    !UUID_TEXT.test(id) ||
    !(name === null || (typeof name === "string" && main !== undefined))
  )
    return fail()
  if (date === undefined) return { id, name }
  const moment =
    typeof cell.date === "string" ? normalDateTime(cell.date) : undefined
  return moment === undefined ? fail() : { id, name, date: moment }
}

function encodeReference(
  kinds: readonly ReferenceKind<CatalogEntryAttribute>[],
  value: unknown,
  path: string
): unknown {
  const fail = (): never => {
    throw new WireEncodeError(path)
  }
  if (value === null) return null
  if (!isPlainObject(value)) return fail()
  const kind = kinds.find(
    (one) => one.label === undefined || kindRef(one) === value.type
  )
  if (kind === undefined) return fail()
  const parts = referenceParts(kind, value, fail)
  return kind.label === undefined ? parts : { type: kind.label, ...parts }
}

function decodeReference(
  kinds: readonly ReferenceKind<CatalogEntryAttribute>[],
  value: unknown,
  column: string
): ReferenceCell | null | typeof UNKNOWN {
  const fail = (): never => {
    throw new WireDecodeError(column)
  }
  if (value === null) return null
  if (!isPlainObject(value)) return fail()
  const kind = kinds.find(
    ({ label }) => label === undefined || label === value.type
  )
  // Мітка поза каталогом клієнта — новіша модель, як у пари рядка.
  if (kind === undefined)
    return typeof value.type === "string" ? UNKNOWN : fail()
  const parts = referenceParts(kind, value, fail)
  return kind.label === undefined ? parts : { type: kindRef(kind), ...parts }
}

/**
 * Encodes the cells of one list row: `fields` are the fields through references,
 * the values are exactly those of `fields`, and a hidden one holds `null`.
 */
export function encodeCells(
  fields: readonly CellColumn[],
  { values, hidden }: ReadCells
): WireReadCells {
  // Зайве поле: сервер порахував клітинок більше, ніж просить запит.
  if (Object.keys(values).length > fields.length)
    throw new WireEncodeError("cells")
  const out: WireReadCells = {
    values: Object.fromEntries(
      fields.flatMap(({ attribute, kinds }): [string, unknown][] => {
        const { name, column } = attribute
        if (!own(values, name)) throw new WireEncodeError(name)
        return kinds === undefined
          ? Object.entries(encodeColumns([attribute], values))
          : [[column, encodeReference(kinds, values[name], name)]]
      })
    ),
  }
  if (hidden !== undefined) {
    out.hidden = hidden.map((name) => {
      const field = fields.find(({ attribute }) => attribute.name === name)
      // Значення схованого поля видало б те, чого людині не видно.
      if (field === undefined || values[name] !== null)
        throw new WireEncodeError("cells.hidden")
      return field.attribute.column
    })
  }
  return out
}

/**
 * Decodes the cells of one list row. Strict as a group: the values are exactly
 * those of `fields`, a field with `kinds` is a {@link ReferenceCell} and never a
 * bare key, and a hidden field is one of them holding `null`. With
 * `options.strict` it also throws on a label the catalog does not know, as
 * {@link decodeRow}.
 */
export function decodeCells(
  fields: readonly CellColumn[],
  cells: WireReadCells,
  options: { strict?: boolean } = {}
): ReadCells {
  const columns = fields.map(({ attribute }) => attribute.column)
  const raw = exactColumns(cells.values, columns, "cells")
  const hidden = (cells.hidden ?? []).map((column) => {
    const field = fields.find(({ attribute }) => attribute.column === column)
    if (field === undefined || raw[column] !== null)
      throw new WireDecodeError("cells.hidden")
    return field.attribute.name
  })
  const values = fields.flatMap(({ attribute, kinds }): [string, unknown][] => {
    if (kinds === undefined)
      return Object.entries(decodeValues([attribute], raw, options))
    const value = decodeReference(
      kinds,
      raw[attribute.column],
      attribute.column
    )
    if (value === UNKNOWN && options.strict === true)
      throw new WireDecodeError(attribute.column)
    return [[attribute.name, value === UNKNOWN ? undefined : value]]
  })
  return {
    values: Object.fromEntries(values),
    ...(hidden.length === 0 ? {} : { hidden }),
  }
}
