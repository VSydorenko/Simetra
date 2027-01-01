import {
  KIND_REGISTRY,
  LIMIT_REASONS,
  READ_FOREIGN_FIELDS_MAX,
  columnsOf,
  foreignFields,
  jsonbBuildObject,
  listField,
  type CommandError,
  type ForeignField,
  type ObjectFilter,
  type OrderBy,
  type RuntimeAttribute,
  type RuntimeCatalog,
  type RuntimeObject,
} from "simetra/model"
import { attributePairs, ident, literal, tableOf } from "./read"
import { hiddenColumn } from "./read-balance"
import type { FilterColumn } from "./read-filter"
import { referenceJoins, type ReferenceStep } from "./reference-joins"

/**
 * Чужі поля порядку й відбору списку (спека динамічних списків §5.1, §6): цілі
 * приєднано під RLS читача, значення й ознака «немає доступу» стоять у `f`, а
 * клітинки йдуть поруч із рядком.
 */

/** Who reads: a guest, or a signed-in user or the command role. */
export type ReadRole = "guest" | "user"

/** The fields through references of one read, joined to the read table `t`. */
export interface ForeignColumns {
  /** The joins after `<table> t`, and the relation `f` with the values. */
  from: string
  columns: readonly FilterColumn[]
  /** What their names start with, and no column of the object does. */
  prefix: string
  /** The cells of a row as text, over the selected page `t`. */
  cells: string
  plan: ForeignPlan
}

/** What a plan keeps of its fields through references. */
export interface ForeignPlan {
  /** The place of the first of them in the query. */
  at: string
  /** They as columns of the cells. */
  attributes: readonly RuntimeAttribute[]
}

const FIELDS = "f"

/** Сторінка несе чужі поля поруч із власними колонками, а їхні імена дає застосунок. */
function freePrefix(object: RuntimeObject): string {
  const own = [
    object.key,
    object.versionColumn,
    ...object.attributes.flatMap(columnsOf),
  ]
  let prefix = FIELDS
  while (own.some((name) => name.startsWith(prefix))) prefix = `_${prefix}`
  return prefix
}

/**
 * Чи має роль `SELECT` на реквізит чи ключ об'єкта — те саме, що дають гранти
 * (`tableGrants` компілятора). Гість: таблиця з `publicRead` чи його умовною
 * формою відкрита цілою (чернетку ховає політика), ролі з публічним читанням —
 * лише її колонки, решта закрита.
 */
function canRead(object: RuntimeObject, name: string, role: ReadRole): boolean {
  if (role === "user") return true
  if (object.publicRead === "anon" || object.publicReadPublished === "anon")
    return true
  const published = KIND_REGISTRY[object.kind].publishedRead?.(object)
  return published?.guestColumns.includes(name) === true
}

/** Кроки шляху до першого, якого роль не читає; `isCut` — такий є. */
function readableSteps(
  { objects }: RuntimeCatalog,
  { steps, targets }: ForeignField<RuntimeAttribute>,
  role: ReadRole
): { steps: ReferenceStep[]; isCut: boolean } {
  const readable: ReferenceStep[] = []
  for (const [i, id] of targets.entries()) {
    const object = objects.find((one) => one.id === id)!
    // Ціль самого поля: значення беремо з її рядка, тож схований ключ порожній.
    const { name, column } = steps[i]?.attribute ?? {
      name: object.keyName,
      column: object.key,
    }
    if (![object.keyName, name].every((one) => canRead(object, one, role)))
      return { steps: readable, isCut: true }
    readable.push({
      table: tableOf(object),
      key: object.key,
      columns: [column],
    })
  }
  return { steps: readable, isCut: false }
}

/**
 * The fields through references that the order and the condition of a list or a
 * count name; `undefined` when they name none. `own` are the columns of the
 * object itself. A table or a column `role` has no right to never goes into the
 * statement: a reference to it that is not empty hides the field. Refuses a path
 * that leads to no field and more than `READ_FOREIGN_FIELDS_MAX` of them.
 */
export function foreignColumns(
  catalog: RuntimeCatalog,
  object: RuntimeObject,
  query: { orderBy?: OrderBy | undefined; where?: ObjectFilter | undefined },
  own: ReadonlyMap<string, FilterColumn>,
  role: ReadRole
): ForeignColumns | { error: CommandError } | undefined {
  const refuse = (path: string, reason: string): { error: CommandError } => ({
    error: { code: "command.invalid", path, pathKind: "structural", reason },
  })
  const { orderBy, where } = query
  const named = foreignFields(
    {
      ...(orderBy === undefined ? {} : { orderBy }),
      ...(where === undefined ? {} : { where }),
    },
    // Ім'я без крапки — просто невідомий реквізит: його відхилить сам запит.
    (name) => !own.has(name) && name.includes(".")
  )
  const joins = referenceJoins()
  const prefix = freePrefix(object)
  const columns: FilterColumn[] = []
  const attributes: RuntimeAttribute[] = []
  const values: string[] = []
  for (const [name, at] of named) {
    const field = listField(object, name, "logical", catalog.objects)
    if (!("steps" in field)) return refuse(at, LIMIT_REASONS.fieldPath)
    if (columns.length === READ_FOREIGN_FIELDS_MAX)
      return refuse(at, LIMIT_REASONS.foreignFieldsTooMany)
    // Коротке ім'я: шлях перевищив би 63 байти, і база зрізала б два поля в одне.
    const attribute = {
      ...field.attribute,
      column: `${prefix}${columns.length}`,
    }
    const hidden = hiddenColumn(attribute)
    const root = field.root.column
    const { steps, isCut } = readableSteps(catalog, field, role)
    const path =
      steps.length === 0
        ? { taken: [`t.${ident(root)}`], hidden: undefined }
        : joins.add(root, `t.${ident(root)}`, steps)
    const flags = [
      ...(path.hidden === undefined ? [] : [path.hidden]),
      ...(isCut ? [`${path.taken[0]!} IS NOT NULL`] : []),
    ]
    values.push(
      `${isCut ? `NULL::${attribute.castType}` : path.taken[0]!} AS ${attribute.column}`,
      `(${flags.join(" OR ")}) AS ${hidden}`
    )
    attributes.push(attribute)
    const { castType, type, column } = attribute
    columns.push({
      ...{ name, column, from: FIELDS, castType, type, attribute, hidden },
    })
  }
  const [at] = named.values()
  if (at === undefined) return undefined
  const flags = attributes.map(
    (one) => `${literal(one.name)}, t.${ident(hiddenColumn(one))}`
  )
  return {
    from: `${joins.sql()} CROSS JOIN LATERAL (SELECT ${values.join(", ")}) ${FIELDS}`,
    columns,
    prefix,
    cells: `${jsonbBuildObject([
      `'values', ${jsonbBuildObject(attributePairs(attributes, "t"))}`,
      `'hidden', ${jsonbBuildObject(flags)}`,
    ])}::text`,
    plan: { at, attributes },
  }
}
