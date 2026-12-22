import { beforeAll, describe, expect, it } from "vitest"
import { PROVIDER_API_ROLES, type GrantPurpose } from "simetra/model"
import { compile } from "../compile"
import {
  callersOfRole,
  executeGrants,
  grantRole,
  sequenceRevokes,
} from "../sql/execute-grants"
import { tableGrants } from "../access-units"
import { platformSchemaGrants } from "../platform/units"
import { readReferenceDomain } from "./fixtures/reference-domain"

/** Скомпільований референсний домен. */
async function compileReference() {
  const result = await compile(readReferenceDomain())
  return { result, units: result.model?.sqlUnits ?? [] }
}

const isGrant = (sql: string) => /^\s*(GRANT|REVOKE)\b/i.test(sql)

describe("grant generators on a profile without the service role", () => {
  it("has no service role", () => {
    expect(PROVIDER_API_ROLES.postgres.service).toBeNull()
    expect(grantRole("service", "postgres")).toBeNull()
  })

  it.each([
    [
      "executeGrants",
      () =>
        executeGrants("app.f()", ["user", "service", "command"], "postgres"),
    ],
    [
      "tableGrants",
      () =>
        tableGrants(
          { schema: "app", name: "t" },
          ["user", "anonymous", "service", "command"],
          "postgres",
          { insert: ["a"], update: ["b"], delete: true }
        ),
    ],
    ["platformSchemaGrants", () => platformSchemaGrants("postgres")],
    [
      "sequenceRevokes",
      () =>
        sequenceRevokes({ schema: "simetra", name: "row_version" }, "postgres"),
    ],
  ])("%s: no statement for the service role, no null", (_, generate) => {
    const sql = generate().join("\n")
    expect(sql).not.toMatch(/service/)
    expect(sql).not.toMatch(/null/i)
    expect(sql).toContain("simetra_user")
  })

  it("executeGrants revokes the request roles that are not named", () => {
    expect(executeGrants("app.f()", ["command"], "postgres")).toEqual([
      "REVOKE EXECUTE ON FUNCTION app.f() FROM PUBLIC;",
      "REVOKE EXECUTE ON FUNCTION app.f() FROM simetra_user;",
      "REVOKE EXECUTE ON FUNCTION app.f() FROM simetra_anon;",
      "GRANT EXECUTE ON FUNCTION app.f() TO simetra_command;",
    ])
  })

  // Відсутній ключ мапи ролей під час виконання (`undefined`) має бути
  // пропущений так само, як `null`, а не надрукований як роль "undefined"
  it("executeGrants skips a role that is undefined at runtime", () => {
    const roles = PROVIDER_API_ROLES.postgres as { anonymous?: string | null }
    const saved = roles.anonymous
    delete roles.anonymous
    try {
      expect(grantRole("anonymous", "postgres")).toBeNull()
      const sql = executeGrants(
        "app.f()",
        ["user", "anonymous"],
        "postgres"
      ).join("\n")
      expect(sql).not.toMatch(/undefined/)
      expect(sql).toContain("simetra_user")
    } finally {
      roles.anonymous = saved
    }
  })

  describe("the whole reference domain compiled for postgres", () => {
    let units: {
      sql: string
      class: string
      schema: string
      name: string
      identity: string
    }[]
    beforeAll(async () => {
      const compiled = await compileReference()
      expect(
        compiled.result.diagnostics.filter((d) => d.severity === "error")
      ).toEqual([])
      units = compiled.units
    })

    it("grants nothing to a service role and never prints null", () => {
      const grants = units.map((u) => u.sql).filter(isGrant)
      expect(grants.length).toBeGreaterThan(0)
      // Отримувач — слово після останнього TO/FROM; ім'я об'єкта "service_*"
      // не є роллю, тож шукаємо за отримувачем, а не за підрядком.
      const grantees = new Set(
        grants.map((sql) => /\b(?:TO|FROM)\s+("?\w+"?);$/.exec(sql)?.[1])
      )
      expect([...grantees].sort()).toEqual([
        "PUBLIC",
        "simetra_anon",
        "simetra_command",
        "simetra_signal_consumer",
        "simetra_user",
      ])
      expect(grants.some((sql) => sql.includes("simetra_user"))).toBe(true)
    })

    // Postgres дає `EXECUTE` кожній новій функції для `PUBLIC`: генератор, що
    // забув відкликання, відкрив би її гостю. Тому судиться кожна функція
    // домену, а не вибрані класи. Функції рухів — запит автора від ролі
    // викликача (`SECURITY INVOKER`), відкликань для них платформа не пише.
    it.each([
      ["PUBLIC", []],
      [
        "simetra_anon",
        [
          "simetra.current_pin()",
          "simetra.current_user_id()",
          "simetra.rich_text_is_empty(jsonb)",
        ],
      ],
    ] as const)(
      "every function revokes EXECUTE from %s unless granted by name",
      (role, granted) => {
        const signatures = (verb: string) =>
          units.flatMap(
            ({ sql }) =>
              new RegExp(
                `^${verb} EXECUTE ON FUNCTION (.+) (?:FROM|TO) ${role};$`
              ).exec(sql)?.[1] ?? []
          )
        expect(signatures("GRANT").sort()).toEqual(granted)
        const closed = [...signatures("REVOKE"), ...granted].map((signature) =>
          signature.replaceAll('"', "").replace(/\(.*/s, "")
        )
        const functions = units.filter(
          (u) => u.class === "function" && /^CREATE /i.test(u.sql)
        )
        expect(functions.length).toBeGreaterThan(100)
        expect(
          functions
            .filter((f) => !closed.includes(`${f.schema}.${f.name}`))
            .map((f) => f.identity)
        ).toEqual([])
      }
    )

    it("provisioning SQL quotes the mixed-case Better Auth columns", () => {
      const sql = units.map((u) => u.sql).join("\n")
      expect(sql).toContain('better_auth."user"')
      expect(sql).toContain('"isAnonymous"')
    })
  })
})

describe("callersOfRole: the inverse of grantRole", () => {
  const PURPOSES: GrantPurpose[] = ["user", "anonymous", "service", "command"]

  // Кожна пара `grantRole` — туди й назад; призначення без ролі в профілі
  // (`service` у postgres) пари не має
  it.each(PURPOSES)("%s: role maps back to the purpose", (purpose) => {
    const role = grantRole(purpose, "postgres")
    if (role === null) return
    expect(callersOfRole(role, "postgres")).toEqual([purpose])
  })

  it("PUBLIC gives every purpose that has a role in the profile", () => {
    // postgres без сервісної ролі: `service` не потрапляє
    expect(callersOfRole("PUBLIC", "postgres")).toEqual([
      "user",
      "anonymous",
      "command",
    ])
  })

  it("the role without a session maps to anonymous", () => {
    expect(callersOfRole("simetra_anon", "postgres")).toEqual(["anonymous"])
  })

  it.each([
    ["signalConsumer", "simetra_signal_consumer", "postgres"],
    ["an application role", "app_reader", "postgres"],
    ["another provider's role", "authenticated", "postgres"],
    ["a role absent in the profile", "service_role", "postgres"],
  ] as const)("%s (%s) on %s has no caller", (_, role, provider) => {
    expect(callersOfRole(role, provider)).toBeUndefined()
  })
})
