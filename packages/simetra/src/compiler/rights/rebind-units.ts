import {
  COMMAND_CORE_ERRORS,
  quoteIdent,
  type DatabaseProvider,
  type ObjectTable,
  type PhysicalSnapshot,
} from "simetra/model"
import {
  mainTableOf,
  type Contracts,
  type QualifiedName,
  type RightsContract,
} from "../contracts"
import { compareStrings } from "../diagnostics"
import type { CreationNode } from "../sql/dependencies"
import { executeGrants } from "../sql/execute-grants"
import { functionKey, keyIdentity } from "../sql/identity"
import type { SqlParser } from "../sql/parse"
import { generatedUnit, type SqlUnit } from "../sql/units"
import { carrierFunctionNames, carrierTriggerNames } from "./carrier-units"
import { bindingDescendants, type ObjectBinding } from "./carriers"
import { COMMAND_FUNCTIONS } from "./command-units"
import { definerTrigger } from "./definer"
import { RIGHTS_FUNCTIONS, hasRightsFunctions } from "./functions"
import { anyGrants, renderCondition } from "./predicates"
import { must } from "./references"
import { rightsRefusal } from "./require-units"

// Окремий модуль, а не `carrier-units.ts`: генератор читає контракти прав і
// будівник відмови `rights_require`, а `carrier-units.ts` імпортують
// контракти й функції прав — спільний модуль замкнув би коло імпортів.

const q = quoteIdent
const relation = (t: { schema: string; name: string }) =>
  `${q(t.schema)}.${q(t.name)}`

/** Входи генератора переприв'язування. */
export interface RebindInput {
  contracts: Pick<Contracts, "rights" | "roles" | "users" | "membershipSources">
  /** Ланцюжки стадії 3 (`ModelStageResult.bindings`) — джерело нащадків. */
  bindings: ReadonlyMap<string, ObjectBinding>
  physical: PhysicalSnapshot
  provider: DatabaseProvider
  module: string
  parse: SqlParser
}

/** Дія, право на яку переприв'язування вимагає на кожен вид-нащадок. */
const REBIND_ACTION = "update"

/** Вузол `requires` платформної функції за ім'ям і типами аргументів. */
const functionNode = (
  fn: QualifiedName,
  types: readonly string[]
): CreationNode => ({
  type: "unit",
  identity: keyIdentity("function", functionKey(fn.schema, fn.name, types)),
})

/**
 * Генератор переприв'язування (спека прав контейнера §2, Р-К1-8): на
 * основній таблиці кожного виду з ланцюжковими нащадками — `AFTER UPDATE`
 * тригер, що вимагає права `update` в обсязі `any` на кожен вид-нащадок і в
 * контейнері «до», і в контейнері «після»: зміна прив'язки рядка переносить
 * усіх його нащадків. Лише з функціями прав, як і тригер ефектів. Тіло
 * plpgsql граф не читає, тож функції тіла — явні ребра `requires`.
 */
export function buildRebindUnits(input: RebindInput): SqlUnit[] {
  const { contracts, physical, provider, module, parse } = input
  if (!hasRightsFunctions(contracts, provider)) return []
  const rightsById = new Map(contracts.rights.map((c) => [c.objectId, c]))
  const F = RIGHTS_FUNCTIONS
  const units: SqlUnit[] = []
  for (const [sourceId, ids] of bindingDescendants(input.bindings)) {
    // Вид з нащадками сам лежить на їхньому ланцюжку, тож його прив'язка й
    // контракт є: інакше стадія 3 не записала б ланцюжка нащадка.
    const source = must(rightsById.get(sourceId))
    const binding = must(source.binding)
    const table = must(mainTableOf(physical, sourceId))
    const descendants = ids
      .map((id) => must(rightsById.get(id)))
      .sort((a, b) => compareStrings(a.kindLabel, b.kindLabel))
    const unit = (
      sql: string,
      requires?: readonly CreationNode[]
    ): SqlUnit => ({
      ...generatedUnit(sql, table.schema, parse),
      ownerObjectId: sourceId,
      module,
      generator: "carriers",
      ...(requires === undefined ? {} : { requires }),
    })
    const fn = carrierFunctionNames(table).rebind
    const requires = [
      functionNode(COMMAND_FUNCTIONS.current, []),
      functionNode(F.any, ["text", "text"]),
      functionNode(F.container, ["text", "text", "text", "uuid"]),
      ...(descendants.some((d) => d.scopeKindId === undefined)
        ? [functionNode(F.hasRight, ["text", "text", "text", "uuid"])]
        : []),
    ]
    // Обидві умови разом (спека прав контейнера §2): перенесення між цілями
    // того самого контейнера (носій не змінився) нікого не переносить, а
    // оновлення копії поширенням (реквізит не змінився) — не дія актора. У
    // прямої прив'язки реквізит і носій — одна колонка.
    const when = [...new Set([binding.carrier.column, binding.carrier.value])]
      .map((c) => `(OLD.${q(c)} IS DISTINCT FROM NEW.${q(c)})`)
      .join(" AND ")
    units.push(
      // `SECURITY DEFINER`: функції фактів кличе власник, тож перевірка не
      // залежить від права виконання ролі, що пише (команда, поширення
      // копій під власником). Рядків функція не читає й нічого не віддає,
      // крім відмови.
      unit(
        definerTrigger(
          fn,
          rebindBody(table, binding.carrier.value, descendants)
        ),
        requires
      ),
      ...executeGrants(`${relation(fn)}()`, [], provider).map((sql) =>
        unit(sql)
      ),
      unit(
        `CREATE TRIGGER ${q(carrierTriggerNames(table).rebind)} AFTER UPDATE ON ${relation(table)} FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION ${relation(fn)}();`
      )
    )
  }
  return units.sort((a, b) => compareStrings(a.identity, b.identity))
}

/**
 * Тіло переприв'язування. Поза контекстом команди (режим обслуговування,
 * крок даних плану) не судить — до жодного виклику функцій прав. Сторона —
 * контейнер рядка з правом чи скоуп рядка з правом рівня скоупу; порожня
 * прив'язка дає `NULL = ANY(…)`, тож лишається право рівня скоупу, а
 * `IS NOT TRUE` відмовляє й на `NULL`. Права — початку транзакції: функції
 * фактів під контекстом читають знімок актора.
 */
function rebindBody(
  table: ObjectTable,
  carrier: string,
  descendants: readonly RightsContract[]
): string {
  const scopeOf = (d: RightsContract) =>
    d.scopeKindId === undefined
      ? undefined
      : must(table.columns.find((c) => c.origin.scopeKindId === d.scopeKindId))
          .name
  const body = [
    "DECLARE",
    "  v_action text;",
    "BEGIN",
    `  SELECT c.action INTO v_action FROM ${relation(COMMAND_FUNCTIONS.current)}() AS c;`,
    "  IF v_action IS NULL THEN",
    "    RETURN NULL;",
    "  END IF;",
  ]
  for (const descendant of descendants) {
    const grants = anyGrants(
      descendant,
      REBIND_ACTION,
      carrier,
      scopeOf(descendant)
    )
    const side = (row: "OLD" | "NEW") =>
      `(${renderCondition(grants.container, row)} OR ${renderCondition(grants.scope, row)})`
    body.push(
      `  IF (${side("OLD")} AND ${side("NEW")}) IS NOT TRUE THEN`,
      `    ${rightsRefusal(COMMAND_CORE_ERRORS.forbidden, COMMAND_CORE_ERRORS.forbidden.noRight, descendant.kindLabel)}`,
      "  END IF;"
    )
  }
  body.push("  RETURN NULL;", "END")
  return body.join("\n")
}
