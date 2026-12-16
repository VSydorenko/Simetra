import {
  PLATFORM_SCHEMA,
  PRINCIPAL_ENROLL_FUNCTION_NAME,
  PRINCIPAL_KEYS_OF_FUNCTION_NAME,
  PRINCIPAL_SESSION_FUNCTION_NAME,
} from "simetra/model"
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

const platformFunction = (name: string) =>
  ({ schema: PLATFORM_SCHEMA, name }) as const satisfies QualifiedName

/**
 * Чи є в проєкті ключі принципала (спека ключів §5.3): лише з `principals` і
 * «Користувачами», незалежно від рівнів призначень. Одне рішення для
 * генератора функцій і каталогу рантайму: каталог не обіцяє функції, якої
 * немає.
 */
export function hasPrincipalKeys(
  principals: object | undefined,
  users: object | undefined
): boolean {
  return principals !== undefined && users !== undefined
}

/** Функції ключів принципала (спека ключів §5.3, §5.4) — одна кожна на проєкт. */
export const PRINCIPAL_KEY_PUT_FUNCTION = platformFunction("principal_key_put")
export const PRINCIPAL_KEY_REVOKE_FUNCTION = platformFunction(
  "principal_key_revoke"
)
export const PRINCIPAL_KEYS_OF_FUNCTION = platformFunction(
  PRINCIPAL_KEYS_OF_FUNCTION_NAME
)
export const PRINCIPAL_ENROLL_FUNCTION = platformFunction(
  PRINCIPAL_ENROLL_FUNCTION_NAME
)
export const PRINCIPAL_SESSION_FUNCTION = platformFunction(
  PRINCIPAL_SESSION_FUNCTION_NAME
)

/**
 * Вид ключа черги перевірок прав на `COMMIT` (спека М9 §5.2, крок 3): права
 * живих призначень провізованого учасника ⊆ прав актора на початок
 * транзакції. Один літерал для вставки й судді.
 */
export const PRINCIPAL_PENDING_KIND = "principal-provision"
