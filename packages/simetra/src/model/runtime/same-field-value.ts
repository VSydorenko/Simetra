import { compareDecimals, normalDateTime } from "../schemas/value-type"
import type { CatalogEntryAttribute } from "./catalog"
import type { FilterFieldType } from "./filter-operators"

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
