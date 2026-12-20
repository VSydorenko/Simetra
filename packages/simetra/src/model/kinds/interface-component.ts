import { interfaceComponentSchema } from "../schemas/interface-component"
import { rightsDeclarationFacts } from "./rights-set"
import { keyOrderOf, type KindDefinition } from "./standard"

/**
 * Компонент інтерфейсу — вид без сховища (Р-UI1-2): факти ті самі, що в
 * декларацій прав (немає таблиці, фізичного імені, скоупу), тож їх бере
 * один власник. Посилання запитів читання й параметрів-`Ref` додає
 * наступна задача блоку.
 */
export const interfaceComponentKind: KindDefinition = {
  ...rightsDeclarationFacts,
  kind: "InterfaceComponent",
  dir: "interface-components",
  schema: interfaceComponentSchema,
  keyOrder: keyOrderOf(interfaceComponentSchema),
  references: () => [],
}
