import {
  encodeFilterValue,
  filterOperatorAllowed,
  scopeFieldOf,
  standardAttribute,
  type CatalogEntry,
  type CatalogEntryAttribute,
  type CatalogIndex,
  type Filter,
  type OrderBy,
} from "simetra/model"
import type { RowView } from "simetra/data/react"
import { scopeKeyCondition } from "../selected-scope"

/*
 * Правила швидкого вибору посилання (спека моделі інтерфейсу §5.10): чисті
 * функції без React. Запит цілі й суддя рядка беруть скоуп і позначку з одного
 * місця (`narrowing`), тож суддя не розходиться із запитом.
 */

/** The scope of an edited row: the name of its scope kind and the root key. */
export interface RowScope {
  readonly kind: string
  readonly value: string
}

/**
 * The scope of a row of `entry`: `null` — the object has no scope;
 * `undefined` — it has one, but the value is not known yet.
 */
// Два стани, а не один: з `null` пошук цілі йде без звуження, тож невідоме
// значення під ним показало б рядки чужих скоупів.
export function rowScopeOf(
  entry: CatalogEntry,
  key: string,
  values: Readonly<Record<string, unknown>>
): RowScope | null | undefined {
  if (entry.scopeKindId === undefined) return null
  const kind = entry.scopeKindName
  const field = scopeFieldOf(entry)
  if (kind === undefined || field === undefined) return undefined
  // Скоуп кореня — він сам: робочі значення ключа не змінюють.
  const value = field === entry.keyName ? key : values[field]
  return typeof value === "string" && value !== "" ? { kind, value } : undefined
}

const presentationOf = (
  target: CatalogEntry
): CatalogEntryAttribute | undefined =>
  target.attributes.find((a) => a.name === target.presentation?.attribute)

/**
 * The target of a reference that can be picked by typing; `undefined` when the
 * field only shows it: a reference without a single object target, a target
 * outside the catalog or one without a text presentation.
 */
export function pickableTarget(
  attribute: CatalogEntryAttribute,
  catalog: CatalogIndex
): CatalogEntry | undefined {
  if (attribute.ref === undefined) return undefined
  const target = catalog.byId.get(attribute.ref.object)
  if (target === undefined) return undefined
  const shown = presentationOf(target)
  if (shown === undefined || shown.load === "lazy") return undefined
  return filterOperatorAllowed(shown, "startsWith") ? target : undefined
}

/**
 * What to read of the target. `unknownScope` — the target must be narrowed by
 * the scope of the row, and that scope or the scope field of the target is not
 * known; `noMatches` — no stored value can start with the text. Neither sends
 * a request.
 */
export type RefQuery =
  | {
      readonly state: "query"
      readonly where?: Filter
      readonly orderBy: OrderBy
    }
  | { readonly state: "unknownScope" }
  | { readonly state: "noMatches" }

type Equality = {
  readonly attribute: string
  readonly op: "eq"
  readonly value: string | boolean
}

/** Звуження цілі скоупом рядка: умова, «не треба» чи «треба, а нічим». */
function scopeCondition(
  attribute: CatalogEntryAttribute,
  target: CatalogEntry,
  rowScope: RowScope | null | undefined
): Equality | "free" | "unknown" {
  if (target.scopeKindId === undefined) return "free"
  if (attribute.ref?.crossScope === true) return "free"
  if (rowScope === null) return "free"
  // Без імені виду цілі не сказати, чи він той самий: «не знаю» — не «інший».
  if (rowScope === undefined || target.scopeKindName === undefined) {
    return "unknown"
  }
  if (target.scopeKindName !== rowScope.kind) return "free"
  return scopeKeyCondition(target, rowScope.value) ?? "unknown"
}

/**
 * Умови цілі, що не залежать від тексту: скоуп і позначка; `undefined` —
 * звузити скоупом треба, а нічим.
 */
function narrowing(
  attribute: CatalogEntryAttribute,
  target: CatalogEntry,
  rowScope: RowScope | null | undefined
): Equality[] | undefined {
  const scope = scopeCondition(attribute, target, rowScope)
  if (scope === "unknown") return undefined
  const conditions = scope === "free" ? [] : [scope]
  const mark = standardAttribute(target, "deletionMark")
  if (mark !== undefined) {
    conditions.push({ attribute: mark.name, op: "eq", value: false })
  }
  return conditions
}

const DIGITS = /^\d+$/

/**
 * Збіг за повним кодом: людина в накладній часто знає саме його. Лише рівність —
 * її читає звичайний індекс коду, а початок коду без власної колонки пошуку
 * звів би й пошук за назвою до скану скоупу.
 */
function codeMatch(
  target: CatalogEntry,
  shown: CatalogEntryAttribute,
  text: string
): Filter | undefined {
  const code = standardAttribute(target, "code")
  if (code === undefined || target.search?.fields.includes(code.name) !== true)
    return undefined
  const attribute = code.name
  if (code.type !== "String") {
    if (!DIGITS.test(text)) return undefined
    const value = code.type === "Integer" ? Number(text) : text
    return "error" in encodeFilterValue(code, value, "where", "structural")
      ? undefined
      : { attribute, op: "eq", value }
  }
  // Автоматичний код доповнено нулями до довжини, а людина пам'ятає «1».
  const padded = DIGITS.test(text)
    ? text.padStart(code.maxLength ?? 0, "0")
    : text
  // Початок коду, який сам є представленням, уже шукають.
  const values = [...new Set([...(code === shown ? [] : [text]), padded])]
  return values.length === 1
    ? { attribute, op: "eq", value: values[0] }
    : { attribute, op: "in", value: values }
}

/**
 * The query of the matches of `text` among the rows of `target`, a target
 * {@link pickableTarget} gave for `attribute`: the presentation starts with it,
 * or it is the whole code. An empty text narrows nothing.
 */
export function refQuery(
  attribute: CatalogEntryAttribute,
  target: CatalogEntry,
  rowScope: RowScope | null | undefined,
  text: string
): RefQuery {
  const shown = presentationOf(target)
  if (shown === undefined) return { state: "noMatches" }
  const narrowed = narrowing(attribute, target, rowScope)
  if (narrowed === undefined) return { state: "unknownScope" }
  const conditions: Filter[] = [...narrowed]
  if (text !== "") {
    // Текст, якого база не зберігає, відхиляють і сервер, і обчислювач.
    if ("error" in encodeFilterValue(shown, text, "where", "structural")) {
      return { state: "noMatches" }
    }
    const starts: Filter = {
      attribute: shown.name,
      op: "startsWith",
      value: text,
    }
    const byCode = codeMatch(target, shown, text)
    conditions.push(byCode === undefined ? starts : { or: [starts, byCode] })
  }
  const [first, ...rest] = conditions
  return {
    state: "query",
    ...(first === undefined
      ? {}
      : { where: rest.length === 0 ? first : { and: conditions } }),
    orderBy: [{ attribute: shown.name, direction: "asc" }],
  }
}

/**
 * Whether a row of the target may be offered: it has values, and they still
 * meet the scope and the deletion mark of its {@link refQuery}. The text is
 * judged by the server only. The field asks it for every row of every
 * snapshot: a view keeps a row that left its filter in place.
 */
export function refRowTest(
  attribute: CatalogEntryAttribute,
  target: CatalogEntry,
  rowScope: RowScope | null | undefined
): (row: RowView) => boolean {
  const narrowed = narrowing(attribute, target, rowScope)
  return (row) =>
    narrowed !== undefined &&
    row.state !== "hidden" &&
    row.state !== "removed" &&
    narrowed.every((c) => row.values[c.attribute] === c.value)
}
