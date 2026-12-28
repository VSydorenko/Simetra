import {
  parseStandardElementId,
  type CatalogEntry,
  type CatalogEntryRegister,
  type CatalogRelatedList,
  type MetadataRef,
} from "simetra/model"
import type { CompiledModel, SourceObject } from "../compile"
import { objectEntity } from "../entity-fields"
import {
  standardRefTargets,
  standardTargetRefs,
} from "../stages/standard-targets"

const refKey = (ref: MetadataRef) => `${ref.kind}.${ref.name}`

/** Реквізит, за яким об'єкт `object` посилається на ціль. */
export interface IncomingReference extends CatalogRelatedList {
  /** Ім'я реквізиту — для тексту діагностики. */
  name: string
  /**
   * Чи пропонує список інтерфейс: оголошений `Ref` без `offerToUser: false`
   * або власник. Решту посилань список лише приймає, коли його оголошено.
   */
  offered: boolean
}

/**
 * Одиночні посилання шапки за id об'єкта-цілі, по всій моделі за один обхід;
 * порядок — `model.objects`, далі реквізити запису. Джерело й ціль — записи
 * `entries`. Посилання дає оголошений `Ref` і кожне стандартне поле-посилання
 * (власник, батько, авторство, учасник). Масив посилань і посилання з рядків
 * табличної частини сюди не входять.
 */
export function incomingReferences(
  model: CompiledModel,
  entries: readonly Pick<CatalogEntry, "id" | "attributes">[]
): ReadonlyMap<string, readonly IncomingReference[]> {
  const entryById = new Map(entries.map((entry) => [entry.id, entry]))
  const idByRef = new Map(model.objects.map((o) => [refKey(o), o.id]))
  const standardTargets = standardRefTargets(model.objects, model.project)
  const lists = new Map<string, IncomingReference[]>()

  const addObject = (object: SourceObject) => {
    const entry = entryById.get(object.id)
    if (entry === undefined) return
    const entity = objectEntity(model, object)!
    for (const attribute of entry.attributes) {
      const { id, name, ref, pair } = attribute
      if (id === undefined) continue
      let targets: (string | undefined)[]
      let offered: boolean
      if (parseStandardElementId(id) !== undefined) {
        // Ціль — з реєстру видів, а не із запису: `offered` залежить від
        // факту `ref`, а в кількох власників запис несе пару.
        const column = entity.standard.get(name)
        if (column?.ref === undefined) continue
        targets =
          column.ref === "self"
            ? [object.id]
            : standardTargetRefs(column, object.data, standardTargets).map(
                (target) => idByRef.get(refKey(target))
              )
        offered = column.ref === "owners"
      } else {
        offered = entity.elements.get(id)?.offerToUser !== false
        // Масив і перерахування не мають ні `ref`, ні `pair`.
        targets =
          pair === undefined
            ? [ref?.object]
            : pair.targets.map((t) => idByRef.get(refKey(t.object)))
      }
      // Схема не забороняє повтору цілі, а пара від нього одна.
      for (const target of new Set(targets)) {
        if (target === undefined || !entryById.has(target)) continue
        const list = lists.get(target) ?? []
        list.push({
          object: object.id,
          attribute: id,
          name,
          offered,
        })
        lists.set(target, list)
      }
    }
  }

  model.objects.forEach(addObject)
  return lists
}

/** Списки типової форми й каталогу елементів: лише `offered`. */
export function relatedLists(
  model: CompiledModel,
  entries: readonly Pick<CatalogEntry, "id" | "attributes">[]
): ReadonlyMap<string, readonly CatalogRelatedList[]> {
  return new Map(
    [...incomingReferences(model, entries)].map(([target, references]) => [
      target,
      references
        .filter((reference) => reference.offered)
        .map(({ object, attribute }) => ({ object, attribute })),
    ])
  )
}

/**
 * Чому регістра немає в каталозі клієнта; `undefined` — він там є або це не
 * регістр. Суддя — готовий каталог, а не копія умов його побудови: інакше вони
 * розійшлися б.
 */
export function unreadRegister(
  model: CompiledModel,
  id: string | undefined,
  registers: Pick<ReadonlySet<string>, "has">
): "source" | "recorder" | undefined {
  const contract = model.contracts.registers.find((r) => r.registerId === id)
  if (contract === undefined || registers.has(contract.registerId))
    return undefined
  return contract.source === undefined ? "source" : "recorder"
}

/**
 * Виміри регістра, що посилаються на об'єкт, зокрема один із кількох видів
 * цілі: за ними картка закріплює записи. Ресурс чи реквізит ключа не звужує, а
 * рухи документа показує його власна вкладка.
 */
export const dimensionsOf = (
  { fields }: Pick<CatalogEntryRegister, "fields">,
  object: Pick<SourceObject, "id" | "kind" | "name">
): readonly { id?: string | undefined; name: string }[] =>
  fields.filter(
    ({ role, ref, pair }) =>
      role === "dimension" &&
      (ref?.object === object.id ||
        pair?.targets.some((t) => refKey(t.object) === refKey(object)))
  )
