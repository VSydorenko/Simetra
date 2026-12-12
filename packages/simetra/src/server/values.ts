import {
  UUID_TEXT,
  encodeAttributes,
  encodeItemValue,
  isPlainObject,
  type CommandError,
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
 * A logical value as the text of a bound `where` parameter. Json, RichText
 * and arrays are not comparable by equality there.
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
  if (
    attribute.array === true ||
    attribute.type === "Json" ||
    attribute.type === "RichText"
  ) {
    return invalid(path, pathKind)
  }
  const encoded = encodeItemValue(attribute, value, path, pathKind)
  if ("error" in encoded) return encoded
  return { value: encoded.value === null ? null : String(encoded.value) }
}

/**
 * Відмова входу на шляху; ловить її лише `encodeItem`. Причина — від обходу
 * T0 (`too-large`): без неї клієнт не відрізнив би межу від хибного значення.
 */
class InvalidInput {
  constructor(
    readonly path: string,
    readonly pathKind: ErrorPathKind,
    readonly reason?: string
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

/**
 * The `p_item` of a save: the table key from `op.id`, physical columns,
 * `tabular` by section table. Перша помилка: реквізити — за
 * порядком каталогу, і поза грантом, і з невірним значенням; невідомі
 * ключі — після них, за порядком входу.
 */
export function encodeItem(
  object: RuntimeObject,
  op: Operation,
  draft: Draft<object>
): { item: Record<string, unknown> } | { error: CommandError } {
  try {
    return { item: itemOf(object, op, draft) }
  } catch (error) {
    if (error instanceof InvalidInput) {
      return {
        error: {
          ...invalid(error.path, error.pathKind).error,
          ...(error.reason === undefined ? {} : { reason: error.reason }),
        },
      }
    }
    throw error
  }
}

function itemOf(
  object: RuntimeObject,
  op: Operation,
  draft: Draft<object>
): Record<string, unknown> {
  const item: Record<string, unknown> = { [object.key]: op.id }
  // `create` пише ключі гранту вставки, решта — ключі гранту оновлення.
  const allowed = (a: RuntimeAttribute) =>
    op.action === "create" ? a.insert : a.update
  const values = at("values", "structural", () => draft.values)
  if (values !== undefined) {
    Object.assign(
      item,
      columnsOf(
        encodeAttributes(object.attributes, values, {
          allowed,
          path: "values",
          pathKind: "attribute",
          prefix: "",
          maxBytes: true,
        })
      )
    )
  }
  const sections = at(
    "tabularSections",
    "structural",
    () => draft.tabularSections
  )
  if (sections === undefined) return item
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
    tabular[section.table.name] = encodeRows(section, rows)
  }
  item.tabular = tabular
  return item
}

function encodeRows(
  section: RuntimeSection,
  rows: unknown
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
      })
    )
    encoded.push({ [section.key]: key, ...columns })
  }
  return encoded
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
