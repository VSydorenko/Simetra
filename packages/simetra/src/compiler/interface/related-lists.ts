import {
  parseStandardElementId,
  type CatalogEntry,
  type CatalogRelatedList,
  type MetadataRef,
} from "simetra/model"
import type { CompiledModel, SourceObject } from "../compile"
import { objectEntity } from "../entity-fields"

const refKey = (ref: MetadataRef) => `${ref.kind}.${ref.name}`

/**
 * Пов'язані списки за id об'єкта-цілі, по всій моделі за один обхід; порядок —
 * `model.objects`, далі реквізити запису. Джерело й ціль — записи `entries`.
 * Список дає оголошений `Ref` шапки з `offerToUser` або стандартне поле
 * власника; авторство й `parent` відпадають тим, що вони не власник. Посилання
 * з рядків табличної частини списку не дають.
 */
export function relatedLists(
  model: CompiledModel,
  entries: readonly Pick<CatalogEntry, "id" | "attributes">[]
): ReadonlyMap<string, readonly CatalogRelatedList[]> {
  const entryById = new Map(entries.map((entry) => [entry.id, entry]))
  const idByRef = new Map(model.objects.map((o) => [refKey(o), o.id]))
  const lists = new Map<string, CatalogRelatedList[]>()

  const addObject = (object: SourceObject) => {
    const entry = entryById.get(object.id)
    if (entry === undefined) return
    const entity = objectEntity(model, object)!
    // Ціль стандартного власника запис не несе: колонка має тип UUID.
    const owners = (object.data as { owners?: MetadataRef[] }).owners ?? []

    for (const attribute of entry.attributes) {
      const { id, name, ref, pair } = attribute
      if (id === undefined) continue
      let targets: (string | undefined)[]
      if (parseStandardElementId(id) !== undefined) {
        if (entity.standard.get(name)?.ref !== "owners") continue
        targets = owners.map((owner) => idByRef.get(refKey(owner)))
      } else {
        if (entity.elements.get(id)?.offerToUser === false) continue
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
        list.push({ object: object.id, attribute: id })
        lists.set(target, list)
      }
    }
  }

  model.objects.forEach(addObject)
  return lists
}
