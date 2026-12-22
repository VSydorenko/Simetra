import {
  interfaceComponentSchema,
  type InterfaceComponent,
} from "../schemas/interface-component"
import { rightsDeclarationFacts } from "./rights-set"
import {
  keyOrderOf,
  valueTypeReferences,
  type FoundElementReference,
  type FoundReference,
  type KindDefinition,
} from "./standard"

/**
 * Компонент інтерфейсу — вид без сховища (спека UI-1 §5.1): факти ті самі, що в
 * декларацій прав (немає таблиці, фізичного імені, скоупу), тож їх бере
 * один власник. Посилання: об'єкт запиту читання, `Ref` параметра (наявні
 * посилання типу значення) і реквізит-ключ у його об'єкті.
 */
function references(obj: unknown): FoundReference[] {
  const component = obj as InterfaceComponent
  return [
    ...(component.readQueries ?? []).map((query, index): FoundReference => ({
      pointer: `/readQueries/${index}/object`,
      ref: query.object,
      role: "component.readQuery",
      pair: false,
      polymorphic: false,
    })),
    ...Object.entries(component.parameters ?? {}).flatMap(([name, parameter]) =>
      valueTypeReferences(
        parameter,
        `/parameters/${name}`,
        {
          ref: "component.parameterRef",
          allowedType: "component.parameterRef",
        },
        false
      )
    ),
  ]
}

function elementReferences(obj: unknown): FoundElementReference[] {
  return ((obj as InterfaceComponent).readQueries ?? []).map(
    (query, index): FoundElementReference => ({
      pointer: `/readQueries/${index}/keyAttribute`,
      name: query.keyAttribute,
      owner: query.object,
      role: "component.keyAttribute",
      required: true,
      model: true,
    })
  )
}

export const interfaceComponentKind: KindDefinition = {
  ...rightsDeclarationFacts,
  kind: "InterfaceComponent",
  dir: "interface-components",
  schema: interfaceComponentSchema,
  keyOrder: keyOrderOf(interfaceComponentSchema),
  interfaceDeclaration: "component",
  references,
  elementReferences,
}
