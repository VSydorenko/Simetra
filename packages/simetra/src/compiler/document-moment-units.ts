import {
  DOCUMENT_DAY_SETTING,
  DOCUMENT_MOMENT_ISOLATION_ERROR,
  dateInZone,
  firstInstantOf,
  isObjectTable,
  keyColumn,
  lastInstantOf,
  quoteIdent,
  type ObjectTable,
  type PhysicalSnapshot,
} from "simetra/model"
import { platformBeforeTriggerName } from "./before-trigger-names"
import type { QualifiedName } from "./contracts"
import { compareStrings } from "./diagnostics"
import {
  LOCALS,
  ifThen,
  indent,
  local,
  readCommittedOnly,
} from "./plpgsql-text"
import { COMMAND_FUNCTIONS } from "./rights/command-units"
import { definerTrigger } from "./rights/definer"
import type { CreationNode } from "./sql/dependencies"
import { executeGrants } from "./sql/execute-grants"
import { functionIdentity } from "./sql/identity"
import type { SqlParser } from "./sql/parse"
import { generatedUnit, type SqlUnit } from "./sql/units"
import type { ParsedObject } from "./stages/files"
import type { ResolvedReference } from "./stages/identity"
import { sqlLiteral } from "./stages/model"
import { numberingDateColumnOf, styleFreeColumn } from "./standard-column"

/**
 * Простір advisory-замка дня документів (перший ключ двоключової форми):
 * "SIMD". Свій, щоб день документів не чекав на ієрархію, запрошення чи набір
 * записів регістра.
 */
export const DOCUMENT_DAY_LOCK_SPACE = 0x53494d44

/**
 * Імена тригера моменту: рядковий `BEFORE` у групі платформи перед номером, тож
 * період номера бачить поставлену дату. Функція — у схемі таблиці з іменем
 * тригера.
 */
export function documentMomentNames(table: QualifiedName): {
  row: string
  fn: QualifiedName
} {
  const row = platformBeforeTriggerName(table.name, "simetra_moment")
  return { row, fn: { schema: table.schema, name: row } }
}

/** Головна таблиця документа: колонки, які читає тригер моменту. */
export interface DocumentMomentTable {
  objectId: string
  table: ObjectTable
  date: string
  key: string
  /**
   * Носій скоупу: колонка скоупу, а в кореня виду — його ключ. Інакше документи
   * різних тенантів ставали б у чергу й бачили б час один одного.
   */
  scope?: string
}

/** Документи — за фактом реєстру (`numberingDateColumn`), не за іменем виду. */
export function documentMomentTables(
  physical: Pick<PhysicalSnapshot, "tables">,
  objects: readonly ParsedObject[]
): DocumentMomentTable[] {
  const byId = new Map(objects.map((o) => [o.id ?? "", o]))
  return physical.tables
    .flatMap((table): DocumentMomentTable[] => {
      if (
        !isObjectTable(table) ||
        table.origin.tabularSectionId !== undefined ||
        table.origin.part !== undefined
      )
        return []
      const object = byId.get(table.origin.objectId)
      const date =
        object === undefined ? undefined : numberingDateColumnOf(object, table)
      if (date === undefined) return []
      const scope = table.columns.find(
        (c) => c.origin.scopeKindId !== undefined
      )
      return [
        {
          objectId: table.origin.objectId,
          table,
          date: date.name,
          key: styleFreeColumn(table, keyColumn(false)).name,
          ...(scope === undefined ? {} : { scope: scope.name }),
        },
      ]
    })
    .sort(
      (a, b) =>
        compareStrings(a.table.schema, b.table.schema) ||
        compareStrings(a.table.name, b.table.name)
    )
}

/** Документи, чий порядок у межах дня спільний, і ключ їхнього замка. */
export interface DocumentGroup {
  /** Найменший UUID документів групи: від імен і порядку файлів не залежить. */
  key: string
  members: readonly string[]
}

/**
 * Групи документів за спільними регістрами: зв'язні компоненти графа «документ —
 * регістр», тож двоє без спільного регістра потрапляють в одну групу через
 * третього — інакше кожен мав би свій порядок відносно нього. Документ без
 * регістрів — сам собі група. Скоуп групи один: регістр і його реєстратори
 * мають той самий вид скоупу (`scope.recorder-mismatch`).
 */
export function documentGroups(
  documents: readonly string[],
  references: readonly Pick<ResolvedReference, "role" | "from" | "to">[]
): Map<string, DocumentGroup> {
  const registers = new Map<string, string[]>()
  const recorders = new Map<string, string[]>()
  const link = (map: Map<string, string[]>, from: string, to: string) =>
    map.set(from, [...(map.get(from) ?? []), to])
  for (const { role, from, to } of references) {
    if (role !== "document.registerMovement") continue
    link(registers, from.objectId, to.id)
    link(recorders, to.id, from.objectId)
  }
  const groups = new Map<string, DocumentGroup>()
  for (const document of documents) {
    if (groups.has(document)) continue
    const members = new Set([document])
    // Множина росте під час обходу: `for … of` доходить і до доданих
    for (const member of members)
      for (const register of registers.get(member) ?? [])
        for (const recorder of recorders.get(register) ?? [])
          members.add(recorder)
    const sorted = [...members].sort(compareStrings)
    const group = { key: sorted[0]!, members: sorted }
    for (const member of sorted) groups.set(member, group)
  }
  return groups
}

const q = quoteIdent
const relation = (t: { schema: string; name: string }) =>
  `${q(t.schema)}.${q(t.name)}`

/**
 * Тригер моменту на кожен документ: порожню дату заповнює база, тож правило
 * дістає й імпорт. Функція — своя на таблицю: «останній документ дня» читає
 * таблиці групи, а динамічного SQL немає. `SECURITY DEFINER` з
 * `row_security = off`: останній рахується повз RLS, інакше час збігся б із
 * часом документа, якого викликач не бачить. Назовні йде лише час у тому самому
 * скоупі. `EXECUTE` — нікому: тригер спрацьовує без нього.
 */
export function buildDocumentMomentUnits(
  input: {
    physical: Pick<PhysicalSnapshot, "tables">
    objects: readonly ParsedObject[]
    references: readonly ResolvedReference[]
    /** Мітки кореня за id об'єкта: ті самі, що T3 ставить у контекст. */
    kindLabels: ReadonlyMap<string, string>
    /** Функції прав (а з ними `command_current`) є в проєкті. */
    rightsFunctions: boolean
    timezone: string
  },
  module: string,
  parse: SqlParser
): SqlUnit[] {
  const entries = documentMomentTables(input.physical, input.objects)
  const byId = new Map(entries.map((e) => [e.objectId, e]))
  const groups = documentGroups([...byId.keys()], input.references)
  return entries
    .flatMap((entry) => {
      const { table } = entry
      const names = documentMomentNames(table)
      const group = groups.get(entry.objectId)!
      const members = group.members.flatMap((id) => byId.get(id) ?? [])
      const label = input.rightsFunctions
        ? input.kindLabels.get(entry.objectId)
        : undefined
      const body =
        label === undefined
          ? todayBody(entry)
          : momentBody(entry, group.key, members, label, input.timezone)
      const requires: CreationNode[] =
        label === undefined
          ? []
          : [
              ...members.map((m): CreationNode => ({
                type: "table",
                schema: m.table.schema,
                name: m.table.name,
              })),
              {
                type: "unit",
                identity: functionIdentity(
                  COMMAND_FUNCTIONS.current.schema,
                  COMMAND_FUNCTIONS.current.name,
                  []
                ),
              },
            ]
      const unit = (
        sql: string,
        needs: readonly CreationNode[] = []
      ): SqlUnit => ({
        ...generatedUnit(sql, table.schema, parse),
        ownerObjectId: table.origin.objectId,
        module,
        generator: "mechanics",
        ...(needs.length === 0 ? {} : { requires: needs }),
      })
      return [
        unit(definerTrigger(names.fn, body, { rowSecurity: "off" }), requires),
        ...executeGrants(`${relation(names.fn)}()`, []).map((sql) => unit(sql)),
        unit(
          `CREATE TRIGGER ${q(names.row)} BEFORE INSERT OR UPDATE ON ${relation(table)} FOR EACH ROW WHEN (NEW.${q(entry.date)} IS NULL) EXECUTE FUNCTION ${relation(names.fn)}();`
        ),
      ]
    })
    .sort((a, b) => compareStrings(a.identity, b.identity))
}

/**
 * Проєкт без функцій прав: контексту команди немає, тож дня ніхто не назве.
 * Новий документ — зараз, стерту дату збереженого відхиляє `NOT NULL`.
 */
const todayBody = ({ date }: DocumentMomentTable): string =>
  [
    "BEGIN",
    ...indent([
      ...ifThen("TG_OP = 'INSERT'", [`NEW.${q(date)} := clock_timestamp();`]),
      "RETURN NEW;",
    ]),
    "END",
  ].join("\n")

/**
 * Тіло тригера моменту (`BEFORE INSERT OR UPDATE`, лише порожня дата).
 *
 * День діє лише на кореневий рядок фази: контекст називає об'єкт і корінь, інший
 * рядок тієї самої фази його не дістає. Без дня новий документ — зараз, а
 * стерта дата збереженого лишається порожньою, і її відхиляє `NOT NULL`: мовчки
 * переносити старий документ на сьогодні не можна.
 *
 * Сьогодні — `clock_timestamp()` без замка: `now()` один на всю транзакцію, і
 * два документи пакета збіглися б. Мить читається раз, тож день і час не
 * розходяться опівночі.
 *
 * Інший день — після останнього документа групи. Функція `VOLATILE` (типова), а
 * `max` — окремий оператор після замка: лише так його знімок бачить документ,
 * закомічений тим, хто тримав замок. Ключ замка — `jsonb`, бо текст дати
 * залежав би від `DateStyle` сесії.
 */
function momentBody(
  entry: DocumentMomentTable,
  groupKey: string,
  members: readonly DocumentMomentTable[],
  label: string,
  timezone: string
): string {
  const zone = sqlLiteral(timezone)
  const date = `NEW.${q(entry.date)}`
  const scope = entry.scope === undefined ? "NULL" : `NEW.${q(entry.scope)}`
  const last = members.map((m) => {
    const where = [
      ...(m.scope === undefined ? [] : [`d.${q(m.scope)} = ${scope}`]),
      `d.${q(m.date)} >= ${local("v_first")}`,
      `d.${q(m.date)} <= ${local("v_end")}`,
      // Сам рядок не рахується: стертий час єдиного документа дня — знову
      // полудень, а не хвилина після себе самого
      ...(m === entry ? [`d.${q(m.key)} <> NEW.${q(entry.key)}`] : []),
    ]
    return `SELECT max(d.${q(m.date)}) AS moment FROM ${relation(m.table)} d WHERE ${where.join(" AND ")}`
  })
  return [
    `<<${LOCALS}>>`,
    "DECLARE",
    ...indent([
      "v_now timestamptz := clock_timestamp();",
      "v_setting text;",
      "v_object text;",
      "v_root uuid;",
      "v_day date;",
      "v_first timestamptz;",
      "v_end timestamptz;",
      "v_last timestamptz;",
    ]),
    "BEGIN",
    ...indent([
      `v_setting := current_setting(${sqlLiteral(DOCUMENT_DAY_SETTING)}, true);`,
      ...ifThen("v_setting <> ''", [
        `SELECT c.object, c.root INTO v_object, v_root FROM ${relation(COMMAND_FUNCTIONS.current)}() AS c;`,
        ...ifThen(
          `v_object = ${sqlLiteral(label)} AND v_root = NEW.${q(entry.key)}`,
          ["v_day := v_setting::date;"]
        ),
      ]),
      ...ifThen("v_day IS NULL AND TG_OP = 'UPDATE'", ["RETURN NEW;"]),
      ...ifThen(`v_day IS NULL OR v_day = ${dateInZone("v_now", zone)}`, [
        `${date} := v_now;`,
        "RETURN NEW;",
      ]),
      ...readCommittedOnly(DOCUMENT_MOMENT_ISOLATION_ERROR),
      `v_first := ${firstInstantOf("v_day", zone)};`,
      `v_end := ${lastInstantOf("v_day", zone)};`,
      `PERFORM pg_advisory_xact_lock(${DOCUMENT_DAY_LOCK_SPACE}, hashtext(jsonb_build_array(${sqlLiteral(groupKey)}, ${scope}, v_day)::text));`,
      `SELECT max(g.moment) INTO v_last FROM (${last.join(" UNION ALL ")}) g;`,
      ...ifThen("v_last IS NULL", [
        `${date} := (v_day + interval '12 hours') AT TIME ZONE ${zone};`,
        "RETURN NEW;",
      ]),
      // Час цілий до секунди. Остання секунда дня повторюється, але ніколи не
      // стає раніше за останній документ (він може мати частки секунди)
      `${date} := least(date_trunc('second', v_last + interval '1 minute'), greatest(v_last, date_trunc('second', v_end)));`,
      "RETURN NEW;",
    ]),
    "END",
  ].join("\n")
}
