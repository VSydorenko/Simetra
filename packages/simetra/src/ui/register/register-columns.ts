import {
  isPlainObject,
  registerSource,
  standardElementId,
  type CatalogEntryAttribute,
  type CatalogEntryRegister,
  type CatalogIndex,
  type RegisterStep,
} from "simetra/model"
import { en, uk, type MessageKey } from "simetra/ui/model"
import type { FieldColumn } from "../fields"
import { narrowLines, type NarrowLines, type OwnCell } from "../list/table-row"

/*
 * Що людина бачить у регістрі: чисті функції над записом каталогу, без React.
 * Вкладка документа й екран регістра показують той самий рух однаково.
 */

const ROLES = ["dimension", "resource", "attribute"] as const
type Role = (typeof ROLES)[number]

/** The main table of a register: its movements, or its records. */
export type RegisterTable = "movements" | "records"

export const registerTable = (register: CatalogEntryRegister): RegisterTable =>
  register.movements === undefined ? "records" : "movements"

/**
 * A standard column of a register. By the id, not by the name: the naming
 * style of the project changes the name.
 */
export function standardColumn(
  register: CatalogEntryRegister,
  logicalName: "recorder" | "movementType" | "period"
): CatalogEntryAttribute | undefined {
  const id = standardElementId(register.id, { logicalName })
  return registerSource(register, registerTable(register))?.columns.find(
    (column) => column.id === id
  )
}

/** The registers the documents of `object` write movements to, in the order of the catalog. */
export function registersOf(
  object: string,
  catalog: CatalogIndex
): CatalogEntryRegister[] {
  return [...catalog.registerByRef.values()].filter((register) =>
    standardColumn(register, "recorder")?.pair?.targets.some(
      ({ object: target }) => `${target.kind}.${target.name}` === object
    )
  )
}

const MOVEMENT_TYPES = {
  Receipt: "movements.receipt",
  Expense: "movements.expense",
} as const satisfies Record<string, MessageKey>

/** The platform text of a column: of the application, else in every language. */
const titled = (
  key: MessageKey,
  word: ((key: MessageKey) => string) | undefined
) =>
  word === undefined
    ? { en: en[key], uk: uk[key] }
    : { en: word(key), uk: word(key) }

/**
 * Вид руху база тримає текстом із закритого переліку. Як перелік він має
 * слова мовою людини і в клітинці, і у відборі.
 */
const asChoice = (
  column: CatalogEntryAttribute,
  word: ((key: MessageKey) => string) | undefined
): CatalogEntryAttribute => ({
  ...column,
  type: "Ref",
  enumValues: Object.entries(MOVEMENT_TYPES).map(([name, key]) => ({
    ...{ name, label: name, title: titled(key, word) },
  })),
})

/**
 * What a person reads of a register: the period, the type of the movement, the
 * document, the dimensions, the resources, the attributes. The line number and
 * the activity are not for reading. `word` — the texts of the application.
 */
export function registerColumns(
  register: CatalogEntryRegister,
  word?: (key: MessageKey) => string
): readonly FieldColumn[] {
  const role = new Map(register.fields.map(({ id, role }) => [id, role]))
  const own = registerSource(register, registerTable(register))?.columns.filter(
    (c) => c.service !== true
  )
  const type = standardColumn(register, "movementType")
  const recorder = standardColumn(register, "recorder")
  return [
    standardColumn(register, "period"),
    type && asChoice(type, word),
    // «Реєстратор» — слово розробника, а людина шукає документ.
    recorder && { ...recorder, title: titled("register.document", word) },
    ...ROLES.flatMap((one) =>
      (own ?? []).filter(({ id }) => id !== undefined && role.get(id) === one)
    ),
  ].flatMap((attribute) =>
    attribute === undefined ? [] : [{ name: attribute.name, attribute }]
  )
}

const withRole = (
  register: CatalogEntryRegister,
  columns: readonly FieldColumn[],
  role: Role
) => {
  const ids = new Set(
    register.fields.flatMap((one) => (one.role === role ? [one.id] : []))
  )
  return columns.filter(
    ({ attribute: { id } }) => id !== undefined && ids.has(id)
  )
}

/** Дві колонки першої лінії й три під ними: стільки вміщує телефон. */
const NARROW_COLUMNS_MAX = 5

/** What names a row of a register, and its number on a phone. */
export interface RowShape {
  /** The first dimension, else the first column. */
  readonly lead: FieldColumn | undefined
  /**
   * The resource at the end of the first line; `undefined` — a second resource
   * or too many columns: without their titles the values would say nothing, so
   * the table keeps its header and scrolls. A row whose only column is the
   * resource has nothing to stand before it either.
   */
  readonly value: FieldColumn | undefined
}

export function rowShape(
  register: CatalogEntryRegister,
  columns: readonly FieldColumn[]
): RowShape {
  const [dimension] = withRole(register, columns, "dimension")
  const [resource, second] = withRole(register, columns, "resource")
  const lead = dimension ?? columns[0]
  return {
    lead,
    value:
      resource === lead ||
      second !== undefined ||
      columns.length > NARROW_COLUMNS_MAX
        ? undefined
        : resource,
  }
}

/** The lines of a narrow row: the lead and the number, everything else under them. */
export function registerLines(
  values: Readonly<Record<string, unknown>>,
  columns: readonly FieldColumn[],
  { lead, value }: RowShape,
  cell: (column: FieldColumn) => OwnCell | undefined
): NarrowLines {
  if (lead === undefined || value === undefined)
    return narrowLines(values, columns, { lead, hasEnd: false, cell })
  const rest = columns.filter((one) => one !== lead && one !== value)
  const shown = rest.filter((one) => {
    const own = cell(one)
    return own === undefined ? (values[one.name] ?? "") !== "" : !own.isBlank
  })
  return {
    first: lead,
    visible: [lead, ...rest],
    bearer: lead,
    divided: shown.slice(1),
    value,
    toned: undefined,
  }
}

const STEPS = {
  Second: "second",
  Day: "day",
  Month: "month",
  Quarter: "quarter",
  Year: "year",
  // Момент документа без обрізання: показують як момент руху
  Recorder: undefined,
  NonPeriodic: undefined,
} as const satisfies Record<
  NonNullable<CatalogEntryRegister["periodicity"]>,
  RegisterStep | undefined
>

/** What the period of the records is truncated to; a movement has its moment. */
export const stepOf = ({
  periodicity,
}: CatalogEntryRegister): RegisterStep | undefined =>
  periodicity && STEPS[periodicity]

/** The document of a movement: its object and its key. */
export function recorderOf(
  value: unknown
): { readonly object: string; readonly id: string } | undefined {
  if (!isPlainObject(value)) return undefined
  const { type, id } = value
  return typeof type === "string" && typeof id === "string"
    ? { object: type, id }
    : undefined
}
