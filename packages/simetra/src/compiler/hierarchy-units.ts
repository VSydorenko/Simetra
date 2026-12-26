import {
  KIND_REGISTRY,
  makeObjectName,
  quoteIdent,
  isObjectTable,
  type AttributeCase,
  type PhysicalSnapshot,
  COMMAND_CORE_ERRORS,
  HIERARCHY_ISOLATION_ERROR,
  tabularParentColumn,
  type ObjectTable,
} from "simetra/model"
import type { QualifiedName } from "./contracts"
import { compareStrings } from "./diagnostics"
import { definerTrigger } from "./rights/definer"
import { executeGrants } from "./sql/execute-grants"
import type { SqlParser } from "./sql/parse"
import { generatedUnit, type SqlUnit } from "./sql/units"
import { indent, readCommittedOnly } from "./plpgsql-text"
import type { ParsedObject } from "./stages/files"
import { findStandardColumn, styleFreeColumn } from "./standard-column"
import { fieldForeignKey, folderColumnOf, sqlLiteral } from "./stages/model"

/**
 * Простір advisory-замків ієрархії платформи (`docs/architecture/write-core.md`
 * «Ієрархія»): `0x53494D48` («SIMH»). Другий ключ — oid таблиці, тож простір
 * має відрізнятися від замка застосування схеми (`0x53494D45`, `1`): інакше
 * таблиця з oid 1 чекала б на застосування. Одна стала для тригера й ядра
 * команд.
 */
export const HIERARCHY_LOCK_SPACE = 0x53494d48

const INSERT_LABEL = "simetra_hierarchy"
const UPDATE_LABEL = "simetra_hierarchy_update"
const LINES_INSERT_LABEL = "simetra_folder_lines"
const LINES_UPDATE_LABEL = "simetra_folder_lines_update"

/** Тригери вставки й зміни таблиці та їхня спільна функція. */
export interface GuardNames {
  insert: string
  update: string
  fn: QualifiedName
}

/**
 * Імена тригерів і функції ієрархії таблиці. Тригери — `AFTER`: на `NEW` не
 * впливають і в групу рядкових `BEFORE`-тригерів не входять, тож лишаються на
 * алгоритмі імен Postgres, як тригери поширення носіїв. Функція — у схемі
 * таблиці з іменем тригера вставки.
 */
export const hierarchyNames = (table: QualifiedName): GuardNames =>
  guardNames(table, INSERT_LABEL, UPDATE_LABEL)

/** Імена тригерів і функції таблиці ТЧ, що не дають групі рядків. */
export const folderLinesNames = (section: QualifiedName): GuardNames =>
  guardNames(section, LINES_INSERT_LABEL, LINES_UPDATE_LABEL)

function guardNames(
  table: QualifiedName,
  insertLabel: string,
  updateLabel: string
): GuardNames {
  const insert = makeObjectName(table.name, undefined, insertLabel)
  return {
    insert,
    update: makeObjectName(table.name, undefined, updateLabel),
    fn: { schema: table.schema, name: insert },
  }
}

const q = quoteIdent
const relation = (t: { schema: string; name: string }) =>
  `${q(t.schema)}.${q(t.name)}`

/**
 * Виклик advisory-замка ієрархії таблиці — одне джерело ключа для тригера й
 * ядра команд (`docs/architecture/write-core.md` «Ієрархія»): інший вираз ключа
 * в ядрі не серіалізував би його з тригером. oid понад 2³¹ обертається у
 * від'ємне `int` — ключ однаково стабільний.
 */
export function hierarchyLockSql(table: QualifiedName): string {
  return `pg_advisory_xact_lock(${HIERARCHY_LOCK_SPACE}, ${sqlLiteral(relation(table))}::regclass::oid::int)`
}

/** Правила групи, які порушує запис: пари `COMMAND_CORE_ERRORS`. */
type FolderRule =
  | "folderFixed"
  | "folderParent"
  | "folderLines"
  | "folderAttribute"
  | "requiredForItem"

/**
 * Відмова за правилом групи — одна форма для тригерів і ядра команд: `TABLE` і
 * `COLUMN` дають T3 реквізит, даних рядка відмова не несе.
 */
export function raiseFolderRule(
  rule: FolderRule,
  table: QualifiedName,
  column: string
): string {
  const { errcode, message } = COMMAND_CORE_ERRORS[rule]
  return `RAISE EXCEPTION USING ERRCODE = '${errcode}', MESSAGE = '${message}', SCHEMA = ${sqlLiteral(table.schema)}, TABLE = ${sqlLiteral(table.name)}, COLUMN = ${sqlLiteral(column)};`
}

/** Ієрархічна основна таблиця: колонки батька, ключа й «це група». */
export interface HierarchyTable {
  table: ObjectTable
  parent: string
  key: string
  /** Є лише в довідника з групами. */
  folder?: string
}

/**
 * Ієрархічні основні таблиці знімка: колонка батька — стандартна колонка
 * реєстру виду з ціллю `self`, знайдена спільним помічником за визначенням
 * реєстру в стилі проєкту (не за літералом: snake_case-проєкт), з FK на саму
 * таблицю. Колонка
 * `parent_id` ТЧ — власник рядка, не ієрархія, тож ТЧ сюди не входять.
 * Спільне для генератора й резервування імен функцій (`derivedFunctions`).
 */
export function hierarchyTables(
  physical: Pick<PhysicalSnapshot, "tables">,
  objects: readonly ParsedObject[],
  attributeCase: AttributeCase
): HierarchyTable[] {
  const byId = new Map(objects.map((o) => [o.id ?? "", o]))
  const result: HierarchyTable[] = []
  for (const table of physical.tables) {
    if (
      !isObjectTable(table) ||
      table.origin.tabularSectionId !== undefined ||
      table.origin.part !== undefined
    )
      continue
    const object = byId.get(table.origin.objectId)
    if (object === undefined) continue
    const parent = KIND_REGISTRY[object.kind]
      .standardColumns(object.data, undefined)
      .filter((d) => d.ref === "self")
      .map((d) => findStandardColumn(table, d, attributeCase))
      .find((c) => c !== undefined)
    if (parent === undefined) continue
    const fk = fieldForeignKey(table, parent.name)
    // Ключ — колонка, на яку FK батька вказує в самій таблиці (у скоупленій
    // таблиці FK складений зі скоупом). Колонку батька й FK на себе будує
    // стадія 3 разом: без них обхід предків не мав би сенсу — це дефект
    // компілятора.
    const key = fk?.references.columns[fk.columns.indexOf(parent.name)]
    if (
      key === undefined ||
      fk === undefined ||
      fk.references.schema !== table.schema ||
      fk.references.table !== table.name
    ) {
      throw new Error(
        `internal: hierarchy column ${table.schema}.${table.name}.${parent.name} has no key or self foreign key`
      )
    }
    const folder = folderColumnOf(object)
    result.push({
      table,
      parent: parent.name,
      key,
      ...(folder === undefined ? {} : { folder }),
    })
  }
  return result.sort(
    (a, b) =>
      compareStrings(a.table.schema, b.table.schema) ||
      compareStrings(a.table.name, b.table.name)
  )
}

/**
 * Тригери ієрархії (`docs/architecture/write-core.md` «Ієрархія»): цикл `parent`
 * — інваріант бази для будь-якого автора (команда, імпорт, мігратор), тож
 * тригер є незалежно від функцій прав. `AFTER`, бо `BEFORE … UPDATE OF` не
 * запускається, коли батька присвоїв інший `BEFORE`-тригер (обробник
 * `beforeWrite`), а не `SET`. Функція на таблицю, `SECURITY DEFINER` з
 * `row_security = off`: обхід предків під правами автора не бачив би невидимих
 * рядків і пропустив би цикл через них (залишок оракула —
 * `docs/architecture/rights.md` «Політики запису й ядро команди»). `EXECUTE` —
 * нікому: тригер спрацьовує без права виконання (платформна спека §6.7). Тіла
 * plpgsql граф не читає, тож таблиця тіла — явне ребро `requires`. У
 * довіднику з групами ті самі тригери тримають незмінність «це група» й
 * батька-групу, а на кожній ТЧ ще двоє не дають групі рядків.
 */
export function buildHierarchyUnits(
  physical: PhysicalSnapshot,
  objects: readonly ParsedObject[],
  attributeCase: AttributeCase,
  module: string,
  parse: SqlParser
): SqlUnit[] {
  const units: SqlUnit[] = []
  for (const entry of hierarchyTables(physical, objects, attributeCase)) {
    const { table, parent, folder } = entry
    const names = hierarchyNames(table)
    const unit = (sql: string, reads: ObjectTable[] = []): SqlUnit => ({
      ...generatedUnit(sql, table.schema, parse),
      ownerObjectId: table.origin.objectId,
      module,
      generator: "mechanics",
      ...(reads.length === 0
        ? {}
        : {
            requires: reads.map(({ schema, name }) => ({
              type: "table" as const,
              schema,
              name,
            })),
          }),
    })
    const execute = `EXECUTE FUNCTION ${relation(names.fn)}();`
    units.push(
      unit(
        definerTrigger(names.fn, hierarchyBody(entry), { rowSecurity: "off" }),
        [table]
      ),
      ...executeGrants(`${relation(names.fn)}()`, []).map((sql) => unit(sql)),
      unit(
        `CREATE TRIGGER ${q(names.insert)} AFTER INSERT ON ${relation(table)} FOR EACH ROW WHEN (NEW.${q(parent)} IS NOT NULL) ${execute}`
      ),
      unit(
        `CREATE TRIGGER ${q(names.update)} AFTER UPDATE ON ${relation(table)} FOR EACH ROW WHEN (${changed(folder === undefined ? [parent] : [parent, folder])}) ${execute}`
      )
    )
    if (folder === undefined) continue
    for (const section of folderSections(physical, table)) {
      const own = folderLinesNames(section.table)
      const run = `EXECUTE FUNCTION ${relation(own.fn)}();`
      const at = relation(section.table)
      units.push(
        unit(
          definerTrigger(own.fn, folderLinesBody(entry, folder, section), {
            rowSecurity: "off",
          }),
          [section.table, table]
        ),
        ...executeGrants(`${relation(own.fn)}()`, []).map((sql) => unit(sql)),
        unit(
          `CREATE TRIGGER ${q(own.insert)} AFTER INSERT ON ${at} REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT ${run}`
        ),
        unit(
          `CREATE TRIGGER ${q(own.update)} AFTER UPDATE ON ${at} FOR EACH ROW WHEN (${changed([section.parent])}) ${run}`
        )
      )
    }
  }
  return units.sort((a, b) => compareStrings(a.identity, b.identity))
}

const changed = (columns: readonly string[]) =>
  columns.map((c) => `NEW.${q(c)} IS DISTINCT FROM OLD.${q(c)}`).join(" OR ")

/** Таблиці ТЧ основної таблиці й колонка власника рядка. */
export function folderSections(
  physical: Pick<PhysicalSnapshot, "tables">,
  main: ObjectTable
): { table: ObjectTable; parent: string }[] {
  return physical.tables.flatMap((table) =>
    isObjectTable(table) &&
    table.origin.objectId === main.origin.objectId &&
    table.origin.tabularSectionId !== undefined
      ? [{ table, parent: styleFreeColumn(table, tabularParentColumn()).name }]
      : []
  )
}

/**
 * Тіло функції рядків ТЧ: власник вставленого чи перенесеного рядка — не
 * група. Вставка — один запит на оператор: власник у рядків команди один, і
 * його ознаку читає підзапит за ключем, а не з'єднання — план функції
 * кешується, і з'єднання, складене для великої вставки, перечитувало б увесь
 * довідник на кожному рядку. Замка немає: ознака групи незмінна, а власника
 * тримає FK.
 */
function folderLinesBody(
  { table, key }: HierarchyTable,
  folder: string,
  section: { table: ObjectTable; parent: string }
): string {
  const isFolder = (id: string) =>
    `(SELECT o.${q(folder)} FROM ${relation(table)} o WHERE o.${q(key)} = ${id})`
  const refuse = raiseFolderRule("folderLines", section.table, section.parent)
  return [
    "BEGIN",
    "  IF TG_OP = 'INSERT' THEN",
    `    IF EXISTS (SELECT 1 FROM (SELECT DISTINCT n.${q(section.parent)} AS id FROM new_rows n) d WHERE ${isFolder("d.id")}) THEN`,
    `      ${refuse}`,
    "    END IF;",
    `  ELSIF ${isFolder(`NEW.${q(section.parent)}`)} THEN`,
    `    ${refuse}`,
    "  END IF;",
    "  RETURN NULL;",
    "END",
  ].join("\n")
}

/**
 * Тіло функції ієрархії. Функція `VOLATILE` (типова), не `STABLE`: у
 * `READ COMMITTED` кожен оператор `VOLATILE`-функції бере новий знімок, тож
 * обхід після очікування на замок бачить переміщення, закомічене тим, хто
 * тримав замок; `STABLE` обходив би знімок до очікування й пропустив би цикл.
 */
function hierarchyBody({ table, parent, key, folder }: HierarchyTable): string {
  const invalid = `RAISE EXCEPTION USING ERRCODE = '${COMMAND_CORE_ERRORS.invalid.errcode}', MESSAGE = '${COMMAND_CORE_ERRORS.invalid.message}', DETAIL = ${sqlLiteral(parent)};`
  return [
    "BEGIN",
    // Група чи елемент — вибір під час створення. Найпершою: відмова не
    // залежить ні від знімка, ні від замка.
    ...(folder === undefined
      ? []
      : [
          `  IF TG_OP = 'UPDATE' AND NEW.${q(folder)} IS DISTINCT FROM OLD.${q(folder)} THEN`,
          `    ${raiseFolderRule("folderFixed", table, folder)}`,
          "  END IF;",
        ]),
    // Лише `READ COMMITTED` (`docs/architecture/write-core.md` «Ієрархія»): у
    // `REPEATABLE READ` і `SERIALIZABLE` знімок фіксований, і після замка обхід
    // не бачить закоміченого переміщення; SSI ловить гонку лише між двома
    // `SERIALIZABLE`. Перевірка — до замка: відмова не чекає на чужу
    // транзакцію.
    ...indent(readCommittedOnly(HIERARCHY_ISOLATION_ERROR)),
    `  IF NEW.${q(parent)} = NEW.${q(key)} THEN`,
    `    ${invalid}`,
    "  END IF;",
    // Без нового замка: ознака батька незмінна, а відсутнього судить FK.
    ...(folder === undefined
      ? []
      : [
          `  IF EXISTS (SELECT 1 FROM ${relation(table)} p WHERE p.${q(key)} = NEW.${q(parent)} AND NOT p.${q(folder)}) THEN`,
          `    ${raiseFolderRule("folderParent", table, parent)}`,
          "  END IF;",
        ]),
    `  PERFORM ${hierarchyLockSql(table)};`,
    // `AFTER`-тригер бачить таблицю вже з новим зв'язком, тож рядок серед
    // предків нового батька — це цикл. `CYCLE` зупиняє обхід на циклі, що вже
    // є в даних, замість зависання.
    `  IF EXISTS (WITH RECURSIVE up(node) AS (SELECT p.${q(parent)} FROM ${relation(table)} p WHERE p.${q(key)} = NEW.${q(parent)} UNION ALL SELECT p.${q(parent)} FROM ${relation(table)} p JOIN up ON p.${q(key)} = up.node) CYCLE node SET looped USING trail SELECT 1 FROM up WHERE up.node = NEW.${q(key)}) THEN`,
    `    ${invalid}`,
    "  END IF;",
    "  RETURN NULL;",
    "END",
  ].join("\n")
}
