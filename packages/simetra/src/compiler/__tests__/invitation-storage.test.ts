import { describe, expect, it } from "vitest"
import {
  PLATFORM_ROLES,
  PLATFORM_SCHEMA,
  PROVIDER_API_ROLES,
} from "simetra/model"
import { SECRET_HASH_TABLES, type CompiledModel } from "simetra/compiler"
import {
  GRANT_FILE,
  INVITATIONS,
  PROJECT_FILE,
  compileRights,
  grantTable,
  grantsSource,
  withRoles,
  type Layer,
} from "./fixtures/rights"

// Сховище запрошень (спека запрошень §2): таблиці, функція журналу й тригери
// існування — лише разом із видом із запрошеннями.

async function compiled(...layers: Layer[]): Promise<CompiledModel> {
  const result = await compileRights(withRoles(...layers))
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result.model!
}

const platformTable = (model: CompiledModel, name: string) =>
  model.physical.tables.find(
    (t) => t.schema === PLATFORM_SCHEMA && t.name === name
  )

const invitationUnits = (model: CompiledModel) =>
  model.sqlUnits
    .filter(
      (u) =>
        u.generator === "invitations" ||
        u.identity.includes("invitation_journal_of")
    )
    .map((u) => u.identity)
    .sort()

describe("invitation storage", () => {
  // Копія цілі не бере рядків цих таблиць: нова таблиця з хешем секрету без
  // рядка в переліку віддала б його
  it("lists every table that holds a hash of a secret", async () => {
    const model = await compiled(INVITATIONS)
    const holders = model.physical.tables
      .filter((t) => t.columns.some((c) => c.name === "secret_hash"))
      .map((t) => `${t.schema}.${t.name}`)
    expect(holders.sort()).toEqual([
      "simetra.invitations",
      "simetra.principal_keys",
    ])
    expect(
      SECRET_HASH_TABLES.map((t) => `${t.schema}.${t.name}`).sort()
    ).toEqual(holders)
  })

  it("adds the invitation tables closed to application roles", async () => {
    const model = await compiled(INVITATIONS)
    const shape = (name: string) => {
      const table = platformTable(model, name)!
      return {
        part: table.origin.part,
        rowLevelSecurity: table.rowLevelSecurity,
        columns: table.columns.map((c) => [c.name, c.type, c.notNull]),
        primaryKey: table.primaryKey?.columns,
        uniques: table.uniques,
        checks: table.checks,
        foreignKeys: table.foreignKeys,
        indexes: table.indexes.map((i) => [
          i.name,
          i.keys.map((k) => [
            "column" in k ? k.column : "",
            "order" in k ? k.order : "asc",
          ]),
          i.where,
        ]),
      }
    }
    const timestamp = "timestamp with time zone"
    expect(shape("invitations")).toEqual({
      part: "invitations",
      rowLevelSecurity: "off",
      columns: [
        ["member", "uuid", true],
        ["scope_kind_id", "uuid", true],
        ["scope", "uuid", true],
        ["secret_hash", "bytea", true],
        ["assignments", "jsonb", true],
        ["issued_by", "uuid", true],
        ["issued_at", timestamp, true],
        ["expires_at", timestamp, true],
      ],
      primaryKey: ["member"],
      uniques: [
        {
          name: "invitations_secret_hash_key",
          columns: ["secret_hash"],
          nullsNotDistinct: false,
        },
      ],
      checks: [
        {
          name: "invitations_secret_hash_check",
          expression: "octet_length(secret_hash) = 32",
        },
      ],
      foreignKeys: [],
      indexes: [],
    })
    expect(shape("invitation_journal")).toEqual({
      part: "invitationJournal",
      rowLevelSecurity: "off",
      columns: [
        ["id", "uuid", true],
        ["seq", "bigint", true],
        ["at", timestamp, true],
        ["event", "text", true],
        // Невдала спроба з невідомим секретом — без скоупу й учасника;
        // режим обслуговування — без актора.
        ["reason", "text", false],
        ["scope_kind_id", "uuid", false],
        ["scope", "uuid", false],
        ["member", "uuid", false],
        ["actor", "uuid", false],
      ],
      primaryKey: ["id"],
      uniques: [],
      checks: [],
      foreignKeys: [],
      indexes: [
        // Ліміт спроб — невдалі спроби актора за годину.
        [
          "invitation_journal_actor_at_idx",
          [
            ["actor", "asc"],
            ["at", "asc"],
          ],
          "event = 'failed'",
        ],
        [
          "invitation_journal_scope_kind_id_scope_at_seq_idx",
          [
            ["scope_kind_id", "asc"],
            ["scope", "asc"],
            ["at", "desc"],
            ["seq", "desc"],
          ],
          undefined,
        ],
      ],
    })
    // Ні грантів, ні політик ролям застосунку: пишуть лише функції
    // платформи від власника.
    expect(
      model.contracts.access.filter((a) => a.table.schema === PLATFORM_SCHEMA)
    ).toEqual([])
    expect(
      model.sqlUnits.filter(
        (u) =>
          (u.class === "grant" || u.class === "policy") &&
          /simetra\.(invitations|invitation_journal)\b/.test(u.sql)
      )
    ).toEqual([])
  })

  it("gives the journal function to the analysis roles, as the rights journal", async () => {
    const model = await compiled(INVITATIONS)
    const api = PROVIDER_API_ROLES
    const grants = model.sqlUnits
      .filter(
        (u) => u.class === "grant" && u.sql.includes("invitation_journal_of")
      )
      .map((u) => u.sql)
    const granted = grants
      .filter((sql) => sql.startsWith("GRANT "))
      .map((sql) => sql.replace(/^.* TO "?([^";]+)"?;$/, "$1"))
      .sort()
    expect(granted).toEqual([api.user, PLATFORM_ROLES.command].sort())
    expect(grants).toContain(
      "REVOKE EXECUTE ON FUNCTION simetra.invitation_journal_of(uuid, uuid) FROM PUBLIC;"
    )
  })

  it("puts the existence triggers on the membership catalog only, with no EXECUTE", async () => {
    const model = await compiled(INVITATIONS)
    expect(
      invitationUnits(model).filter((identity) => !identity.startsWith("grant"))
    ).toEqual([
      "function:public.org_member_simetra_invitation()",
      "function:simetra.invitation_journal_of(uuid,uuid)",
      "trigger:public.org_member.org_member_simetra_invitation_delete",
      "trigger:public.org_member.org_member_simetra_invitation_fill",
    ])
    const triggers = model.sqlUnits
      .filter((u) => u.generator === "invitations" && u.class === "trigger")
      .map((u) => u.sql)
      .sort()
    expect(triggers).toEqual([
      "CREATE TRIGGER org_member_simetra_invitation_delete AFTER DELETE ON public.org_member FOR EACH ROW EXECUTE FUNCTION public.org_member_simetra_invitation();",
      "CREATE TRIGGER org_member_simetra_invitation_fill AFTER UPDATE ON public.org_member FOR EACH ROW WHEN (OLD.user_id IS NULL AND NEW.user_id IS NOT NULL) EXECUTE FUNCTION public.org_member_simetra_invitation();",
    ])
    // Таблиця запрошень спільна для видів: тригер прибирає запис лише свого
    // виду, інакше учасник іншого довідника з тим самим id скасував би його.
    const org = model.scopeKinds.find((k) => k.name === "org")!.id
    const fn = model.sqlUnits.find(
      (u) => u.identity === "function:public.org_member_simetra_invitation()"
    )!
    expect(fn.sql).toContain(
      `DELETE FROM simetra.invitations AS i WHERE i.member = OLD.id AND i.scope_kind_id = '${org}'::uuid RETURNING`
    )
    // Тригерній функції `EXECUTE` не потрібен — лише відкликання.
    expect(
      model.sqlUnits
        .filter(
          (u) =>
            u.generator === "invitations" &&
            u.class === "grant" &&
            u.sql.startsWith("GRANT ")
        )
        .map((u) => u.sql)
    ).toEqual([])
  })

  it("adds nothing without the key or on a kind with an adopted source", async () => {
    for (const layers of [
      [],
      // Прийняте джерело призначень виду `org`: запрошень немає (спека §1).
      [
        {
          [PROJECT_FILE]: {
            invitations: { expiresInHours: 72 },
            assignmentSources: [grantsSource()],
          },
          [GRANT_FILE]: grantTable(),
        },
      ],
    ] as Layer[][]) {
      const model = await compiled(...layers)
      expect(platformTable(model, "invitations")).toBeUndefined()
      expect(platformTable(model, "invitation_journal")).toBeUndefined()
      expect(invitationUnits(model)).toEqual([])
    }
  })
})
