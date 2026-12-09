import {
  COMMAND_CORE_ERRORS,
  authorColumns,
  quoteIdent,
  standardLogicalName,
  type AttributeCase,
  type DatabaseProvider,
  type ObjectTable,
  type PhysicalSnapshot,
} from "simetra/model"
import { copyColumns } from "./copy-columns"
import { mainTableOf, rootFamilyKey } from "./contracts"
import { compareStrings } from "./diagnostics"
import { mechanicsStandardNames } from "./mechanics-units"
import {
  postedTables,
  postedTransitionActions,
  postingNames,
  type PostedTable,
} from "./posting-names"
import { COMMAND_FUNCTIONS } from "./rights/command-units"
import { definerTrigger } from "./rights/definer"
import type { CreationNode } from "./sql/dependencies"
import { executeGrants } from "./sql/execute-grants"
import { functionIdentity } from "./sql/identity"
import type { SqlParser } from "./sql/parse"
import { generatedUnit, type SqlUnit } from "./sql/units"
import type { ParsedObject } from "./stages/files"
import { sqlLiteral } from "./stages/model"

const q = quoteIdent
const relation = (t: { schema: string; name: string }) =>
  `${q(t.schema)}.${q(t.name)}`

const REFUSE = `RAISE EXCEPTION USING ERRCODE = '${COMMAND_CORE_ERRORS.posted.errcode}', MESSAGE = '${COMMAND_CORE_ERRORS.posted.message}';`

const UPDATED_BY = authorColumns().find((c) => c.logicalName === "updatedBy")!

/**
 * Генератор `posting` (спека документа §5.7): незмінність проведеного — правило
 * стану в `AFTER … FOR EACH ROW` на шапці й ТЧ документа (`AFTER`: судить
 * остаточний рядок після `BEFORE`-тригерів застосунку) і `BEFORE TRUNCATE` на
 * шапці, ТЧ та кожній таблиці рухів з колонками реєстратора: `TRUNCATE` не
 * запускає рядкових тригерів і обійшов би правило. Функція `SECURITY DEFINER`
 * з `row_security = off`: стан шапки й існування кореня скоупу читаються повз
 * RLS автора запису. `EXECUTE` — нікому: тригер спрацьовує без права
 * виконання. Тіла plpgsql граф не читає, тож таблиці й функція контексту
 * команди — явні ребра `requires`. Правило діє для будь-якого автора запису,
 * тож воно є й у проєкті без функцій прав — там контексту команди немає
 * ніколи, і перехід `posted` завжди відмова.
 */
export function buildPostingUnits(
  physical: PhysicalSnapshot,
  objects: readonly ParsedObject[],
  attributeCase: AttributeCase,
  provider: DatabaseProvider,
  rightsFunctions: boolean,
  module: string,
  parse: SqlParser
): SqlUnit[] {
  const units: SqlUnit[] = []
  const current: CreationNode = {
    type: "unit",
    identity: functionIdentity(
      COMMAND_FUNCTIONS.current.schema,
      COMMAND_FUNCTIONS.current.name,
      []
    ),
  }
  for (const entry of postedTables(physical, objects)) {
    const { table, role } = entry
    const names = postingNames(table)
    const header =
      role === "section" ? mainTableOf(physical, table.origin.objectId) : table
    const body =
      role === "movements"
        ? `BEGIN\n  ${REFUSE}\n  RETURN NULL;\nEND`
        : stateBody(entry, header!, attributeCase, rightsFunctions, parse)
    const requires: CreationNode[] = []
    if (role !== "movements") {
      requires.push({ type: "table", schema: table.schema, name: table.name })
      if (role === "section") {
        requires.push({
          type: "table",
          schema: header!.schema,
          name: header!.name,
        })
      } else if (rightsFunctions) {
        requires.push(current)
      }
      const root = scopeRoot(table, header!)
      if (
        root !== undefined &&
        physical.tables.some(
          (t) =>
            t.schema === root.references.schema &&
            t.name === root.references.table
        )
      ) {
        requires.push({
          type: "table",
          schema: root.references.schema,
          name: root.references.table,
        })
      }
    }
    const unit = (sql: string, needs?: readonly CreationNode[]): SqlUnit => ({
      ...generatedUnit(sql, table.schema, parse),
      ownerObjectId: table.origin.objectId,
      module,
      generator: "posting",
      ...(needs === undefined ? {} : { requires: needs }),
    })
    const execute = `FOR EACH ROW EXECUTE FUNCTION ${relation(names.fn)}();`
    units.push(
      unit(definerTrigger(names.fn, body, { rowSecurity: "off" }), requires),
      ...executeGrants(`${relation(names.fn)}()`, [], provider).map((sql) =>
        unit(sql)
      ),
      ...(role === "movements"
        ? []
        : [
            unit(
              `CREATE TRIGGER ${q(names.row)} AFTER ${role === "header" ? "UPDATE OR DELETE" : "INSERT OR UPDATE OR DELETE"} ON ${relation(table)} ${execute}`
            ),
          ]),
      unit(
        `CREATE TRIGGER ${q(names.truncate)} BEFORE TRUNCATE ON ${relation(table)} FOR EACH STATEMENT EXECUTE FUNCTION ${relation(names.fn)}();`
      )
    )
  }
  return units.sort((a, b) => compareStrings(a.identity, b.identity))
}

/**
 * Каскад від кореня скоупу: власна колонка скоупу таблиці (не ключ шапки й не
 * власник ТЧ — вони скоуп-колонками є лише в кореня власного виду, а той для
 * правила нескоуплений) з одноколонковим FK `ON DELETE CASCADE` на корінь.
 */
function scopeRoot(
  table: ObjectTable,
  header: ObjectTable
):
  | {
      column: string
      references: ObjectTable["foreignKeys"][number]["references"]
    }
  | undefined {
  for (const column of table.columns) {
    if (column.origin.scopeKindId === undefined) continue
    const fk = table.foreignKeys.find(
      (f) => f.columns.length === 1 && f.columns[0] === column.name
    )
    if (
      fk === undefined ||
      fk.onDelete !== "cascade" ||
      (fk.references.schema === header.schema &&
        fk.references.table === header.name)
    ) {
      continue
    }
    return { column: column.name, references: fk.references }
  }
  return undefined
}

/** `true`, коли кореня скоупу рядка вже немає (читання повз RLS). */
function rootGone(
  root: NonNullable<ReturnType<typeof scopeRoot>>,
  column: string
): string {
  return `NOT EXISTS (SELECT 1 FROM ${relation({ schema: root.references.schema, name: root.references.table })} r WHERE r.${q(root.references.columns[0]!)} = OLD.${q(column)})`
}

/**
 * Колонки, які на проведеному рядку можуть змінитися: механіка (`version`,
 * `updated_at`), `updated_by_id`, який `BEFORE`-тригер авторства пише на
 * кожному записі, і копії носіїв. Решта (без генерованих — вони випливають зі
 * змістових) — зміст. Одне джерело — реєстр видів і контракт носіїв.
 */
function contentColumnsOf(
  table: ObjectTable,
  attributeCase: AttributeCase,
  parse: SqlParser
): string[] {
  const allowed = new Set([
    ...mechanicsStandardNames(attributeCase),
    standardLogicalName(UPDATED_BY, attributeCase),
  ])
  const copies = copyColumns(table, parse)
  return table.columns
    .filter(
      (c) =>
        c.generated === undefined &&
        !copies.has(c.name) &&
        !allowed.has(c.origin.standard ?? "")
    )
    .map((c) => c.name)
}

function stateBody(
  entry: PostedTable,
  header: ObjectTable,
  attributeCase: AttributeCase,
  rightsFunctions: boolean,
  parse: SqlParser
): string {
  const { table, role, posted, document } = entry
  const key = rootFamilyKey(table, header)
  if (key === undefined || posted === undefined || document === undefined) {
    throw new Error(
      `internal: posted table ${table.schema}.${table.name} has no root family key`
    )
  }
  const content = contentColumnsOf(table, attributeCase, parse)
  const root = scopeRoot(table, header)
  const changed = (columns: readonly string[]) =>
    columns.map((c) => `OLD.${q(c)} IS DISTINCT FROM NEW.${q(c)}`).join(" OR ")
  const lines = [
    "BEGIN",
    "  IF TG_OP = 'TRUNCATE' THEN",
    `    ${REFUSE}`,
    "  END IF;",
  ]
  if (role === "header") {
    const p = q(posted)
    const actions = postedTransitionActions(document).map(sqlLiteral).join(", ")
    lines.push(
      "  IF TG_OP = 'DELETE' THEN",
      // Каскад від кореня скоупу: рядка кореня вже немає. Нескоуплений
      // документ (і корінь власного виду) проведеним не видаляється.
      `    IF OLD.${p} IS TRUE${root === undefined ? "" : ` AND ${rootGone(root, root.column)}`} THEN`,
      `      ${REFUSE}`,
      "    END IF;",
      "    RETURN NULL;",
      "  END IF;",
      `  IF OLD.${p} IS TRUE AND NEW.${p} IS TRUE THEN`,
      ...(content.length === 0
        ? []
        : [
            `    IF ${changed(content)} THEN`,
            `      ${REFUSE}`,
            "    END IF;",
          ]),
      `  ELSIF OLD.${p} IS DISTINCT FROM NEW.${p} THEN`
    )
    if (rightsFunctions) {
      lines.push(
        `    SELECT c.action, c.root INTO v_action, v_root FROM ${relation(COMMAND_FUNCTIONS.current)}() AS c;`,
        // Без контексту команди зміна `posted` — відмова: власник без
        // контексту не перемкне `posted` туди й назад, щоб змінити зміст.
        // `NULL NOT IN (…)` — `NULL`, тож «немає контексту» названо явно.
        `    IF v_action IS NULL OR v_action NOT IN (${actions}) OR v_root IS DISTINCT FROM NEW.${q(key)} THEN`
      )
      lines.push(`      ${REFUSE}`, "    END IF;")
    } else {
      // Контексту команди немає ніколи: будь-який перехід — відмова.
      lines.push(`    ${REFUSE}`)
    }
    lines.push("  END IF;", "  RETURN NULL;", "END")
    return withDeclare(lines, rightsFunctions)
  }
  // Рядок ТЧ: суд за станом шапки власника; при зміні власника — обох.
  // `FOR KEY SHARE`: паралельний `post` (`FOR UPDATE` шапки) чекає кінця
  // транзакції ТЧ чи навпаки.
  const hp = q(posted)
  const hk = q(key)
  const exceptions = [
    `      IF TG_OP = 'UPDATE' AND NOT (${changed([...new Set([key, ...content])])}) THEN`,
    "        CONTINUE;",
    "      END IF;",
    ...(root === undefined
      ? []
      : [
          `      IF TG_OP = 'DELETE' AND ${rootGone(root, root.column)} THEN`,
          "        CONTINUE;",
          "      END IF;",
        ]),
  ]
  lines.push(
    `  FOR v_owner IN SELECT DISTINCT o FROM unnest(ARRAY[OLD.${hk}, NEW.${hk}]) AS o WHERE o IS NOT NULL LOOP`,
    `    SELECT h.${hp} INTO v_posted FROM ${relation(header)} h WHERE h.${q(headerKey(header))} = v_owner FOR KEY SHARE;`,
    "    IF v_posted IS TRUE THEN",
    ...exceptions,
    `      ${REFUSE}`,
    "    END IF;",
    "  END LOOP;",
    "  RETURN NULL;",
    "END"
  )
  return ["DECLARE", "  v_owner uuid;", "  v_posted boolean;", ...lines].join(
    "\n"
  )
}

function withDeclare(lines: string[], rightsFunctions: boolean): string {
  return rightsFunctions
    ? ["DECLARE", "  v_action text;", "  v_root uuid;", ...lines].join("\n")
    : lines.join("\n")
}

/** Ключ шапки — колонка, на яку вказує власник ТЧ. */
function headerKey(header: ObjectTable): string {
  const key = rootFamilyKey(header, header)
  if (key === undefined) {
    throw new Error(
      `internal: ${header.schema}.${header.name} has no root family key`
    )
  }
  return key
}
