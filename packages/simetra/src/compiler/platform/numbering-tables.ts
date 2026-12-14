import {
  PLATFORM_SCHEMA,
  makeObjectName,
  type PhysicalColumn,
  type PhysicalTable,
} from "simetra/model"

// Листовий модуль (як `outbox.ts` і `storage-tables.ts`): таблиці потрібні
// стадії моделі, а імена — генераторам тригерів і функцій обслуговування.

/**
 * Лічильник номерів і реєстр номерів у схемі платформи
 * (`docs/architecture/numbering.md` «Лічильник і реєстр номерів»).
 */
export const NUMBER_COUNTERS = {
  schema: PLATFORM_SCHEMA,
  name: "number_counters",
}
export const NUMBERS = { schema: PLATFORM_SCHEMA, name: "numbers" }

/** Унікальний індекс реєстру: його відмова — відмова унікальності номера. */
export const NUMBERS_UNIQUE_INDEX = "numbers_unique"

const column = (
  name: string,
  type: string,
  notNull: boolean,
  extra: Pick<PhysicalColumn, "default"> = {}
): PhysicalColumn => ({ name, type, notNull, origin: {}, ...extra })

/**
 * Дві службові таблиці нумерації. Вони є у знімку **безумовно**, як outbox
 * сигналів: таблицю, що з'являється лише з об'єктами, двигун знімає разом з
 * останнім об'єктом, а лічильник мусить пережити зникнення останнього об'єкта
 * з нумерацією — інакше повернення нумерації повторило б номери видалених
 * документів. Грантів ролям API й команд немає: таблиці пишуть лише definer-
 * функції власника. RLS реєстру ввімкнено без політик (нумерація «Лічильник і реєстр номерів»); лічильник
 * без грантів RLS не потребує. Без `FORCE`: власник політик не потребує.
 */
export function numberingTables(): PhysicalTable[] {
  return [
    {
      schema: NUMBER_COUNTERS.schema,
      name: NUMBER_COUNTERS.name,
      origin: { part: "numbering" },
      rowLevelSecurity: "off",
      columns: [
        column("numerator", "uuid", true),
        column("scope", "uuid", false),
        column("period", "date", false),
        column("prefix", "text", true, { default: "''::text" }),
        column("last_value", "bigint", true),
      ],
      uniques: [
        {
          // Арбітр `ON CONFLICT` тригерів: `NULL` скоупу й періоду рівні.
          name: makeObjectName(NUMBER_COUNTERS.name, undefined, "key"),
          columns: ["numerator", "scope", "period", "prefix"],
          nullsNotDistinct: true,
        },
      ],
      checks: [],
      foreignKeys: [],
      indexes: [],
    },
    {
      schema: NUMBERS.schema,
      name: NUMBERS.name,
      origin: { part: "numbering" },
      rowLevelSecurity: "enabled",
      columns: [
        column("object", "uuid", true),
        column("row_id", "uuid", true),
        column("numerator", "uuid", true),
        column("scope", "uuid", false),
        column("period", "date", false),
        column("number", "text", true),
        column("uniq", "boolean", true),
      ],
      primaryKey: {
        name: makeObjectName(NUMBERS.name, undefined, "pkey"),
        // `object` у ключі: той самий UUID рядка у двох таблицях нумератора —
        // два різні записи, а не один.
        columns: ["object", "row_id"],
      },
      uniques: [],
      checks: [],
      foreignKeys: [],
      indexes: [
        {
          name: NUMBERS_UNIQUE_INDEX,
          unique: true,
          method: "btree",
          keys: [
            { column: "numerator" },
            { column: "scope" },
            { column: "period" },
            { column: "number" },
          ],
          include: [],
          where: "uniq",
          nullsNotDistinct: true,
        },
      ],
    },
  ]
}
