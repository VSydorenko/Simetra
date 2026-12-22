import {
  buildFactBase,
  flattenPolicy,
  type Fact,
  type Policy,
  type Predicate,
  type StableId,
} from "@supabase/pg-delta"
import { resolveView } from "@supabase/pg-delta/policy"
import { describe, expect, it } from "vitest"
import {
  PROVIDER_ASSUMED_SCHEMAS,
  PROVIDER_UNMANAGED_EXTENSIONS,
  PROVIDER_SYSTEM_ROLES,
  PROVIDER_SURFACES,
} from "simetra/schema"
import { PROVIDER_SCHEMAS } from "simetra/model"
import { scopePolicy, scopeProfile } from "../pg-delta/policy"

/**
 * Контракт нейтрального пресету провайдера з закріпленою версією двигуна:
 * перепис і межа моделі читають пресет, а двигун — свою політику, тож
 * розбіжність переліків дала б вічний `engine.census-mismatch` або тихо
 * некерований об'єкт.
 */

const list = (value: string | string[]) =>
  Array.isArray(value) ? value : [value]

/** Розширення, які політика виключає правилом «вид extension + імена». */
function excludedExtensions(policy: Policy): Set<string> {
  const names = (match: Predicate): string[] => {
    if (!("all" in match)) return []
    const isExtension = match.all.some(
      (m) => "kind" in m && list(m.kind).includes("extension")
    )
    return isExtension
      ? match.all.flatMap((m) => ("name" in m ? list(m.name) : []))
      : []
  }
  return new Set(
    flattenPolicy(policy).filter.flatMap((rule) =>
      rule.action === "exclude" ? names(rule.match) : []
    )
  )
}

/**
 * Схеми поверхні тригерів — правило включення тригерів політики:
 * його схеми мінус схеми з виключенням таблиць (`not all [schema, idField]`,
 * черги `pgmq`), якого позитивний glob поверхні не виражає.
 */
function triggerSurfaceSchemas(policy: Policy): Set<string> {
  const rule = flattenPolicy(policy).filter.find(
    (r) =>
      r.action === "include" &&
      "all" in r.match &&
      r.match.all.some((m) => "kind" in m && list(m.kind).includes("trigger"))
  )
  if (rule === undefined || !("all" in rule.match)) return new Set()
  const schemas = rule.match.all.flatMap((m) =>
    "schema" in m ? list(m.schema) : []
  )
  const carved = rule.match.all.flatMap((m) =>
    "not" in m && "all" in m.not
      ? m.not.all.flatMap((n) => ("schema" in n ? list(n.schema) : []))
      : []
  )
  return new Set(schemas.filter((schema) => !carved.includes(schema)))
}

describe("postgres profile policy", () => {
  const scope = {
    schemas: ["app", "simetra"],
    provider: "postgres",
  } as const
  const policy = scopePolicy(scope)
  const flat = flattenPolicy(policy)

  it("assumes only better_auth and agent_oauth, which are provider schemas", () => {
    expect(flat.assumedSchemas).toEqual(["agent_oauth", "better_auth"])
    for (const schema of flat.assumedSchemas)
      expect(PROVIDER_SCHEMAS.postgres).toContain(schema)
    // extensions та information_schema — провайдерні, але не припущені
    expect(flat.assumedSchemas).not.toContain("extensions")
    expect(flat.assumedSchemas).not.toContain("information_schema")
  })

  it("excludes the provider's unmanaged extensions", () => {
    expect(excludedExtensions(policy)).toEqual(
      new Set(PROVIDER_UNMANAGED_EXTENSIONS.postgres)
    )
  })

  it("carries nothing of the Supabase preset", () => {
    expect(flat.id).toBe("simetra-scope")
    expect(flat.assumedRoles).toEqual([])
    expect(flat.assumedPublications).toEqual([])
    expect(flat.assumedExtensions).toEqual([])
    expect(flat.assumedDefaultGrants).toEqual([])
    expect(flat.defaultOwner).toBeUndefined()
    const text = JSON.stringify(flat.filter)
    for (const name of [
      ...PROVIDER_SYSTEM_ROLES.supabase,
      ...PROVIDER_SCHEMAS.supabase.filter(
        (s) => !PROVIDER_SCHEMAS.postgres.includes(s)
      ),
    ])
      expect(text, `rules name ${name}`).not.toContain(`"${name}"`)
    const profile = scopeProfile(scope)
    expect(profile.id).toBe("simetra-postgres")
    expect(profile.handlers).toHaveLength(0)
  })

  it("trigger surface matches PROVIDER_SURFACES", () => {
    const triggers = PROVIDER_SURFACES.postgres.filter((s) =>
      s.classes.includes("trigger")
    )
    const rule = flat.filter.find(
      (r) =>
        r.action === "include" &&
        "all" in r.match &&
        r.match.all.some((m) => "kind" in m && list(m.kind).includes("trigger"))
    )
    const tables =
      rule !== undefined && "all" in rule.match
        ? rule.match.all.flatMap((m) =>
            "idField" in m && m.idField.field === "table"
              ? list(m.idField.glob)
              : []
          )
        : []
    expect(new Set(triggers.map((s) => s.table))).toEqual(new Set(tables))
    expect(triggerSurfaceSchemas(policy)).toEqual(
      new Set(triggers.map((s) => s.schema))
    )
  })

  describe("verdicts of the managed view", () => {
    const schema = (name: string): Fact => ({
      id: { kind: "schema", name },
      payload: {},
    })
    const table = (s: string, name: string): Fact => ({
      id: { kind: "table", schema: s, name },
      payload: {},
    })
    const userTable = table("better_auth", "user").id
    const fn: StableId = {
      kind: "function",
      schema: "simetra",
      name: "on_user",
      args: [],
    }
    const trigger: StableId = {
      kind: "trigger",
      schema: "better_auth",
      table: "user",
      name: "sync",
    }
    const acl: StableId = {
      kind: "acl",
      target: userTable,
      grantee: "simetra_owner",
    }
    // Схема сервера авторизації агентів: таблиці від ролі `auth`, зовнішній
    // ключ на `better_auth.user`; план не керує нічим у ній
    const grantsTable = table("agent_oauth", "agent_grants").id
    const agentTrigger: StableId = {
      kind: "trigger",
      schema: "agent_oauth",
      table: "agent_grants",
      name: "touch",
    }
    const agentAcl: StableId = {
      kind: "acl",
      target: grantsTable,
      grantee: "simetra_owner",
    }
    const adp: StableId = {
      kind: "defaultPrivilege",
      role: "simetra_owner",
      schema: "app",
      objtype: "r",
      grantee: "simetra_user",
    }

    const view = resolveView(
      buildFactBase(
        [
          schema("agent_oauth"),
          schema("better_auth"),
          schema("extensions"),
          schema("app"),
          schema("simetra"),
          table("better_auth", "user"),
          table("agent_oauth", "agent_grants"),
          { id: agentTrigger, parent: grantsTable, payload: {} },
          { id: agentAcl, payload: {} },
          { id: fn, payload: {} },
          { id: trigger, parent: userTable, payload: {} },
          { id: acl, payload: {} },
          { id: adp, payload: {} },
        ],
        [
          { from: trigger, to: userTable, kind: "depends" },
          { from: trigger, to: fn, kind: "depends" },
          { from: agentTrigger, to: grantsTable, kind: "depends" },
          { from: agentTrigger, to: fn, kind: "depends" },
          { from: grantsTable, to: userTable, kind: "depends" },
        ],
        "liveDb",
        new Set()
      ),
      policy
    )

    it.each([
      [
        "trigger on better_auth.user with an edge to simetra",
        "managed",
        trigger,
      ],
      ["table better_auth.user", "reference-only", userTable],
      ["acl on better_auth.user", "dropped", acl],
      ["schema extensions", "dropped", { kind: "schema", name: "extensions" }],
      [
        "schema agent_oauth",
        "reference-only",
        { kind: "schema", name: "agent_oauth" },
      ],
      ["table agent_oauth.agent_grants", "reference-only", grantsTable],
      [
        "trigger on agent_oauth.agent_grants with an edge to simetra",
        "reference-only",
        agentTrigger,
      ],
      ["acl on agent_oauth.agent_grants", "dropped", agentAcl],
      ["default privilege of the owner in app", "managed", adp],
    ] as const)("%s is %s", (_name, verdict, id) => {
      const actual = !view.has(id)
        ? "dropped"
        : view.isReferenceOnly(id)
          ? "reference-only"
          : "managed"
      expect(actual).toBe(verdict)
    })
  })
})

describe("PROVIDER_ASSUMED_SCHEMAS", () => {
  // Середовище тіні не дублює функцій у схемах, які засіває двигун: перелік
  // мусить дорівнювати припущеним схемам політики межі
  it("equals the assumed schemas of the scope policy", () => {
    const policy = scopePolicy({ schemas: ["app"], provider: "postgres" })
    expect([...flattenPolicy(policy).assumedSchemas].sort()).toEqual(
      [...PROVIDER_ASSUMED_SCHEMAS.postgres].sort()
    )
  })
})
