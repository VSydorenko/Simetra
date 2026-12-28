import {
  attributeDefaults,
  isStandardField,
  sectionLineFields,
  standardAttribute,
  type CommandError,
  type Draft,
  type LogicalRow,
  type RuntimeAttribute,
  type RuntimeObject,
  type RuntimeSection,
} from "simetra/model"
import type { TransactionHandle } from "./db-transaction"
import { decodeCoreRow } from "./decode"
import { refOf } from "./errors"
import { executeRead, prepareRead } from "./read"
import { encodeItem, foldIds, type RowOperation } from "./values"

/*
 * Стан об'єкта, який бачить код застосунку до ядра: збережене й кандидат —
 * збережене під чернеткою. Злиття одне на `fill` і фазу запису: інакше форма й
 * запис порахували б різну суму з тих самих рядків.
 */

export type Sections = Record<string, LogicalRow[]>

/** Values and rows in the form a hook sees. */
export interface Content {
  values: LogicalRow
  tabularSections: Sections
}

/** Стан об'єкта у фазі запису: шапка є, рядки ТЧ — на вимогу. */
export interface ObjectState {
  readonly values: LogicalRow
  /** Рядки `section`; спільні для всіх, хто питає, тож хукові йде копія. */
  rows(section: RuntimeSection): Promise<readonly LogicalRow[]>
}

const nameOf = (object: RuntimeObject) => `${object.kind}.${object.name}`

/** Реквізити шапки рядка: без ключа, версії й ТЧ. */
const headerOf = (object: RuntimeObject, row: LogicalRow): LogicalRow =>
  Object.fromEntries(
    object.attributes
      .filter(({ name }) => Object.hasOwn(row, name))
      .map(({ name }) => [name, row[name]])
  )

/**
 * Вміст під тими самими правилами, що й вхід запису цієї операції, з однією
 * різницею: `null` — «стерто», і форма тримає його й там, де запис його не
 * візьме. Повертає значення у формі рядка бази (`bigint`, момент в UTC): хук
 * бачить одну форму, звідки б значення не прийшло.
 */
export function contentOf(
  object: RuntimeObject,
  op: RowOperation,
  draft: Pick<Draft<object>, "values" | "tabularSections">
): Content | { error: CommandError } {
  const encoded = encodeItem(object, op, draft, undefined, true)
  if ("error" in encoded) return encoded
  const { item, documentDay } = encoded
  const { tabularSections = {}, ...row } = decodeCoreRow(object, item)
  const values = headerOf(object, row)
  if (documentDay !== undefined) {
    // Кодек рядка бази дня без часу не знає: `encodeItem` віддає його окремо.
    const date = object.attributes.find((a) => a.autotime === true)!
    values[date.name] = documentDay
  }
  return foldIds(object, {
    values,
    tabularSections: tabularSections as Sections,
  })
}

/** Вміст, який уже пройшов вхід чи каталог: відмова тут — дефект платформи. */
function trustedContent(...args: Parameters<typeof contentOf>): Content {
  const content = contentOf(...args)
  if ("error" in content)
    throw new Error(
      `internal: ${nameOf(args[0])} does not take its own value of ${content.error.path}`
    )
  return content
}

/**
 * Рядок ТЧ без того, чого запис не бере (власник, номер): хук повертає рядки
 * чернетки зі зміненою клітинкою, і зайвий ключ став би його дефектом.
 */
const writtenLine = (section: RuntimeSection, line: LogicalRow): LogicalRow =>
  Object.fromEntries(
    sectionLineFields(section)
      .filter(({ name }) => Object.hasOwn(line, name))
      .map(({ name }) => [name, line[name]])
  )

export const rowKey = (section: RuntimeSection, line: LogicalRow) =>
  String(line[section.keyName]).toLowerCase()

/** Рядок бази під правами людини, з рядками `sections`. */
export async function storedContent(
  tx: TransactionHandle,
  object: RuntimeObject,
  id: string,
  sections: readonly RuntimeSection[]
): Promise<Content> {
  const prepared = prepareRead(tx.state.catalog, {
    object: refOf(object),
    id,
    ...(sections.length === 0
      ? {}
      : { tabularSections: sections.map(({ name }) => name) }),
  })
  if ("error" in prepared) tx.abort(prepared.error)
  let result: Awaited<ReturnType<typeof executeRead>>
  try {
    result = await executeRead(
      prepared.object,
      prepared.plan,
      async (one, target) =>
        (await tx.enqueue([one], { kind: "read", object: target })).rows,
      null
    )
  } catch (error) {
    // Відмова черги вже закрила спробу; інакше — відповідь не тієї форми.
    if (tx.terminal !== undefined) throw error
    tx.anomaly(error)
  }
  if ("error" in result) tx.abort(result.error)
  const row = "rows" in result ? (result.rows[0] as LogicalRow) : undefined
  // Допуск щойно бачив цей рядок у тій самій транзакції.
  if (row === undefined)
    tx.anomaly(
      new Error(`the admitted row of ${nameOf(object)} is not readable`)
    )
  const lines = (row.tabularSections ?? {}) as Sections
  return {
    values: headerOf(object, row),
    tabularSections: Object.fromEntries(
      sections.map((section) => [
        section.name,
        (lines[section.name] ?? []).map((line) => writtenLine(section, line)),
      ])
    ),
  }
}

/**
 * Надіслані рядки над збереженими: клітинку, якої вхід не назвав, дає той самий
 * рядок бази, а новому рядку — `fresh`. Власний ключ перемагає й тоді, коли він
 * `null`.
 */
export function linesOver(
  section: RuntimeSection,
  stored: readonly LogicalRow[],
  given: readonly LogicalRow[],
  fresh: LogicalRow = {}
): LogicalRow[] {
  const byKey = new Map(stored.map((line) => [rowKey(section, line), line]))
  return given.map((line) => ({
    ...(byKey.get(rowKey(section, line)) ?? fresh),
    ...line,
  }))
}

const constantsOf = (attributes: readonly RuntimeAttribute[]) =>
  attributeDefaults(attributes.filter((a) => a.insert && a.service !== true))

/**
 * Типові значення метаданих, які створення пише в шапку; `except` — реквізити,
 * які дає щось інше.
 */
export const defaultsOf = (
  object: RuntimeObject,
  op: RowOperation,
  except: (attribute: RuntimeAttribute) => boolean = () => false
): LogicalRow =>
  trustedContent(object, op, {
    values: constantsOf(object.attributes.filter((a) => !except(a))),
  }).values

/** Група власних реквізитів не має, тож ні заповнювати, ні типово давати нічого. */
export function isFolder(object: RuntimeObject, values: LogicalRow): boolean {
  const flag = standardAttribute(object, "isFolder")
  return flag !== undefined && values[flag.name] === true
}

/** Те, що дасть ядро новому рядку ТЧ, якщо вхід клітинки не назвав. */
function lineDefaultsOf(
  object: RuntimeObject,
  op: RowOperation,
  section: RuntimeSection
): LogicalRow {
  const key = "00000000-0000-0000-0000-000000000000"
  const { tabularSections } = trustedContent(object, op, {
    tabularSections: {
      [section.name]: [
        { [section.keyName]: key, ...constantsOf(section.attributes) },
      ],
    },
  })
  // Ключ лишається своїм у кожного рядка: він є завжди й перекриває цей.
  return tabularSections[section.name]![0]!
}

/** Раз на ТЧ: паралельні виклики чекають того самого читання. */
function once(
  read: (section: RuntimeSection) => Promise<readonly LogicalRow[]>
): ObjectState["rows"] {
  const known = new Map<string, Promise<readonly LogicalRow[]>>()
  return (section) => {
    const rows = known.get(section.name) ?? read(section)
    known.set(section.name, rows)
    return rows
  }
}

/**
 * Збережене: шапка — рядок `row`, який віддав замок. Рядки читає людина, у тій
 * самій транзакції, і лише коли їх просять.
 */
export const storedState = (
  tx: TransactionHandle,
  object: RuntimeObject,
  id: string,
  row: LogicalRow
): ObjectState => ({
  values: headerOf(object, row),
  rows: once(
    async (section) =>
      (await storedContent(tx, object, id, [section])).tabularSections[
        section.name
      ]!
  ),
})

/**
 * Кандидат: `stored` (немає — рядок новий) під чернеткою. Чого не названо й
 * сталого типового значення не має, того ключа немає: чи заповнить його база,
 * каталог рантайму не каже.
 */
export function candidateOf(
  object: RuntimeObject,
  op: RowOperation,
  stored: ObjectState | undefined,
  draft: Draft<object>
): ObjectState | { error: CommandError } {
  const { values: named } = draft
  const given = contentOf(
    object,
    op,
    named === undefined ? {} : { values: named }
  )
  if ("error" in given) return given
  const folder = isFolder(object, given.values)
  const base =
    stored?.values ??
    // Ядро ставить власним реквізитам групи `NULL`, а не типове значення.
    defaultsOf(object, op, (a) => folder && !isStandardField(a))
  return {
    values: { ...base, ...given.values },
    rows: once(async (section) => {
      const lines = draft.tabularSections?.[section.name]
      const before = (await stored?.rows(section)) ?? []
      if (lines === undefined) return before
      const { tabularSections } = trustedContent(object, op, {
        tabularSections: { [section.name]: lines },
      })
      return linesOver(
        section,
        before,
        tabularSections[section.name]!,
        lineDefaultsOf(object, op, section)
      )
    }),
  }
}
