import {
  alterTouchesSearchPath,
  functionSettingsOf,
  hasEffectiveEmptySearchPath,
  isInvokerSqlWithoutSettings,
} from "./closed-forms"
import type { SqlUnit } from "./units"

type JudgedUnit = Pick<
  SqlUnit,
  "class" | "identity" | "schema" | "name" | "tree" | "generator"
>

/**
 * Інваріант конвеєра: кожна згенерована функція має ефективний
 * `SET search_path = ''`, і жодна згенерована одиниця не змінює й не скидає
 * його окремим `ALTER FUNCTION`. Тіла генераторів кваліфікують імена,
 * розраховуючи на порожній шлях; функція без нього розв'язала б ім'я за
 * шляхом сесії, тобто в схемі, яку може підмінити той, хто кличе. Один
 * інваріант на виході ловить нове місце рендеру, що забуло опцію, замість
 * точкових тестів кожного генератора. SQL застосунку (без `generator`) судить
 * гейт закритих форм, а не цей інваріант: там порушення — діагностика, не
 * дефект платформи. Тому й `ALTER FUNCTION` застосунку тут не враховується.
 *
 * Єдиний виняток — функції генератора `virtualTables`
 * (`docs/architecture/registers.md` «Віртуальні таблиці»): будь-яка опція `SET`
 * вимикає інлайнинг функції-множини в запит, тож шлях не закріплюють. Виняток —
 * за формою, а не за довірою: `LANGUAGE sql STABLE`, не `SECURITY DEFINER`, без
 * жодної опції `SET` і без `ALTER FUNCTION` на неї. Така функція виконується з
 * правами того, хто кличе, тож підміна шляху шкодить лише йому; кваліфікацію
 * тіла вартують тести генератора. Для функцій цього генератора форма — єдиний
 * суддя: поза нею (`SECURITY DEFINER`, будь-яка опція `SET`, навіть
 * `search_path = ''`) — помилка, бо `DEFINER` читав би таблиці регістра правами
 * власника повз RLS того, хто кличе.
 */
export function assertPinnedSearchPath(units: readonly JudgedUnit[]): void {
  const generated = units.filter((unit) => unit.generator !== undefined)
  for (const unit of generated) {
    if (alterTouchesSearchPath(unit.tree)) {
      throw new Error(
        `internal: generated ${unit.identity} changes search_path of a function`
      )
    }
    const isFunction =
      (unit.tree as { CreateFunctionStmt?: unknown }).CreateFunctionStmt !==
      undefined
    if (!isFunction) continue
    if (unit.generator === "virtualTables") {
      if (!isUnpinnedVirtualTable(unit, generated))
        throw new Error(
          `internal: generated virtual table function ${unit.identity} is not LANGUAGE sql STABLE SECURITY INVOKER without SET`
        )
      continue
    }
    if (!hasEffectiveEmptySearchPath(unit, generated)) {
      throw new Error(
        `internal: generated function ${unit.identity} without SET search_path = ''`
      )
    }
  }
}

/** Функція віртуальної таблиці у формі винятку інваріанту. */
function isUnpinnedVirtualTable(
  unit: JudgedUnit,
  generated: readonly JudgedUnit[]
): boolean {
  return (
    isInvokerSqlWithoutSettings(unit.tree) &&
    functionSettingsOf(unit, generated).length === 0
  )
}
