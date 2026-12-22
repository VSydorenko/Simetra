import {
  PLATFORM_SCHEMA,
  authorColumns,
  filePlatformColumns,
  quoteIdent,
  serviceDateColumns,
  standardLogicalName,
  versionColumn,
  isObjectTable,
  type AttributeCase,
  type PhysicalColumn,
  type PhysicalSnapshot,
  type PhysicalTable,
  type ObjectTable,
} from "simetra/model"
import { platformBeforeTriggerName } from "./before-trigger-names"
import type { QualifiedName } from "./contracts"
import { compareStrings } from "./diagnostics"
import { carrierCopies } from "./rights/carrier-units"
import { definerTrigger } from "./rights/definer"
import { executeGrants, sequenceRevokes } from "./sql/execute-grants"
import type { SqlParser } from "./sql/parse"
import { generatedUnit, type SqlUnit } from "./sql/units"

/** Одиниця шару, що не залежить від моделі: модуль додає той, хто її кладе. */
export type RenderedUnit = Omit<SqlUnit, "module">

/** Одна функція механіки на всі таблиці: тіло не залежить від таблиці. */
export const MECHANICS_FUNCTION: QualifiedName = {
  schema: PLATFORM_SCHEMA,
  name: "touch",
}

/**
 * Єдине джерело версій рядків бази: усі таблиці механіки беруть версію з неї,
 * тож ключ, видалений і створений знову, не повторює вже видану версію.
 */
export const ROW_VERSION_SEQUENCE = {
  schema: PLATFORM_SCHEMA,
  name: "row_version",
} as const satisfies QualifiedName

/**
 * Префікс налаштування транзакції, у яке `touch` кладе видану версію рядка
 * (`<префікс><OID таблиці>`): `currval` зсували б інші тригери, а це
 * налаштування пише лише `touch` (вставка й оновлення) тієї самої таблиці.
 */
export const ROW_VERSION_SETTING = "simetra.row_version_"

/**
 * Ім'я тригера механіки на таблиці. Спільний префікс рядкових `BEFORE`-тригерів
 * ставить механіку останньою на будь-якій довжині назви, а зворотна генерація
 * й промоція впізнають тригер за тим самим іменем.
 */
export function mechanicsTriggerName(table: string): string {
  return platformBeforeTriggerName(table, "simetra_touch")
}

/**
 * Ім'я тригера механіки на `UPDATE` таблиці з копіями носіїв: там механіка
 * розділена на вставку й оновлення з умовою `contentChangeCondition`.
 */
export function mechanicsUpdateTriggerName(table: string): string {
  return platformBeforeTriggerName(table, "simetra_touch_update")
}

/** Колонки механіки за реєстром — щоб тіло функції не тримало літералів. */
const UPDATED_AT = serviceDateColumns().find(
  (c) => c.logicalName === "updatedAt"
)!
const VERSION = versionColumn()

/**
 * Логічні імена колонок механіки в стилі проєкту — так їх несе
 * `origin.standard` фізичного знімка.
 */
export function mechanicsStandardNames(
  attributeCase: AttributeCase
): ReadonlySet<string> {
  return new Set(
    [UPDATED_AT, VERSION].map((def) => standardLogicalName(def, attributeCase))
  )
}

/**
 * Логічні імена колонок авторства в стилі проєкту
 * (`docs/architecture/write-core.md` «Авторство й порядок `BEFORE`-тригерів»).
 * Авторство — механіка: під контекстом команди його примушує тригер авторства,
 * тож ні обробник `beforeWrite`, ні шапка дії, ні `whenChanged` його не
 * задають.
 */
export function authorStandardNames(
  attributeCase: AttributeCase
): ReadonlySet<string> {
  return new Set(
    authorColumns().map((def) => standardLogicalName(def, attributeCase))
  )
}

/** Колонки, які пише платформа, а не зміст рядка: механіка й авторство. */
export function nonContentStandardNames(
  attributeCase: AttributeCase
): ReadonlySet<string> {
  return new Set([
    ...mechanicsStandardNames(attributeCase),
    ...authorStandardNames(attributeCase),
    // Розмір і тип файлу пише тригер вкладення, а не зміст рядка.
    ...filePlatformColumns().map((def) =>
      standardLogicalName(def, attributeCase)
    ),
  ])
}

/** Колонки авторства таблиці — за `origin.standard`, у порядку таблиці. */
export function authorTableColumns(
  table: Pick<PhysicalTable, "columns">,
  attributeCase: AttributeCase
): PhysicalColumn[] {
  const author = authorStandardNames(attributeCase)
  return table.columns.filter((c) => author.has(c.origin.standard ?? ""))
}

/**
 * Змістові колонки таблиці (`docs/architecture/rights.md` «Копії носіїв»,
 * «Політики запису й ядро команди»): поза механікою, авторством, копіями й
 * генерованими. Механіку й авторство примушує платформа, копії пише лише вона,
 * а генерована колонка випливає зі змістових (і умова `BEFORE`-тригера не може
 * посилатися на її `NEW`). Одне джерело для умови `contentChangeCondition` і
 * порівнянь тригера ефектів.
 */
export function contentColumns(
  table: Pick<PhysicalTable, "columns">,
  attributeCase: AttributeCase
): PhysicalColumn[] {
  const platform = nonContentStandardNames(attributeCase)
  return table.columns.filter(
    (c) =>
      c.origin.copyOf === undefined &&
      c.generated === undefined &&
      !platform.has(c.origin.standard ?? "")
  )
}

/**
 * Умова «змінився зміст рядка» таблиці з копіями носіїв
 * (`docs/architecture/rights.md` «Копії носіїв»):
 * `(<зміст змінився>) OR NOT (<копії змінилися>)`. Поширення копій платформою —
 * не зміна змісту: воно пише лише копії, тож придушується, а звичайне
 * перезбереження без змін (нічого не змінилося) поводиться, як на будь-якій
 * таблиці. Умова `BEFORE`-тригера рахується з `NEW` після попередніх тригерів,
 * але поширення пише лише копії за будь-якого порядку тригерів, тож результат
 * від порядку імен не залежить. Зміст — `contentColumns`. Таблиця без копій
 * умови не має.
 *
 * `watched` (`docs/architecture/write-core.md` «Авторство й порядок
 * `BEFORE`-тригерів») — колонки поза змістом, зміна яких теж має спрацювати:
 * авторство для тригерів механіки, авторства й ефектів. Копія носія може
 * виводитися з `createdBy`, тож зміна лише `created_by_id` змінює й копію, і
 * без `watched` умова була б хибною: ефекти не відмовили б незмінному автору, а
 * механіка не підвищила б версію. Підписки `watched` не беруть.
 */
export function contentChangeCondition(
  table: Pick<PhysicalTable, "columns">,
  attributeCase: AttributeCase,
  watched: readonly PhysicalColumn[] = []
): string | undefined {
  const copies = carrierCopies(table)
  if (copies.length === 0) return undefined
  const changed = (columns: readonly { name: string }[]) =>
    columns
      .map(
        (c) =>
          `(OLD.${quoteIdent(c.name)} IS DISTINCT FROM NEW.${quoteIdent(c.name)})`
      )
      .join(" OR ")
  const content = changed(contentColumns(table, attributeCase))
  return watched.length === 0
    ? `(${content}) OR NOT (${changed(copies)})`
    : `((${content}) OR (${changed(watched)})) OR NOT (${changed(copies)})`
}

/**
 * Таблиці механіки моделі: ті, чиї колонки реєстр дав як службові дату й
 * версію (за `origin.standard`, а не за іменем колонки). Єдине рішення, яке
 * читають і генератор тригерів, і засів послідовності версій у стані
 * застосування, тож вони не розходяться.
 */
export function mechanicsTables(
  physical: Pick<PhysicalSnapshot, "tables">,
  attributeCase: AttributeCase
): ObjectTable[] {
  const mechanics = mechanicsStandardNames(attributeCase)
  return physical.tables.filter(isObjectTable).filter((table) => {
    const found = table.columns.filter((c) =>
      mechanics.has(c.origin.standard ?? "")
    )
    if (found.length === 0) return false
    // Реєстр дає обидві колонки разом (Catalog, Document); одна без другої чи
    // інше фізичне ім'я зламали б спільне тіло функції — це дефект моделі.
    const names = found.map((c) => c.name).sort(compareStrings)
    const expected = [UPDATED_AT.physicalName, VERSION.physicalName].sort(
      compareStrings
    )
    if (names.join(",") !== expected.join(",")) {
      throw new Error(
        `internal: table ${table.schema}.${table.name} has mechanics columns ${names.join(", ")}, expected ${expected.join(", ")}`
      )
    }
    return true
  })
}

/** Фізичне ім'я колонки версії рядка таблиць механіки. */
export const ROW_VERSION_COLUMN = VERSION.physicalName

/**
 * Механіка рядка (спека промоції §9.2): службову дату оновлення й версію
 * рядка тримає база, а не клієнт: версію видає послідовність
 * `simetra.row_version`, дату — `now()`, що б не записав клієнт. Таблиці
 * беруться з фізичного знімка за `origin.standard`, а не за видом: механіку має рівно та таблиця, якій
 * реєстр дав обидві колонки. `origin.standard` — логічне ім'я в стилі проєкту
 * (`attributeCase`), тож порівнюється зі стилізованим ім'ям реєстру. Послідовність
 * з відкликаними правами — завжди; функція й її гранти — лише коли є хоч одна така таблиця; власника-об'єкта в них
 * немає, бо функція спільна.
 */
export function buildMechanicsUnits(
  physical: PhysicalSnapshot,
  attributeCase: AttributeCase,
  module: string,
  parse: SqlParser
): SqlUnit[] {
  const tables = mechanicsTables(physical, attributeCase)
  const shared = (sql: string): SqlUnit => ({
    ...generatedUnit(sql, PLATFORM_SCHEMA, parse),
    module,
    generator: "mechanics",
  })
  const trigger = (
    table: ObjectTable,
    name: string,
    events: string,
    when?: string
  ): SqlUnit => ({
    ...renderMechanicsTrigger(table, name, events, parse, when),
    ownerObjectId: table.origin.objectId,
    module,
  })
  // Послідовність видається завжди, навіть без таблиць механіки: застосування
  // сіє її й веде епоху версій незалежно від того, чи вже є таблиці.
  const sequence = [
    shared(
      `CREATE SEQUENCE ${quoteIdent(ROW_VERSION_SEQUENCE.schema)}.${quoteIdent(ROW_VERSION_SEQUENCE.name)} AS bigint MINVALUE 1 NO CYCLE CACHE 1;`
    ),
    ...sequenceRevokes(ROW_VERSION_SEQUENCE).map(shared),
  ]
  if (tables.length === 0) return sequence.sort(byIdentity)
  // Тригер, що спрацьовує в ролі, яка пише, не потребує `EXECUTE` функції, тож
  // жодна роль API його не має (платформна спека §6.7).
  const units: SqlUnit[] = [
    ...sequence,
    ...renderMechanicsFunction(parse).map((u) => ({ ...u, module })),
    ...tables.flatMap((table): SqlUnit[] => {
      // Поширення копій носіїв не підвищує версію
      // (`docs/architecture/rights.md` «Копії носіїв»): оновлення — окремим
      // тригером з умовою, бо на вставці `OLD` немає. Зміна автора — зміна
      // рядка: мігратор поза командою теж підвищує версію
      // (`docs/architecture/write-core.md` «Авторство й порядок
      // `BEFORE`-тригерів»).
      const content = contentChangeCondition(
        table,
        attributeCase,
        authorTableColumns(table, attributeCase)
      )
      return content === undefined
        ? [trigger(table, mechanicsTriggerName(table.name), "INSERT OR UPDATE")]
        : [
            trigger(table, mechanicsTriggerName(table.name), "INSERT"),
            trigger(
              table,
              mechanicsUpdateTriggerName(table.name),
              "UPDATE",
              content
            ),
          ]
    }),
  ]
  return units.sort(byIdentity)
}

/**
 * Спільна функція механіки з грантами: текст не залежить від моделі, тож його
 * рендерить одне місце — і генератор, і еталон зворотної генерації.
 */
export function renderMechanicsFunction(parse: SqlParser): RenderedUnit[] {
  const shared = (sql: string): RenderedUnit => ({
    ...generatedUnit(sql, PLATFORM_SCHEMA, parse),
    generator: "mechanics",
  })
  return [
    shared(touchFunction()),
    ...executeGrants(qualifiedCall(MECHANICS_FUNCTION), []).map(shared),
  ]
}

/** Тригер механіки; без `when` — форма таблиці без копій носіїв. */
export function renderMechanicsTrigger(
  table: QualifiedName,
  name: string,
  events: string,
  parse: SqlParser,
  when?: string
): RenderedUnit {
  return {
    ...generatedUnit(
      `CREATE TRIGGER ${quoteIdent(name)} BEFORE ${events} ON ${quoteIdent(table.schema)}.${quoteIdent(table.name)} FOR EACH ROW ` +
        (when === undefined ? "" : `WHEN (${when}) `) +
        `EXECUTE FUNCTION ${qualifiedCall(MECHANICS_FUNCTION)};`,
      table.schema,
      parse
    ),
    generator: "mechanics",
  }
}

/** Виклик спільної функції без аргументів: `"schema"."name"()`. */
export function qualifiedCall(fn: QualifiedName): string {
  return `${quoteIdent(fn.schema)}.${quoteIdent(fn.name)}()`
}

const byIdentity = (a: SqlUnit, b: SqlUnit) =>
  compareStrings(a.identity, b.identity)

/**
 * Версію рядка видає послідовність, а не клієнт: вставка бере `nextval`,
 * оновлення — `GREATEST(nextval, OLD.version + 1)`, щоб версія ключа не падала,
 * навіть коли послідовність нижча (логічна реплікація послідовностей не
 * переносить). Службова дата — `now()` в обох. `created_at` тригер не чіпає.
 * `SECURITY DEFINER`: `nextval` вимагає права на послідовність, а давати його
 * кожній пишучій ролі не можна. Підвищення `synchronous_commit` до `on` лише з
 * `off` і `local` (`remote_*` лишається): асинхронний коміт губив би видані
 * версії при крахові без зміни епохи. Видана версія лишається в локальному
 * налаштуванні транзакції — її читає `createRoot` після `INSERT`.
 */
function touchFunction(): string {
  const updatedAt = `NEW.${quoteIdent(UPDATED_AT.physicalName)}`
  const version = `NEW.${quoteIdent(VERSION.physicalName)}`
  const old = `OLD.${quoteIdent(VERSION.physicalName)}`
  const sequence = `'${quoteIdent(ROW_VERSION_SEQUENCE.schema)}.${quoteIdent(ROW_VERSION_SEQUENCE.name)}'`
  const text = [
    "BEGIN",
    "  IF TG_OP = 'INSERT' THEN",
    `    ${version} := nextval(${sequence});`,
    "  ELSE",
    `    ${version} := GREATEST(nextval(${sequence}), ${old} + 1);`,
    "  END IF;",
    `  ${updatedAt} := now();`,
    "  IF current_setting('synchronous_commit') IN ('off', 'local') THEN",
    "    PERFORM set_config('synchronous_commit', 'on', true);",
    "  END IF;",
    `  PERFORM set_config('${ROW_VERSION_SETTING}' || TG_RELID::text, ${version}::text, true);`,
    "  RETURN NEW;",
    "END",
  ].join("\n")
  return definerTrigger(MECHANICS_FUNCTION, text)
}
