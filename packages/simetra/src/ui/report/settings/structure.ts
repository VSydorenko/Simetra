import {
  reportNodeFields,
  reportNodes,
  reportSettingsSchema,
  type ReportNode,
  type ReportPeriodStep,
  type ReportSettings,
  type ReportStandardField,
} from "simetra/model"

/*
 * Структура звіту, яку людина складає в дереві вікна: чисті функції над частинами
 * налаштувань. Місце називає стійкий ключ, а не шлях: після переміщення вибраним
 * лишається те саме поле, і недописане в його налаштуваннях не переходить сусідові.
 */

export type StructureParts = ReportSettings["parts"]
type Part = StructureParts[number]
export type PartSide = "rows" | "cols"

/** What a person takes for a field of the tree. */
export interface StructureField {
  readonly field: string
  readonly step?: ReportPeriodStep | undefined
}

/** The whole report: the root of the tree. */
export const REPORT_KEY = "report"

// Символ, а не поле: копія `{...node}` несе його далі, а схема, JSON і порівняння
// налаштувань текстом його не бачать.
const KEY: unique symbol = Symbol("structure key")
interface Keyed {
  [KEY]?: string
}
let last = 0
const keyed = <T extends object>(one: T): T => ({
  ...one,
  [KEY]: (one as Keyed)[KEY] ?? `n${++last}`,
})
const keyOf = (one: object): string => (one as Keyed)[KEY]!

const keyedNodes = (nodes: readonly ReportNode[]): ReportNode[] =>
  nodes.map((node) =>
    keyed(
      node.rows === undefined ? node : { ...node, rows: keyedNodes(node.rows) }
    )
  )

/** The parts with a key on every table and field; one that has a key keeps it. */
export const withKeys = (parts: StructureParts): StructureParts =>
  parts.map((part) =>
    keyed({
      ...part,
      rows: keyedNodes(part.rows),
      ...(part.cols === undefined ? {} : { cols: keyedNodes(part.cols) }),
    })
  )

/** The settings as a report takes them: plain data without the keys. */
export const withoutKeys = <T>(settings: T): T => structuredClone(settings)

export type StructureItem = {
  readonly key: string
  /** The key of the item it stands in; the whole report has none. */
  readonly parent: string | undefined
  readonly children: readonly string[]
} & (
  | { readonly kind: "report" }
  | { readonly kind: "part"; readonly at: number; readonly part: Part }
  | {
      /** «Rows» or «Columns» of a table; a list has no such items. */
      readonly kind: "side"
      readonly at: number
      readonly side: PartSide
    }
  | {
      readonly kind: "field"
      readonly at: number
      readonly side: PartSide
      /** The place in the tree of the side, as `node` of T0. */
      readonly node: readonly number[]
      readonly field: ReportNode
    }
)

const sideKey = (part: string, side: PartSide) => `${part}:${side}`

/** Every item of the tree by its key, in the order they are shown. */
export function structureOf(
  parts: StructureParts
): ReadonlyMap<string, StructureItem> {
  const items = new Map<string, StructureItem>()
  const fields = (
    nodes: readonly ReportNode[],
    parent: string,
    at: number,
    side: PartSide,
    above: readonly number[] = []
  ) =>
    nodes.forEach((field, i) => {
      const key = keyOf(field)
      const node = [...above, i]
      const children = (field.rows ?? []).map(keyOf)
      items.set(key, {
        ...{ key, parent, children, kind: "field", at, side, node, field },
      })
      fields(field.rows ?? [], key, at, side, node)
    })
  const keys = parts.map(keyOf)
  items.set(REPORT_KEY, {
    ...{ key: REPORT_KEY, parent: undefined, children: keys, kind: "report" },
  })
  parts.forEach((part, at) => {
    const key = keys[at]!
    const { rows, cols } = part
    const about = { key, parent: REPORT_KEY, kind: "part", at, part } as const
    if (cols === undefined) {
      items.set(key, { ...about, children: rows.map(keyOf) })
      return fields(rows, key, at, "rows")
    }
    const sides = [
      ["rows", rows],
      ["cols", cols],
    ] as const
    items.set(key, {
      ...about,
      children: sides.map(([side]) => sideKey(key, side)),
    })
    for (const [side, nodes] of sides) {
      const own = sideKey(key, side)
      items.set(own, {
        ...{ key: own, parent: key, children: nodes.map(keyOf) },
        ...{ kind: "side", at, side },
      })
      fields(nodes, own, at, side)
    }
  })
  return items
}

/** The key of the item a path of the settings leads to, the deepest that exists. */
export function structureKeyAt(
  parts: StructureParts,
  path: readonly PropertyKey[]
): string {
  const [head, at, side, ...rest] = path
  const part = head === "parts" ? parts[Number(at)] : undefined
  if (part === undefined) return REPORT_KEY
  const key = keyOf(part)
  if (side !== "rows" && side !== "cols") return key
  let found = part.cols === undefined ? key : sideKey(key, side)
  let nodes = part[side]
  for (const step of rest) {
    if (step === "rows") continue
    const node = typeof step === "number" ? nodes?.[step] : undefined
    if (node === undefined) break
    found = keyOf(node)
    nodes = node.rows
  }
  return found
}

/** What a button does with the selected item. */
export type StructureAct =
  "up" | "down" | "out" | "in" | "swapUp" | "swapDown" | "remove"

/** Where a chosen field goes. */
export type StructureInsert =
  /** Inside the selected item; on the whole report — a new list. */
  | "inside"
  | "above"
  | "instead"
  /** In the row of the selected field, after the fields it has. */
  | "beside"
  | "newList"
  | "newTable"

export interface StructureChange {
  readonly parts: StructureParts
  /** The key of the item that is selected now. */
  readonly selected: string
}

/** Ключі вузла в порядку схеми: збережене налаштування рівняють і текстом. */
function inOrder(node: ReportNode): ReportNode {
  const { field, step, with: beside, rows, ...kept } = node
  const { order, filters, off, format, ...own } = kept
  return {
    field,
    ...(step === undefined ? {} : { step }),
    ...(beside === undefined ? {} : { with: beside }),
    ...(rows === undefined ? {} : { rows }),
    ...(order === undefined ? {} : { order }),
    ...(filters === undefined ? {} : { filters }),
    ...(off === undefined ? {} : { off }),
    ...(format === undefined ? {} : { format }),
    // Ключ місця в дереві — символ: він їде далі з вузлом.
    ...own,
  }
}

/** Поле без дітей не має й ключа `rows`: форма листка одна. */
function withRows(node: ReportNode, rows: readonly ReportNode[]): ReportNode {
  return inOrder({ ...node, rows: rows.length === 0 ? undefined : [...rows] })
}

/** Сусіди з місцем `node`, змінені на `change`; решта дерева та сама. */
function atSiblings(
  nodes: readonly ReportNode[],
  above: readonly number[],
  change: (siblings: readonly ReportNode[]) => readonly ReportNode[]
): ReportNode[] {
  const [head, ...rest] = above
  if (head === undefined) return [...change(nodes)]
  return nodes.map((node, i) =>
    i === head
      ? withRows(node, atSiblings(node.rows ?? [], rest, change))
      : node
  )
}

const swapped = <T>(list: readonly T[], a: number, b: number): T[] =>
  list.map((one, i) => (i === a ? list[b]! : i === b ? list[a]! : one))

type FieldItem = Extract<StructureItem, { kind: "field" }>

function inPart(
  parts: StructureParts,
  { at, side }: Pick<FieldItem, "at" | "side">,
  above: readonly number[],
  change: (siblings: readonly ReportNode[]) => readonly ReportNode[]
): StructureParts {
  return parts.map((part, i) =>
    i === at
      ? { ...part, [side]: atSiblings(part[side] ?? [], above, change) }
      : part
  )
}

/** The same tree with another field in the place of the item, its children too. */
export const withNode = (
  parts: StructureParts,
  item: Pick<FieldItem, "at" | "side" | "node">,
  node: ReportNode
): StructureParts =>
  inPart(parts, item, item.node.slice(0, -1), (list) =>
    list.map((one, i) => (i === item.node.at(-1) ? inOrder(node) : one))
  )

/** Поле й те, у якому воно стоїть, міняються місцями; діти лишаються на рівнях. */
const exchanged = (outer: ReportNode, at: number): ReportNode => {
  const inside = outer.rows!
  const inner = inside[at]!
  const down = withRows(outer, inner.rows ?? [])
  return withRows(
    inner,
    inside.map((one, i) => (i === at ? down : one))
  )
}

/**
 * The structure after a press; `undefined` — there is nowhere to move. Everything
 * a field has of its own goes with the field.
 */
export function structureAfter(
  parts: StructureParts,
  key: string,
  act: StructureAct
): StructureChange | undefined {
  const item = structureOf(parts).get(key)
  if (item === undefined || item.kind === "report" || item.kind === "side")
    return undefined
  if (item.kind === "part") {
    const { at } = item
    if (act === "remove")
      return parts.length === 1
        ? undefined
        : { parts: parts.filter((_, i) => i !== at), selected: REPORT_KEY }
    const to = act === "up" ? at - 1 : act === "down" ? at + 1 : -1
    return parts[to] === undefined
      ? undefined
      : { parts: swapped(parts, at, to), selected: key }
  }
  const above = item.node.slice(0, -1)
  const at = item.node.at(-1)!
  const isNested = above.length > 0
  const change = (
    place: readonly number[],
    next: (siblings: readonly ReportNode[]) => readonly ReportNode[],
    selected = key
  ) => ({ parts: inPart(parts, item, place, next), selected })
  const siblings = above.reduce<readonly ReportNode[]>(
    (nodes, i) => nodes[i]!.rows ?? [],
    parts[item.at]![item.side] ?? []
  ).length
  switch (act) {
    case "remove":
      return change(
        above,
        (list) => list.filter((_, i) => i !== at),
        item.parent
      )
    case "up":
      return at === 0
        ? undefined
        : change(above, (list) => swapped(list, at, at - 1))
    case "down":
      return at === siblings - 1
        ? undefined
        : change(above, (list) => swapped(list, at, at + 1))
    case "in":
      // Під попереднього сусіда, останнім у ньому.
      return at === 0
        ? undefined
        : change(above, (list) =>
            list.flatMap((one, i) =>
              i === at
                ? []
                : i === at - 1
                  ? withRows(one, [...(one.rows ?? []), list[at]!])
                  : one
            )
          )
    case "out": {
      const from = above.at(-1)!
      return !isNested
        ? undefined
        : change(above.slice(0, -1), (list) =>
            list.flatMap((one, i) =>
              i === from
                ? [
                    withRows(
                      one,
                      one.rows!.filter((_, n) => n !== at)
                    ),
                    one.rows![at]!,
                  ]
                : one
            )
          )
    }
    case "swapUp": {
      const from = above.at(-1)!
      return !isNested
        ? undefined
        : change(above.slice(0, -1), (list) =>
            list.map((one, i) => (i === from ? exchanged(one, at) : one))
          )
    }
    case "swapDown":
      return item.children.length === 0
        ? undefined
        : change(above, (list) =>
            list.map((one, i) => (i === at ? exchanged(one, 0) : one))
          )
  }
}

/**
 * Вузол без порядку й правил за полем, якого в ньому вже немає: вони нічого не
 * робили б. Відбір далі звужує рядки: його лишаємо людині.
 */
function withoutTraces(node: ReportNode, gone: string): ReportNode {
  const order = node.order?.filter(({ by }) => by !== gone)
  const format = node.format?.filter(({ when }) => when.attribute !== gone)
  return inOrder({
    ...node,
    order: order?.length ? order : undefined,
    format: format?.length ? format : undefined,
  })
}

/** The structure without a field that stands beside the first one of the row. */
export function structureWithout(
  parts: StructureParts,
  item: FieldItem,
  beside: string
): StructureParts {
  const left = item.field.with?.filter(({ field }) => field !== beside)
  return withNode(
    parts,
    item,
    withoutTraces(
      { ...item.field, with: left?.length ? left : undefined },
      beside
    )
  )
}

/** The structure with a chosen field; `undefined` — no such place. */
export function structureWith(
  parts: StructureParts,
  key: string,
  insert: StructureInsert,
  { field, step }: StructureField
): StructureChange | undefined {
  const item = structureOf(parts).get(key)
  const group: ReportNode = {
    field,
    ...(step === undefined ? {} : { step }),
  }
  const node = keyed(group)
  const selected = keyOf(node)
  const isNew = insert === "newList" || insert === "newTable"
  if (isNew || (insert === "inside" && item?.kind === "report")) {
    const cols = insert === "newTable" ? { cols: [] } : {}
    return {
      parts: [...parts, keyed({ rows: [node], ...cols })],
      selected,
    }
  }
  if (item === undefined || item.kind === "report") return undefined
  if (item.kind !== "field") {
    if (insert !== "inside") return undefined
    const side = item.kind === "side" ? item.side : "rows"
    const place = { at: item.at, side }
    return {
      parts: inPart(parts, place, [], (list) => [...list, node]),
      selected,
    }
  }
  if (insert === "inside")
    return {
      parts: inPart(parts, item, item.node, (list) => [...list, node]),
      selected,
    }
  const at = item.node.at(-1)!
  return {
    parts: inPart(parts, item, item.node.slice(0, -1), (list) =>
      list.map((one, i) => {
        if (i !== at) return one
        if (insert === "above") return withRows(node, [one])
        // Крок лише в періоду, а він у рядку сам: із кроком його й відмовить схема.
        if (insert === "beside")
          return inOrder({ ...one, with: [...(one.with ?? []), group] })
        // Ключ, діти й решта полів рядка лишаються: замінюють поле, а не місце в
        // дереві.
        const next = { ...one, field, step }
        return field === one.field
          ? inOrder(next)
          : withoutTraces(next, one.field)
      })
    ),
    selected: insert === "above" ? selected : key,
  }
}

/** Why the report would not take a change. */
export type StructureRefusal =
  /** Too many fields one inside another, or side by side. */
  | { readonly by: "depth" }
  | { readonly by: "leaves" }
  /** Too many pairs of a field of rows and a field of columns, all tables together. */
  | { readonly by: "crossings" }
  | {
      /** The same field would stand twice: on one way, or in both sides of a table. */
      readonly by: "duplicate"
      readonly across: boolean
      /** The key of the lower one, in columns when it is `across`. */
      readonly key: string
    }
  /** A period beside another field of its row, or a document not the first there. */
  | { readonly by: "pair"; readonly standard: ReportStandardField }

/** Відмови самої структури: решту налаштувань судить вікно, а не кнопка. */
function refusedStructure(
  settings: ReportSettings,
  parts: StructureParts
): StructureRefusal[] {
  const { error } = reportSettingsSchema.safeParse(
    withoutKeys({
      ...settings,
      // Свого частини кнопка не міняє, а порожні колонки ще заповнять.
      parts: parts.map(({ rows, cols }) => ({
        rows,
        ...(cols === undefined || cols.length === 0 ? {} : { cols }),
      })),
    })
  )
  return (error?.issues ?? []).flatMap((issue): StructureRefusal[] => {
    if (issue.code !== "custom" || issue.path[0] !== "parts") return []
    const { rule, with: other, name } = issue.params ?? {}
    // Глибину схема відмовляє на полі, а листки — на цілому боці таблиці.
    if (rule === "report.limits")
      return [{ by: issue.path.at(-1) === "field" ? "depth" : "leaves" }]
    if (rule === "report.crossings") return [{ by: "crossings" }]
    if (rule === "report.pair-field")
      return [{ by: "pair", standard: name as ReportStandardField }]
    if (rule !== "report.duplicate") return []
    const key = structureKeyAt(parts, issue.path)
    return [{ by: "duplicate", across: other !== undefined, key }]
  })
}

/**
 * Why the report would not take the next structure when it takes the present one;
 * one that is refused already may still be changed step by step.
 */
export function structureRefusal(
  settings: ReportSettings,
  next: StructureParts
): StructureRefusal | undefined {
  const refused = refusedStructure(settings, next)
  if (refused.length === 0) return undefined
  return refused.length > refusedStructure(settings, settings.parts).length
    ? refused[0]
    : undefined
}

/** How many fields go away with the item, those of its own row not counted. */
export const fieldsInside = ({ rows }: Pick<ReportNode, "rows">): number =>
  reportNodes(rows).flatMap(({ chain }) => reportNodeFields(chain.at(-1)!))
    .length
