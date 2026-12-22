import {
  isUuidColumn,
  KIND_REGISTRY,
  type CustomTable,
  type InterfaceComponent,
} from "simetra/model"
import type { CompiledModel, SourceObject } from "../compile"
import { diagnostic, type Diagnostic } from "../diagnostics"
import { entityFields, objectEntity, type EntityField } from "../entity-fields"
import { objectTarget } from "../reference-targets"

const typeOf = ({ standard, element }: EntityField) => {
  const type = standard?.type ?? element
  return type === undefined || "raw" in type ? undefined : type
}

/**
 * Чи несе поле ключ одного запису: стандартне поле-посилання, одиночний `Ref`
 * на об'єкт (посилання на перерахування — мітка, масив — не один ключ) або
 * скалярна колонка uuid прийнятої таблиці.
 */
function holdsRecordKey(target: SourceObject, field: EntityField): boolean {
  if (field.standard?.ref !== undefined) return true
  const type = typeOf(field)
  if (type?.type === "Ref") {
    return (
      type.array !== true &&
      (type.ref === undefined || !KIND_REGISTRY[type.ref.kind].valueElements)
    )
  }
  if (!KIND_REGISTRY[target.kind].declared) return false
  const column = (target.data as CustomTable).columns.find(
    (c) => c.id === field.element?.id
  )
  return column !== undefined && isUuidColumn(column)
}

/** Запити читання компонента, чий `keyAttribute` ключа запису не несе. */
export function componentDiagnostics(
  model: CompiledModel,
  component: SourceObject
): Diagnostic[] {
  const { readQueries } = component.data as InterfaceComponent
  return (readQueries ?? []).flatMap((query, index): Diagnostic[] => {
    const at = `/readQueries/${index}`
    const target = model.objects.find(
      (o) =>
        o.id ===
        objectTarget(
          component,
          `${at}/object`,
          "component.readQuery",
          model.references
        )
    )
    const entity = target && objectEntity(model, target)
    // Об'єкт без таблиці й невідоме ім'я вже звітували попередні стадії.
    if (target === undefined || entity === undefined) return []
    const fields = entityFields(model, entity.main, entity)
    const id = objectTarget(
      component,
      `${at}/keyAttribute`,
      "component.keyAttribute",
      model.references
    )
    const field = fields.find((f) => f.elementId === id)
    if (field === undefined || holdsRecordKey(target, field)) return []
    const type = typeOf(field)
    return [
      diagnostic(
        "interface.query-key-attribute",
        component.file,
        `${at}/keyAttribute`,
        {
          kind: target.kind,
          object: target.name,
          attribute: query.keyAttribute,
          type: `${type?.type ?? "Raw"}${type?.array === true ? "[]" : ""}`,
          attributes: fields
            .filter((f) => f.elementId !== undefined)
            .filter((f) => holdsRecordKey(target, f))
            .map((f) => f.name)
            .join(", "),
        }
      ),
    ]
  })
}
