import { makeObjectName } from "simetra/model"
import type { QualifiedName } from "../contracts"
import { generatedTableFunctionName } from "./generated-names"

// Листовий модуль (як `effects-names.ts`): імена потрібні і генератору, і
// реєстру платформних тригерів.

const DELETE_LABEL = "simetra_invitation_delete"
const FILL_LABEL = "simetra_invitation_fill"
const FUNCTION_LABEL = "simetra_invitation"
const ISSUE_LABEL = "invitation_issue"

/**
 * Імена тригерів існування запрошення на довіднику членства (спека запрошень
 * §2): `delete` — видалення учасника, `fill` — заповнення користувача.
 * Алгоритм Postgres тримає мітку цілою, тож довга таблиця не дає імені
 * понад 63 байти.
 */
export function invitationTriggerNames(table: QualifiedName): {
  delete: string
  fill: string
} {
  return {
    delete: makeObjectName(table.name, undefined, DELETE_LABEL),
    fill: makeObjectName(table.name, undefined, FILL_LABEL),
  }
}

/** Функція тригерів існування у схемі таблиці — одна для обох. */
export function invitationFunctionName(table: QualifiedName): QualifiedName {
  return {
    schema: table.schema,
    name: generatedTableFunctionName(table.name, FUNCTION_LABEL),
  }
}

/**
 * Ядро видачі запрошення довідника членства (спека запрошень §4):
 * `<членство>_invitation_issue` у схемі таблиці.
 */
export function invitationIssueFunctionName(
  table: QualifiedName
): QualifiedName {
  return {
    schema: table.schema,
    name: generatedTableFunctionName(table.name, ISSUE_LABEL),
  }
}
