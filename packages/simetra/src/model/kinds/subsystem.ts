import type { MetadataRef } from "../schemas/metadata-ref"
import { subsystemSchema, type Subsystem } from "../schemas/subsystem"
import { rightsDeclarationFacts } from "./rights-set"
import {
  keyOrderOf,
  type FoundReference,
  type KindDefinition,
  type ReferenceRole,
} from "./standard"

/**
 * Підсистема — вид без сховища (спека UI-1 §5.1), факти як у компонента інтерфейсу.
 * Посилання елементів — на об'єкти й на вкладену підсистему; ціль потрібного
 * виду перевіряє стадія 4 за роллю.
 */
function references(obj: unknown): FoundReference[] {
  return ((obj as Subsystem).items ?? []).flatMap((item, index) => {
    const found = (
      key: string,
      ref: MetadataRef,
      role: ReferenceRole
    ): FoundReference[] => [
      {
        pointer: `/items/${index}/${key}`,
        ref,
        role,
        pair: false,
        polymorphic: false,
      },
    ]
    switch (item.type) {
      case "object":
      case "command":
        return found("object", item.object, "subsystem.object")
      case "subsystem":
        return found("subsystem", item.subsystem, "subsystem.nested")
      default:
        return []
    }
  })
}

export const subsystemKind: KindDefinition = {
  ...rightsDeclarationFacts,
  kind: "Subsystem",
  dir: "subsystems",
  schema: subsystemSchema,
  keyOrder: keyOrderOf(subsystemSchema),
  interfaceDeclaration: "subsystem",
  references,
}
