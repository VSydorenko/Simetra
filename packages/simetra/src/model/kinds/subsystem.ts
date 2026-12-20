import { subsystemSchema } from "../schemas/subsystem"
import { rightsDeclarationFacts } from "./rights-set"
import { keyOrderOf, type KindDefinition } from "./standard"

/**
 * Підсистема — вид без сховища (Р-UI1-2), факти як у компонента інтерфейсу.
 * Посилання елементів додає наступна задача блоку.
 */
export const subsystemKind: KindDefinition = {
  ...rightsDeclarationFacts,
  kind: "Subsystem",
  dir: "subsystems",
  schema: subsystemSchema,
  keyOrder: keyOrderOf(subsystemSchema),
  references: () => [],
}
