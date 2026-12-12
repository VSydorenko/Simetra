import { PLATFORM_SCHEMA } from "simetra/model"
import type { QualifiedName } from "../contracts"
import { generatedTableFunctionName } from "./generated-names"

// Листовий модуль (як `invitation-names.ts`): імена потрібні і каталогу
// рантайму, і генераторам ядра, функції провізії й судді черги — без циклу
// імпортів між ними.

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

/** Функція провізії (спека М9 §5.2) — одна на проєкт, `SECURITY DEFINER`. */
export const PRINCIPAL_PROVISION_FUNCTION = {
  schema: PLATFORM_SCHEMA,
  name: "principal_provision",
} as const satisfies QualifiedName

/**
 * Вид ключа черги перевірок прав на `COMMIT` (спека М9 §5.2, крок 3): права
 * живих призначень провізованого учасника ⊆ прав актора на початок
 * транзакції. Один літерал для вставки й судді.
 */
export const PRINCIPAL_PENDING_KIND = "principal-provision"
