import {
  KIND_REGISTRY,
  periodColumn,
  recorderColumns,
  standardLogicalName,
  transitionWrittenColumns,
  type Attribute,
  type AttributeCase,
  type PhysicalColumn,
  type StandardColumnDef,
} from "simetra/model"

/**
 * Колонка, яку можна впізнати за походженням: і фізичний знімок компілятора,
 * і розібраний знімок застосованої моделі (`schema/apply`).
 */
type StandardCarrier = { origin: { standard?: string } }

/**
 * Стандартна колонка таблиці за визначенням реєстру й стилем проєкту.
 * `origin.standard` несе логічне ім'я в стилі проєкту (`custom_role` у
 * `snake_case`), тож порівняння з camelCase-літералом у snake_case-проєкті
 * колонки не знаходить. Визначення береться з реєстру видів, а не літералом:
 * правило лінту тримає це в генераторах.
 */
export function findStandardColumn<C extends StandardCarrier>(
  table: { columns: readonly C[] },
  def: Pick<StandardColumnDef, "logicalName">,
  attributeCase: AttributeCase
): C | undefined {
  const name = standardLogicalName(def, attributeCase)
  return table.columns.find((c) => c.origin.standard === name)
}

/**
 * Фізичні колонки таблиці, які пише лише дія-перехід (переходи й шапка їхніх
 * дій): факт реєстру виду, колонки «лише коли є ціль» без цілі — поза списком.
 */
export function transitionWrittenOf(
  object: { kind: string; data: unknown },
  table: { columns: readonly (StandardCarrier & { name: string })[] },
  attributeCase: AttributeCase
): string[] {
  const def = KIND_REGISTRY[object.kind as keyof typeof KIND_REGISTRY]
  const defs = def.standardColumns(object.data, undefined)
  return transitionWrittenColumns(def.actions(object.data)).flatMap(
    (logicalName) => {
      const column = defs.find((d) => d.logicalName === logicalName)
      const found =
        column === undefined
          ? undefined
          : findStandardColumn(table, column, attributeCase)
      return found === undefined ? [] : [found.name]
    }
  )
}

/** Те саме, що `findStandardColumn`, але відсутня колонка — внутрішня помилка. */
export function standardColumn<C extends StandardCarrier>(
  table: { name: string; columns: readonly C[] },
  def: Pick<StandardColumnDef, "logicalName">,
  attributeCase: AttributeCase
): C {
  const found = findStandardColumn(table, def, attributeCase)
  if (found === undefined)
    throw new Error(
      `internal: missing standard column ${table.name}.${def.logicalName}`
    )
  return found
}

/**
 * Фізичні колонки запису регістра за частинами; `key` — ключ запису (носій
 * скоупу, виміри, період і, де цього вимагає вид, пара реєстратора) у порядку
 * обмеження бази, `fields` — ресурси й реквізити. Одне джерело для контракту
 * регістра й грантів ролі команд. Колонки поза описом (`singleton`, копії) не
 * входять у жодну частину.
 */
export function recordColumnsOf(
  register: { kind: string; data: unknown },
  table: { name: string; columns: readonly PhysicalColumn[] },
  attributeCase: AttributeCase
): Record<
  | "carrier"
  | "dimensions"
  | "period"
  | "recorder"
  | "resources"
  | "attributes"
  | "key"
  | "fields",
  PhysicalColumn[]
> {
  const data = register.data as Record<
    "dimensions" | "resources" | "attributes",
    readonly Pick<Attribute, "id">[]
  >
  const columnsOf = (elements: readonly Pick<Attribute, "id">[]) => {
    const ids = new Set(elements.map((e) => e.id))
    return table.columns.filter(
      (c) =>
        c.origin.elementId !== undefined &&
        c.origin.copyOf === undefined &&
        ids.has(c.origin.elementId)
    )
  }
  const carrier = table.columns.filter(
    (c) => c.origin.scopeKindId !== undefined
  )
  const dimensions = columnsOf(data.dimensions)
  const periodOf = findStandardColumn(table, periodColumn(), attributeCase)
  const period = periodOf === undefined ? [] : [periodOf]
  const keys = KIND_REGISTRY[
    register.kind as keyof typeof KIND_REGISTRY
  ].registerKeys?.(register.data)
  const pair =
    keys?.movementsPrimaryKey === "recorder"
      ? recorderPairOf(table, attributeCase)
      : undefined
  const recorder = pair === undefined ? [] : [pair.type, pair.id]
  const resources = columnsOf(data.resources)
  const attributes = columnsOf(data.attributes)
  return {
    carrier,
    dimensions,
    period,
    recorder,
    resources,
    attributes,
    key: [
      ...carrier,
      ...dimensions,
      ...period,
      ...(keys?.recordKeyRecorder === true ? recorder : []),
    ],
    fields: [...resources, ...attributes],
  }
}

/** Поліморфна пара реєстратора таблиці рухів: мітка виду — текст, ключ — uuid. */
export function recorderPairOf(
  movements: { name: string; columns: readonly PhysicalColumn[] },
  attributeCase: AttributeCase
): { type: PhysicalColumn; id: PhysicalColumn } {
  const [recorder] = recorderColumns()
  const name = standardLogicalName(recorder!, attributeCase)
  const pair = movements.columns.filter((c) => c.origin.standard === name)
  const type = pair.find((c) => c.type === "text")
  const id = pair.find((c) => c.type === "uuid")
  if (type === undefined || id === undefined)
    throw new Error(`internal: no recorder pair on ${movements.name}`)
  return { type, id }
}

/** Колонка стандартна (виведена з реєстру), а не реквізит чи службова. */
export function isStandard(column: Pick<PhysicalColumn, "origin">): boolean {
  return column.origin.standard !== undefined
}

/**
 * Стандартна колонка, чиє логічне ім'я однакове в обох стилях (ключ `ref`,
 * власник рядка ТЧ `parent`): генератор, якому стиль проєкту не доходить,
 * шукає її без стилю. Однаковість перевіряється тут, а не припускається:
 * визначення зі стильозалежним ім'ям — внутрішня помилка, а не тихий промах
 * у snake_case-проєкті.
 */
export function findStyleFreeColumn<C extends StandardCarrier>(
  table: { columns: readonly C[] },
  def: Pick<StandardColumnDef, "logicalName">
): C | undefined {
  const camel = standardLogicalName(def, "camelCase")
  if (camel !== standardLogicalName(def, "snake_case"))
    throw new Error(
      `internal: standard column ${def.logicalName} depends on the attribute case`
    )
  return findStandardColumn(table, def, "camelCase")
}

/**
 * Колонка дати, за якою вид нумерує й проводить (`numberingDateColumn` реєстру):
 * `undefined` — вид дати не має.
 */
export function numberingDateColumnOf<C extends StandardCarrier>(
  object: { kind: string; data: unknown },
  table: { columns: readonly C[] }
): C | undefined {
  const def = KIND_REGISTRY[object.kind as keyof typeof KIND_REGISTRY]
  const date = def
    .standardColumns(object.data, undefined)
    .find((d) => d.logicalName === def.numberingDateColumn)
  return date === undefined ? undefined : findStyleFreeColumn(table, date)
}

/** Те саме, що `findStyleFreeColumn`, але відсутня колонка — внутрішня помилка. */
export function styleFreeColumn<C extends StandardCarrier>(
  table: { name: string; columns: readonly C[] },
  def: Pick<StandardColumnDef, "logicalName">
): C {
  const found = findStyleFreeColumn(table, def)
  if (found === undefined)
    throw new Error(
      `internal: missing standard column ${table.name}.${def.logicalName}`
    )
  return found
}
