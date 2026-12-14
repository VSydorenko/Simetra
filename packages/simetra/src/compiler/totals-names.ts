import type { QualifiedName } from "./contracts"
import { generatedTableFunctionName } from "./rights/generated-names"

// Листовий модуль, як `rights/signal-names.ts`: імена потрібні генератору
// підсумків, стадії 3 (індекси виразу коду ключа) і реєстру платформних
// тригерів, а ні стадія, ні реєстр не тягнуть генератора.

/** Подія тригера підсумків: окремий тригер на кожну, бо таблиці переходу. */
export type TotalsOperation = "INSERT" | "UPDATE" | "DELETE"

const TRIGGER_LABEL = "simetra_totals"
const KEY_CODE_LABEL = "simetra_key_code"

/** Функція тригера підсумків таблиці рухів — одна на всі її тригери. */
export function totalsFunctionName(movements: QualifiedName): QualifiedName {
  return {
    schema: movements.schema,
    name: generatedTableFunctionName(movements.name, TRIGGER_LABEL),
  }
}

/** Тип колонки без typmod — так його друкує підпис функції в каталозі. */
export function baseType(pgType: string): string {
  return pgType.replace(/\(\d+(?:,\d+)?\)/, "")
}

/**
 * Функція коду ключа регістра (`docs/architecture/registers.md` «Таблиці й
 * правила компілятора», крок 5): одне ім'я для тригера, індексів виразу й
 * читання для контролю залишку.
 */
export function keyCodeFunctionName(movements: QualifiedName): QualifiedName {
  return {
    schema: movements.schema,
    name: generatedTableFunctionName(movements.name, KEY_CODE_LABEL),
  }
}

/**
 * Тригери підсумків таблиці рухів за подіями. Операторні й `AFTER`, тож із
 * рядковими `BEFORE` платформи не перемежовуються.
 */
export function totalsTriggerNames(
  movements: QualifiedName
): readonly { operation: TotalsOperation; trigger: string }[] {
  return (["INSERT", "UPDATE", "DELETE"] as const).map((operation) => ({
    operation,
    trigger: generatedTableFunctionName(
      movements.name,
      `${TRIGGER_LABEL}_${operation.toLowerCase()}`
    ),
  }))
}
