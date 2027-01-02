import { UUID_TEXT } from "../schemas/value-type"
import type { CatalogEntry, CatalogEntryAttribute } from "./catalog"
import { CommandFailure, type CommandError, type ErrorPathKind } from "./errors"
import {
  enumPlace,
  fieldOrderRefusal,
  filterOperatorRefusal,
  type FilterFieldType,
} from "./filter-operators"
import { isPathName } from "./field-path"
import { HIDDEN_VALUE, nullsFirstOf } from "./keyset"
import {
  ORDER_BY_MAX,
  filterSchema,
  type Filter,
  type FilterCondition,
  type ObjectFilter,
  type OrderBy,
} from "./read"
import { canonical, compareForms, kindOf, type Kind } from "./same-field-value"
import { encodeItemValue, encodePair, type Encoded } from "./values"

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
  /**
   * NULL here is the lack of a number, not an empty value: no condition holds
   * over it, `isNull` and a negated one neither. A cell of a report without a
   * number is such.
   */
  readonly noNull?: true
}

/** Fields of one catalog entry by logical name. */
export type FieldInfo = ReadonlyMap<string, FieldDescriptor>

type Row = Readonly<Record<string, unknown>>

/**
 * The fields of a column list the evaluator and the comparator read — a
 * register source has no key or version of its own. Not memoized: the caller
 * keeps it.
 */
export function fieldInfoOfColumns(
  columns: readonly CatalogEntryAttribute[]
): Map<string, FieldDescriptor> {
  return new Map(
    columns.map((attribute) => [
      attribute.name,
      { type: attribute.type, attribute },
    ])
  )
}

/**
 * The fields of a catalog entry the evaluator and the comparator read: the
 * attributes, the key and the version. Not memoized: the caller keeps it.
 */
export function fieldInfoOf(entry: CatalogEntry): FieldInfo {
  const fields = fieldInfoOfColumns(entry.attributes)
  fields.set(entry.keyName, { type: "Key" })
  fields.set(entry.versionName, { type: "Version" })
  return fields
}

/** The sort language of the database with its collator. */
export interface FilterCollator {
  // Мова окремо від колатора: без колатора для неї браузер дає колатор своєї
  // мови, а регістр і тоді вміє згортати потрібною.
  readonly language: string
  readonly compare: (a: string, b: string) => number
}

/**
 * The collator of string comparisons, in filters and in `compareRows`, for the
 * sort language of the database (`docs/architecture/data-read.md` «Запит
 * читання»). `contains` and `startsWith` fold case by the same language.
 */
export function filterCollator(sortLanguage: string): FilterCollator {
  return {
    language: sortLanguage,
    compare: new Intl.Collator(sortLanguage).compare,
  }
}

// ---------------------------------------------------------------- значення

const isNullish = (value: unknown) => value === null || value === undefined

const utf8 = new TextEncoder()

/**
 * Рядки як у детермінованої колляції ICU бази: колатор, а на нічиїй — байти
 * UTF-8 (Postgres розв'язує нічию `strcmp`).
 */
function compareText(collator: FilterCollator, a: string, b: string): number {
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

/** Порівняння двох канонічних не-NULL значень одного поля. */
function compareValues(
  { attribute }: FieldDescriptor,
  kind: Kind,
  a: unknown,
  b: unknown,
  collator: FilterCollator
): number {
  if (kind === "name") {
    const values = attribute!.enumValues!
    return enumPlace(values, a) - enumPlace(values, b)
  }
  return kind === "text"
    ? compareText(collator, a as string, b as string)
    : compareForms(kind, a, b)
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
 * A filter value in the form the read builder binds: the codec of a write
 * ({@link encodeItemValue}) without the length of the column.
 */
// Довжина — межа запису. Умову вводить людина, і довший текст має визначену
// відповідь: такого значення не має жоден рядок.
export function encodeFilterValue(
  attribute: CatalogEntryAttribute,
  value: unknown,
  path: string,
  pathKind: ErrorPathKind
): Encoded<unknown> {
  const unbounded = { ...attribute, maxLength: undefined }
  return encodeItemValue(unbounded, value, path, pathKind)
}

/**
 * Одне не-NULL значення фільтра в канонічній формі; кодування — те саме, що
 * в будівника (`encodeFilterValue` і правила ключа та версії), тож значення,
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
  const encoded = encodeFilterValue(attribute, value, path, "structural")
  if ("error" in encoded || encoded.value === null) return refuse(path)
  // Перерахування кодується міткою бази, а порівнюється іменем.
  return canonical(kind, kind === "name" ? value : encoded.value)
}

function condition(
  node: FilterCondition,
  info: FieldInfo,
  collator: FilterCollator,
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
  if (op === "isNull")
    return (row) =>
      isNullish(row[name]) ? (field.noNull ? undefined : true) : false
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
    kind === "name" ? a === b : compareValues(field, kind, a, b, collator) === 0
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
    // Регістр згортає мова бази, як `lower` у Postgres: у `tr`, `az`, `lt`
    // `toLowerCase` дав би іншу множину.
    const text = (
      operand(field, kind, notNull(value, valuePath), valuePath) as string
    ).toLocaleLowerCase(collator.language)
    return (row) => {
      const v = rowValue(row)
      if (v === null) return undefined
      const lower = (v as string).toLocaleLowerCase(collator.language)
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
    return ORDERED[op](compareValues(field, kind, v, o, collator))
  }
}

/** Не ім'я жодного значення: його місце — після відомих. */
const UNKNOWN_NAME = Symbol("unknown value of an enumeration")

const ORDERED: Record<"lt" | "lte" | "gt" | "gte", (c: number) => boolean> = {
  lt: (c) => c < 0,
  lte: (c) => c <= 0,
  gt: (c) => c > 0,
  gte: (c) => c >= 0,
}

function compileNode(
  filter: Filter,
  info: FieldInfo,
  collator: FilterCollator,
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
 * `where`) and `reason` the server would give. A field through references and
 * `isHidden` are refused: a row alone does not carry what they ask. Not memoized:
 * the caller keeps the compiled test.
 */
export function compileFilter(
  filter: ObjectFilter,
  info: FieldInfo,
  collator: FilterCollator
): (row: Readonly<Record<string, unknown>>) => boolean {
  const parsed = filterSchema.safeParse(filter)
  if (!parsed.success) {
    const [issue] = parsed.error.issues
    return refuse(["where", ...(issue?.path ?? [])].map(String).join("."))
  }
  const predicate = compileNode(parsed.data, info, collator, "where")
  // NULL-результат — ні, як у `WHERE`.
  return (row) => predicate(row) === true
}

// ---------------------------------------------------------------- порядок

/** Як далеко стан від значень: порожнє, за ним «немає доступу». */
const farther = (x: unknown): number =>
  x === HIDDEN_VALUE ? 2 : x === null ? 1 : 0

/**
 * The row comparator of an `orderBy` (`docs/architecture/client-data.md` «Сесія
 * й рантайм», «Предикати»): the database order — strings by the collator with
 * UTF-8 bytes on a tie, `Numeric` by value, moments lexically; `nulls` as
 * `nullsFirstOf`; an enumeration by {@link enumPlace}, a value the catalog does
 * not know (an own key with `undefined`) after the known ones and never as
 * NULL; {@link HIDDEN_VALUE} of a path past NULL, farther from the values; the key last.
 * Refuses what the builder refuses to sort with
 * `command.invalid`.
 */
export function compareRows(
  orderBy: OrderBy,
  info: FieldInfo,
  keyName: string,
  collator: FilterCollator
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
    const refusal = fieldOrderRefusal(field.attribute ?? field)
    if (refusal !== undefined) refuse(path, refusal)
    const kind = kindOf(field)
    const own = (row: Row) => {
      const raw = row[entry.attribute]
      // Невідоме каталогу значення є, лише назвати його нічим: серед порожніх
      // воно стояло б не там, де його тримає сервер.
      if (
        kind === "name" &&
        raw === undefined &&
        Object.hasOwn(row, entry.attribute)
      )
        return UNKNOWN_NAME
      return isNullish(raw) ? null : canonical(kind, raw)
    }
    // Раз на порядок, а не на пару рядків: власне поле доступ має завжди, і за
    // чужий стан звичайний список не платить.
    const isPath = isPathName(entry.attribute)
    const value = isPath
      ? (row: Row) =>
          row[entry.attribute] === HIDDEN_VALUE ? HIDDEN_VALUE : own(row)
      : own
    return {
      value,
      isPath,
      field,
      kind,
      direction: entry.direction === "desc" ? -1 : 1,
      nullsFirst: nullsFirstOf(entry),
    }
  })
  return (a, b) => {
    for (const part of parts) {
      const x = part.value(a)
      const y = part.value(b)
      if (
        x === null ||
        y === null ||
        (part.isPath && (x === HIDDEN_VALUE || y === HIDDEN_VALUE))
      ) {
        if (x === y) continue
        // Місце NULL абсолютне: напрям його не перевертає; «немає доступу» — далі.
        return farther(x) > farther(y) === part.nullsFirst ? -1 : 1
      }
      const c = compareValues(part.field, part.kind, x, y, collator)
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
