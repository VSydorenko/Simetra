import {
  PLATFORM_SCHEMA,
  acceptInvitationAction,
  quoteIdent,
  type DatabaseProvider,
} from "simetra/model"
import { qualified, type Contracts } from "../contracts"
import type { CompiledScopeKind } from "../compile"
import { compareStrings } from "../diagnostics"
import { CURRENT_USER_FUNCTION } from "../platform/names"
import type { CreationNode } from "../sql/dependencies"
import { executeGrants } from "../sql/execute-grants"
import { functionIdentity } from "../sql/identity"
import type { SqlParser } from "../sql/parse"
import { generatedUnit, type SqlUnit } from "../sql/units"
import { sqlLiteral } from "../stages/model"
import { INVITATION_JOURNAL_TABLE, INVITATIONS_TABLE } from "./admin-tables"
import { COMMAND_FUNCTIONS } from "./command-units"
import { definerTrigger } from "./definer"
import { hasRightsFunctions, uuidLiteral } from "./functions"
import {
  invitationFunctionName,
  invitationTriggerNames,
} from "./invitation-names"

const q = quoteIdent

/**
 * Тригери існування запрошення (спека запрошень §2): запис
 * `simetra.invitations` живе, лише поки його учасник очікує. Видалення
 * учасника — `cancelled`/`deleted`; заповнення користувача — `cancelled`/
 * `filled`, крім прийняття цього ж учасника (запис там прибирає функція
 * прийняття). Діють і поза командою: режим обслуговування заповнює
 * користувача повз запрошення, і секрет після цього не мусить нічого
 * відкривати. `SECURITY DEFINER`: таблиці запрошень закриті для ролей
 * застосунку. `EXECUTE` не видається нікому — тригеру він не потрібен.
 * Рядок журналу — лише коли запис справді був: учасник без запрошення
 * нічого не скасовує.
 */
export function buildInvitationUnits(
  contracts: Pick<
    Contracts,
    "membership" | "rights" | "roles" | "users" | "membershipSources"
  >,
  scopeKinds: readonly Pick<CompiledScopeKind, "id" | "invitations">[],
  provider: DatabaseProvider,
  module: string,
  parse: SqlParser
): SqlUnit[] {
  // Без функцій прав немає ні контексту команди, ні поточного користувача,
  // на які спирається тіло, — як у тригера ефектів.
  if (!hasRightsFunctions(contracts, provider)) return []
  const units: SqlUnit[] = []
  for (const kind of scopeKinds) {
    if (kind.invitations === undefined) continue
    const membershipId = kind.invitations.membership
    const membership = contracts.membership.find(
      (m) => m.objectId === membershipId
    )
    const label = contracts.rights.find(
      (r) => r.objectId === membershipId
    )?.kindLabel
    if (membership === undefined || label === undefined) {
      throw new Error(
        `internal: invitation membership ${membershipId} has no membership or rights contract`
      )
    }
    const { table } = membership
    const fn = invitationFunctionName(table)
    const names = invitationTriggerNames(table)
    const key = q(membership.keyColumn)
    const user = q(membership.userColumn)
    // Таблиця запрошень спільна для всіх видів, а id учасника задає клієнт:
    // без виду рядок іншого довідника з тим самим id скасував би чуже
    // запрошення.
    const body = [
      "DECLARE",
      "  v_action text;",
      "  v_object text;",
      "  v_root uuid;",
      "  v_scope_kind uuid;",
      "  v_scope uuid;",
      "BEGIN",
      "  IF TG_OP = 'UPDATE' THEN",
      `    SELECT c.action, c.object, c.root INTO v_action, v_object, v_root FROM ${qualified(COMMAND_FUNCTIONS.current)}() AS c;`,
      `    IF v_action = ${sqlLiteral(acceptInvitationAction.name)} AND v_object = ${sqlLiteral(label)} AND v_root = NEW.${key} THEN`,
      "      RETURN NULL;",
      "    END IF;",
      "  END IF;",
      `  DELETE FROM ${qualified(INVITATIONS_TABLE)} AS i WHERE i.member = OLD.${key} AND i.scope_kind_id = ${uuidLiteral(kind.id)} RETURNING i.scope_kind_id, i.scope INTO v_scope_kind, v_scope;`,
      "  IF FOUND THEN",
      `    INSERT INTO ${qualified(INVITATION_JOURNAL_TABLE)} (event, reason, scope_kind_id, scope, member, actor)`,
      `    VALUES ('cancelled', CASE TG_OP WHEN 'DELETE' THEN 'deleted' ELSE 'filled' END, v_scope_kind, v_scope, OLD.${key}, ${qualified(CURRENT_USER_FUNCTION)}());`,
      "  END IF;",
      "  RETURN NULL;",
      "END",
    ].join("\n")
    // Тіла plpgsql граф не читає, тож таблиці й функції тіла — явні ребра.
    const requires: CreationNode[] = [
      { type: "table", schema: PLATFORM_SCHEMA, name: INVITATIONS_TABLE.name },
      {
        type: "table",
        schema: PLATFORM_SCHEMA,
        name: INVITATION_JOURNAL_TABLE.name,
      },
      ...[COMMAND_FUNCTIONS.current, CURRENT_USER_FUNCTION].map(
        (f): CreationNode => ({
          type: "unit",
          identity: functionIdentity(f.schema, f.name, []),
        })
      ),
    ]
    const unit = (sql: string, needs?: readonly CreationNode[]): SqlUnit => ({
      ...generatedUnit(sql, table.schema, parse),
      ownerObjectId: membershipId,
      module,
      generator: "invitations",
      ...(needs === undefined ? {} : { requires: needs }),
    })
    const execute = `FOR EACH ROW EXECUTE FUNCTION ${qualified(fn)}();`
    units.push(
      unit(definerTrigger(fn, body), requires),
      ...executeGrants(`${qualified(fn)}()`, [], provider).map((sql) =>
        unit(sql)
      ),
      unit(
        `CREATE TRIGGER ${q(names.delete)} AFTER DELETE ON ${qualified(table)} ${execute}`
      ),
      unit(
        `CREATE TRIGGER ${q(names.fill)} AFTER UPDATE ON ${qualified(table)} FOR EACH ROW WHEN (OLD.${user} IS NULL AND NEW.${user} IS NOT NULL) EXECUTE FUNCTION ${qualified(fn)}();`
      )
    )
  }
  return units.sort((a, b) => compareStrings(a.identity, b.identity))
}
