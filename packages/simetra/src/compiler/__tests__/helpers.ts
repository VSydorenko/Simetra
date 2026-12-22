import {
  PLATFORM_VERSION,
  SQL_DEBT_FILE,
  expectsKindLabel,
  toSnakeCase,
  type MetadataKind,
  type RuntimeCatalog,
} from "simetra/model"
import { expect } from "vitest"
import type { Diagnostic, RuleCode } from "../diagnostics"
import { readFiles, sqlStage } from "../pipeline"
import { debtUnits } from "../sql/debt"
import { kindTables } from "../sql/kind-tables"
import { loadSqlParser } from "../sql/parse"
import { RICH_TEXT_IS_EMPTY_FUNCTION } from "../platform/names"
import { loadPlpgsqlParser } from "../sql/plpgsql"
import type { SqlUnit } from "../sql/units"
import { pinnedSettingsClause } from "../sql/head-settings"

/**
 * Одиниці без грантів і політик таблиць виду: їх дає кожна таблиця виду з RLS,
 * тож тест іншого генератора звіряє свої одиниці без них.
 */
export function withoutAccess<T extends Pick<SqlUnit, "generator">>(
  units: readonly T[]
): T[] {
  return units.filter((u) => u.generator !== "access")
}

/**
 * Одиниця функції порожності `RichText` — сама функція чи її грант: їх дає
 * кожен проєкт (Р-B7-8). Генератор — шар платформи, тож відрізняє їх ім'я
 * функції, а не генератор.
 */
export function isRichTextEmptinessUnit(
  unit: Pick<SqlUnit, "identity">
): boolean {
  const { schema, name } = RICH_TEXT_IS_EMPTY_FUNCTION
  return unit.identity.includes(`:${schema}.${name}(`)
}

/**
 * Одиниці без механіки рядка, незмінності ключа, незмінності проведеного, нумерації, outbox сигналів і
 * функції порожності `RichText`: функції `simetra.touch()` і
 * `simetra.key_immutable()`, їхні гранти й тригери дає кожна таблиця з
 * колонками механіки чи ключем `ref` (Catalog, Document, рядки ТЧ), а
 * об'єкти outbox і функцію порожності — кожен проєкт, тож тест іншого
 * генератора звіряє свої одиниці без них; їх звіряють mechanics-units.test.ts,
 * key-units.test.ts, signal-outbox.test.ts і platform-layer.test.ts.
 */
export function withoutMechanics<
  T extends Pick<SqlUnit, "generator" | "identity">,
>(units: readonly T[]): T[] {
  return units.filter(
    (u) =>
      u.generator !== "mechanics" &&
      u.generator !== "key" &&
      u.generator !== "numbering" &&
      u.generator !== "signalOutbox" &&
      u.generator !== "storage" &&
      u.generator !== "posting" &&
      !isRichTextEmptinessUnit(u)
  )
}

/**
 * Одиниці без підсумків і віртуальних таблиць регістрів накопичення
 * (генератори `totals` і `virtualTables`): їх дає кожен регістр з місячними
 * оборотами, тож тест іншого генератора звіряє свої одиниці без них; їх
 * звіряють totals-units.test.ts і virtual-table-units.test.ts.
 */
export function withoutTotals<T extends Pick<SqlUnit, "generator">>(
  units: readonly T[]
): T[] {
  return units.filter(
    (u) => u.generator !== "totals" && u.generator !== "virtualTables"
  )
}

/**
 * Компіляція чиста: помилок немає, а кожне попередження має код з `allow`.
 * Дозвіл — лише явними кодами: перевірка, що дозволяє попередження, не
 * пропускає ні помилки, ні іншого попередження, тож новий код не тоне мовчки.
 */
export function expectClean(
  result: { diagnostics: readonly Diagnostic[] },
  options: { allow?: readonly RuleCode[] } = {}
): void {
  const allow = options.allow ?? []
  expect(
    result.diagnostics.filter(
      (d) => d.severity === "error" || !allow.includes(d.code)
    )
  ).toEqual([])
}

/** Діагностики з кодами `codes` без тексту: тест звіряє контракт, не слова. */
export function diagnosticBrief(
  diagnostics: readonly Diagnostic[],
  codes: readonly string[]
) {
  return diagnostics
    .filter((d) => codes.includes(d.code))
    .map((d) => ({ code: d.code, file: d.file, params: d.params }))
}

/** Детермінований UUID v4 для фікстур: номер видно в самому id. */
export function uuid(n: number): string {
  return `00000000-0000-4000-8000-${n.toString().padStart(12, "0")}`
}

// Лічильник дає кожній фікстурі унікальний id без ручної нумерації; тести,
// яким важливе конкретне значення, передають id явно.
let nextId = 1000
function freshId(): string {
  nextId += 1
  return uuid(nextId)
}

export function project(overrides: Record<string, unknown> = {}) {
  return {
    name: "TestApp",
    database: { provider: "postgres" },
    ...overrides,
  }
}

/**
 * Каталог рантайму без об'єктів — опція `runtimeCatalog` прогонів раннера,
 * що не судять каталогу (поруч із заглушкою `snapshot`).
 */
export const STUB_RUNTIME_CATALOG: RuntimeCatalog = {
  format: 1,
  platformVersion: PLATFORM_VERSION,
  snapshotHash: "stub",
  scopeKinds: false,
  provider: "postgres",
  objects: [],
}

/** Спільний `.sql` з функціями множини скоупів проєкту фікстури. */
export const SCOPE_FUNCTIONS_FILE = "sql/public/scope-functions.sql"

/**
 * Доповнює документи-реєстратори файлів рухами в регістри, що називають їх у
 * `recorderTypes`: зв'язок документ ↔ регістр — один факт в обидва боки
 * (`posting.recorder-movements-undeclared`). Для тестів, чий предмет — не
 * проведення: рух постійний (`1` у кожен ресурс, без читання таблиць).
 */
interface AttributeLike {
  id: string
  name: string
  required?: boolean
}

interface RecorderLink {
  kind: string
  name: string
  registerType?: string
  recorderTypes?: { kind: string; name: string }[]
  resources?: { name: string; type: string }[]
  dimensions?: AttributeLike[]
  attributes?: AttributeLike[]
  registerMovements?: { kind: string; name: string }[]
  posting?: { movements: unknown[] }
}

export function withMovements(
  files: Record<string, unknown>
): Record<string, unknown> {
  const objects = Object.values(files).filter(
    (value): value is RecorderLink =>
      typeof value === "object" && value !== null
  )
  const literal: Record<string, string> = {
    Numeric: "1",
    Integer: "1",
    String: "'x'",
    Boolean: "true",
  }
  for (const register of objects) {
    for (const recorder of register.recorderTypes ?? []) {
      const doc = objects.find(
        (o) => o.kind === recorder.kind && o.name === recorder.name
      )
      if (doc === undefined || doc.kind !== "Document") continue
      const ref = { kind: register.kind, name: register.name }
      if (
        doc.registerMovements?.some(
          (r) => r.kind === ref.kind && r.name === ref.name
        )
      ) {
        continue
      }
      doc.registerMovements = [...(doc.registerMovements ?? []), ref]
      const fields: Record<string, string> = {}
      for (const resource of register.resources ?? []) {
        fields[resource.name] = literal[resource.type] ?? "1"
      }
      // Обов'язкове поле регістра бере значення з однойменного реквізиту
      // документа (копія опису поля з новим id).
      for (const field of [
        ...(register.dimensions ?? []),
        ...(register.attributes ?? []),
      ]) {
        if (field.required !== true) continue
        doc.attributes ??= []
        if (!doc.attributes.some((a) => a.name === field.name)) {
          doc.attributes.push({ ...field, id: freshId() })
        }
        fields[field.name] = `doc.${field.name}`
      }
      doc.posting = {
        movements: [
          ...(doc.posting?.movements ?? []),
          {
            register: ref,
            source: "document",
            ...(register.kind === "AccumulationRegister" &&
            register.registerType !== "Turnover"
              ? { movementType: "Receipt" }
              : {}),
            fields,
          },
        ],
      }
    }
  }
  return files
}

/**
 * Об'єкт серіалізується в JSON, рядок іде як є (для зламаного JSON). Проєкт зі
 * скоупами без власного `SCOPE_FUNCTIONS_FILE` отримує коректні функції
 * множини: стадія 5 вимагає їх, а більшості тестів вони не цікаві.
 */
export function metaFiles(
  entries: Record<string, unknown>
): Map<string, string> {
  const files = new Map(
    Object.entries(entries).map(([path, content]) => [
      path,
      typeof content === "string" ? content : JSON.stringify(content),
    ])
  )
  // Проєкт може прийти і рядком (зламаний JSON тоді не розбереться — функцій
  // не додаємо, діагностика проєкту й так перша).
  let projectData = entries["project.meta.json"]
  if (typeof projectData === "string") {
    try {
      projectData = JSON.parse(projectData)
    } catch {
      projectData = undefined
    }
  }
  const { scopeKinds, defaultSchema } = (projectData ?? {}) as {
    scopeKinds?: {
      setFunction: { name: string; schema?: string } | "membership"
    }[]
    defaultSchema?: string
  }
  if (!files.has(SCOPE_FUNCTIONS_FILE) && Array.isArray(scopeKinds)) {
    // Функцію множини з членства генерує компілятор — `.sql` їй не потрібен.
    const names = scopeKinds.flatMap(({ setFunction }) =>
      typeof setFunction === "string"
        ? []
        : [
            `${setFunction.schema ?? defaultSchema ?? "public"}.${setFunction.name}`,
          ]
    )
    // Два види можуть ділити одну функцію множини.
    const sql = [...new Set(names)]
      .map(
        (name) =>
          `CREATE FUNCTION ${name}() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${pinnedSettingsClause()} AS $$ SELECT NULL::uuid $$;`
      )
      .join("\n")
    if (sql !== "") files.set(SCOPE_FUNCTIONS_FILE, sql)
  }
  return files
}

export function attribute(
  name: string,
  overrides: Record<string, unknown> = {}
) {
  return {
    id: freshId(),
    name,
    physicalName: toSnakeCase(name),
    type: "Boolean",
    ...overrides,
  }
}

function object(
  kind: string,
  name: string,
  overrides: Record<string, unknown>
) {
  const base = {
    id: freshId(),
    kind,
    name,
    physicalName: toSnakeCase(name),
    ...overrides,
  }
  // Мітку ставимо, лише коли вид її очікує: прийнята таблиця без єдиного
  // uuid-ключа з міткою дала б `identity.kind-label-retained`.
  const labelled = expectsKindLabel(kind as MetadataKind, base)
  return {
    ...(labelled ? { kindLabel: toSnakeCase(name) } : {}),
    ...base,
  }
}

export function catalog(name: string, overrides: Record<string, unknown> = {}) {
  return object("Catalog", name, overrides)
}

/** Довідник ролі `languages` у формі, яку вимагає роль (Р-B2-1). */
export function languagesCatalog(overrides: Record<string, unknown> = {}) {
  return catalog("Languages", {
    role: "languages",
    numbering: { numberLength: 12, autonumber: false },
    ...overrides,
  })
}

/** Нумератор: без PG-схеми, скоупу й фізичного імені (як декларації прав). */
export function numerator(
  name: string,
  overrides: Record<string, unknown> = {}
) {
  return { id: freshId(), kind: "Numerator", name, ...overrides }
}

export function document(
  name: string,
  overrides: Record<string, unknown> = {}
) {
  return object("Document", name, overrides)
}

export function customTable(
  name: string,
  overrides: Record<string, unknown> = {}
) {
  return object("CustomTable", name, {
    columns: [
      {
        id: freshId(),
        name: "id",
        physicalName: "id",
        type: "UUID",
        notNull: true,
      },
    ],
    // Скоуплена таблиця з `scopeColumn` без власних FK отримує FK носія: це
    // типова фікстура, а тест правила носія (спека П2 §6) передає `foreignKeys` явно.
    ...(typeof overrides.scope === "string" &&
    overrides.scope !== "none" &&
    typeof overrides.scopeColumn === "string" &&
    overrides.foreignKeys === undefined
      ? {
          foreignKeys: [
            scopeCarrierForeignKey(overrides.scope, overrides.scopeColumn),
          ],
        }
      : {}),
    ...overrides,
  })
}

/** FK носія скоупу на корінь виду `scopedProject()` (спека П2 §6: без нього `scopeColumn` — помилка). */
function scopeCarrierForeignKey(scope: string, column: string) {
  return {
    name: `${column}_scope_fk`,
    columns: [column],
    references:
      scope === "user"
        ? {
            external: { schema: "better_auth", table: "user", columns: ["id"] },
          }
        : { object: { kind: "Catalog", name: "Organization" }, key: "ref" },
  }
}

/**
 * Проєкт із двома видами скоупу: `org` (корінь — довідник `Organization`) і
 * `user` (зовнішній корінь). Довідник-корінь дає `organization()`.
 */
export function scopedProject(): {
  name: string
  database: { provider: string }
  scopeKinds: Record<string, unknown>[]
} {
  return project({
    scopeKinds: [
      {
        id: freshId(),
        name: "org",
        physicalName: "org_id",
        root: { object: { kind: "Catalog", name: "Organization" } },
        setFunction: { name: "org_ids" },
      },
      {
        id: freshId(),
        name: "user",
        physicalName: "user_id",
        root: {
          external: { schema: "better_auth", table: "user", column: "id" },
        },
        setFunction: { name: "user_ids" },
      },
    ],
  }) as {
    name: string
    database: { provider: string }
    scopeKinds: Record<string, unknown>[]
  }
}

/** Довідник-корінь виду `org`: власний вид оголошує і він сам. */
export function organization(overrides: Record<string, unknown> = {}) {
  return catalog("Organization", { scope: "org", ...overrides })
}

/**
 * Тека для форм цілі FK прийнятої таблиці (спека прав §4.7): проєкт `scopedProject()`,
 * корінь `Organization`, скоуплений довідник `Note`, довідник без скоупу
 * `Plain`, прийнята `Other` і скоуплена прийнята `Log` (колонки `id`, `org`)
 * з одним FK `log_fk`.
 */
export function foreignKeyTargets(
  foreignKey: { columns: string[]; references: Record<string, unknown> },
  projectOverrides: Record<string, unknown> = {}
): Map<string, string> {
  return metaFiles({
    "project.meta.json": { ...scopedProject(), ...projectOverrides },
    "catalogs/Organization/Organization.meta.json": organization(),
    "catalogs/Note/Note.meta.json": catalog("Note", { scope: "org" }),
    "catalogs/Plain/Plain.meta.json": catalog("Plain", { scope: "none" }),
    "custom-tables/Other/Other.meta.json": customTable("Other", {
      scope: "none",
    }),
    "custom-tables/Log/Log.meta.json": customTable("Log", {
      scope: "org",
      scopeColumn: "org",
      columns: [
        {
          id: freshId(),
          name: "id",
          physicalName: "id",
          type: "UUID",
          notNull: true,
        },
        {
          id: freshId(),
          name: "org",
          physicalName: "org_id",
          type: "UUID",
          notNull: true,
        },
      ],
      foreignKeys: [
        { name: "log_fk", ...foreignKey },
        // Після `log_fk`: pointer'и тестів на його індекс лишаються.
        scopeCarrierForeignKey("org", "org"),
      ],
    }),
  })
}

export const SALE_FILE = "documents/Sale/Sale.meta.json"
export const STOCK_FILE = "accumulation-registers/Stock/Stock.meta.json"

/**
 * Документ `Sale` з ТЧ `goods` і регістр залишків `Stock`, що приймає його
 * рухи. `movement` доповнює типовий рух, `sale` — сам документ; обидва
 * перекривають типове.
 */
export function salesDocument(
  movement: Record<string, unknown> = {},
  sale: Record<string, unknown> = {}
): Record<string, unknown> {
  const stockId = freshId()
  const goods = {
    id: freshId(),
    name: "goods",
    physicalName: "goods",
    attributes: [
      attribute("item", {
        physicalName: "item_id",
        type: "Ref",
        ref: { kind: "Catalog", name: "Item" },
      }),
      attribute("qty", { type: "Numeric", precision: 15, scale: 3 }),
      attribute("amount", { type: "Numeric", precision: 15, scale: 2 }),
    ],
  }
  return {
    "catalogs/Item/Item.meta.json": catalog("Item"),
    [SALE_FILE]: document("Sale", {
      tabularSections: [goods],
      registerMovements: [{ kind: "AccumulationRegister", name: "Stock" }],
      posting: {
        movements: [
          {
            register: { kind: "AccumulationRegister", name: "Stock" },
            source: { tabularSection: "goods" },
            movementType: "Expense",
            fields: { item: "row.item", qty: "row.qty" },
            ...movement,
          },
        ],
      },
      ...sale,
    }),
    [STOCK_FILE]: {
      id: stockId,
      kind: "AccumulationRegister",
      name: "Stock",
      physicalName: "stock",
      kindLabel: "stock",
      recorderTypes: [{ kind: "Document", name: "Sale" }],
      dimensions: [
        attribute("item", {
          physicalName: "item_id",
          type: "Ref",
          ref: { kind: "Catalog", name: "Item" },
        }),
      ],
      resources: [
        attribute("qty", { type: "Numeric", precision: 15, scale: 3 }),
      ],
    },
  }
}

/**
 * Копія мапи з `sql-debt.json`, що приймає весь борг її одиниць. Для тестів,
 * чий предмет — класи, ідентичності, порядок чи простори імен дослівних
 * одиниць, а не ратчет: так фікстура лишається про свій предмет. Тести
 * самого ратчета (`sql-debt`, `operations-fix`) його не вживають. На відміну
 * від `currentDebt`, рахує борг і над зламаною текою — фікстури помилок теж
 * мають бачити лише свою діагностику.
 */
export async function acceptDebt(
  files: ReadonlyMap<string, string>
): Promise<Map<string, string>> {
  const stage1 = readFiles(files)
  const { sql, stage3, declared, calls, policies } = sqlStage(
    stage1,
    await loadSqlParser(),
    await loadPlpgsqlParser()
  )
  return new Map([
    ...files,
    [
      SQL_DEBT_FILE,
      JSON.stringify({
        units: debtUnits(
          sql.units,
          stage1.objects,
          stage1.project,
          kindTables(stage1.objects, stage3?.physical.tables ?? []),
          await loadSqlParser(),
          await loadPlpgsqlParser(),
          declared,
          calls,
          policies
        ),
      }),
    ],
  ])
}

/**
 * Некваліфіковані місця дерева розбору (`docs/architecture/registers.md` «Віртуальні таблиці»): функція,
 * оператор, тип чи колляція не з `pg_catalog`, відношення без схеми й проста
 * форма `CASE x WHEN`, що бере `=` через `search_path`. Для тіл, що не
 * спираються на `search_path`: спільної проєкції рухів і віртуальних таблиць.
 */
export function unqualified(node: unknown, found: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const item of node) unqualified(item, found)
    return found
  }
  if (node === null || typeof node !== "object") return found
  const names = (list: unknown) =>
    (list as { String: { sval: string } }[]).map((n) => n.String.sval)
  for (const [kind, raw] of Object.entries(node as Record<string, unknown>)) {
    const value = raw as Record<string, unknown>
    const check = (what: string, list: unknown) => {
      const parts = names(list)
      if (parts.length !== 2 || parts[0] !== "pg_catalog")
        found.push(`${what} ${parts.join(".")}`)
    }
    if (kind === "FuncCall") check("function", value.funcname)
    if (kind === "A_Expr") check("operator", value.name)
    if (kind === "TypeCast")
      check("type", (value.typeName as Record<string, unknown>).names)
    if (kind === "CollateClause") check("collation", value.collname)
    if (kind === "CaseExpr" && value.arg !== undefined)
      found.push("simple CASE")
    if (kind === "RangeVar" && value.schemaname === undefined)
      found.push(`relation ${String(value.relname)}`)
    unqualified(raw, found)
  }
  return found
}
