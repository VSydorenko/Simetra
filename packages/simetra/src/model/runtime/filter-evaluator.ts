import { UUID_TEXT, normalDateTime } from "../schemas/value-type"
import type { CatalogEntry, CatalogEntryAttribute } from "./catalog"
import { CommandFailure, type CommandError } from "./errors"
import { filterOperatorRefusal, type FilterFieldType } from "./filter-operators"
import { nullsFirstOf } from "./keyset"
import {
  ORDER_BY_MAX,
  filterSchema,
  type Filter,
  type FilterCondition,
  type OrderBy,
} from "./read"
import { encodeItemValue, encodePair } from "./values"

/*
 * Обчислювач фільтра в JS (`docs/architecture/client-data.md` «Сесія й рантайм»,
 * «Предикати»): та сама множина, що в будівника T3 (`server/read-filter.ts`), —
 * ті самі перевірки в тому самому порядку, те саме кодування значення й
 * тризначна логіка SQL. Чиста функція T0: її тримають ядро даних і модель
 * інтерфейсу.
 */

/** What the evaluator knows of one field. */
export interface FieldDescriptor {
  readonly type: FilterFieldType
  /** The catalog attribute; absent for the key and the version. */
  readonly attribute?: CatalogEntryAttribute
}

/** Fields of one catalog entry by logical name. */
export type FieldInfo = ReadonlyMap<string, FieldDescriptor>

type Row = Readonly<Record<string, unknown>>

/**
 * The fields of a catalog entry the evaluator and the comparator read: the
 * attributes, the key and the version. Not memoized: the caller keeps it.
 */
export function fieldInfoOf(entry: CatalogEntry): FieldInfo {
  const fields = new Map<string, FieldDescriptor>()
  for (const attribute of entry.attributes) {
    fields.set(attribute.name, { type: attribute.type, attribute })
  }
  fields.set(entry.keyName, { type: "Key" })
  fields.set(entry.versionName, { type: "Version" })
  return fields
}

/**
 * The collator of string comparisons, in filters and in `compareRows`: the
 * database collation locale (`docs/architecture/data-read.md` «Запит читання»).
 */
export function filterCollator(): Intl.Collator {
  return new Intl.Collator("en-US")
}

// ---------------------------------------------------------------- значення

/** Як порівнюються значення поля. */
type Kind =
  | "text"
  | "name"
  | "number"
  | "bigint"
  | "decimal"
  | "boolean"
  | "moment"
  | "lexical"
  | "pair"

function kindOf(field: FieldDescriptor): Kind {
  if (field.attribute?.enumValues !== undefined) return "name"
  if (field.attribute?.pair !== undefined) return "pair"
  switch (field.type) {
    case "String":
    case "Text":
      return "text"
    case "Integer":
    case "SmallInt":
    case "Version":
      return "number"
    case "BigInt":
      return "bigint"
    case "Numeric":
      return "decimal"
    case "Boolean":
      return "boolean"
    case "DateTime":
      return "moment"
    default:
      // Решта з порядком чи рівністю — рядки фіксованої форми, де порядок
      // кодових одиниць — порядок бази.
      return "lexical"
  }
}

interface Pair {
  readonly type: string
  readonly id: string
}

const isNullish = (value: unknown) => value === null || value === undefined

/**
 * Канонічна форма значення для порівняння: регістр UUID база не розрізняє,
 * момент — UTC фіксованої ширини. Перерахування й пара лишаються логічними
 * значеннями: мітки бази обчислювач не читає.
 */
function canonical(kind: Kind, value: unknown): unknown {
  switch (kind) {
    case "pair": {
      const { type, id } = value as Pair
      return { type, id: id.toLowerCase() }
    }
    case "bigint":
      return BigInt(value as string | bigint)
    case "moment":
      return normalDateTime(value as string) ?? value
    case "lexical":
      return (value as string).toLowerCase()
    default:
      return value
  }
}

const utf8 = new TextEncoder()

/**
 * Рядки як у детермінованої колляції ICU бази: колатор, а на нічиїй — байти
 * UTF-8 (Postgres розв'язує нічию `strcmp`).
 */
function compareText(collator: Intl.Collator, a: string, b: string): number {
  if (a === b) return 0
  const c = collator.compare(a, b)
  if (c !== 0) return c
  const x = utf8.encode(a)
  const y = utf8.encode(b)
  const n = Math.min(x.length, y.length)
  for (let i = 0; i < n; i++) {
    if (x[i] !== y[i]) return x[i]! - y[i]!
  }
  return x.length - y.length
}

const DECIMAL = /^([+-]?)(\d*)(?:\.(\d*))?$/

/** Десятковий рядок: знак, ціла частина без провідних нулів, дріб без хвостових. */
function decimalParts(
  text: string
): [sign: number, whole: string, fraction: string] {
  const [, sign = "", rawWhole = "", rawFraction = ""] =
    DECIMAL.exec(text) ?? []
  const whole = rawWhole.replace(/^0+/, "")
  const fraction = rawFraction.replace(/0+$/, "")
  if (whole === "" && fraction === "") return [0, "", ""]
  return [sign === "-" ? -1 : 1, whole, fraction]
}

/** Точне порівняння десяткових рядків `Numeric`: `"10"` більше за `"9"`, `"10.00"` дорівнює `"10"`. */
function compareDecimal(a: string, b: string): number {
  const [sa, wa, fa] = decimalParts(a)
  const [sb, wb, fb] = decimalParts(b)
  if (sa !== sb) return sa - sb
  let c = wa.length - wb.length
  if (c === 0) c = wa < wb ? -1 : wa > wb ? 1 : 0
  if (c === 0) {
    const width = Math.max(fa.length, fb.length)
    const x = fa.padEnd(width, "0")
    const y = fb.padEnd(width, "0")
    c = x < y ? -1 : x > y ? 1 : 0
  }
  return c * sa
}

const sign = (n: number) => (n < 0 ? -1 : n > 0 ? 1 : 0)

/** Порівняння двох канонічних не-NULL значень одного поля. */
function compareValues(
  kind: Kind,
  a: unknown,
  b: unknown,
  collator: Intl.Collator
): number {
  switch (kind) {
    case "text":
      return compareText(collator, a as string, b as string)
    case "number":
      return sign((a as number) - (b as number))
    case "decimal":
      return compareDecimal(a as string, b as string)
    case "boolean":
      return Number(a) - Number(b)
    case "pair": {
      // Пара й ім'я перерахування — лише рівність: порядку таблиця не дає.
      const x = a as Pair
      const y = b as Pair
      return x.type === y.type && x.id === y.id ? 0 : 1
    }
    default: {
      const x = a as string | bigint
      const y = b as string | bigint
      return x < y ? -1 : x > y ? 1 : 0
    }
  }
}

// ---------------------------------------------------------------- відмови

const refuse = (path: string, reason?: string): never => {
  const error: CommandError = {
    code: "command.invalid",
    path,
    // Шляхи фільтра й порядку — голови запиту читання.
    pathKind: "structural",
    ...(reason === undefined ? {} : { reason }),
  }
  throw new CommandFailure(error)
}

// ---------------------------------------------------------------- предикат

// Тризначна логіка SQL: `undefined` — NULL-результат.
type Truth = boolean | undefined
type Predicate = (row: Row) => Truth

/**
 * Одне не-NULL значення фільтра в канонічній формі; кодування — те саме, що
 * в будівника (`encodeItemValue` і правила ключа та версії), тож значення,
 * яке відхилив би сервер, відхиляє й обчислювач.
 */
function operand(
  field: FieldDescriptor,
  kind: Kind,
  value: unknown,
  path: string
): unknown {
  if (field.type === "Key") {
    return typeof value === "string" && UUID_TEXT.test(value)
      ? value.toLowerCase()
      : refuse(path)
  }
  if (field.type === "Version") {
    return Number.isSafeInteger(value) ? value : refuse(path)
  }
  const attribute = field.attribute!
  if (kind === "pair") {
    const pair = encodePair(attribute, value, path, "structural")
    return "error" in pair ? refuse(path) : canonical(kind, value)
  }
  const encoded = encodeItemValue(attribute, value, path, "structural")
  if ("error" in encoded || encoded.value === null) return refuse(path)
  // Перерахування кодується міткою бази, а порівнюється іменем.
  return canonical(kind, kind === "name" ? value : encoded.value)
}

function condition(
  node: FilterCondition,
  info: FieldInfo,
  collator: Intl.Collator,
  path: string
): Predicate {
  const name = node.attribute
  const field = info.get(name) ?? refuse(`${path}.attribute`)
  if (field.attribute?.load === "lazy") refuse(`${path}.attribute`, "lazy")
  const { op, value } = node
  // Реквізит несе й ознаку масиву; ключ і версія — лише тип.
  const refusal = filterOperatorRefusal(field.attribute ?? field, op)
  if (refusal !== undefined) refuse(`${path}.op`, refusal)
  const kind = kindOf(field)
  const valuePath = `${path}.value`
  if (op === "isNull") return (row) => isNullish(row[name])
  // `= NULL` у SQL мовчки дав би порожню множину: будівник відмовляє (В5).
  const notNull = (item: unknown, at: string, reason?: string) => {
    if (item === null) refuse(at, reason)
    return item
  }
  const rowValue = (row: Row): unknown => {
    const raw = row[name]
    return isNullish(raw) ? null : canonical(kind, raw)
  }
  const equals = (a: unknown, b: unknown) =>
    kind === "name" ? a === b : compareValues(kind, a, b, collator) === 0
  if (op === "in") {
    const items = (value as unknown[]).map((item, i) =>
      notNull(item, `${valuePath}.${i}`, "use-isNull")
    )
    const operands = items.map((item, i) =>
      operand(field, kind, item, `${valuePath}.${i}`)
    )
    return (row) => {
      const v = rowValue(row)
      return v === null ? undefined : operands.some((o) => equals(v, o))
    }
  }
  if (op === "contains" || op === "startsWith") {
    // Буквальний підрядок: для `contains` будівник екранує `%`, `_` і `\` у
    // шаблоні `ILIKE`; `startsWith` іде як `starts_with` без шаблону
    // (`docs/architecture/data-read.md` «Запит читання»).
    const text = (
      operand(field, kind, notNull(value, valuePath), valuePath) as string
    ).toLowerCase()
    return (row) => {
      const v = rowValue(row)
      if (v === null) return undefined
      const lower = (v as string).toLowerCase()
      return op === "contains" ? lower.includes(text) : lower.startsWith(text)
    }
  }
  notNull(
    value,
    valuePath,
    op === "eq" || op === "ne" ? "use-isNull" : undefined
  )
  const o = operand(field, kind, value, valuePath)
  return (row) => {
    const v = rowValue(row)
    if (v === null) return undefined
    if (op === "eq") return equals(v, o)
    if (op === "ne") return !equals(v, o)
    return ORDERED[op](compareValues(kind, v, o, collator))
  }
}

const ORDERED: Record<"lt" | "lte" | "gt" | "gte", (c: number) => boolean> = {
  lt: (c) => c < 0,
  lte: (c) => c <= 0,
  gt: (c) => c > 0,
  gte: (c) => c >= 0,
}

function compileNode(
  filter: Filter,
  info: FieldInfo,
  collator: Intl.Collator,
  path: string
): Predicate {
  if ("not" in filter) {
    const inner = compileNode(filter.not, info, collator, `${path}.not`)
    return (row) => {
      const t = inner(row)
      return t === undefined ? undefined : !t
    }
  }
  if ("and" in filter || "or" in filter) {
    const [key, children] =
      "and" in filter
        ? (["and", filter.and] as const)
        : (["or", filter.or] as const)
    const parts = children.map((child, i) =>
      compileNode(child, info, collator, `${path}.${key}.${i}`)
    )
    // Логіка Кліні: домінує `false` для `and`, `true` для `or`; інакше NULL
    // перемагає.
    const dominant = key === "or"
    return (row) => {
      let result: Truth = !dominant
      for (const part of parts) {
        const t = part(row)
        if (t === dominant) return dominant
        if (t === undefined) result = undefined
      }
      return result
    }
  }
  return condition(filter, info, collator, path)
}

/**
 * Checks a filter against the fields and compiles it into a row test with the
 * semantics of the server read builder: SQL three-valued logic, the collator
 * for string order with UTF-8 bytes on a tie. Every refusal comes here, before
 * any row, as `CommandFailure` `command.invalid` with the `path` (rooted at
 * `where`) and `reason` the server would give. Not memoized: the caller keeps
 * the compiled test.
 */
export function compileFilter(
  filter: Filter,
  info: FieldInfo,
  collator: Intl.Collator
): (row: Readonly<Record<string, unknown>>) => boolean {
  const parsed = filterSchema.safeParse(filter)
  if (!parsed.success) {
    const [issue] = parsed.error.issues
    refuse(["where", ...(issue?.path ?? [])].map(String).join("."))
  }
  const predicate = compileNode(filter, info, collator, "where")
  // NULL-результат — ні, як у `WHERE`.
  return (row) => predicate(row) === true
}

// ---------------------------------------------------------------- порядок

/**
 * The row comparator of an `orderBy` (`docs/architecture/client-data.md` «Сесія
 * й рантайм», «Предикати»): the database order — strings by the collator with
 * UTF-8 bytes on a tie, `Numeric` by value, moments lexically; `nulls` as
 * `nullsFirstOf`; the key last. Refuses what the builder refuses to sort with
 * `command.invalid`.
 */
export function compareRows(
  orderBy: OrderBy,
  info: FieldInfo,
  keyName: string,
  collator: Intl.Collator
): (
  a: Readonly<Record<string, unknown>>,
  b: Readonly<Record<string, unknown>>
) => number {
  const keyAt = orderBy.findIndex((e) => e.attribute === keyName)
  if (keyAt !== -1 && keyAt !== orderBy.length - 1) refuse(`orderBy.${keyAt}`)
  if (orderBy.length - (keyAt === -1 ? 0 : 1) > ORDER_BY_MAX) refuse("orderBy")
  const entries: OrderBy =
    keyAt === -1
      ? [...orderBy, { attribute: keyName, direction: "asc" }]
      : orderBy
  const parts = entries.map((entry, i) => {
    const path = `orderBy.${i}.attribute`
    const field =
      info.get(entry.attribute) ??
      (entry.attribute === keyName ? { type: "Key" as const } : refuse(path))
    if (field.attribute?.load === "lazy") refuse(path, "lazy")
    // Keyset-умова сторінки порівнює за полями `orderBy` через `lt`.
    const refusal = filterOperatorRefusal(field.attribute ?? field, "lt")
    if (refusal !== undefined) refuse(path, refusal)
    const kind = kindOf(field)
    const value = (row: Row) => {
      const raw = row[entry.attribute]
      return isNullish(raw) ? null : canonical(kind, raw)
    }
    return {
      value,
      kind,
      direction: entry.direction === "desc" ? -1 : 1,
      nullsFirst: nullsFirstOf(entry),
    }
  })
  return (a, b) => {
    for (const part of parts) {
      const x = part.value(a)
      const y = part.value(b)
      if (x === null || y === null) {
        if (x === null && y === null) continue
        // Місце NULL абсолютне: напрям його не перевертає.
        return (x === null) === part.nullsFirst ? -1 : 1
      }
      const c = compareValues(part.kind, x, y, collator)
      if (c !== 0) return c * part.direction
    }
    return 0
  }
}

/**
 * Whether a field of the catalog entry may hold NULL: a column without NOT NULL
 * does. Reads the column fact `notNull`, not `required` ("required on insert":
 * a NOT NULL column with a DEFAULT is not required, yet holds no NULL). The
 * keyset condition takes `isNull` branches only for nullable fields
 * (`docs/architecture/client-data.md` «Публічний API читання»).
 */
export function nullableOf(info: FieldInfo): (name: string) => boolean {
  return (name) => {
    const attribute = info.get(name)?.attribute
    return attribute !== undefined && attribute.notNull !== true
  }
}
