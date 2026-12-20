import { KIND_REGISTRY, METADATA_KINDS, type MetadataKind } from "simetra/model"
import type { z } from "zod"

/**
 * Позиції `MetadataRef` у даних виду — з його Zod-схеми, а не з форми значення
 * (Р-UI1-14, ADR-0174): запис скалярів зі змістом `{ kind, name }` — дані, а
 * не посилання. Автомат над схемою: вузол — одна схема, дуга — ключ об'єкта чи
 * `*` (елемент масиву, ключ запису); обгортки й гілки союзу — дуги без ключа.
 * Вузол на схему (а не дерево шляхів) замикає рекурсію: вкладена форма на
 * будь-яку глибину — той самий вузол.
 */
export interface RefNode {
  /** Тут схема дозволяє `MetadataRef`. */
  isRef: boolean
  keys: Map<string, RefNode>
  star: RefNode[]
  /** Дуги без ключа: обгортка, гілка союзу, ліва й права частини. */
  alts: RefNode[]
}

type Def = {
  type: string
  shape?: Record<string, z.core.$ZodType>
  innerType?: z.core.$ZodType
  element?: z.core.$ZodType
  valueType?: z.core.$ZodType
  options?: z.core.$ZodType[]
  in?: z.core.$ZodType
  out?: z.core.$ZodType
  items?: z.core.$ZodType[]
  left?: z.core.$ZodType
  right?: z.core.$ZodType
  getter?: () => z.core.$ZodType
}

const KINDS: ReadonlySet<unknown> = new Set(METADATA_KINDS)

/**
 * Схема `kind` посилання: лише види метаданих — схема всіх видів чи літерал
 * або енам одного з них (`{ kind: "PgEnum", name }` колонки прийнятої
 * таблиці). За значеннями, а не за тотожністю схеми: `meta()` клонує схему.
 */
function isKindSchema(schema: z.core.$ZodType | undefined): boolean {
  const def = schema?._zod.def as
    | { type: string; values?: unknown[]; entries?: Record<string, unknown> }
    | undefined
  const values =
    def?.type === "literal"
      ? def.values
      : def?.type === "enum"
        ? Object.values(def.entries ?? {})
        : undefined
  return (
    values !== undefined &&
    values.length > 0 &&
    values.every((value) => KINDS.has(value))
  )
}

const WRAPPERS = new Set([
  "optional",
  "default",
  "nullable",
  "readonly",
  "prefault",
  "nonoptional",
  "catch",
])

function build(
  schema: z.core.$ZodType,
  nodes: Map<z.core.$ZodType, RefNode>
): RefNode {
  const known = nodes.get(schema)
  if (known !== undefined) return known
  const node: RefNode = { isRef: false, keys: new Map(), star: [], alts: [] }
  // Вузол кешується до обходу дітей: рекурсивна схема повертається в нього.
  nodes.set(schema, node)
  const def = schema._zod.def as unknown as Def
  const child = (s: z.core.$ZodType | undefined) =>
    s === undefined ? [] : [build(s, nodes)]
  if (def.type === "object") {
    const shape = def.shape ?? {}
    // `MetadataRef` — об'єкт рівно з `kind` і `name`, де `kind` — вид
    // метаданих. Рівно два ключі: корінь файлу виду теж має літерал `kind` і
    // `name`, але посиланням не є.
    const keys = Object.keys(shape)
    node.isRef =
      keys.length === 2 && "name" in shape && isKindSchema(shape.kind)
    for (const [key, value] of Object.entries(shape)) {
      node.keys.set(key, build(value, nodes))
    }
  } else if (WRAPPERS.has(def.type)) {
    node.alts.push(...child(def.innerType))
  } else if (def.type === "array") {
    node.star.push(...child(def.element))
  } else if (def.type === "record") {
    node.star.push(...child(def.valueType))
  } else if (def.type === "tuple") {
    node.star.push(...(def.items ?? []).map((item) => build(item, nodes)))
  } else if (def.type === "union") {
    node.alts.push(...(def.options ?? []).map((o) => build(o, nodes)))
  } else if (def.type === "pipe") {
    node.alts.push(...child(def.in), ...child(def.out))
  } else if (def.type === "intersection") {
    node.alts.push(...child(def.left), ...child(def.right))
  } else if (def.type === "lazy") {
    node.alts.push(...child(def.getter?.()))
  }
  return node
}

function closure(states: Iterable<RefNode>): Set<RefNode> {
  const result = new Set<RefNode>()
  const stack = [...states]
  while (stack.length > 0) {
    const node = stack.pop()!
    if (result.has(node)) continue
    result.add(node)
    stack.push(...node.alts)
  }
  return result
}

const rootByKind = new Map<MetadataKind, ReadonlySet<RefNode>>()

/** Стан автомата в корені даних виду; кеш на вид, схема не змінюється. */
export function refPositionsRoot(kind: MetadataKind): ReadonlySet<RefNode> {
  let root = rootByKind.get(kind)
  if (root === undefined) {
    root = closure([build(KIND_REGISTRY[kind].schema, new Map())])
    rootByKind.set(kind, root)
  }
  return root
}

/** Стани після кроку в даних: ключ об'єкта (рядок) чи індекс масиву (число). */
export function stepRefPositions(
  states: ReadonlySet<RefNode>,
  segment: string | number
): ReadonlySet<RefNode> {
  const next: RefNode[] = []
  for (const node of states) {
    if (typeof segment === "string") {
      const keyed = node.keys.get(segment)
      if (keyed !== undefined) next.push(keyed)
    }
    next.push(...node.star)
  }
  return closure(next)
}

/** Схема дозволяє `MetadataRef` у цій позиції. */
export function allowsMetadataRef(states: ReadonlySet<RefNode>): boolean {
  for (const node of states) if (node.isRef) return true
  return false
}
