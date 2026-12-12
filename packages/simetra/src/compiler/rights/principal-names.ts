import type { QualifiedName } from "../contracts"
import { generatedTableFunctionName } from "./generated-names"

// Листовий модуль (як `invitation-names.ts`): ім'я ядра потрібне і каталогу
// рантайму, і генератору ядра.

const PROVISION_LABEL = "principal_provision"

/**
 * Ядро провізії службового користувача (спека М9 §5.2):
 * `<таблиця>_principal_provision` у схемі таблиці — на довіднику членства
 * (рівень скоупу) й на «Користувачах» (глобальний рівень).
 */
export function principalProvisionFunctionName(
  table: QualifiedName
): QualifiedName {
  return {
    schema: table.schema,
    name: generatedTableFunctionName(table.name, PROVISION_LABEL),
  }
}
