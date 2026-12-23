import { describe, expect, it } from "vitest"
import { PLATFORM_ROLES } from "simetra/model"
import type { CompiledModel } from "simetra/compiler"
import {
  PROJECT_FILE,
  compileRights,
  withRoles,
  type Layer,
} from "./fixtures/rights"

// Провізія службового користувача в T1 (спека М9 §5.2): ядро рівня скоупу на
// довіднику членства, ядро глобального рівня на «Користувачах», функція
// `simetra.principal_provision` і ключ `principal-provision` черги перевірок —
// лише з `principals`. Поведінку (RLS, тригери, суд на `COMMIT`) доводить
// `test/db/principal-provision.db.test.ts`; тут — склад одиниць і гранти.

const PRINCIPALS = { keyExpiresInDays: 90, entryKeyExpiresInHours: 24 }

const project = (withPrincipals: boolean): Layer => ({
  [PROJECT_FILE]: {
    ...(withPrincipals ? { principals: PRINCIPALS } : {}),
  },
})

async function compiled(...layers: Layer[]): Promise<CompiledModel> {
  const result = await compileRights(withRoles(...layers))
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result.model!
}

const MEMBER_CORE =
  "function:public.org_member_principal_provision(uuid,uuid,text,text)"
const USERS_CORE = "function:public.users_principal_provision(uuid,text,text)"
const PROVISION = "function:simetra.principal_provision(uuid,uuid,text,text)"
const CHECK = "function:simetra.rights_tx_check()"

const sqlOf = (model: CompiledModel, identity: string) =>
  model.sqlUnits.find((u) => u.identity === identity)?.sql

const grantees = (model: CompiledModel, fn: string) =>
  model.sqlUnits
    .filter(
      (u) =>
        u.class === "grant" &&
        u.sql.startsWith("GRANT ") &&
        u.sql.includes(` ${fn}(`)
    )
    .map((u) => u.sql.replace(/^.* TO "?([^";]+)"?;$/, "$1"))

describe("principal provision", () => {
  it("gives both cores and the provision function to the command role only", async () => {
    const model = await compiled(project(true))
    for (const fn of [
      "public.org_member_principal_provision",
      "public.users_principal_provision",
      "simetra.principal_provision",
    ])
      expect(grantees(model, fn)).toEqual([PLATFORM_ROLES.command])
    for (const core of [MEMBER_CORE, USERS_CORE]) {
      const sql = sqlOf(model, core)!
      expect(sql).toContain("SECURITY INVOKER")
      expect(sql).toContain(
        "(SELECT simetra.command_action()) IS DISTINCT FROM 'provisionPrincipal'"
      )
    }
    expect(sqlOf(model, MEMBER_CORE)).toContain(
      "v_before := simetra.principal_provision(p_member, p_user, p_kind, p_description);"
    )
    // Версія «до» — з-під замка функції провізії, а не з читання ядра без замка.
    expect(sqlOf(model, MEMBER_CORE)).toContain(
      "'previousVersion', v_before::text)::text;"
    )
    expect(sqlOf(model, PROVISION)).toContain("RETURN v_old.version;")
    // Рядок змінює функція провізії, тож сигнал зміни дає ядро — як `update`
    // довідника членства.
    expect(sqlOf(model, MEMBER_CORE)).toMatch(
      /PERFORM simetra\.signal\(.*, v_row\.version, 'update'\);/
    )
    expect(sqlOf(model, USERS_CORE)).toContain(
      "PERFORM simetra.principal_provision(NULL, p_user, p_kind, p_description);"
    )
    const provision = sqlOf(model, PROVISION)!
    expect(provision).toMatch(/SECURITY DEFINER\nSET search_path = ''\n/)
    // Факт рівня — до заповнення учасника: правило членства його вимагає.
    const fact = provision.indexOf("INSERT INTO simetra.service_users")
    const fill = provision.indexOf("UPDATE public.org_member m SET user_id")
    expect(fact).toBeGreaterThan(-1)
    expect(fill).toBeGreaterThan(fact)
    // Рядка ідентичності провізія не пише (І14).
    expect(provision).not.toContain("identities")
  })

  it("judges the principal-provision key against an empty before state", async () => {
    const check = sqlOf(await compiled(project(true)), CHECK)!
    expect(check).toContain(
      "IN ('actor', 'role', 'assignment', 'principal-provision') AND NOT v_pending.maintenance"
    )
    expect(check).toContain("IF v_pending.kind = 'principal-provision'")
  })

  it("adds nothing without principals", async () => {
    const model = await compiled(project(false))
    expect(
      model.sqlUnits.filter((u) =>
        /principal_provision|principal-provision/.test(u.sql)
      )
    ).toEqual([])
  })
})
