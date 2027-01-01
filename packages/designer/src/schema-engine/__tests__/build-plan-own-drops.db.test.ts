import { describe, expect, it } from "vitest"
import { compile, type CompiledModel } from "simetra/compiler"
import type { PlanArtifact } from "simetra/schema"
import {
  catalog as rightsCatalog,
  grant,
  objects,
  role,
  unmarkedOrgScope,
  withSql,
} from "../../../../simetra/src/compiler/__tests__/fixtures/rights"
import {
  policyDomain,
  refAttribute,
  ROLE_FILE,
  uuid,
} from "../../../../simetra/test/support"
import { query } from "../../__tests__/support/db"
import {
  applyArtifact,
  compiled,
  EMPTY,
  establish,
  inModelTarget,
  inTarget,
  NOTES,
  notes,
  plan,
  planned,
  ref,
  stepMatching,
} from "./build-plan.support"

/**
 * Зняття власної політики чи тригера без дозволу (платформна спека §6.6).
 * База потрібна: рід, ролі й вирази політики класифікатор бере з витягу
 * живої цілі, де їх друкує двигун, а не з тексту моделі.
 */

const CARD = "catalogs/Card/Card.meta.json"
const BOARD = "catalogs/Board/Board.meta.json"

/**
 * `Card` з носіями власності `ownership` і `Board` без скоупу, який роль читає
 * за правом; `open` відкриває `Board` кожному, хто увійшов. Функція множини
 * скоупів читає `organization`, лише коли `marked`.
 */
async function domain(o: {
  ownership: string[]
  open?: boolean
  marked?: boolean
}): Promise<CompiledModel> {
  const scope = unmarkedOrgScope()
  const sql = Object.fromEntries(
    Object.entries(scope.sql).map(([path, text]) => [
      path,
      o.marked === false
        ? text
            .replace(" JOIN public.organization o ON o.id = m.org_id", "")
            .replace(" AND NOT o.deletion_mark", "")
        : text,
    ])
  )
  const files = withSql(
    policyDomain(scope.layer, {
      [CARD]: rightsCatalog(uuid(6790), "Card", "card", {
        trackAuthor: true,
        ownership: o.ownership,
        attributes: [
          refAttribute(6791, "owner", "owner_id", ref("Catalog", "Users")),
        ],
      }),
      [BOARD]: rightsCatalog(uuid(6792), "Board", "board", {
        scope: "none",
        ...(o.open === true ? { publicRead: "authenticated" } : {}),
      }),
      [ROLE_FILE("CardOwner")]: role(
        uuid(6793),
        "CardOwner",
        { scopeKind: "org" },
        {
          grants: [
            grant(
              objects(["Catalog", "Card"]),
              ["read", "create", "update", "delete"],
              "own"
            ),
            grant(objects(["Catalog", "Board"]), ["read"], "any"),
          ],
        }
      ),
    }),
    { layer: {}, sql }
  )
  const result = await compile(files)
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result.model!
}

/**
 * `OrgFlag`, який читає лише дослівна функція множини скоупів: регістр виду чи
 * прийнята таблиця з тим самим id і тими самими колонками.
 */
async function flagged(adopted: boolean): Promise<CompiledModel> {
  const scope = unmarkedOrgScope()
  const column = (id: number, name: string, physicalName: string) => ({
    id: uuid(id),
    name,
    physicalName,
    type: "UUID",
    notNull: true,
  })
  const foreignKey = (name: string, field: string, target: string) => ({
    name,
    columns: [field],
    references: { object: ref("Catalog", target), key: "ref" },
  })
  const flag = { id: uuid(6794), name: "OrgFlag", physicalName: "org_flag" }
  const sql = Object.fromEntries(
    Object.entries(scope.sql).map(([path, text]) => [
      path,
      text.replace(
        " AND NOT o.deletion_mark",
        "$& AND EXISTS (SELECT 1 FROM public.org_flag f WHERE f.org_id = m.org_id)"
      ),
    ])
  )
  const files = withSql(
    policyDomain(
      scope.layer,
      adopted
        ? {
            "custom-tables/OrgFlag/OrgFlag.meta.json": {
              ...flag,
              kind: "CustomTable",
              scope: "org",
              scopeColumn: "orgId",
              columns: [
                column(6795, "orgId", "org_id"),
                column(6796, "member", "member_id"),
              ],
              foreignKeys: [
                foreignKey("org_flag_org_fk", "orgId", "Organization"),
                foreignKey("org_flag_member_fk", "member", "OrgMember"),
              ],
            },
          }
        : {
            "information-registers/OrgFlag/OrgFlag.meta.json": {
              ...flag,
              kind: "InformationRegister",
              kindLabel: "org_flag",
              scope: "org",
              dimensions: [
                refAttribute(
                  6796,
                  "member",
                  "member_id",
                  ref("Catalog", "OrgMember")
                ),
              ],
            },
          }
    ),
    { layer: {}, sql }
  )
  const result = await compile(files)
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result.model!
}

/** Класи кроків, що знімають названий об'єкт. */
const dropped = (artifact: PlanArtifact, name: string) =>
  stepMatching(artifact, new RegExp(`DROP (POLICY|TRIGGER) "?${name}"? `)).map(
    (s) => [s.class, artifact.requiredPermissions.includes(s.id)]
  )
const FREE = [["catalogOnly", false]]
const ASKED = [["relaxation", true]]

describe.concurrent("buildPlan: own policies and triggers", () => {
  it("drops an ownership carrier without permission, and asks when a wider policy replaces a narrow one", async () => {
    const two = await domain({ ownership: ["createdBy", "owner"] })
    const one = await domain({ ownership: ["owner"], marked: false })
    await inModelTarget(two, async (url) => {
      await establish(url, two)
      const narrowed = planned(await plan(url, one))
      for (const carrier of ["created_by_id", "owner_id"])
        expect(dropped(narrowed, `card_read_own_${carrier}`)).toEqual(FREE)
      expect(
        stepMatching(narrowed, /CREATE POLICY "?card_read_own"? /)
      ).toHaveLength(1)
      expect(dropped(narrowed, "organization_simetra_rights_snapshot")).toEqual(
        FREE
      )
      expect(narrowed.requiredPermissions).toEqual([])
      await applyArtifact(url, narrowed, one)

      const open = await domain({
        ownership: ["owner"],
        marked: false,
        open: true,
      })
      const widened = planned(await plan(url, open))
      expect(dropped(widened, "board_read_any")).toEqual(ASKED)
    })
  })

  it("asks to drop the rights snapshot of a table that became adopted", async () => {
    const before = await flagged(false)
    const after = await flagged(true)
    await inModelTarget(before, async (url) => {
      await establish(url, before)
      const artifact = planned(await plan(url, after))
      expect(dropped(artifact, "org_flag_simetra_rights_snapshot")).toEqual(
        ASKED
      )
    })
  })

  it("asks to drop a restrictive or foreign policy and an application trigger", async () => {
    const before = await compiled({
      [NOTES]: notes(),
      "sql/app/notes.sql": [
        "CREATE FUNCTION app.audit() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$ BEGIN RETURN NEW; END $$;",
        "CREATE POLICY open_notes ON app.notes FOR SELECT USING (note = 'x');",
        "CREATE POLICY lim_notes ON app.notes AS RESTRICTIVE FOR SELECT USING (note = 'x');",
        "CREATE TRIGGER audit_notes BEFORE INSERT ON app.notes FOR EACH ROW EXECUTE FUNCTION app.audit();",
      ].join("\n"),
    })
    const after = await compiled({ [NOTES]: notes() })
    await inTarget(EMPTY, async (url) => {
      await establish(url, before)
      await query(
        url,
        "create policy foreign_notes on app.notes for select using (note = 'y')"
      )
      const artifact = planned(await plan(url, after))
      expect(dropped(artifact, "open_notes")).toEqual(FREE)
      for (const name of ["lim_notes", "foreign_notes", "audit_notes"])
        expect(dropped(artifact, name)).toEqual(ASKED)
    })
  })
})
