import { KIND_REGISTRY, type MetadataRef } from "simetra/model"
import { compareStrings } from "../diagnostics"
import type { ParsedObject } from "./files"
import { objectSchema } from "./model"

/**
 * Замикання `owners` (`docs/architecture/write-core.md` «Поширення позначки»):
 * хто кому підлеглий і в якому порядку команди замикають рядки. Єдине джерело
 * цього факту для перевірок, контрактів ядра, генераторів і каталогу рантайму.
 * Рахується з файлів і реєстру видів: контрактів прав і ядра команд на стадії
 * цілісності ще немає, а контрактів ядра без функцій прав не буде зовсім.
 *
 * Порядок довідників — ОДИН на весь проєкт, а порядок замикання — лише його
 * фільтр: дві команди над різними коренями мусять замикати спільні рядки в
 * тому самому порядку, інакше вони взаємоблокуються. Порядок: ранг (найдовший
 * ланцюжок власників над довідником), тож власник завжди раніше за підлеглий;
 * рівні ранги — за іменем таблиці, далі за схемою.
 */
export interface OwnerGraph {
  /**
   * Довідник і всі досяжні за `owners`, у порядку проєкту. Корінь входить:
   * він перший, бо кожен інший має довший ланцюжок власників.
   */
  closureOf(objectId: string): readonly ParsedObject[]
  /**
   * Чи мають рядки довідника підлеглі: ієрархія або інший довідник називає
   * його власником.
   */
  hasSubordinates(objectId: string): boolean
  /** Чи названо власників (лише допустимих видів і наявних у проєкті). */
  hasOwners(object: ParsedObject): boolean
  /**
   * По одному циклу на кожну зв'язну групу: `path` — власник перед підлеглим,
   * перший елемент повторено наприкінці; `ownerIndex` — запис `owners`
   * першого елемента, що замикає цикл.
   */
  cycles: readonly { path: readonly ParsedObject[]; ownerIndex: number }[]
}

/** Чи має довідник ієрархію: стандартна колонка батька — з реєстру виду. */
export function isHierarchical(object: ParsedObject): boolean {
  return KIND_REGISTRY[object.kind]
    .standardColumns(object.data, undefined)
    .some((column) => column.ref === "self")
}

export function ownerGraphOf(
  objects: readonly ParsedObject[],
  defaultSchema: string
): OwnerGraph {
  const key = (kind: string, name: string) => JSON.stringify([kind, name])
  const byKey = new Map(objects.map((o) => [key(o.kind, o.name), o]))
  const tableName = (o: ParsedObject) =>
    (o.data as { physicalName?: string }).physicalName ?? ""
  const byTable = (a: ParsedObject, b: ParsedObject) =>
    compareStrings(tableName(a), tableName(b)) ||
    compareStrings(
      objectSchema(a, defaultSchema),
      objectSchema(b, defaultSchema)
    )

  // Ребро власник → підлеглий. Власника недопустимого виду чи відсутнього в
  // проєкті пропускаємо: його вже названо помилкою посилання.
  const owners = new Map<
    ParsedObject,
    { owner: ParsedObject; index: number }[]
  >()
  const subordinates = new Map<ParsedObject, ParsedObject[]>()
  const nodes = objects
    .filter((o) => KIND_REGISTRY[o.kind].ownerKinds !== undefined)
    .sort(byTable)
  for (const object of nodes) {
    const allowed = KIND_REGISTRY[object.kind].ownerKinds!
    const declared = (object.data as { owners?: MetadataRef[] }).owners ?? []
    declared.forEach((ref, index) => {
      const owner = byKey.get(key(ref.kind, ref.name))
      if (owner === undefined || !allowed.includes(owner.kind)) return
      owners.set(object, [...(owners.get(object) ?? []), { owner, index }])
      subordinates.set(owner, [...(subordinates.get(owner) ?? []), object])
    })
  }

  /** Досяжні за один і більше кроків; сам — лише коли лежить на циклі. */
  const reachOf = (from: ParsedObject): Set<ParsedObject> => {
    const seen = new Set<ParsedObject>()
    const queue = [from]
    for (const node of queue) {
      for (const next of subordinates.get(node) ?? []) {
        if (seen.has(next)) continue
        seen.add(next)
        queue.push(next)
      }
    }
    return seen
  }
  const reach = new Map(nodes.map((node) => [node, reachOf(node)]))

  // На циклі рангу немає; такий проєкт не компілюється, тож ребро назад лише
  // не повинно зациклити обхід.
  const ranks = new Map<ParsedObject, number>()
  const rankOf = (node: ParsedObject): number => {
    const known = ranks.get(node)
    if (known !== undefined) return known
    ranks.set(node, 0)
    const rank = Math.max(
      0,
      ...(owners.get(node) ?? []).map(({ owner }) => rankOf(owner) + 1)
    )
    ranks.set(node, rank)
    return rank
  }
  // Сортування стабільне, а `nodes` уже за таблицею — це й порядок рівних.
  const order = [...nodes].sort((a, b) => rankOf(a) - rankOf(b))

  /** Найкоротший шлях від `start` назад до нього. */
  const cycleThrough = (start: ParsedObject): ParsedObject[] => {
    const from = new Map<ParsedObject, ParsedObject>()
    const queue = [start]
    for (const node of queue) {
      for (const next of subordinates.get(node) ?? []) {
        if (from.has(next)) continue
        from.set(next, node)
        queue.push(next)
      }
    }
    const path = [start]
    let node = start
    do {
      node = from.get(node)!
      path.unshift(node)
    } while (node !== start)
    return path
  }
  const cycles: { path: ParsedObject[]; ownerIndex: number }[] = []
  const reported = new Set<ParsedObject>()
  for (const node of nodes) {
    if (reported.has(node) || !reach.get(node)!.has(node)) continue
    for (const other of reach.get(node)!) {
      if (reach.get(other)!.has(node)) reported.add(other)
    }
    const path = cycleThrough(node)
    const last = path[path.length - 2]
    const edge = owners.get(node)!.find(({ owner }) => owner === last)!
    cycles.push({ path, ownerIndex: edge.index })
  }

  const byId = new Map(nodes.map((o) => [o.id ?? "", o]))
  const nodeOf = (objectId: string): ParsedObject => {
    const node = byId.get(objectId)
    if (node === undefined) {
      throw new Error(`internal: ${objectId} is not a catalog of the project`)
    }
    return node
  }

  return {
    closureOf(objectId) {
      const root = nodeOf(objectId)
      const members = reach.get(root)!
      return order.filter((o) => o === root || members.has(o))
    },
    hasSubordinates(objectId) {
      const node = nodeOf(objectId)
      return isHierarchical(node) || subordinates.has(node)
    },
    hasOwners: (object) => owners.has(object),
    cycles,
  }
}
