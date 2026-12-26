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
import { numberMatch } from "./number-match"

/*
 * Правила швидкого вибору посилання (спека моделі інтерфейсу §5.10): чисті
 * функції без React. Запит цілі й суддя рядка беруть усі умови, крім тексту, з
 * одного місця (`narrowing`), тож суддя не розходиться із запитом.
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

/** The record a reference field fills, with the values being entered. */
export interface EditedRecord {
  /** The key of the record; absent for a new record and for a line. */
  readonly key?: string | undefined
  /** The working values: of the record, or of the line the field stands in. */
  readonly values: Readonly<Record<string, unknown>>
  /** For a line: the working values of the header of its record. */
  readonly header?: Readonly<Record<string, unknown>> | undefined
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
  return target !== undefined && foundByTyping(target) ? target : undefined
}

/** Whether the rows of `target` have a name {@link textMatch} can search. */
export function foundByTyping(target: CatalogEntry): boolean {
  const shown = presentationOf(target)
  return (
    shown !== undefined &&
    shown.load !== "lazy" &&
    filterOperatorAllowed(shown, "startsWith")
  )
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

/** A condition on a row of the target that does not depend on the typed text. */
export interface TargetCondition {
  readonly attribute: string
  readonly op: "eq" | "ne"
  /** `{ type, id }` — of a reference to several kinds. */
  readonly value:
    string | boolean | { readonly type: string; readonly id: string }
}

/** The filter of the conditions together; `undefined` — there are none. */
export function whereOf(conditions: readonly Filter[]): Filter | undefined {
  const [first, ...rest] = conditions
  return rest.length === 0 ? first : { and: [...conditions] }
}

/** What a new row has to open with to meet the conditions. */
export const valuesOf = (
  conditions: readonly TargetCondition[]
): Readonly<Record<string, unknown>> =>
  Object.fromEntries(
    conditions.flatMap(({ attribute, op, value }) =>
      op === "eq" ? [[attribute, value]] : []
    )
  )

/** The rows whose reference `attribute` names the row `id` of `object`. */
export const linkCondition = (
  attribute: CatalogEntryAttribute,
  object: string,
  id: string
): TargetCondition => ({
  attribute: attribute.name,
  op: "eq",
  value: attribute.pair === undefined ? id : { type: object, id },
})

/**
 * The scope the target shares with the edited row; `undefined` — the row does
 * not say it.
 */
export function sharedScope(
  attribute: CatalogEntryAttribute,
  target: CatalogEntry,
  rowScope: RowScope | null | undefined
): string | undefined {
  return attribute.ref?.crossScope !== true &&
    rowScope?.kind === target.scopeKindName
    ? rowScope?.value
    : undefined
}

/** Звуження цілі скоупом рядка: умова, «не треба» чи «треба, а нічим». */
function scopeCondition(
  attribute: CatalogEntryAttribute,
  target: CatalogEntry,
  rowScope: RowScope | null | undefined
): TargetCondition | "free" | "unknown" {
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

/** Умови `choice`: ціль відповідає полям запису, який правлять. */
const matchConditions = (
  attribute: CatalogEntryAttribute,
  record: EditedRecord
): TargetCondition[] =>
  (attribute.choice ?? []).flatMap(({ attribute: name, from, header }) => {
    // Де стоїть `from`, вирішив компілятор: порожнє в рядку шапкою не міняємо.
    const value = (header === true ? record.header : record.values)?.[from]
    // Порожнє, непрочитане й невідоме (`isUnknownValue`) не звужує: перелік
    // «лише без клієнта» людина прийняла б за «нічого немає».
    return typeof value === "string" && value !== ""
      ? [{ attribute: name, op: "eq" as const, value }]
      : []
  })

/**
 * Умови ієрархії: групу не вибирають там, де чекають елемент, а батьком є
 * лише група, де групи є, і ніколи — сам запис. Нащадків судить сервер.
 */
function hierarchyConditions(
  attribute: CatalogEntryAttribute,
  target: CatalogEntry,
  record: EditedRecord
): TargetCondition[] {
  const parent = standardAttribute(target, "parent")
  const isParent = parent !== undefined && parent.id === attribute.id
  const folder = standardAttribute(target, "isFolder")
  const conditions: TargetCondition[] = []
  if (folder !== undefined) {
    conditions.push({ attribute: folder.name, op: "eq", value: isParent })
  }
  if (isParent && record.key !== undefined) {
    conditions.push({
      attribute: target.keyName,
      op: "ne",
      value: record.key,
    })
  }
  return conditions
}

const notMarked = (target: CatalogEntry): TargetCondition | undefined => {
  const mark = standardAttribute(target, "deletionMark")
  return mark && { attribute: mark.name, op: "eq", value: false }
}

/**
 * The conditions a row of `target` must meet to be offered for `attribute`,
 * whatever the typed text: the scope, the deletion mark and, when the field
 * fills a `record`, its `choice` and the folder rule. `undefined` — only that
 * the target must be narrowed by a scope that is not known. Without `record`
 * (a condition of a list) the last two do not apply: a filter may name any row.
 */
export function narrowing(
  attribute: CatalogEntryAttribute,
  target: CatalogEntry,
  rowScope: RowScope | null | undefined,
  record?: EditedRecord
): TargetCondition[] | undefined {
  const scope = scopeCondition(attribute, target, rowScope)
  if (scope === "unknown") return undefined
  const conditions = scope === "free" ? [] : [scope]
  const unmarked = notMarked(target)
  if (unmarked !== undefined) conditions.push(unmarked)
  if (record !== undefined) {
    conditions.push(
      ...matchConditions(attribute, record),
      ...hierarchyConditions(attribute, target, record)
    )
  }
  return conditions
}

/**
 * What a new row of `target` opens with so that the field may take it: the
 * values of its {@link narrowing} and the typed `text` as its name.
 */
export function newTargetValues(
  attribute: CatalogEntryAttribute,
  target: CatalogEntry,
  rowScope: RowScope | null | undefined,
  record: EditedRecord,
  text: string
): Readonly<Record<string, unknown>> {
  const shown = presentationOf(target)
  return {
    ...valuesOf(narrowing(attribute, target, rowScope, record) ?? []),
    ...(shown === undefined || text === "" ? {} : { [shown.name]: text }),
  }
}

const DIGITS = /^\d+$/

/**
 * Збіг за коротким номером документа, доповненим нулями, як автоматичний номер.
 * Лише початком: рівності за номером індекс не має (реєстр видів, `number`), і
 * одна така гілка в «або» забрала б індекс у всього пошуку.
 */
function numberByPadding(
  target: CatalogEntry,
  shown: CatalogEntryAttribute,
  text: string
): Filter | undefined {
  const number = standardAttribute(target, "number")
  // Індекс початку є лише в полів пошуку; номер, що не є назвою, не шукаємо.
  if (
    number === undefined ||
    number !== shown ||
    target.search?.fields.includes(number.name) !== true ||
    !DIGITS.test(text)
  )
    return undefined
  const padded = text.padStart(number.maxLength ?? 0, "0")
  return padded === text
    ? undefined
    : { attribute: number.name, op: "startsWith", value: padded }
}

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
  const number = numberMatch(code, text)
  if (number !== "text") return number
  // Автоматичний код доповнено нулями до довжини, а людина пам'ятає «1».
  const padded = DIGITS.test(text)
    ? text.padStart(code.maxLength ?? 0, "0")
    : text
  // Рівність розрізняє регістр, а артикули здебільшого пишуть великими.
  // Початок коду, який сам є представленням, уже шукають.
  const own = code === shown ? [] : [text, text.toUpperCase()]
  const values = [...new Set([...own, padded])]
  return values.length === 1
    ? { attribute, op: "eq", value: values[0] }
    : { attribute, op: "in", value: values }
}

/**
 * The one match of a typed text, for a reference field and for the search over
 * all objects: the presentation starts with it, or it is the whole code, or a
 * document number short of its zeros. `undefined` — no stored value can.
 */
export function textMatch(
  target: CatalogEntry,
  text: string
): Filter | undefined {
  const shown = presentationOf(target)
  // Текст, якого база не зберігає, відхиляють і сервер, і обчислювач.
  if (
    shown === undefined ||
    "error" in encodeFilterValue(shown, text, "where", "structural")
  )
    return undefined
  const starts: Filter = {
    attribute: shown.name,
    op: "startsWith",
    value: text,
  }
  // Обох разом вид не має: код — у довідника, номер — у документа.
  const byCode =
    codeMatch(target, shown, text) ?? numberByPadding(target, shown, text)
  return byCode === undefined ? starts : { or: [starts, byCode] }
}

/** The usual order of matches: by the name of the row. */
const byName = (target: CatalogEntry): OrderBy | undefined => {
  const shown = presentationOf(target)
  return shown && [{ attribute: shown.name, direction: "asc" }]
}

/** Whether the row has values and they meet every condition. */
const meets = (row: RowView, conditions: readonly TargetCondition[]): boolean =>
  row.state !== "hidden" &&
  row.state !== "removed" &&
  conditions.every(
    ({ attribute, op, value }) =>
      (row.values[attribute] === value) === (op === "eq")
  )

/**
 * The search of the rows of `target` by a typed text out of any field: not
 * marked for deletion, in the `scope` its list is narrowed by. `test` judges a
 * row of a snapshot as {@link refRowTest} does. `undefined` — nothing to ask.
 */
export function recordSearch(
  target: CatalogEntry,
  scope: string | undefined,
  text: string
):
  | {
      readonly where: Filter
      readonly orderBy: OrderBy
      readonly test: (row: RowView) => boolean
    }
  | undefined {
  const match = foundByTyping(target) ? textMatch(target, text) : undefined
  const orderBy = byName(target)
  const inScope = scope === undefined ? [] : [scopeKeyCondition(target, scope)]
  const conditions = [...inScope, notMarked(target)].filter(
    (one) => one !== undefined
  )
  if (
    match === undefined ||
    orderBy === undefined ||
    // Скоуп вибрано, а звузити ним нічим: чуже не показуємо.
    inScope.includes(undefined)
  )
    return undefined
  return {
    where: { and: [...conditions, match] },
    orderBy,
    test: (row) => meets(row, conditions),
  }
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
  text: string,
  record?: EditedRecord
): RefQuery {
  const orderBy = byName(target)
  if (orderBy === undefined) return { state: "noMatches" }
  const narrowed = narrowing(attribute, target, rowScope, record)
  if (narrowed === undefined) return { state: "unknownScope" }
  const conditions: Filter[] = [...narrowed]
  if (text !== "") {
    const match = textMatch(target, text)
    if (match === undefined) return { state: "noMatches" }
    conditions.push(match)
  }
  const where = whereOf(conditions)
  return {
    state: "query",
    ...(where === undefined ? {} : { where }),
    orderBy,
  }
}

/**
 * Whether a row of the target may be offered: it has values, and they still
 * meet the {@link narrowing} of its {@link refQuery}. The text is judged by the
 * server only. The field asks it for every row of every
 * snapshot: a view keeps a row that left its filter in place.
 */
export function refRowTest(
  attribute: CatalogEntryAttribute,
  target: CatalogEntry,
  rowScope: RowScope | null | undefined,
  record?: EditedRecord
): (row: RowView) => boolean {
  const narrowed = narrowing(attribute, target, rowScope, record)
  return (row) => narrowed !== undefined && meets(row, narrowed)
}
