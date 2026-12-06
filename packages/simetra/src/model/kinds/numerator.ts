import { numeratorSchema, type Numerator } from "../schemas/numerator"
import { rightsDeclarationFacts } from "./rights-set"
import { keyOrderOf, type KindDefinition } from "./standard"

/**
 * Нумератор (ADR-0156): спільне налаштування нумерації. Факти — як у
 * декларацій прав: без таблиці, RLS, скоупу, прав і дій, не ціль `Ref`;
 * документи й довідники посилаються на нього полем `numerator`.
 */
export const numeratorKind: KindDefinition = {
  ...rightsDeclarationFacts,
  kind: "Numerator",
  dir: "numerators",
  schema: numeratorSchema,
  keyOrder: keyOrderOf(numeratorSchema),
  references: () => [],
  numeratorSettings: (obj) => {
    const numerator = obj as Numerator
    return {
      type: numerator.numberType,
      length: numerator.numberLength,
      periodicity: numerator.numberPeriodicity,
      unique: numerator.unique,
      autonumber: numerator.autonumber,
    }
  },
}
