import {
  COMMAND_CORE_ERRORS,
  PLATFORM_SCHEMA,
  isObjectTable,
  quoteIdent,
  type AttributeCase,
  type ObjectTable,
  type PhysicalSnapshot,
  type SubscriptionEvent,
} from "simetra/model"
import type { EventSubscriptionContract, QualifiedName } from "./contracts"
import { compareStrings, diagnostic, type Diagnostic } from "./diagnostics"
import { contentChangeCondition, type RenderedUnit } from "./mechanics-units"
import { dollarTag } from "./movement-functions"
import { ACT_CLAIM_SQL } from "./platform/names"
import { generatedTableFunctionName } from "./rights/generated-names"
import { executeGrants } from "./sql/execute-grants"
import { identityParts, qualifiedName } from "./sql/identity"
import type { SqlParser } from "./sql/parse"
import { generatedUnit, type SqlUnit } from "./sql/units"

/** Час і події тригера за подією підписки (спека промоції §9.3). */
const TIMING: Readonly<
  Record<SubscriptionEvent, { timing: "BEFORE" | "AFTER"; write: boolean }>
> = {
  beforeWrite: { timing: "BEFORE", write: true },
  onWrite: { timing: "AFTER", write: true },
  beforeDelete: { timing: "BEFORE", write: false },
  onDelete: { timing: "AFTER", write: false },
}

/** Одна функція запобіжника агента на проєкт: таблицю називає сам тригер. */
export const AGENT_GUARD_FUNCTION: QualifiedName = {
  schema: PLATFORM_SCHEMA,
  name: "agent_guard",
}

/** Ім'я запобіжника на таблиці — одне, скільки б підписок його не вимагало. */
export const agentGuardTriggerName = (table: string): string =>
  generatedTableFunctionName(table, "simetra_agent_guard")

type Source = EventSubscriptionContract["sources"][number]

/**
 * Оператори, на які спрацьовує тригер події: подія запису — вставка й
 * оновлення (з `whenChanged` чи копіями — окремими тригерами), подія
 * видалення — видалення. Один факт для генератора й правил стадії 5.
 */
export function subscriptionStatements(
  event: SubscriptionEvent
): readonly ("INSERT" | "UPDATE" | "DELETE")[] {
  return TIMING[event].write ? ["INSERT", "UPDATE"] : ["DELETE"]
}

/**
 * Імена тригерів підписки на джерелі. З `whenChanged` чи на таблиці з копіями
 * носіїв (`copies`) вставка йде окремим тригером: умова `OLD … IS DISTINCT
 * FROM NEW …` на вставці не має `OLD`, а вставка мусить спрацьовувати завжди.
 * Простір імен тригерів у Postgres — таблиця, тож кожне джерело дає ті самі
 * імена, крім пари на таблиці з копіями.
 */
export function subscriptionTriggerNames(
  contract: EventSubscriptionContract,
  source: Source,
  copies: boolean
): string[] {
  // Умова має сенс лише для подій запису (стадія 4).
  return (source.whenChanged.length === 0 && !copies) ||
    !TIMING[contract.event].write
    ? [contract.name]
    : [contract.name, `${contract.name}_insert`]
}

/**
 * Тригери підписок на подію (спека промоції §9.3): `FOR EACH ROW` на кожне
 * джерело контракту, зокрема на таблицю провайдера. Одна одиниця на
 * оператор — ідентичність `trigger:<схема>.<таблиця>.<ім'я>` дає той самий
 * `classify`, що й дослівному SQL, тож дослівна копія стає дублікатом, а не
 * другим вузлом. `COMMENT ON TRIGGER` не генерується: опис живе в метаданих.
 */
export function buildSubscriptionUnits(
  subscriptions: readonly EventSubscriptionContract[],
  physical: Pick<PhysicalSnapshot, "tables">,
  attributeCase: AttributeCase,
  module: string,
  parse: SqlParser
): SqlUnit[] {
  const tables = new Map(
    physical.tables.map((t) => [`${t.schema}.${t.name}`, t])
  )
  const units = subscriptions.flatMap((contract) =>
    contract.sources.flatMap((source) => {
      const table = tables.get(`${source.schema}.${source.table}`)
      const content =
        table === undefined
          ? undefined
          : contentChangeCondition(table, attributeCase)
      return triggers(contract, source, content).map((sql): SqlUnit => ({
        ...generatedUnit(sql, source.schema, parse),
        ownerObjectId: contract.subscriptionId,
        module,
        generator: "subscription",
      }))
    })
  )
  units.push(...agentGuardUnits(subscriptions, tables, module, parse))
  return units.sort((a, b) => compareStrings(a.identity, b.identity))
}

/** Події запобіжника в порядку його тексту. */
const GUARD_EVENTS = ["INSERT", "UPDATE", "DELETE"] as const

/**
 * Запобіжники агента (`docs/architecture/application-sql.md` «Голови»): один на
 * таблицю виду, чиї обробники читають прийняту таблицю, на об'єднання подій
 * цих підписок. Тригер оператора, а не рядка: він іде раніше за всі рядкові й
 * `NEW` не бачить, тож ні порядок імен, ні пропущений рядок, ні помилка самого
 * обробника його не обходять (ADR-0208).
 */
function agentGuardUnits(
  subscriptions: readonly EventSubscriptionContract[],
  tables: ReadonlyMap<string, PhysicalSnapshot["tables"][number]>,
  module: string,
  parse: SqlParser
): SqlUnit[] {
  const guarded = new Map<ObjectTable, Set<string>>()
  for (const { event, sources } of subscriptions) {
    for (const source of sources) {
      const table = tables.get(`${source.schema}.${source.table}`)
      if (source.agentGuard !== true || !table || !isObjectTable(table))
        continue
      const events = guarded.get(table) ?? new Set()
      for (const statement of subscriptionStatements(event))
        events.add(statement)
      guarded.set(table, events)
    }
  }
  if (guarded.size === 0) return []
  return [
    ...renderAgentGuardFunction(parse).map((u) => ({ ...u, module })),
    ...[...guarded].map(([table, events]): SqlUnit => ({
      ...generatedUnit(
        `CREATE TRIGGER ${quoteIdent(agentGuardTriggerName(table.name))} ` +
          `BEFORE ${GUARD_EVENTS.filter((e) => events.has(e)).join(" OR ")} ` +
          `ON ${quoteIdent(table.schema)}.${quoteIdent(table.name)} ` +
          `FOR EACH STATEMENT WHEN (${ACT_CLAIM_SQL}) ` +
          `EXECUTE FUNCTION ${AGENT_GUARD}();`,
        table.schema,
        parse
      ),
      ownerObjectId: table.origin.objectId,
      module,
      generator: "platformLayer",
    })),
  ]
}

const AGENT_GUARD = `${quoteIdent(AGENT_GUARD_FUNCTION.schema)}.${quoteIdent(AGENT_GUARD_FUNCTION.name)}`

/**
 * Спільна функція запобіжника з грантами: текст не залежить від моделі, тож
 * його бере й еталон зворотної генерації. Відмова називає лише таблицю, на якій
 * стоїть тригер: даних рядка тригер оператора не має. Права виконання не має
 * ніхто — тригер його не потребує.
 */
export function renderAgentGuardFunction(parse: SqlParser): RenderedUnit[] {
  const { errcode, message, handlerReadsAdopted } =
    COMMAND_CORE_ERRORS.forbidden
  const text = [
    "BEGIN",
    `  RAISE EXCEPTION USING ERRCODE = '${errcode}', MESSAGE = '${message}', DETAIL = '${handlerReadsAdopted}', SCHEMA = TG_TABLE_SCHEMA, TABLE = TG_TABLE_NAME;`,
    "  RETURN NULL;",
    "END",
  ].join("\n")
  const tag = dollarTag(text)
  const shared = (sql: string): RenderedUnit => ({
    ...generatedUnit(sql, PLATFORM_SCHEMA, parse),
    generator: "platformLayer",
  })
  return [
    shared(
      `CREATE OR REPLACE FUNCTION ${AGENT_GUARD}()\n` +
        `RETURNS trigger\n` +
        `LANGUAGE plpgsql SECURITY INVOKER\n` +
        `SET search_path = ''\n` +
        `AS ${tag}\n${text}\n${tag};`
    ),
    ...executeGrants(`${AGENT_GUARD}()`, []).map(shared),
  ]
}

/**
 * `content` — `contentChangeCondition` таблиці джерела з копіями носіїв:
 * підписка без `whenChanged` не спрацьовує на поширенні копій
 * (`docs/architecture/rights.md` «Копії носіїв»), бо інакше обробник ішов би
 * від імені власника таблиці на зміні, якої ніхто не робив. З `whenChanged`
 * лишається її умова: копії й механіки в ній бути не може.
 */
function triggers(
  contract: EventSubscriptionContract,
  source: Source,
  content: string | undefined
) {
  const { timing, write } = TIMING[contract.event]
  const table = `${quoteIdent(source.schema)}.${quoteIdent(source.table)}`
  const execute = `EXECUTE FUNCTION ${quoteIdent(contract.handler.schema)}.${quoteIdent(contract.handler.name)}();`
  const trigger = (name: string, events: string, when?: string) =>
    `CREATE TRIGGER ${quoteIdent(name)} ${timing} ${events} ON ${table} FOR EACH ROW ` +
    (when === undefined ? "" : `WHEN (${when}) `) +
    execute
  if (!write) return [trigger(contract.name, "DELETE")]
  const [name, insert] = subscriptionTriggerNames(
    contract,
    source,
    content !== undefined
  )
  if (insert === undefined) return [trigger(name!, "INSERT OR UPDATE")]
  if (source.whenChanged.length === 0) {
    return [trigger(name!, "UPDATE", content), trigger(insert, "INSERT")]
  }
  // Кожне порівняння в дужках, як у `pg_get_triggerdef` (він друкує `old.` і
  // `new.` малими); дерева розбору від регістру й дужок не залежать.
  const changed = source.whenChanged
    .map((c) => `(OLD.${quoteIdent(c)} IS DISTINCT FROM NEW.${quoteIdent(c)})`)
    .join(" OR ")
  return [trigger(name!, "UPDATE", changed), trigger(insert, "INSERT")]
}

/**
 * Тригер підписки, чию ідентичність уже дає інша згенерована одиниця
 * (механіка, платформний шар, інша підписка). `namespaceConflicts` пари
 * згенерованих одиниць не звіряє, а граф створення перезаписав би вузол
 * мовчки, тож збіг — помилка на `/physicalName` підписки. Власник імені —
 * не-підписка, а між підписками — та, чий файл раніше за шляхом: помилку
 * отримує пізніший, як у `subscription.name-duplicate`.
 */
export function subscriptionTriggerConflicts(
  units: readonly SqlUnit[],
  fileOf: (objectId: string | undefined) => string,
  describe: (unit: SqlUnit) => string
): Diagnostic[] {
  const byIdentity = new Map<string, SqlUnit[]>()
  for (const unit of units) {
    if (unit.file !== undefined || unit.class !== "trigger") continue
    byIdentity.set(unit.identity, [
      ...(byIdentity.get(unit.identity) ?? []),
      unit,
    ])
  }
  const found: Diagnostic[] = []
  for (const group of byIdentity.values()) {
    if (group.length < 2) continue
    const rank = (unit: SqlUnit) => (unit.generator === "subscription" ? 1 : 0)
    const [holder, ...rest] = [...group].sort(
      (a, b) =>
        rank(a) - rank(b) ||
        compareStrings(fileOf(a.ownerObjectId), fileOf(b.ownerObjectId))
    )
    for (const unit of rest) {
      if (unit.generator !== "subscription") continue
      // Частини ідентичності — розбором `identity.ts`: ім'я в лапках довше за
      // `unit.name`, тож зріз за довжиною імені обрізав би таблицю.
      const [schema, table] = identityParts(unit.identity)
      found.push(
        diagnostic(
          "subscription.trigger-name-taken",
          fileOf(unit.ownerObjectId),
          "/physicalName",
          {
            name: unit.name,
            table: qualifiedName(schema!, table!),
            holder: describe(holder!),
          }
        )
      )
    }
  }
  return found
}
