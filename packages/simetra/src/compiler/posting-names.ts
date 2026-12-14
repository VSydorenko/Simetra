import {
  KIND_REGISTRY,
  isObjectTable,
  makeObjectName,
  type ObjectTable,
  type PhysicalSnapshot,
} from "simetra/model"
import type { QualifiedName } from "./contracts"
import { generatedTableFunctionName } from "./rights/generated-names"
import type { ParsedObject } from "./stages/files"
import { mainTableIn, postedColumnOf } from "./stages/model"

// Імена й добір таблиць сім'ї `posted` (`docs/architecture/posting.md` «Інваріант реєстратора»). Листовий щодо
// генератора: імена потрібні й генератору, й реєстру платформних тригерів, й
// резервуванню імен функцій стадії 4.

const ROW_LABEL = "simetra_posted"
const TRUNCATE_LABEL = "simetra_posted_truncate"

/**
 * Імена сім'ї `posted` на таблиці: рядкове правило стану (шапка й ТЧ), запобіжник
 * `TRUNCATE` (ще й таблиці рухів) і спільна функція в схемі таблиці. Обидва тригери `AFTER`/операторні, тож у групу `BEFORE`
 * платформи не входять і лишаються на алгоритмі імен Postgres. Мітка рядкового
 * тригера йде після `simetra_effects` за алфавітом: тригер ефектів
 * називає причину відмови переходу першим.
 */
export function postingNames(table: QualifiedName): {
  row: string
  truncate: string
  fn: QualifiedName
} {
  const row = makeObjectName(table.name, undefined, ROW_LABEL)
  return {
    row,
    truncate: makeObjectName(table.name, undefined, TRUNCATE_LABEL),
    // Хеш довгої назви (як функція ефектів): шапка й ТЧ з довгими іменами
    // зі спільним початком не дають однієї функції після обрізання
    fn: {
      schema: table.schema,
      name: generatedTableFunctionName(table.name, ROW_LABEL),
    },
  }
}

/**
 * Читання для контролю залишку `<doc>_<reg>_balance_check` (проведення «Події й читання для контролю»): ім'я від
 * таблиць документа й регістра, як обгортка запиту рухів; спільне для
 * контракту й резервування імен стадії 4.
 */
export function balanceCheckName(
  document: QualifiedName,
  register: QualifiedName
): string {
  return makeObjectName(document.name, register.name, "balance_check")
}

/** Роль таблиці в сім'ї: шапка документа, його ТЧ або таблиця рухів. */
export type PostedRole = "header" | "section" | "movements"

export interface PostedTable {
  table: ObjectTable
  role: PostedRole
  /** Документ-власник (шапка й ТЧ); таблиця рухів власника-документа не має. */
  document?: ParsedObject
  /** Колонка `posted` шапки. */
  posted?: string
}

/**
 * Таблиці сім'ї: шапка кожного документа з колонкою переходу `post`, його
 * ТЧ і кожна таблиця з колонками реєстратора (`origin.recorderGuard`).
 */
export function postedTables(
  physical: Pick<PhysicalSnapshot, "tables">,
  objects: readonly ParsedObject[]
): PostedTable[] {
  const result: PostedTable[] = []
  for (const object of objects) {
    const posted = postedColumnOf(object)
    if (posted === undefined) continue
    const header = mainTableIn(physical.tables, object.id)
    if (header === undefined || !isObjectTable(header)) continue
    result.push({ table: header, role: "header", document: object, posted })
    for (const table of physical.tables) {
      if (
        isObjectTable(table) &&
        table.origin.objectId === object.id &&
        table.origin.tabularSectionId !== undefined &&
        table.origin.part === undefined
      ) {
        result.push({ table, role: "section", document: object, posted })
      }
    }
  }
  for (const table of physical.tables) {
    if (
      isObjectTable(table) &&
      table.columns.some((c) => c.origin.recorderGuard === true)
    ) {
      result.push({ table, role: "movements" })
    }
  }
  return result
}

/** Дії документа, що змінюють колонку `posted` (з реєстру видів). */
export function postedTransitionActions(object: ParsedObject): string[] {
  const def = KIND_REGISTRY[object.kind]
  const actions = def.actions(object.data)
  const column = actions.find((a) => a.name === "post")?.transition?.column
  return actions
    .filter((a) => a.transition !== undefined && a.transition.column === column)
    .map((a) => a.name)
}
