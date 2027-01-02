import {
  KIND_REGISTRY,
  LIMIT_REASONS,
  LIST_VALUES_MAX,
  READ_FOREIGN_FIELDS_MAX,
  cellFields,
  columnsOf,
  fieldWeight,
  isTableOpenToGuest,
  jsonbBuildObject,
  type CellField,
  type CommandError,
  type FieldPlaces,
  type ReferenceKind,
  type RuntimeAttribute,
  type RuntimeCatalog,
  type RuntimeObject,
} from "simetra/model"
import { attributePairs, ident, literal, tableOf } from "./read"
import { hiddenColumn } from "./read-balance"
import type { FilterColumn } from "./read-filter"
import { referenceJoins, type ReferenceStep } from "./reference-joins"

/**
 * Чужі поля читання об'єкта (спека динамічних списків §5.1, §5.2, §6): цілі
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
  /** The references of the object itself the joins start from. */
  roots: readonly string[]
  /** Everything the cells are made of, as columns of `f`. */
  taken: readonly string[]
  /** What their names start with, and no column of the object does. */
  prefix: string
  /** The cells of a row as text, over the relation with the `taken` columns. */
  cells: (relation: string) => string
  plan: ForeignPlan
}

/** A field of the cells, with the name of its column in the statement. */
type PlannedCell = CellField<RuntimeAttribute> & { short: string }

/** What a plan keeps of its fields through references. */
export interface ForeignPlan {
  /** The place of the first of them in the query. */
  at: string
  fields: readonly PlannedCell[]
}

/** The relation with the values of the fields. */
export const FOREIGN_FIELDS = "f"

/** Сторінка несе чужі поля поруч із власними колонками, а їхні імена дає застосунок. */
function freePrefix(object: RuntimeObject): string {
  const own = [
    object.key,
    object.versionColumn,
    ...object.attributes.flatMap(columnsOf),
  ]
  let prefix = FOREIGN_FIELDS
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
  if (isTableOpenToGuest(object)) return true
  const published = KIND_REGISTRY[object.kind].publishedRead?.(object)
  return published?.guestColumns.includes(name) === true
}

const objectOf = ({ objects }: RuntimeCatalog, id: string): RuntimeObject =>
  objects.find((one) => one.id === id)!

/**
 * Крок до рядка, на який посилається поле: ключ, тоді частини назви. Не читає
 * роль хоч однієї — кроку немає: назва без дати чи ключ без назви сказали б
 * більше, ніж «немає доступу».
 */
function kindStep(
  catalog: RuntimeCatalog,
  { object: { id }, main, date, label }: ReferenceKind<RuntimeAttribute>,
  role: ReadRole
): ReferenceStep | undefined {
  const object = objectOf(catalog, id)
  const parts = [main, date].flatMap((one) => one ?? [])
  const names = [object.keyName, ...parts.map(({ name }) => name)]
  if (!names.every((name) => canRead(object, name, role))) return undefined
  return {
    table: tableOf(object),
    key: object.key,
    columns: [object.key, ...parts.map(({ column }) => column)],
    ...(label === undefined ? {} : { label }),
  }
}

/** Кроки шляху до першого, якого роль не читає; `isCut` — такий є. */
function readableSteps(
  catalog: RuntimeCatalog,
  { steps, targets, kinds }: CellField<RuntimeAttribute>,
  role: ReadRole
): { steps: ReferenceStep[]; isCut: boolean } {
  const readable: ReferenceStep[] = []
  for (const [i, id] of targets.entries()) {
    const attribute = steps[i]?.attribute
    const object = objectOf(catalog, id)
    const step =
      attribute === undefined
        ? // Ціль самого поля: значення беремо з її рядка, тож схований ключ порожній.
          kindStep(catalog, kinds![0]!, role)
        : [object.keyName, attribute.name].every((name) =>
              canRead(object, name, role)
            )
          ? {
              table: tableOf(object),
              key: object.key,
              columns: columnsOf(attribute),
            }
          : undefined
    if (step === undefined) return { steps: readable, isCut: true }
    readable.push(step)
  }
  return { steps: readable, isCut: false }
}

/** Один рядок, який поле може назвати: ключ, частини назви й вид. */
interface OpenKind extends ReferenceKind<RuntimeAttribute> {
  id: string
  name?: string
  day?: string
}

function openKind(
  kind: ReferenceKind<RuntimeAttribute>,
  [id = "", ...parts]: readonly string[]
): OpenKind {
  const name = kind.main && parts.shift()
  const day = kind.date && parts.shift()
  return {
    ...kind,
    id,
    ...(name === undefined ? {} : { name }),
    ...(day === undefined ? {} : { day }),
  }
}

/** SQL одного поля: вирази колонок `f` за іменами й вираз його клітинки. */
interface FieldSql {
  columns: [name: string, sql: string][]
  /** Пари `'<коротке ім'я>', <вираз>` об'єкта клітинок. */
  cell: (relation: string) => string[]
}

/**
 * Клітинка-посилання: ключ, сирі частини назви й вид того рядка, який читач
 * бачить. Види, яких він не бачить чи роль не читає, поля не дають нічого.
 */
function referenceSql(
  short: string,
  { attribute, kinds = [] }: CellField<RuntimeAttribute>,
  open: readonly OpenKind[]
): FieldSql {
  const isPair = attribute.pair !== undefined
  const choose = (
    castType: string,
    of: (kind: OpenKind) => string | undefined
  ): string => {
    const found = open.flatMap((kind) => {
      const sql = of(kind)
      return sql === undefined ? [] : [[kind.id, sql] as const]
    })
    if (found.length === 0) return `NULL::${castType}`
    if (!isPair) return found[0]![1]
    const cases = found.map(([id, sql]) => `WHEN ${id} IS NOT NULL THEN ${sql}`)
    return `CASE ${cases.join(" ")} END`
  }
  const date = kinds.find((one) => one.date !== undefined)?.date
  const [label, name, day] = [`${short}_type`, `${short}_name`, `${short}_date`]
  return {
    columns: [
      [short, choose(attribute.castType, ({ id }) => id)],
      // Частини назви різних видів зводить текст; дата в усіх одного типу.
      [name, choose("text", (kind) => kind.name && `${kind.name}::text`)],
      ...(isPair
        ? [
            [label, choose("text", (kind) => literal(kind.label!))] as [
              string,
              string,
            ],
          ]
        : []),
      ...(date === undefined
        ? []
        : [
            [day, choose(date.castType, (kind) => kind.day)] as [
              string,
              string,
            ],
          ]),
    ],
    cell: (relation) => {
      const of = (column: string) => `${relation}.${ident(column)}`
      const parts = (kind: OpenKind) =>
        jsonbBuildObject([
          ...(isPair ? [`'type', ${of(label)}`] : []),
          `'id', ${of(short)}`,
          `'name', ${of(name)}`,
          ...(kind.day === undefined ? [] : [`'date', ${of(day)}`]),
        ])
      const cases = open.map((kind) =>
        isPair
          ? `WHEN ${of(label)} = ${literal(kind.label!)} THEN ${parts(kind)}`
          : `WHEN ${of(short)} IS NOT NULL THEN ${parts(kind)}`
      )
      const sql =
        cases.length === 0 ? "NULL::jsonb" : `CASE ${cases.join(" ")} END`
      return [`${literal(short)}, ${sql}`]
    },
  }
}

/** Перше поле понад межу читання: §5.1 рахує різні поля, §5.2 — їхню вагу. */
function overLimit(
  fields: Iterable<CellField<RuntimeAttribute>>,
  isByKeys: boolean
): { at: string; reason: string } | undefined {
  const [max, reason] = isByKeys
    ? [LIST_VALUES_MAX, LIMIT_REASONS.listValuesTooMany]
    : [READ_FOREIGN_FIELDS_MAX, LIMIT_REASONS.foreignFieldsTooMany]
  let sum = 0
  for (const { attribute, at, isAdded } of fields) {
    if (isAdded !== true) sum += isByKeys ? fieldWeight(attribute) : 1
    if (sum > max) return { at, reason }
  }
  return undefined
}

/**
 * The fields through references whose cells a read of `object` carries
 * ({@link cellFields}); `undefined` when it has none. A table or a column `role`
 * has no right to never goes into the statement: a reference to it that is not
 * empty hides the field. Refuses a path that leads to no field, more than
 * `READ_FOREIGN_FIELDS_MAX` of them in an order and a condition, and `values` of
 * more weight than `LIST_VALUES_MAX`.
 */
export function foreignColumns(
  catalog: RuntimeCatalog,
  object: RuntimeObject,
  query: FieldPlaces,
  role: ReadRole
): ForeignColumns | { error: CommandError } | undefined {
  const refuse = (path: string, reason: string): { error: CommandError } => ({
    error: { code: "command.invalid", path, pathKind: "structural", reason },
  })
  const { orderBy, where, values } = query
  const named = cellFields(object, { orderBy, where, values }, catalog.objects)
  if ("refused" in named) return refuse(named.at, LIMIT_REASONS.fieldPath)
  const over = overLimit(named.values(), values !== undefined)
  if (over !== undefined) return refuse(over.at, over.reason)
  const joins = referenceJoins(values === undefined ? "whole" : "keys")
  const prefix = freePrefix(object)
  const columns: FilterColumn[] = []
  const fields: PlannedCell[] = []
  const taken: [name: string, sql: string][] = []
  const cells: FieldSql["cell"][] = []
  for (const field of named.values()) {
    // Коротке ім'я: шлях перевищив би 63 байти, і база зрізала б два поля в одне.
    const short = `${prefix}${fields.length}`
    const attribute = { ...field.attribute, column: short }
    const hidden = hiddenColumn(attribute)
    const root = field.root.column
    const from = `t.${ident(root)}`
    const { steps, isCut } = readableSteps(catalog, field, role)
    const path =
      steps.length === 0
        ? { taken: [from], hidden: undefined }
        : joins.add(root, from, steps)
    const flags = [
      ...(path.hidden === undefined ? [] : [path.hidden]),
      ...(isCut ? [`${path.taken[0]!} IS NOT NULL`] : []),
    ]
    let sql: FieldSql
    if (field.kinds === undefined) {
      const value = isCut ? `NULL::${attribute.castType}` : path.taken[0]!
      sql = {
        columns: [[short, value]],
        cell: (relation) => attributePairs([attribute], relation),
      }
    } else {
      let open: OpenKind[] = []
      if (!isCut && attribute.pair === undefined)
        open = [openKind(field.kinds[0]!, path.taken)]
      else if (!isCut) {
        open = field.kinds.flatMap((kind) => {
          const step = kindStep(catalog, kind, role)
          if (step === undefined) return []
          return openKind(kind, joins.add(root, from, [...steps, step]).taken)
        })
        // Один прапорець на всі причини: вид закрито, мітка невідома, рядка не видно.
        const unseen = open.map(({ id }) => ` AND ${id} IS NULL`)
        flags.push(`(${path.taken[0]!} IS NOT NULL${unseen.join("")})`)
      }
      sql = referenceSql(short, field, open)
    }
    taken.push(...sql.columns, [hidden, `(${flags.join(" OR ")})`])
    cells.push(sql.cell)
    fields.push({ ...field, short })
    const { name, castType, type } = attribute
    columns.push({
      ...{ name, column: short, from: FOREIGN_FIELDS, castType, type },
      ...{ attribute, hidden },
    })
  }
  const [first] = fields
  if (first === undefined) return undefined
  const list = taken.map(([name, sql]) => `${sql} AS ${name}`)
  return {
    from: `${joins.sql()} CROSS JOIN LATERAL (SELECT ${list.join(", ")}) ${FOREIGN_FIELDS}`,
    columns,
    roots: [...new Set(fields.map(({ root }) => root.column))],
    taken: taken.map(([name]) => name),
    prefix,
    cells: (relation) =>
      `${jsonbBuildObject([
        `'values', ${jsonbBuildObject(cells.flatMap((cell) => cell(relation)))}`,
        `'hidden', ${jsonbBuildObject(
          columns.map(
            ({ name, hidden }) =>
              `${literal(name)}, ${relation}.${ident(hidden!)}`
          )
        )}`,
      ])}::text`,
    plan: { at: first.at, fields },
  }
}
