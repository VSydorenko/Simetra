import {
  isObjectOrigin,
  tabularParentColumn,
  type Attribute,
  type AttributeCase,
  type PhysicalSnapshot,
} from "simetra/model"
import type { QualifiedName } from "./contracts"
import { compareStrings } from "./diagnostics"
import { hierarchyTables } from "./hierarchy-units"
import type { ParsedObject } from "./stages/files"
import { folderColumnOf, type ModelStageResult } from "./stages/model"
import { styleFreeColumn } from "./standard-column"

/** A catalog whose rows are folders and items, as the physical model holds it. */
export interface FolderContract {
  objectId: string
  table: QualifiedName
  key: string
  /** The column that says the row is a folder. */
  folder: string
  /** The column of the hierarchy parent. */
  parent: string
  /**
   * Own attributes in the order of the file: a folder has none of them. `check`
   * is the CHECK that holds it, by the name stage 3 assigned.
   */
  attributes: {
    attributeId: string
    columns: string[]
    /** An item must have a value: the column itself is nullable. */
    requiredForItem: boolean
    check: string
  }[]
  /** Tabular sections: a folder has no lines. `parent` is the owner column. */
  sections: { table: QualifiedName; parent: string }[]
}

/**
 * Довідники з групами за `objectId`. Похідне від фізичного знімка: імена
 * обмежень призначила стадія 3, тож контракт їх не перераховує.
 */
export function folderContracts(
  objects: readonly ParsedObject[],
  physical: PhysicalSnapshot,
  elementChecks: ModelStageResult["elementChecks"],
  attributeCase: AttributeCase
): FolderContract[] {
  const byId = new Map(objects.map((o) => [o.id ?? "", o]))
  return hierarchyTables(physical, objects, attributeCase)
    .flatMap(({ table, parent, key }): FolderContract[] => {
      const { objectId } = table.origin
      const object = byId.get(objectId)
      const folder = object === undefined ? undefined : folderColumnOf(object)
      if (object === undefined || folder === undefined) return []
      const { attributes } = object.data as { attributes: Attribute[] }
      return [
        {
          objectId,
          table: { schema: table.schema, name: table.name },
          key,
          folder,
          parent,
          attributes: attributes.map((attribute) => {
            const held = elementChecks.find(
              (c) =>
                c.objectId === objectId &&
                c.attributeId === attribute.id &&
                c.label !== "nonempty"
            )
            if (held === undefined)
              throw new Error(
                `internal: no folder check for ${table.name}.${attribute.name}`
              )
            return {
              attributeId: attribute.id ?? "",
              columns: table.columns
                .filter(
                  (c) =>
                    c.origin.elementId === attribute.id &&
                    c.origin.copyOf === undefined
                )
                .map((c) => c.name),
              requiredForItem: attribute.required,
              check: held.check,
            }
          }),
          sections: physical.tables
            .filter(
              (t) =>
                isObjectOrigin(t.origin) &&
                t.origin.objectId === objectId &&
                t.origin.tabularSectionId !== undefined
            )
            .map((t) => ({
              table: { schema: t.schema, name: t.name },
              parent: styleFreeColumn(t, tabularParentColumn()).name,
            })),
        },
      ]
    })
    .sort((a, b) => compareStrings(a.objectId, b.objectId))
}
