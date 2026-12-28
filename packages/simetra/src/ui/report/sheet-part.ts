import {
  compileFilter,
  reportCellAttribute,
  reportFilterSides,
  type CatalogEntry,
  type CatalogEntryAttribute,
  type CatalogEntryReport,
  type CatalogIndex,
  type FilterCollator,
  type ReportKeyPart,
  type ReportResultPart,
  type ReportSettings,
} from "simetra/model"
import {
  numberText,
  periodText,
  resolveText,
  valueText,
  type ValueTextOptions,
} from "simetra/ui/model"
import { fieldTitle, reportColumns } from "./report-fields"
import type {
  SheetCell,
  SheetHead,
  SheetPart,
  SheetRow,
  SheetStyle,
  SheetView,
} from "./types"

/*
 * Частина результату звіту → готова таблиця аркуша. Чиста функція: числа, їхній
 * порядок і підсумки дає сервер, тут лише назви, місце «Разом» і вигляд за
 * правилами оформлення. Єдине місце, що знає форму результату.
 */

type Settings = ReportSettings["parts"][number]
type Block = Settings["rows"][number]

/** A part of the settings the numbers were formed with. */
export interface PartSettings extends Settings {
  /** The measures of this part, also when they come from the whole report. */
  readonly measures: string[]
}

/** Частини з показниками, які вони показують, також коли ті спільні. */
export const partsOf = ({ parts, measures }: ReportSettings): PartSettings[] =>
  parts.map((part) => ({ ...part, measures: part.measures ?? measures }))

/** Whether a filter by a measure chose the rows: the totals are of all of them. */
export const isByMeasure = (
  { measures }: Pick<CatalogEntryReport, "measures">,
  filters: ReportSettings["filters"]
): boolean =>
  reportFilterSides(filters, (id) => measures.some((one) => one.id === id))
    .measures.length > 0

type Path = readonly ReportKeyPart[]
type Variant = CatalogEntryReport["variants"][number]

/** A record a report is grouped by, as the server names it. */
export interface ReportRecord {
  readonly entry: CatalogEntry
  readonly key: string
  readonly presentation: string | null
  readonly date?: string | undefined
  /** The field takes several kinds: the name starts with the kind. */
  readonly ofPair: boolean
}

export interface SheetContext {
  readonly report: CatalogEntryReport
  readonly catalog: CatalogIndex
  readonly format: Variant["format"]
  readonly view: Pick<SheetView, "layout" | "total">
  /** The filters the numbers were formed with. */
  readonly filters?: ReportSettings["filters"]
  readonly collator: FilterCollator
  readonly options: Omit<ValueTextOptions, "unknown">
  /** The name of a record, by the rule of its card and of the lists. */
  recordName(record: ReportRecord): string
  /** The title of a field or a measure in the interface language. */
  title(element: {
    readonly name: string
    readonly title?: CatalogEntryReport["title"]
  }): string
}

const NUMBER = { type: "Numeric" } as const

/** Реквізит регістра, з якого показник бере тип. */
function attributeOf(
  { report, catalog }: Pick<SheetContext, "report" | "catalog">,
  source: string,
  is: (column: CatalogEntryAttribute) => boolean
): CatalogEntryAttribute | undefined {
  const register = report.sources.find(({ id }) => id === source)?.register
  return catalog.registerById.get(register ?? "")?.movements?.columns.find(is)
}

const same = (a: Path, b: Path) => JSON.stringify(a) === JSON.stringify(b)

/** Ключ без назв посилань: перейменований запис — та сама група. */
const identity = (path: Path) =>
  path.map(({ field, value }) =>
    value.type === "ref" || value.type === "hiddenRef"
      ? [field, value.id]
      : [field, value]
  )

/**
 * Колонки одного блоку деревом: кожен шлях раз, діти перед своїм підсумком.
 * Порядок сусідів — серверний.
 */
function leavesOf(paths: readonly Path[]): Path[] {
  const unique = paths.filter((path, i) =>
    paths.slice(0, i).every((other) => !same(other, path))
  )
  const under = (parent: Path): Path[] => {
    const level = parent.length
    const children: Path[] = []
    for (const path of unique) {
      if (path.length <= level || !same(path.slice(0, level), parent)) continue
      const child = path.slice(0, level + 1)
      if (!children.some((known) => same(known, child))) children.push(child)
    }
    const own = unique.some((path) => same(path, parent)) ? [parent] : []
    return [...children.flatMap(under), ...own]
  }
  return under([])
}

/** Колонка шапки: назви згори вниз і тотожність кожної, разом із вищими. */
interface Leaf {
  readonly names: readonly string[]
  readonly keys: readonly string[]
}

/**
 * Шапка над показниками: сусідні колонки з однаковим початком шляху — разом. За
 * ключами, а не за назвами: два недоступні записи звуться однаково, а це різні
 * групи.
 */
function headOf(
  leaves: readonly Leaf[],
  measures: readonly string[]
): SheetHead[][] {
  const names = leaves.map((leaf) => leaf.names)
  const depth = Math.max(...names.map((name) => name.length))
  const spread = measures.length
  const head: SheetHead[][] = []
  for (let level = 0; level < depth; level++) {
    const line: SheetHead[] = []
    for (let i = 0; i < names.length;) {
      const name = names[i]!
      let next = i + 1
      if (level < name.length) {
        const isLast = level === name.length - 1
        while (
          !isLast &&
          next < names.length &&
          names[next]!.length > level + 1 &&
          leaves[next]!.keys[level] === leaves[i]!.keys[level]
        )
          next++
        line.push({
          key: `${level}:${i}`,
          text: name[level]!,
          colSpan: (next - i) * spread,
          rowSpan: isLast ? depth - level : 1,
          isLeaf: isLast && spread === 1,
        })
      }
      i = next
    }
    head.push(line)
  }
  if (spread > 1 || depth === 0)
    head.push(
      names.flatMap((_, i) =>
        measures.map((text, j) => ({
          key: `m:${i}:${j}`,
          text,
          colSpan: 1,
          rowSpan: 1,
          isLeaf: true,
        }))
      )
    )
  return head
}

/** What a group shows: its cell and its name in one line. */
export function groupWords(
  context: Pick<SheetContext, "report" | "catalog" | "options" | "recordName">
): {
  cellOf(part: ReportKeyPart): SheetCell
  nameOf(part: ReportKeyPart): string
  /** The deepest record of a chain that has a card. */
  targetOf(
    path: Path
  ): { object: string; key: string; label: string } | undefined
} {
  const { catalog, options } = context
  const attributes = reportColumns(context)
  const cellOf = ({ field, step, value }: ReportKeyPart): SheetCell => {
    switch (value.type) {
      case "empty":
        return { type: "empty" }
      case "noAccess":
        return { type: "noAccess" }
      case "hiddenRef":
        return { type: "hiddenRef", id: value.id }
      case "ref": {
        const { ref, id: key, presentation, date } = value
        const object = ref && `${ref.kind}.${ref.name}`
        const entry = object === null ? undefined : catalog.byRef.get(object)
        if (object === null || entry === undefined)
          return { type: "ref", label: presentation ?? key, target: null }
        const ofPair = attributes.get(field)?.pair !== undefined
        return {
          type: "ref",
          label: context.recordName({
            ...{ entry, key, presentation, date, ofPair },
          }),
          target: { object, key },
        }
      }
      case "value": {
        if (step !== undefined)
          return {
            type: "text",
            text: periodText(String(value.value), step, options),
          }
        const attribute = attributes.get(field)
        const shown =
          attribute === undefined
            ? undefined
            : valueText(attribute, value.value, options)
        // Поле без відомого типу показуємо, як прислав сервер.
        return shown?.type === "text" ||
          shown?.type === "empty" ||
          shown?.type === "unknown"
          ? shown
          : { type: "text", text: String(value.value) }
      }
    }
  }
  const nameOf = (part: ReportKeyPart): string => {
    const cell = cellOf(part)
    if (cell.type === "text") return cell.text
    if (cell.type === "ref") return cell.label
    return resolveText(
      cell.type === "hiddenRef"
        ? "value.hiddenRef"
        : cell.type === "empty"
          ? "value.empty"
          : cell.type === "noAccess"
            ? "value.noAccess"
            : "value.unknown",
      options
    )
  }
  return {
    ...{ cellOf, nameOf },
    targetOf: (path) =>
      path.reduce<ReturnType<ReturnType<typeof groupWords>["targetOf"]>>(
        (found, part) => {
          const cell = cellOf(part)
          return cell.type === "ref" && cell.target !== null
            ? { ...cell.target, label: cell.label }
            : found
        },
        undefined
      ),
  }
}

type Words = Pick<SheetContext, "report" | "title" | "options">

const groupTitles =
  ({ report, title, options }: Words) =>
  (group: Block["groups"][number]) =>
    fieldTitle(report, group, {
      title,
      message: (key) => resolveText(key, options),
    })

const measureTitles = ({ report, title }: Words) => {
  const declared = new Map(report.measures.map((one) => [one.id, one]))
  return (id: string) => {
    const found = declared.get(id)
    return found === undefined ? id : title(found)
  }
}

/**
 * Назви частин звіту: поля назви в налаштуваннях немає, і частину називають її
 * групи. Це й ім'я таблиці для диктора, тож двох однакових не буває: різнять їх
 * показники, а коли й вони ті самі — номер. Єдину частину називає сам звіт.
 */
export function partNames(
  parts: readonly PartSettings[],
  context: Words
): (string | undefined)[] {
  const titleOf = groupTitles(context)
  const measureOf = measureTitles(context)
  // Вкладені групи — через «/», сусідні блоки — через «і»: це різні таблиці.
  const side = (blocks: readonly Block[]) =>
    blocks
      .map(({ groups }) =>
        groups.length === 0
          ? resolveText("result.total", context.options)
          : groups.map(titleOf).join(" / ")
      )
      .join(` ${resolveText("report.and", context.options)} `)
  const isTable = ({ cols = [] }: PartSettings) => cols.length > 0
  const own = (part: PartSettings) =>
    isTable(part) && part.measures.length === 1
      ? [measureOf(part.measures[0]!)]
      : []
  if (parts.length < 2) return parts.map((part) => own(part)[0])
  const bases = parts.map((part) =>
    [part.rows, part.cols ?? []]
      .flatMap((blocks) => (blocks.length === 0 ? [] : [side(blocks)]))
      .join(" × ")
  )
  const twice = (names: readonly string[], name: string) =>
    names.filter((other) => other === name).length > 1
  const names = parts.map((part, i) =>
    [
      bases[i]!,
      ...(twice(bases, bases[i]!)
        ? [part.measures.map(measureOf).join(", ")]
        : own(part)),
    ].join(" · ")
  )
  return names.map((name, i) =>
    twice(names, name)
      ? `${name} (${names.slice(0, i + 1).filter((one) => one === name).length})`
      : name
  )
}

/** The tables of a report result, one per part of its settings. */
export function sheetParts(
  parts: readonly PartSettings[],
  results: readonly ReportResultPart[],
  context: SheetContext
): SheetPart[] {
  const names = partNames(parts, context)
  return results.map((result, i) => ({
    ...sheetPart(String(i), parts[i]!, result, context),
    caption: names[i],
  }))
}

/** The table of one part; its name depends on the other parts. */
function sheetPart(
  key: string,
  settings: PartSettings,
  result: ReportResultPart,
  context: SheetContext
): Omit<SheetPart, "caption"> {
  const { report, options, view } = context
  const { measures } = settings
  const total = resolveText("result.total", options)
  const isTable = (settings.cols?.length ?? 0) > 0
  const attributes = reportColumns(context)
  const groupTitle = groupTitles(context)
  const measureTitle = measureTitles(context)
  const measureType = new Map(
    report.measures.map((one) => [
      one.id,
      "formula" in one
        ? { ...NUMBER, scale: one.scale }
        : (attributeOf(
            context,
            one.source,
            (column) => column.id === one.resource
          ) ?? NUMBER),
    ])
  )

  const { cellOf: groupCell, nameOf } = groupWords(context)

  // Колонки: порядок показу й місце кожної в рядку сервера. Клітинки рядка
  // переставляє той самий перелік, тож число не опиниться під чужою назвою.
  const blocks = [...new Set(result.columns.map(({ block }) => block))]
  const leaves = blocks.flatMap((block) =>
    leavesOf(
      result.columns
        .filter((one) => one.block === block)
        .map(({ path }) => path)
    ).map((path) => ({ block, path }))
  )
  const order = leaves.flatMap(({ block, path }) =>
    measures.map((measure) =>
      result.columns.findIndex(
        (one) =>
          one.block === block && one.measure === measure && same(one.path, path)
      )
    )
  )
  const heads = leaves.map(({ block, path }): Leaf => {
    if (!isTable) return { names: [], keys: [] }
    const groups = settings.cols?.[block]?.groups.length ?? 0
    const names = path.map(nameOf)
    return {
      names: path.length < groups ? [...names, total] : names,
      keys: path.map((_, i) =>
        JSON.stringify([block, identity(path.slice(0, i + 1))])
      ),
    }
  })
  const head = headOf(heads, measures.map(measureTitle))
  const columns = order.map((from, i) => {
    const leaf = Math.floor(i / measures.length)
    const measure = measures[i % measures.length]!
    return {
      ...{ id: result.columns[from]?.id ?? `none:${i}`, measure },
      ...{ title: measureTitle(measure), path: leaves[leaf]!.path },
      over: heads[leaf]!.names.join(" · "),
    }
  })

  const rules = context.format.map((rule) => {
    const { attribute } = rule.when
    const isMeasure = measureType.has(attribute)
    // Клітинку показника судить той самий опис, що й компілятор: десятковий
    // текст, хоч би яким був ресурс.
    const type = isMeasure
      ? reportCellAttribute(attribute)
      : attributes.get(attribute)
    return {
      ...rule,
      isMeasure,
      test:
        type === undefined
          ? () => false
          : compileFilter(
              rule.when,
              new Map([[attribute, { type: type.type, attribute: type }]]),
              context.collator
            ),
    }
  })

  const styled = (
    groups: SheetCell[],
    cells: SheetCell[],
    row: Row
  ): Styled => {
    const groupStyles = groups.map((): SheetStyle | undefined => undefined)
    const cellStyles = cells.map((): SheetStyle | undefined => undefined)
    // За порядком: на одній клітинці діє останнє правило.
    for (const { when, style, isMeasure, test } of rules) {
      const { attribute } = when
      const hit = isMeasure
        ? order.flatMap((from, i) => {
            const cell = row.cells[from]
            return columns[i]!.measure === attribute &&
              cell !== undefined &&
              "value" in cell &&
              test({ [attribute]: cell.value })
              ? [i]
              : []
          })
        : row.key.flatMap(({ field, value }, i) =>
            field === attribute &&
            // Умова про невидимий рядок не каже нічого, як і відбір.
            value.type !== "noAccess" &&
            test({ [attribute]: conditionValue(value, attributes.get(field)) })
              ? [i]
              : []
          )
      if (hit.length === 0) continue
      if (style === "highlight") {
        groupStyles.fill(style)
        cellStyles.fill(style)
      } else if (isMeasure) for (const i of hit) cellStyles[i] = style
      // Колір — лише рядкові самого поля: у рядках під ним поле — чужа назва.
      else if (hit.includes(row.key.length - 1))
        groupStyles[row.key.length - 1] = style
    }
    const paint = (list: SheetCell[], styles: (SheetStyle | undefined)[]) =>
      list.map((cell, i) =>
        styles[i] === undefined ? cell : { ...cell, style: styles[i] }
      )
    return {
      groups: paint(groups, groupStyles),
      cells: paint(cells, cellStyles),
    }
  }

  const rows: SheetRow[] = []
  let isEmpty = settings.rows.some(({ groups }) => groups.length > 0)
  settings.rows.forEach(({ groups }, block) => {
    const own = result.rows.filter((row) => row.block === block)
    if (own.some(({ level }) => level > 0)) isEmpty = false
    const totals = own.filter(({ level }) => level === 0)
    const rest = own.filter(({ level }) => level > 0)
    const ordered =
      view.total === "top" ? [...totals, ...rest] : [...rest, ...totals]
    ordered.forEach((row, i) => {
      const cells = order.map((from): SheetCell => {
        const cell = row.cells[from]
        if (cell === undefined || "missing" in cell)
          return { type: "missing", reason: cell?.missing ?? "none" }
        const type = measureType.get(result.columns[from]!.measure) ?? NUMBER
        return { type: "text", text: numberText(type, cell.value, options) }
      })
      rows.push({
        key: JSON.stringify([block, identity(row.key)]),
        level: row.level,
        isLeaf: row.level === groups.length,
        startsBlock: block > 0 && i === 0,
        path: row.key,
        valueAt: (column) => {
          const cell = row.cells[order[column]!]
          return cell !== undefined && "value" in cell ? cell.value : undefined
        },
        ...styled(row.key.map(groupCell), cells, row),
      })
    })
  })

  // Дані є, коли підсумок має число, крім нуля, або є колонки груп: їх дають дані до
  // відбору. Самі нулі сервер віддає й тоді, коли рухів немає.
  const isFiltered =
    isEmpty &&
    isByMeasure(report, context.filters) &&
    (result.columns.some(({ path }) => path.length > 0) ||
      result.rows.some(({ cells }) =>
        cells.some((cell) => "value" in cell && /[1-9]/.test(cell.value))
      ))
  if (isFiltered) isEmpty = false

  const depth = Math.max(...settings.rows.map(({ groups }) => groups.length))
  return {
    ...{ key, isTable },
    corner: cornerOf(settings.rows, view.layout, depth, groupTitle),
    head,
    columns,
    rows: isEmpty ? [] : rows,
    depth,
    ...{ isEmpty, isFiltered },
  }
}

type Row = ReportResultPart["rows"][number]
type Styled = Pick<SheetRow, "groups" | "cells">

/** Значення групи таким, яким його читає суддя умов. */
function conditionValue(
  value: Exclude<ReportKeyPart["value"], { type: "noAccess" }>,
  attribute: CatalogEntryAttribute | undefined
): unknown {
  if (value.type === "value") return value.value
  if (value.type === "empty") return null
  if (attribute?.pair === undefined) return value.id
  return value.ref === null
    ? null
    : { type: `${value.ref.kind}.${value.ref.name}`, id: value.id }
}

/** Назви груп рядків: одна під одною чи кожна над своєю колонкою. */
function cornerOf(
  blocks: readonly Block[],
  layout: SheetView["layout"],
  depth: number,
  titleOf: (group: Block["groups"][number]) => string
): string[][] {
  if (layout === "columns" && depth > 0)
    return Array.from({ length: depth }, (_, i) => [
      ...new Set(
        blocks.flatMap(({ groups }) =>
          groups[i] === undefined ? [] : [titleOf(groups[i])]
        )
      ),
    ])
  if (blocks.length === 1) return [blocks[0]!.groups.map(titleOf)]
  return [blocks.map(({ groups }) => groups.map(titleOf).join(" / "))]
}
