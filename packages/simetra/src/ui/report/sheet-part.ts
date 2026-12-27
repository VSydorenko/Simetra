import {
  compileFilter,
  type CatalogEntryAttribute,
  type CatalogEntryReport,
  type CatalogIndex,
  type FilterCollator,
  type FilterCondition,
  type ReportCell,
  type ReportKeyPart,
} from "simetra/model"
import {
  numberText,
  resolveText,
  valueText,
  type ValueTextOptions,
} from "simetra/ui/model"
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

interface Block {
  readonly groups: readonly { readonly field: string }[]
}

/** A part of the settings the numbers were formed with. */
export interface PartSettings {
  readonly rows: readonly Block[]
  readonly cols?: readonly Block[]
  /** The measures of this part, also when they come from the whole report. */
  readonly measures: readonly string[]
}

type Path = readonly ReportKeyPart[]

/** A part of the result; `block` is the place of the block in its part. */
export interface PartResult {
  readonly columns: readonly {
    readonly id: string
    readonly measure: string
    readonly block: number
    readonly path: Path
  }[]
  readonly rows: readonly {
    readonly block: number
    readonly level: number
    readonly key: Path
    readonly cells: readonly ReportCell[]
  }[]
}

export interface FormatRule {
  readonly when: FilterCondition
  readonly style: SheetStyle
}

export interface SheetContext {
  readonly report: CatalogEntryReport
  readonly catalog: CatalogIndex
  readonly format: readonly FormatRule[]
  readonly view: Pick<SheetView, "layout" | "total">
  readonly collator: FilterCollator
  readonly options: Omit<ValueTextOptions, "unknown">
  /** The title of a field or a measure in the interface language. */
  title(element: {
    readonly name: string
    readonly title?: CatalogEntryReport["title"]
  }): string
}

const NUMBER = { type: "Numeric", array: false } as const

/** Реквізит регістра, з якого поле чи показник бере тип. */
function attributeOf(
  { report, catalog }: SheetContext,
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

/** The table of one part of a report result. */
export function sheetPart(
  key: string,
  settings: PartSettings,
  result: PartResult,
  context: SheetContext
): SheetPart {
  const { report, catalog, options, title, view } = context
  const { measures } = settings
  const total = resolveText("result.total", options)
  const isTable = (settings.cols?.length ?? 0) > 0
  const attributes = new Map(
    report.fields.map(({ id, from }) => [
      id,
      attributeOf(
        context,
        from[0]!.source,
        ({ name }) => name === from[0]!.attribute
      ),
    ])
  )
  const fieldTitle = ({ field }: { readonly field: string }) => {
    const found = report.fields.find(({ id }) => id === field)
    return found === undefined ? field : title(found)
  }
  const declared = new Map(report.measures.map((one) => [one.id, one]))
  const measureTitle = (id: string) => {
    const found = declared.get(id)
    return found === undefined ? id : title(found)
  }
  const measureType = new Map(
    [...declared].map(([id, one]) => [
      id,
      "formula" in one
        ? { ...NUMBER, scale: one.scale }
        : (attributeOf(
            context,
            one.source,
            (column) => column.id === one.resource
          ) ?? NUMBER),
    ])
  )

  const groupCell = ({ field, value }: ReportKeyPart): SheetCell => {
    switch (value.type) {
      case "empty":
        return { type: "empty" }
      case "hiddenRef":
        return { type: "hiddenRef", id: value.id }
      case "ref": {
        const object = value.ref && `${value.ref.kind}.${value.ref.name}`
        return {
          type: "ref",
          label: value.presentation ?? value.id,
          target:
            object !== null && catalog.byRef.has(object)
              ? { object, key: value.id }
              : null,
        }
      }
      case "value": {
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
    const cell = groupCell(part)
    if (cell.type === "text") return cell.text
    if (cell.type === "ref") return cell.label
    return resolveText(
      cell.type === "hiddenRef"
        ? "value.hiddenRef"
        : cell.type === "empty"
          ? "value.empty"
          : "value.unknown",
      options
    )
  }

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
  const columns = order.map((from, i) => ({
    id: result.columns[from]?.id ?? `none:${i}`,
    measure: measures[i % measures.length]!,
  }))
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

  const rules = context.format.map((rule) => {
    const { attribute } = rule.when
    const type = measureType.get(attribute) ?? attributes.get(attribute)
    return {
      ...rule,
      isMeasure: measureType.has(attribute),
      test:
        type === undefined
          ? () => false
          : compileFilter(
              rule.when,
              new Map([
                [
                  attribute,
                  {
                    type: type.type,
                    attribute: type as CatalogEntryAttribute,
                  },
                ],
              ]),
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
            test({ [attribute]: conditionValue(value, attributes.get(field)) })
              ? [i]
              : []
          )
      if (hit.length === 0) continue
      if (style === "highlight") {
        groupStyles.fill(style)
        cellStyles.fill(style)
      } else
        for (const i of hit) (isMeasure ? cellStyles : groupStyles)[i] = style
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
        ...styled(row.key.map(groupCell), cells, row),
      })
    })
  })

  const depth = Math.max(...settings.rows.map(({ groups }) => groups.length))
  return {
    key,
    caption:
      isTable && measures.length === 1 ? measureTitle(measures[0]!) : undefined,
    corner: cornerOf(settings.rows, view.layout, depth, fieldTitle),
    head,
    columns,
    rows: isEmpty ? [] : rows,
    depth,
    isEmpty,
  }
}

type Row = PartResult["rows"][number]
type Styled = Pick<SheetRow, "groups" | "cells">

/** Значення групи таким, яким його читає суддя умов. */
function conditionValue(
  value: ReportKeyPart["value"],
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
