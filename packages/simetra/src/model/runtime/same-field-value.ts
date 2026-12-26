import { compareDecimals, normalDateTime } from "../schemas/value-type"
import type { CatalogEntryAttribute } from "./catalog"
import type { FilterFieldType } from "./filter-operators"
import { sameValue } from "./same-value"
import { encodeItemValue } from "./values"

/*
 * Канонічна форма значення поля й порівняння форм за типом — одне правило для
 * обчислювача фільтра (`filter-evaluator.ts`) і рівності значень поля. З
 * `simetra/model` форма не експортується: вона годиться лише значенню, яке вже
 * пройшло кодек, а на іншому каже «рівні».
 */

/** Як порівнюються значення поля. */
export type Kind =
  | "text"
  | "name"
  | "number"
  | "bigint"
  | "decimal"
  | "boolean"
  | "moment"
  | "lexical"
  | "pair"
  | "json"

export function kindOf(field: {
  readonly type: FilterFieldType
  readonly attribute?: CatalogEntryAttribute
}): Kind {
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
    case "Json":
    case "RichText":
      return "json"
    // Без `default`: новий тип мусить зупинити `tsc`, а не мовчки порівнятись
    // без регістру.
    case "UUID":
    case "Ref":
    case "Date":
    case "Bytes":
    case "Key":
    case "Parent":
    case "LineNumber":
    case "Raw":
      // Рядки фіксованої форми, де порядок кодових одиниць — порядок бази.
      return "lexical"
  }
}

interface Pair {
  readonly type: string
  readonly id: string
}

/**
 * Канонічна форма значення для порівняння: регістр UUID база не розрізняє,
 * момент — UTC фіксованої ширини. Перерахування й пара лишаються логічними
 * значеннями: мітки бази обчислювач не читає.
 */
export function canonical(kind: Kind, value: unknown): unknown {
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

const sign = (n: number) => (n < 0 ? -1 : n > 0 ? 1 : 0)

/**
 * Порівняння двох канонічних не-NULL значень одного поля. Рядків тут немає:
 * фільтр порівнює їх колатором бази, рівність значень — точно.
 */
export function compareForms(
  kind: Exclude<Kind, "text">,
  a: unknown,
  b: unknown
): number {
  switch (kind) {
    case "number":
      return sign((a as number) - (b as number))
    case "decimal":
      return compareDecimals(a as string, b as string)
    case "boolean":
      return Number(a) - Number(b)
    case "pair": {
      // Лише рівність: порядку таблиця не дає. Ім'я перерахування — теж, його
      // порядок дає `enumPlace`.
      const x = a as Pair
      const y = b as Pair
      return x.type === y.type && x.id === y.id ? 0 : 1
    }
    case "json":
      // Теж лише рівність: порядку таблиця не дає.
      return sameValue(a, b) ? 0 : 1
    default: {
      const x = a as string | bigint
      const y = b as string | bigint
      return x < y ? -1 : x > y ? 1 : 0
    }
  }
}

/** Рівність двох канонічних форм; `null` — елемент масиву без значення. */
function sameForm(kind: Kind, a: unknown, b: unknown): boolean {
  if (a === null || b === null) return a === b
  // Рядки — точно: колатор бази визнав би рівними різні введені тексти.
  return kind === "text" ? a === b : compareForms(kind, a, b) === 0
}

/**
 * Канонічні форми значення, яке прийняв кодек: масив — поелементно, решта —
 * одна форма. `undefined` — значення не цього типу.
 */
function formsOf(
  attribute: CatalogEntryAttribute,
  kind: Kind,
  value: unknown
): readonly unknown[] | undefined {
  const encoded = encodeItemValue(attribute, value, "", "structural")
  // Без цієї відмови порівняння форм сказало б «рівні» про нерозібране.
  if ("error" in encoded) return undefined
  // Перерахування й пара кодуються мітками бази, а порівнюються іменами.
  const source = kind === "name" || kind === "pair" ? value : encoded.value
  const items = attribute.array === true ? (source as unknown[]) : [source]
  return items.map((item) => (item === null ? null : canonical(kind, item)))
}

/**
 * Whether two values of a field are one value, by the type of the attribute.
 * `undefined` is `null`. Strings match exactly; `Numeric` and `BigInt` by
 * value (`"10"` is `"10.00"`); `DateTime` by the moment; `UUID`, `Ref`, the id
 * of a pair and `Bytes` ignore letter case; an enumeration by its logical
 * name; an array element by element, in order; `Json` and `RichText` by
 * structure, whatever the order of keys.
 *
 * A doubt is `false`: an unknown type and a value the codec
 * ({@link encodeItemValue}) refuses — a `Numeric` finer than the scale of its
 * column too — differ from everything, themselves included. It never throws.
 */
// Хибне «різні» лише покаже зайву відмінність, а хибне «рівні» мовчки
// загубило б введене.
export function sameFieldValue(
  attribute: CatalogEntryAttribute,
  a: unknown,
  b: unknown
): boolean {
  const left = a ?? null
  const right = b ?? null
  if (left === null || right === null) return left === right
  try {
    const kind = kindOf({ type: attribute.type, attribute })
    const x = formsOf(attribute, kind, left)
    const y = formsOf(attribute, kind, right)
    if (x === undefined || y === undefined) return false
    return (
      x.length === y.length && x.every((item, i) => sameForm(kind, item, y[i]))
    )
  } catch {
    // Геттер, що кидає, чи глибина понад стек: значення не порівняти.
    return false
  }
}
