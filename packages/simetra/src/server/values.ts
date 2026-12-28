import {
  UUID_TEXT,
  dayWithoutTime,
  encodeAttributes,
  encodeFilterValue,
  isPlainObject,
  judgeDocumentBody,
  type CommandError,
  type DocumentBodySchemas,
  type Draft,
  type Encoded,
  type ErrorPathKind,
  type Operation,
  type RuntimeAttribute,
  type RuntimeObject,
  type RuntimeSection,
} from "simetra/model"

/**
 * Значення команд: вхід за логічними іменами перевіряється за
 * каталогом до бази; кодування одного значення — у T0 (`simetra/model`),
 * тут — збирання `p_item` команди й параметр `where`. Рядок результату ядра
 * декодується назад у логічні імена й типи сутності кодогену.
 */

const invalid = (
  path: string,
  pathKind: ErrorPathKind
): { error: CommandError } => ({
  error: { code: "command.invalid", path, pathKind },
})

/**
 * A logical value as the text of a bound `where` parameter.
 */
export function encodeParam(
  attribute: RuntimeAttribute,
  value: unknown,
  path: string,
  pathKind: ErrorPathKind
): Encoded<string | null> {
  if (attribute.pair !== undefined) {
    // Пара — дві рівності; кожну частину дає `encodePair`.
    throw new Error(`internal: pair ${attribute.name} goes through encodePair`)
  }
  const encoded = encodeFilterValue(attribute, value, path, pathKind)
  if ("error" in encoded) return encoded
  return { value: encoded.value === null ? null : String(encoded.value) }
}

/**
 * Відмова входу на шляху; ловить її лише `encodeItem`. Причина — від обходу
 * T0 (`too-large`): без неї клієнт не відрізнив би межу від хибного значення.
 * `detail` — місце всередині значення (тіло документа), без самого значення.
 */
class InvalidInput {
  constructor(
    readonly path: string,
    readonly pathKind: ErrorPathKind,
    readonly reason?: string,
    readonly detail?: string
  ) {}
}

/**
 * Читання чернетки: геттер, що кидає, чи відкликаний `Proxy` — помилка
 * входу на цьому шляху, а не сирий виняток (чернетку міг повернути хук).
 */
function at<T>(path: string, pathKind: ErrorPathKind, read: () => T): T {
  try {
    return read()
  } catch {
    throw new InvalidInput(path, pathKind)
  }
}

/** Власні ключі простого об'єкта; інакше — відмова на `path`. */
function keysOf(
  path: string,
  pathKind: ErrorPathKind,
  value: unknown
): string[] {
  const keys = at(path, pathKind, () =>
    isPlainObject(value) ? Object.keys(value) : undefined
  )
  if (keys === undefined) throw new InvalidInput(path, pathKind)
  return keys
}

const lowerId = (value: unknown): unknown =>
  typeof value === "string" ? value.toLowerCase() : value

/**
 * Значення реквізиту з id малими літерами, як їх друкує база: `Map` за id у коді
 * застосунку інакше мовчки не знайшла б рядка. Судить тип реквізиту, а не
 * вигляд тексту: текст, схожий на UUID, лишається, як є.
 */
export function foldId(attribute: RuntimeAttribute, value: unknown): unknown {
  const { type, pair, enumValues } = attribute
  const fold =
    pair !== undefined
      ? (one: unknown) =>
          isPlainObject(one) ? { ...one, id: lowerId(one.id) } : one
      : type === "UUID" || (type === "Ref" && enumValues === undefined)
        ? lowerId
        : undefined
  if (fold === undefined) return value
  return Array.isArray(value) ? value.map(fold) : fold(value)
}

const foldRow = (
  attributes: readonly RuntimeAttribute[],
  row: Record<string, unknown>
): Record<string, unknown> => {
  const out = { ...row }
  for (const attribute of attributes)
    if (Object.hasOwn(out, attribute.name))
      out[attribute.name] = foldId(attribute, out[attribute.name])
  return out
}

/** Id у значеннях і рядках входу {@link foldId}; вхід уже перевірено. */
export function foldIds<T extends Draft<object>>(
  object: RuntimeObject,
  draft: T
): T {
  const { values, tabularSections } = draft
  return {
    ...draft,
    ...(values === undefined
      ? {}
      : { values: foldRow(object.attributes, values) }),
    ...(tabularSections === undefined
      ? {}
      : {
          tabularSections: Object.fromEntries(
            object.tabularSections
              .filter(({ name }) => Object.hasOwn(tabularSections, name))
              .map((section) => [
                section.name,
                tabularSections[section.name]!.map((line) => ({
                  ...foldRow(section.attributes, line),
                  [section.keyName]: lowerId(line[section.keyName]),
                })),
              ])
          ),
        }),
  }
}

/** Вхід запису для ядра; `documentDay` — лише коли дату дано днем. */
export interface EncodedItem {
  item: Record<string, unknown>
  documentDay: string | undefined
}

/** Операція над рядком об'єкта: усі, крім запису набору регістра. */
export type RowOperation = Exclude<Operation, { action: "write" }>

/**
 * The `p_item` of a save: the table key from `op.id`, physical columns,
 * `tabular` by section table. Перша помилка: реквізити — за
 * порядком каталогу, і поза грантом, і з невірним значенням; невідомі
 * ключі — після них, за порядком входу. Тіло документа (`documentBody`
 * запису) судять схеми `bodySchemas` після кодування реквізитів.
 *
 * `documentDay` — день, який вхід дав замість моменту. У `item` на його місці
 * `null`: приведений до `timestamptz` день став би північчю поясу сесії, тож
 * базі він іде окремо, налаштуванням фази.
 *
 * `erased` — вхід, який ніхто не пише (`fill`): `null` там каже «стерто» і на
 * колонці, що порожньою не буває.
 */
export function encodeItem(
  object: RuntimeObject,
  op: RowOperation,
  draft: Draft<object>,
  bodySchemas?: DocumentBodySchemas,
  erased = false
): EncodedItem | { error: CommandError } {
  try {
    return itemOf(object, op, draft, bodySchemas, erased)
  } catch (error) {
    if (error instanceof InvalidInput) {
      return {
        error: {
          ...invalid(error.path, error.pathKind).error,
          ...(error.reason === undefined ? {} : { reason: error.reason }),
          ...(error.detail === undefined ? {} : { detail: error.detail }),
        },
      }
    }
    throw error
  }
}

function itemOf(
  object: RuntimeObject,
  op: RowOperation,
  draft: Draft<object>,
  bodySchemas: DocumentBodySchemas | undefined,
  erased: boolean
): EncodedItem {
  const item: Record<string, unknown> = { [object.key]: op.id }
  let documentDay: string | undefined
  // `create` пише ключі гранту вставки, решта — ключі гранту оновлення.
  const allowed = (a: RuntimeAttribute) =>
    op.action === "create" ? a.insert : a.update
  const values = at("values", "structural", () => draft.values)
  if (values !== undefined) {
    const columns = columnsOf(
      encodeAttributes(object.attributes, values, {
        allowed,
        path: "values",
        pathKind: "attribute",
        prefix: "",
        maxBytes: true,
        day: true,
        erased,
      })
    )
    documentDay = takeDocumentDay(object, columns)
    judgeBody(object, columns, bodySchemas)
    Object.assign(item, columns)
  }
  const sections = at(
    "tabularSections",
    "structural",
    () => draft.tabularSections
  )
  if (sections === undefined) return { item, documentDay }
  const names = keysOf("tabularSections", "structural", sections)
  const unknownSection = names.find(
    (name) => !object.tabularSections.some((s) => s.name === name)
  )
  if (unknownSection !== undefined)
    throw new InvalidInput(unknownSection, "attribute")
  const tabular: Record<string, unknown> = {}
  for (const section of object.tabularSections) {
    if (!names.includes(section.name)) continue
    const rows = at(section.name, "attribute", () => sections[section.name])
    tabular[section.table.name] = encodeRows(section, rows, erased)
  }
  item.tabular = tabular
  return { item, documentDay }
}

/** Виймає день без часу з колонок шапки, лишаючи дату порожньою. */
function takeDocumentDay(
  object: RuntimeObject,
  columns: Record<string, unknown>
): string | undefined {
  for (const attribute of object.attributes) {
    const day = dayWithoutTime(attribute, columns[attribute.column])
    if (day === undefined) continue
    columns[attribute.column] = null
    return day
  }
  return undefined
}

function encodeRows(
  section: RuntimeSection,
  rows: unknown,
  erased: boolean
): Record<string, unknown>[] {
  const length = at(section.name, "attribute", () =>
    Array.isArray(rows) ? rows.length : undefined
  )
  if (length === undefined) throw new InvalidInput(section.name, "attribute")
  const encoded: Record<string, unknown>[] = []
  for (let i = 0; i < length; i++) {
    const path = `${section.name}.${i}`
    const row: unknown = at(path, "attribute", () => (rows as unknown[])[i])
    keysOf(path, "attribute", row)
    const keyPath = `${path}.${section.keyName}`
    const key = at(
      keyPath,
      "attribute",
      () => (row as Record<string, unknown>)[section.keyName]
    )
    if (typeof key !== "string" || !UUID_TEXT.test(key)) {
      throw new InvalidInput(keyPath, "attribute")
    }
    // Ядро звіряє рядок ТЧ з ключами вставки на будь-якій операції (`rowKeys`):
    // рядок ТЧ записується заново цілком.
    const columns = columnsOf(
      encodeAttributes(section.attributes, row, {
        allowed: (a) => a.insert,
        path,
        pathKind: "attribute",
        prefix: `${path}.`,
        rowKey: section.keyName,
        maxBytes: true,
        erased,
      })
    )
    encoded.push({ [section.key]: key, ...columns })
  }
  return encoded
}

/**
 * Суд тіла особистого документа на кожному записі, що його несе. Судиться
 * закодоване значення — те, що піде в базу, а не друге читання чернетки.
 * `kind` тіла проти `documentKind` рядка тримає `CHECK`, а «версія не
 * нижча» — тригер: обидва потребують рядка.
 */
function judgeBody(
  object: RuntimeObject,
  columns: Record<string, unknown>,
  bodySchemas: DocumentBodySchemas | undefined
): void {
  const attribute = object.attributes.find(
    (a) => a.name === object.documentBody?.attribute
  )
  if (attribute === undefined) return
  if (!Object.hasOwn(columns, attribute.column)) return
  const verdict = judgeDocumentBody(columns[attribute.column], bodySchemas)
  if (verdict.ok) return
  throw new InvalidInput(
    attribute.name,
    "attribute",
    verdict.reason,
    // Порожнє місце — саме тіло не об'єкт: шлях `path` уже все сказав.
    verdict.detail === "" ? undefined : verdict.detail
  )
}

/** Колонки обходу T0; його відмова — `InvalidInput` на її шляху. */
function columnsOf(
  encoded: ReturnType<typeof encodeAttributes>
): Record<string, unknown> {
  if ("error" in encoded) {
    const { path, pathKind } = encoded.error
    // Обхід T0 відмовляє лише з шляхом і видом; без них — внутрішній дефект.
    if (path === undefined) throw new Error("internal: refusal without a path")
    throw new InvalidInput(path, pathKind, encoded.error.reason)
  }
  return encoded.columns
}
