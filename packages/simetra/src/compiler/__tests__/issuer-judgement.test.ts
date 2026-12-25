import { beforeAll, describe, expect, it } from "vitest"
import type { CompiledModel } from "simetra/compiler"
import { tableRights, mainTableOf } from "../contracts"
import { subjectUpdatesRow } from "../rights/explain-units"
import { scopeAdministerRights } from "../rights/functions"
import {
  NO_GRANTS,
  assignmentGrantSet,
  catalogStorageKind,
  escalationSql,
  userCoverageRows,
} from "../rights/guard-units"
import { holderRows } from "../rights/holders"
import {
  INVITATIONS,
  ORG_KIND_ID,
  compileRights,
  policyDomain,
  writeRoles,
} from "./fixtures/rights"
import {
  bodyShape,
  funcNames,
  loadShapeParsers,
  tree,
} from "./fixtures/sql-shape"
import { expectClean } from "./helpers"

// Генератори суду видавця на прийнятті запрошення (спека запрошень §5,
// «Суд видавця»): форма кожної точки над доменом прав. Що суд справді
// відмовляє в базі, доводять DB-тести `invitations-accept`; незмінність SQL
// наявних одиниць — їхні власні тести форми.

let domain: CompiledModel
beforeAll(async () => {
  await loadShapeParsers()
  const result = await compileRights(policyDomain(writeRoles(), INVITATIONS))
  expectClean(result)
  domain = result.model!
})

const ISSUER = "v_issuer"
const ORG = `'${ORG_KIND_ID}'::uuid`
const style = () => domain.project.naming.attributeCase
const orgCatalog = () =>
  domain.contracts.rightsCatalogs.find((c) => c.level.level === "scope")!

/** Оператори plpgsql у тілі функції — щоб розібрати `IF … END IF;`. */
const inFunction = (statements: string) =>
  `CREATE FUNCTION f() RETURNS text LANGUAGE plpgsql AS $$ BEGIN ${statements} RETURN NULL; END $$;`

/** «Користувач має `update` на рядку `v_member`» для таблиці `table`. */
function updatesRow(table: string): string {
  const access = domain.contracts.access.find((a) => a.table.name === table)!
  const rights = tableRights(domain.contracts.rights).find(
    (c) => c.objectId === access.rights!.objectId
  )!
  const main = mainTableOf(domain.physical, access.objectId)!
  return subjectUpdatesRow(
    domain.contracts,
    access,
    rights,
    main,
    "update",
    ISSUER,
    "v_member"
  )
}

describe("issuer judgement on invitation acceptance", () => {
  it("judges the issue set in the record's scope, without the commit queue row", () => {
    const sql = assignmentGrantSet(
      orgCatalog(),
      domain.physical,
      "after",
      style(),
      { ids: "v_ids" },
      "v_scope"
    )
    expect(sql).not.toContain("v_pending")
    // Призначення, його кастомна роль і дельти ролі — у скоупі запису.
    expect(sql.match(/->> 'org_id'\)::uuid = v_scope\b/g)).toHaveLength(3)
    expect(() => tree(sql)).not.toThrow()
  })

  it("covers by the issuer's live rights plus the issuer's fullAccess holders", () => {
    const holders = domain.contracts.rightsCatalogs.map((catalog) => {
      const levelId =
        catalog.level.level === "scope"
          ? `'${catalog.level.scopeKindId}'::uuid`
          : "NULL::uuid"
      return `UNION ALL SELECT '${catalog.level.level}'::text, ${levelId}, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true FROM (${holderRows("all", { fullAccess: true }, catalog, domain.contracts, domain.physical, style())}) h WHERE h.actor = v_issuer`
    })
    expect(holders).toHaveLength(2)
    expect(
      tree(userCoverageRows(domain.contracts, domain.physical, style(), ISSUER))
    ).toEqual(
      tree(
        [
          "SELECT d.level, d.level_id, d.scope, d.container, d.object, d.action, d.extent, d.dimension_id, false AS full_access FROM simetra.rights_detail_of(v_issuer) d",
          ...holders,
        ].join("\n")
      )
    )
  })

  it("judges ⊆ by the given coverage, condition and answer", () => {
    const catalog = orgCatalog()
    const after = assignmentGrantSet(
      catalog,
      domain.physical,
      "after",
      style(),
      { ids: "v_ids" },
      "v_scope"
    )
    const coverage = userCoverageRows(
      domain.contracts,
      domain.physical,
      style(),
      ISSUER
    )
    const judged = escalationSql(
      after,
      NO_GRANTS,
      catalogStorageKind(catalog),
      {
        coverage: { from: `(${coverage}) s` },
        refuse: "RETURN 'issuer';",
      }
    )
    expect(judged).toMatch(/^IF EXISTS \(/)
    expect(judged).toMatch(/THEN RETURN 'issuer'; END IF;$/)
    expect(judged).not.toContain("rights_tx_start")
    expect(judged).not.toContain("v_pending")
    const shape = bodyShape(inFunction(judged))
    // Блок тіла, суд, відповідь відмови в ньому й кінець тіла.
    expect(shape.map((s) => [s.type, s.depth])).toEqual([
      ["block", 0],
      ["if", 1],
      ["return", 2],
      ["return", 1],
    ])
    expect(funcNames(shape)).toContain("rights_detail_of")
    // Типовий суд черги — кеш прав початку, обслуговування його знімає.
    const queue = escalationSql(after, NO_GRANTS, catalogStorageKind(catalog))
    expect(queue).toMatch(/^IF NOT v_pending\.maintenance AND EXISTS \(/)
    expect(queue).toContain(
      "FROM simetra.rights_tx_start s WHERE s.xid = v_pending.xid AND "
    )
  })

  it("judges administerRights of a subject by their live rights, of the actor by facts", () => {
    const arm = (subject?: string) =>
      tree(
        `SELECT ${scopeAdministerRights("org_role_assignments", ORG_KIND_ID, "v_scope", subject === undefined ? {} : { subject })}`
      )
    const expected = (rows: string) =>
      tree(
        `SELECT EXISTS (SELECT 1 FROM ${rows} g WHERE g.action = 'administerRights' AND g.object = 'org_role_assignments' AND g.level = 'scope' AND g.level_id = ${ORG} AND g.scope = v_scope)`
      )
    expect(arm(ISSUER)).toEqual(expected("simetra.rights_detail_of(v_issuer)"))
    expect(arm()).toEqual(
      expected(
        "simetra.rights_mine('administerRights', 'org_role_assignments')"
      )
    )
  })

  // Межа тенанта й предикат `update` у скоупі — для члена й для об'єкта з
  // `publicRead`: публічне читання права запису не дає.
  it.each([
    ["org_member", "org_member"],
    ["bulletin", "bulletin"],
  ])(
    "judges update of a subject on a %s row under the tenant boundary",
    (table, object) => {
      expect(tree(`SELECT ${updatesRow(table)}`)).toEqual(
        tree(
          `SELECT EXISTS (SELECT 1 FROM public.${table} r WHERE r.id = v_member AND (EXISTS (SELECT 1 FROM simetra.rights_scope_set_of(v_issuer, ${ORG}) AS v(value) WHERE v.value = r.org_id)) AND ((EXISTS (SELECT 1 FROM simetra.rights_detail_of(v_issuer) g WHERE g.level = 'scope' AND g.scope = r.org_id AND g.object = '${object}' AND g.action = 'update' AND g.extent = 'any' AND g.dimension_id IS NOT DISTINCT FROM NULL) AND TRUE)))`
        )
      )
    }
  )

  // Межу «Користувачів» рендер не відтворює: на їхній таблиці — внутрішня
  // помилка, а не суд без межі.
  it("refuses to judge update of a subject on the Users table", () => {
    expect(() => updatesRow("users")).toThrow(
      "internal: public.users has a users boundary"
    )
  })

  it("judges own and dimension carriers of update by the subject's sets", () => {
    const sql = updatesRow("task")
    expect([...sql.matchAll(/g\.action = '(\w+)'/g)].map((m) => m[1])).toEqual(
      Array(6).fill("update")
    )
    expect(sql).toContain(
      `EXISTS (SELECT 1 FROM simetra.rights_members_of(v_issuer, ${ORG}) AS v(value) WHERE v.value = r.assignee_id)`
    )
    expect(sql).toContain("simetra.rights_dimension_values_of(v_issuer, ")
    // Права й множини актора сюди не потрапляють.
    expect(sql).not.toMatch(/current_user_id|rights_mine\b|rights_members\(/)
    expect(() => tree(`SELECT ${sql}`)).not.toThrow()
  })
})
