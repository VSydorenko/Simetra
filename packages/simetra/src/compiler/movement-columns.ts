import type { StandardColumnDef } from "simetra/model"

/**
 * Чи дає значення стандартної колонки регістра рух документа. Колонку
 * оболонки (реєстратор, номер рядка, активність) заповнює проведення, а
 * `singleton` — DEFAULT. Окремий модуль: предикат спільний для обгорток рухів
 * і перевірки регістра стадії 2, а стадія 2 не імпортує стадію 3.
 */
export const isMovementColumn = (column: StandardColumnDef): boolean =>
  column.filledByShell !== true && column.singleton !== true
