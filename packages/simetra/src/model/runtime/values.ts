import {
  UUID_TEXT,
  isDate,
  isDateTime,
  isWithinType,
  normalDateTime,
} from "../schemas/value-type"
import type { CatalogEntryAttribute } from "./catalog"
import { dayInZone } from "./zoned-time"
import {
  LIMIT_REASONS,
  VALUE_REASONS,
  type CommandError,
  type ErrorPathKind,
} from "./errors"
import { jsonBytes } from "./limits"
import { checkRichText, richTextDepthOk } from "./rich-text"

/**
 * Кодування значень за спільною частиною запису каталогу:
 * вхід за логічними іменами перевіряється до бази — тип, межі, довжина,
 * точність, — щоб база не округлила й не обрізала його мовчки. Живе в T0, бо його
 * споживають і T3 (команди), і T2 (інструмент обслуговування прав): T2 не
 * може імпортувати T3.
 */

export type Encoded<T> = { value: T } | { error: CommandError }

const invalid = (
  path: string,
  pathKind: ErrorPathKind
): { error: CommandError } => ({
  error: { code: "command.invalid", path, pathKind },
})

// Рядок, який дає `bytea_output = hex`: кодоген теж читає `Bytes` рядком.
const BYTES_TEXT = /^\\x(?:[0-9a-fA-F]{2})*$/
export const INTEGER_TEXT = /^[+-]?\d+$/

/** Whether `value` is a non-negative safe integer: a count or a position. */
export const isNonNegativeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0

// `\u0000` і непарний сурогат: `text` і `jsonb` їх не зберігають, і база
// відмовила б сирою помилкою вже в транзакції.
const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
const storable = (text: string) =>
  !text.includes("\u0000") && !LONE_SURROGATE.test(text)

export function isPlainObject(
  value: unknown
): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

// `undefined` у `plainCopy` — значення, тож відмову обходу несе власна мітка.
const NO_COPY = Symbol("no copy")

/** Що обхід приймає листям і ключем; структуру (цикл, дірка, вид) судить він сам. */
interface CopyRule {
  /** Кожен масив і об'єкт копії заморожено: її віддають назовні живою. */
  readonly frozen: boolean
  readonly primitive: (value: unknown) => boolean
  readonly key: (key: string) => boolean
}

/** Копія дерева простих об'єктів і масивів або `NO_COPY`: часткової немає. */
function copyTree(
  value: unknown,
  rule: CopyRule,
  ancestors: Set<object>
): unknown {
  if (Object(value) !== value) return rule.primitive(value) ? value : NO_COPY
  if (typeof value !== "object" || value === null || ancestors.has(value)) {
    return NO_COPY
  }
  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      const copy: unknown[] = []
      for (let i = 0; i < value.length; i++) {
        if (!(i in value)) return NO_COPY
        const element = copyTree(value[i], rule, ancestors)
        if (element === NO_COPY) return NO_COPY
        copy.push(element)
      }
      return rule.frozen ? Object.freeze(copy) : copy
    }
    if (!isPlainObject(value) || Object.getOwnPropertySymbols(value).length) {
      return NO_COPY
    }
    const copy: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      if (!rule.key(key)) return NO_COPY
      const element = copyTree(item, rule, ancestors)
      if (element === NO_COPY) return NO_COPY
      // `defineProperty`: ключ `__proto__` з входу лишається даними.
      Object.defineProperty(copy, key, {
        value: element,
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
    return rule.frozen ? Object.freeze(copy) : copy
  } finally {
    ancestors.delete(value)
  }
}

const JSON_RULE: CopyRule = {
  frozen: false,
  primitive: (value) =>
    value === null ||
    typeof value === "boolean" ||
    (typeof value === "string" && storable(value)) ||
    (typeof value === "number" && Number.isFinite(value)),
  key: storable,
}

/**
 * Копія чистого JSON-значення; `undefined` — значення не JSON. Копія, а не
 * саме значення: `jsonb` не має `Map`, `Date`, `bigint`, `undefined`, і
 * `JSON.stringify` мовчки змінив би їх (`{}`, рядок, пропуск), а не відмовив.
 */
function pureJson(value: unknown): unknown {
  const copy = copyTree(value, JSON_RULE, new Set())
  return copy === NO_COPY ? undefined : copy
}

const PLAIN_RULE: CopyRule = {
  frozen: true,
  primitive: (value) => typeof value !== "symbol",
  key: () => true,
}

/**
 * A full copy of plain data, frozen at every level, or `undefined` when the
 * value has none; the value itself is not frozen. Plain
 * data is any primitive but a symbol (kept as it is, `Object.is`), an array
 * without holes and a plain object without symbol keys. A cycle, a `Date`, a
 * class instance, a function, a getter that throws and nesting past the stack
 * have no copy. It copies and does not judge: whether the value fits its
 * attribute is for {@link encodeItemValue}. Platform internal: the data writer
 * of `simetra/data` takes its input through it.
 */
export function plainCopy(value: unknown): { value: unknown } | undefined {
  try {
    const copy = copyTree(value, PLAIN_RULE, new Set())
    return copy === NO_COPY ? undefined : { value: copy }
  } catch {
    return undefined
  }
}

// Приватне поле класу, а не символ: копія `{ ...values }` не заморожена, і тип
// її приватного поля не переносить, тож мітки вона не має.
declare class Frozen {
  private readonly frozen: true
}

/**
 * Values frozen at every level: only {@link frozenValues} gives this type, and
 * a spread copy of such values loses it.
 */
export type FrozenValues = Readonly<Record<string, unknown>> & Frozen

/**
 * Freezes the values of a row at every level, in place: the caller owns them.
 * An object already frozen is not entered: a row built over a held one costs
 * only its new values, and whoever froze the object froze it at every level. Platform internal: every confirmed row and line
 * the client store takes is built through it.
 */
export function frozenValues(values: Record<string, unknown>): FrozenValues {
  // Стек, а не рекурсія: глибину значення `Json` задає відповідь.
  const open: object[] = [values]
  for (let next = open.pop(); next !== undefined; next = open.pop()) {
    if (Object.isFrozen(next)) continue
    Object.freeze(next)
    for (const item of Object.values(next))
      if (typeof item === "object" && item !== null) open.push(item as object)
  }
  return values as FrozenValues
}

/** Скаляр у форму `p_item`; `undefined` — значення не цього типу. */
function scalar(attribute: CatalogEntryAttribute, value: unknown): unknown {
  if (value === null) return null
  if (typeof value === "string" && !storable(value)) return undefined
  switch (attribute.type) {
    case "Integer":
    case "SmallInt":
      return typeof value === "number" &&
        isWithinType({ type: attribute.type }, value)
        ? value
        : undefined
    case "BigInt": {
      const text =
        typeof value === "bigint"
          ? String(value)
          : typeof value === "string"
            ? value
            : undefined
      // Рядок, а не число JSON: `jsonb` округлив би ціле понад 2^53.
      return text !== undefined &&
        INTEGER_TEXT.test(text) &&
        isWithinType({ type: "BigInt" }, text)
        ? text
        : undefined
    }
    case "Numeric":
      return typeof value === "string" &&
        isWithinType(
          {
            type: "Numeric",
            precision: attribute.precision,
            scale: attribute.scale,
          },
          value
        )
        ? value
        : undefined
    case "Boolean":
      return typeof value === "boolean" ? value : undefined
    case "String":
      return typeof value === "string" &&
        isWithinType({ type: "String", length: attribute.maxLength }, value)
        ? value
        : undefined
    case "Text":
      return typeof value === "string" ? value : undefined
    case "UUID":
      return typeof value === "string" && UUID_TEXT.test(value)
        ? value
        : undefined
    case "Ref":
      if (attribute.enumValues !== undefined) {
        // Мітку знає лише база: на вході — логічне ім'я значення.
        return attribute.enumValues.find((v) => v.name === value)?.label
      }
      return typeof value === "string" && UUID_TEXT.test(value)
        ? value
        : undefined
    case "Date":
      return typeof value === "string" && isDate(value) ? value : undefined
    case "DateTime":
      // Лише зі зсувом: момент без поясу база прочитала б у поясі сесії;
      // `isDateTime` тримає й правило дроту (рік 1–9999 в UTC).
      return typeof value === "string" && isDateTime(value) ? value : undefined
    case "Bytes":
      return typeof value === "string" && BYTES_TEXT.test(value)
        ? value
        : undefined
    // Тип `RichText` — чистий JSON; профіль перевіряє `encodeAttributeValue`,
    // бо його порядок з `maxBytes` — частина контракту відмови.
    case "Json":
    case "RichText":
      return pureJson(value)
    case "Raw":
      // Копія носія прав: її пише платформа, не вхід.
      return undefined
  }
}

/**
 * A polymorphic pair `{ type: "<Kind>.<Name>", id }` as the label and the id
 * of its two columns.
 */
export function encodePair(
  attribute: CatalogEntryAttribute,
  value: unknown,
  path: string,
  pathKind: ErrorPathKind
): Encoded<{ label: string | null; id: string | null }> {
  if (value === null) return { value: { label: null, id: null } }
  const targets = attribute.pair?.targets ?? []
  // Пару читає і `where` читання поза обгорткою `encodeItemValue`: геттер,
  // що кидає, чи відкликаний проксі — помилка входу, а не сирий виняток.
  try {
    if (!isPlainObject(value) || Object.keys(value).length !== 2) {
      return invalid(path, pathKind)
    }
    // Кожне поле читається раз: геттер не підмінить перевірене значення.
    const { id, type } = value
    if (typeof id !== "string" || !UUID_TEXT.test(id))
      return invalid(path, pathKind)
    const target = targets.find(
      (t) => `${t.object.kind}.${t.object.name}` === type
    )
    return target === undefined
      ? invalid(path, pathKind)
      : { value: { label: target.label, id } }
  } catch {
    return invalid(path, pathKind)
  }
}

/**
 * A logical value as JSON for `p_item` (`jsonb_populate_record`); a pair
 * yields both of its columns.
 */
export function encodeItemValue(
  attribute: CatalogEntryAttribute,
  value: unknown,
  path: string,
  pathKind: ErrorPathKind
): Encoded<unknown> {
  try {
    if (value === undefined) return invalid(path, pathKind)
    if (attribute.pair !== undefined) {
      const pair = encodePair(attribute, value, path, pathKind)
      if ("error" in pair) return pair
      return {
        value: {
          [attribute.pair.typeColumn]: pair.value.label,
          [attribute.column]: pair.value.id,
        },
      }
    }
    if (attribute.array === true && value !== null) {
      if (!Array.isArray(value)) return invalid(path, pathKind)
      const items: unknown[] = []
      for (let i = 0; i < value.length; i++) {
        const item = i in value ? scalar(attribute, value[i]) : undefined
        if (item === undefined) return invalid(`${path}.${i}`, pathKind)
        items.push(item)
      }
      return { value: items }
    }
    const item = scalar(attribute, value)
    return item === undefined ? invalid(path, pathKind) : { value: item }
  } catch {
    // Геттер, що кидає, чи відкликаний проксі: значення не прочитати.
    return invalid(path, pathKind)
  }
}

/**
 * The calendar day a command gave instead of a moment: `value` when the
 * attribute is `autotime` and the value is a real day `YYYY-MM-DD`, otherwise
 * `undefined`. Such a day is input only: it never reaches the column, the
 * database chooses the moment within it.
 */
export function dayWithoutTime(
  attribute: CatalogEntryAttribute,
  value: unknown
): string | undefined {
  return attribute.autotime === true &&
    typeof value === "string" &&
    isDate(value)
    ? value
    : undefined
}

/**
 * Whether `moment`, a value the server stores, is what it made of `sent`: a day
 * without a time ({@link dayWithoutTime}) stands for any moment of that day in
 * `zone`, the time zone of the project. Only for a value known to have been
 * sent as a day: the time a person typed or erased is an edit of its own, and
 * `sameFieldValue` keeps it one. A doubt is `false`; it never throws.
 */
export function isMomentOfSentDay(
  attribute: CatalogEntryAttribute,
  sent: unknown,
  moment: unknown,
  zone: string
): boolean {
  const day = dayWithoutTime(attribute, sent)
  if (day === undefined || typeof moment !== "string") return false
  try {
    return dayInZone(moment, zone) === day
  } catch {
    return false
  }
}

/**
 * {@link encodeItemValue} for a value a command writes: an `autotime` attribute
 * also takes a day without a time ({@link dayWithoutTime}), as it is. A value
 * that is compared, not written (`expectedValues`, a filter), never does.
 */
// Окремо від `encodeItemValue`: день у порівнянні чи в умові база прочитала б
// як північ поясу сесії.
export function encodeWrittenValue(
  attribute: CatalogEntryAttribute,
  value: unknown,
  path: string,
  pathKind: ErrorPathKind
): Encoded<unknown> {
  const day = dayWithoutTime(attribute, value)
  return day === undefined
    ? encodeItemValue(attribute, value, path, pathKind)
    : { value: day }
}

// Число з дробом без експоненти: вхід `Numeric` рядком уже пройшов `scalar`.
const DECIMAL_PARTS = /^([+-]?)0*(\d*)(?:\.(\d*))?$/

/**
 * Верхня межа рядка, яким база віддасть `Numeric(p, s)`: знак, ціла частина
 * без провідних нулів, крапка й рівно `s` дробових цифр (масштаб типу, а не
 * входу). Дробових цифр понад `s` база округлює, і перенос може додати цілу
 * цифру — вона входить у межу.
 */
function numericWire(text: string, scale: number): string {
  const match = DECIMAL_PARTS.exec(text)
  if (match === null) return text
  const [, sign = "", whole = "", fraction = ""] = match
  const carry = fraction.length > scale ? "0" : ""
  const integer = carry + (whole === "" ? "0" : whole)
  return scale > 0
    ? `${sign === "-" ? "-" : ""}${integer}.${"0".repeat(scale)}`
    : `${sign === "-" ? "-" : ""}${integer}`
}

/**
 * Значення в тій формі, якою воно піде дротом, — лише для міри `maxBytes`.
 * `maxBytes` і бюджет рядка — одна міра, `jsonBytes` форми передачі;
 * без цього масив `Numeric(20, 10)` з `"0"` пройшов би межу входу, а дротом
 * виріс би вчетверо, і межа рядка компілятора не була б верхньою.
 */
function wireMeasure(
  attribute: CatalogEntryAttribute,
  value: unknown
): unknown {
  let wire: ((text: string) => string) | undefined
  if (attribute.type === "DateTime") {
    wire = (text) => normalDateTime(text) ?? text
  } else if (attribute.type === "Numeric" && attribute.scale !== undefined) {
    const { scale } = attribute
    wire = (text) => numericWire(text, scale)
  }
  if (wire === undefined) return value
  const one = (item: unknown) => (typeof item === "string" ? wire(item) : item)
  return Array.isArray(value) ? value.map(one) : one(value)
}

// Запис `String(n)` скінченного числа: та сама форма, що в `JSON.stringify`.
const NUMBER_TEXT = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/

/**
 * Ширина числа, яким його друкує `jsonb` (`numeric_out`): десятковий запис
 * без експоненти, масштаб — дробові цифри мантиси мінус показник. Довжина
 * рахується, а не будується рядок: `1e300` дав би 301 знак лише для міри.
 * `String(-0)` — `"0"`: від'ємного нуля `numeric` не має.
 */
function jsonbNumberWidth(value: number): number {
  const text = String(value)
  const match = NUMBER_TEXT.exec(text)
  if (match === null) return text.length
  const [, sign = "", whole = "", fraction = "", exponent = "0"] = match
  const shift = Number(exponent)
  const integer = Math.max(1, whole.length + shift)
  const scale = Math.max(0, fraction.length - shift)
  return sign.length + integer + (scale > 0 ? 1 + scale : 0)
}

/** Скільки байтів `jsonb` додає числам значення понад `JSON.stringify`. */
function jsonbNumbersSurplus(value: unknown): number {
  if (typeof value === "number") {
    return jsonbNumberWidth(value) - String(value).length
  }
  if (Array.isArray(value)) {
    return value.reduce<number>((sum, v) => sum + jsonbNumbersSurplus(v), 0)
  }
  if (isPlainObject(value)) {
    return Object.values(value).reduce<number>(
      (sum, v) => sum + jsonbNumbersSurplus(v),
      0
    )
  }
  return 0
}

/**
 * Байти значення у формі передачі — міра `maxBytes` (одна з бюджетом
 * рядка). Числа `Json` — шириною друку `jsonb`: без цього вхід `1e300` (6
 * байтів) база друкує 301 цифрою, і рядок, записаний у межах `maxBytes`,
 * назавжди відповідав би `response-too-large` — отруєний для кожного читача.
 */
function wireBytes(attribute: CatalogEntryAttribute, value: unknown): number {
  const bytes = jsonBytes(wireMeasure(attribute, value))
  return attribute.type === "Json" || attribute.type === "RichText"
    ? bytes + jsonbNumbersSurplus(value)
    : bytes
}

/** What {@link encodeAttributeValue} checks beyond the value's type. */
export interface EncodeValueOptions {
  /**
   * Refuse a value over its attribute's `maxBytes` (`reason: "too-large"`).
   * Only command input sets it: a stored value over the limit still reads.
   */
  maxBytes?: boolean
  /**
   * `false` — skip the `RichText` profile (on by default). Only a value
   * compared with the stored one, never written, skips it (`expectedValues`):
   * a stored document outside the profile would block it otherwise.
   */
  profile?: boolean
  /**
   * Accept a day without a time for an `autotime` attribute
   * ({@link dayWithoutTime}); the caller must not send it to the column. Off by
   * default.
   */
  day?: boolean
  /**
   * Accept `null` on a `NOT NULL` column with a default: a form holds an erased
   * value that no command writes yet. Off by default.
   */
  erased?: boolean
}

const refused = (
  path: string,
  pathKind: ErrorPathKind,
  reason: string
): { error: CommandError } => ({
  error: { code: "command.invalid", path, pathKind, reason },
})

/**
 * The check of one attribute value of command input, the one point every
 * write path goes through: the type (`encodeItemValue`), an explicit `null`
 * on a `NOT NULL` column with a default, `maxBytes` and the `RichText`
 * profile. For `RichText` the order is: the type, the depth bound
 * (`rich-text-profile`), `maxBytes` (`too-large`), the rest of the profile
 * (`rich-text-profile`).
 */
export function encodeAttributeValue(
  attribute: CatalogEntryAttribute,
  value: unknown,
  path: string,
  pathKind: ErrorPathKind,
  options: EncodeValueOptions = {}
): Encoded<unknown> {
  const {
    maxBytes = false,
    profile = true,
    day = false,
    erased = false,
  } = options
  // Колонка NOT NULL з типовим значенням (`required` хибне): явний `null`
  // відхиляє команда, а не база — клієнт бачить `command.invalid` зі шляхом.
  // Пропущене значення лишається за типовим.
  if (
    value === null &&
    attribute.notNull === true &&
    !attribute.required &&
    !erased
  ) {
    return invalid(path, pathKind)
  }
  const encoded = (day ? encodeWrittenValue : encodeItemValue)(
    attribute,
    value,
    path,
    pathKind
  )
  if ("error" in encoded) return encoded
  // Перевіряється копія `pureJson`, а не вхід: геттер не підмінить
  // перевірене значення.
  const rich = attribute.type === "RichText" && encoded.value !== null
  // Межа глибини — до міри й незалежно від `profile`: рекурсивні міри
  // `wireBytes` поза `try` на глибокому документі переповнили б стек, а
  // `expectedValues` теж міряється.
  if (rich && !richTextDepthOk(encoded.value)) {
    return refused(path, pathKind, VALUE_REASONS.richTextProfile)
  }
  // Міра — закодоване значення форми передачі, та сама, якою бюджет
  // відповіді рахує рядок: межа входу й межа читання не розходяться.
  // Масив міряється цілком.
  if (
    maxBytes &&
    attribute.maxBytes !== undefined &&
    wireBytes(attribute, encoded.value) > attribute.maxBytes
  ) {
    return refused(path, pathKind, LIMIT_REASONS.tooLarge)
  }
  if (rich && profile && !checkRichText(encoded.value).ok) {
    return refused(path, pathKind, VALUE_REASONS.richTextProfile)
  }
  return encoded
}

/**
 * Options of {@link encodeAttributes}: who may write and how errors are named.
 * Generic over the attribute type, so `allowed` may read the caller's
 * catalog (runtime or shared).
 */
export interface EncodeAttributesOptions<
  A extends CatalogEntryAttribute = CatalogEntryAttribute,
> {
  /** Чи пише вхід реквізит: грант вставки чи оновлення. */
  allowed: (attribute: A) => boolean
  /** Логічні імена, які примушує платформа (ключ, скоуп, користувач учасника). */
  forced?: readonly string[]
  /**
   * Шлях самого контейнера: відмова, коли він не простий об'єкт. Контейнер
   * без реквізиту — завжди `structural`.
   */
  path: string
  /** Вид шляху реквізиту й невідомого ключа (контейнер — `structural`). */
  pathKind: ErrorPathKind
  /** Префікс шляху реквізиту й невідомого ключа. */
  prefix: string
  /** Ключ рядка ТЧ: його пише викликач, а не обхід. */
  rowKey?: string
  /**
   * Refuse a value over its attribute's `maxBytes` (`reason: "too-large"`).
   * Only command input sets it: a stored value over the limit still reads.
   */
  maxBytes?: true
  /** `false` — skip the `RichText` profile; see {@link EncodeValueOptions}. */
  profile?: false
  /** Accept a day without a time; see {@link EncodeValueOptions}. */
  day?: true
  /** Accept an erased value; see {@link EncodeValueOptions}. */
  erased?: boolean
}

/**
 * Один обхід реквізитів значень: шапка операції, рядок ТЧ,
 * `creatorMember` і `member` інструмента обслуговування кодуються тут, тож
 * шляхи не розходяться. `values` — простий об'єкт, де кожен ключ — реквізит
 * каталогу, дозволений `allowed` і не примушений. Результат — фізичні
 * колонки → значення для `jsonb_populate_record`. Перша помилка:
 * реквізити — за порядком каталогу, невідомі ключі — після них, за порядком
 * входу.
 */
export function encodeAttributes<A extends CatalogEntryAttribute>(
  attributes: readonly A[],
  values: unknown,
  options: EncodeAttributesOptions<A>
): { columns: Record<string, unknown> } | { error: CommandError } {
  const {
    allowed,
    forced = [],
    path,
    pathKind,
    prefix,
    rowKey,
    maxBytes,
    profile,
    day,
    erased,
  } = options
  let keys: Set<string>
  try {
    if (!isPlainObject(values)) return invalid(path, "structural")
    keys = new Set(Object.keys(values))
  } catch {
    // Відкликаний проксі: ключів не прочитати.
    return invalid(path, "structural")
  }
  if (rowKey !== undefined) keys.delete(rowKey)
  const source = values as Record<string, unknown>
  const columns: Record<string, unknown> = {}
  for (const attribute of attributes) {
    if (!keys.delete(attribute.name)) continue
    const at = `${prefix}${attribute.name}`
    if (!allowed(attribute) || forced.includes(attribute.name)) {
      return invalid(at, pathKind)
    }
    let value: unknown
    try {
      value = source[attribute.name]
    } catch {
      return invalid(at, pathKind)
    }
    const encoded = encodeAttributeValue(attribute, value, at, pathKind, {
      maxBytes,
      profile,
      day,
      erased,
    })
    if ("error" in encoded) return encoded
    if (attribute.pair !== undefined) {
      Object.assign(columns, encoded.value)
    } else {
      columns[attribute.column] = encoded.value
    }
  }
  const [unknown] = keys
  return unknown === undefined
    ? { columns }
    : invalid(`${prefix}${unknown}`, pathKind)
}
