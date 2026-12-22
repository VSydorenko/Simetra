import {
  quoteIdent,
  type AttributeCase,
  type PhysicalSnapshot,
  type SubscriptionEvent,
} from "simetra/model"
import type { EventSubscriptionContract } from "./contracts"
import { compareStrings, diagnostic, type Diagnostic } from "./diagnostics"
import { contentChangeCondition } from "./mechanics-units"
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
  return units.sort((a, b) => compareStrings(a.identity, b.identity))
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
