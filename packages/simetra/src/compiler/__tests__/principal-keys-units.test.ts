import { beforeAll, describe, expect, it } from "vitest"
import { PLATFORM_ROLES } from "simetra/model"
import type { CompiledModel } from "simetra/compiler"
import { loadPlpgsqlParser, type PlpgsqlParser } from "../sql/plpgsql"
import {
  PROJECT_FILE,
  compileRights,
  withRoles,
  type Layer,
} from "./fixtures/rights"

// Функції ключів принципала в T1 (спека ключів §5.3, §5.4; Р-ПМ2-9): п'ять
// функцій `SECURITY DEFINER` лише з `principals`, `EXECUTE` лише ролі команд,
// замок рядка `simetra.service_users` першим оператором кожного писаря й
// актор окремим оператором після замка (І-ПМ2-14). Поведінку (суд видавця,
// `administerRights` рівня, паралельність) доводять DB-тести.

const PRINCIPALS = { keyExpiresInDays: 90, entryKeyExpiresInHours: 24 }

const project = (withPrincipals: boolean): Layer => ({
  [PROJECT_FILE]: {
    database: { provider: "postgres" },
    ...(withPrincipals ? { principals: PRINCIPALS } : {}),
  },
})

const FUNCTIONS = {
  put: "simetra.principal_key_put(uuid,bytea)",
  enroll: "simetra.principal_enroll(bytea,bytea)",
  revoke: "simetra.principal_key_revoke(uuid,uuid)",
  keysOf: "simetra.principal_keys_of(uuid)",
  session: "simetra.principal_session(bytea)",
}

let plpgsql: PlpgsqlParser
let withKeys: CompiledModel
let withoutKeys: CompiledModel
beforeAll(async () => {
  plpgsql = await loadPlpgsqlParser()
  const compiled = async (flag: boolean) => {
    const result = await compileRights(withRoles(project(flag)))
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    return result.model!
  }
  ;[withKeys, withoutKeys] = await Promise.all([
    compiled(true),
    compiled(false),
  ])
}, 120_000)

const sqlOf = (model: CompiledModel, signature: string) =>
  model.sqlUnits.find((u) => u.identity === `function:${signature}`)?.sql

const grantees = (model: CompiledModel, fn: string) =>
  model.sqlUnits
    .filter(
      (u) =>
        u.class === "grant" &&
        u.sql.startsWith("GRANT ") &&
        u.sql.includes(` ${fn}(`)
    )
    .map((u) => u.sql.replace(/^.* TO "?([^";]+)"?;$/, "$1"))

/** Оператори тіла верхнього рівня в порядку тексту. */
function topLevel(sql: string) {
  const parsed = plpgsql(sql)
  if (!parsed.ok || parsed.fn === undefined) throw new Error("no body")
  const depth = parsed.fn.author.firstStatement!.depth
  return {
    first: parsed.fn.author.firstStatement!,
    statements: parsed.fn.statements
      .filter((s) => s.depth === depth)
      .sort((a, b) => a.lineno - b.lineno),
  }
}

const queries = (s: { expressions: readonly { query: string }[] }) =>
  s.expressions.map((e) => e.query).join("\n")

describe("principal key functions", () => {
  it.each(Object.entries(FUNCTIONS))(
    "%s is a definer with an empty search path, executable by the command role only",
    (_, signature) => {
      const sql = sqlOf(withKeys, signature)
      expect(sql).toMatch(/ SECURITY DEFINER\nSET search_path = ''\n/)
      expect(grantees(withKeys, signature.replace(/\(.*$/, ""))).toEqual([
        PLATFORM_ROLES.command,
      ])
    }
  )

  it("marks the readers STABLE and the writers VOLATILE", () => {
    const volatility = (signature: string) =>
      /LANGUAGE plpgsql (\w+) SECURITY DEFINER/.exec(
        sqlOf(withKeys, signature)!
      )?.[1]
    expect(
      Object.fromEntries(
        Object.entries(FUNCTIONS).map(([name, s]) => [name, volatility(s)])
      )
    ).toEqual({
      put: "VOLATILE",
      enroll: "VOLATILE",
      revoke: "VOLATILE",
      keysOf: "STABLE",
      session: "STABLE",
    })
  })

  // Замок принципала — перший оператор кожного писаря ключів: видачі, вхід і
  // відкликання одного принципала йдуть одна за одною (спека ключів §5.3).
  it.each([FUNCTIONS.put, FUNCTIONS.revoke, FUNCTIONS.enroll])(
    "%s locks the service_users row of the principal first",
    (signature) => {
      const { first } = topLevel(sqlOf(withKeys, signature)!)
      expect(first.type).toBe("execsql")
      expect(queries(first)).toMatch(
        /FROM simetra\.service_users f .*FOR NO KEY UPDATE( OF f)?$/
      )
    }
  )

  // І-ПМ2-14: актор — окремим оператором після замка, і `NULL` після замка —
  // `command.unauthenticated`, а не суд іншого актора.
  it.each([FUNCTIONS.put, FUNCTIONS.revoke])(
    "%s reads the actor after the lock and refuses a dead session as unauthenticated",
    (signature) => {
      const { first, statements } = topLevel(sqlOf(withKeys, signature)!)
      const actor = statements.findIndex(
        (s) => s.target?.variable === "v_actor"
      )
      expect(actor).toBeGreaterThan(statements.indexOf(first))
      expect(queries(statements[actor]!)).toBe(
        "v_actor := (SELECT simetra.current_user_id())"
      )
      const next = statements[actor + 1]!
      expect(queries(next)).toBe("v_actor IS NULL")
      expect(sqlOf(withKeys, signature)).toContain(
        "IF v_actor IS NULL THEN\n    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'command.unauthenticated';"
      )
    }
  )

  // Р-ПМ2-1: видавця судить політика `keyIssuer` — носій `machine` випадає,
  // `system` лишається; рукописної перевірки виду немає. Видача — предикатом
  // політики на акторі над носіями знімка, вхід — живими рядками політики.
  it("judges the key issuer by the keyIssuer policy on issue and on enroll", () => {
    const machineActor = (actor: string) =>
      `NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = ${actor} AND su.user_kind = 'machine')`
    const put = sqlOf(withKeys, FUNCTIONS.put)!
    expect(put).toContain(
      `IF NOT (${machineActor("v_actor")} AND ((v_kind IS NULL AND EXISTS (SELECT 1 FROM simetra.rights_tx_holders h WHERE h.xid = txid_current()`
    )
    const enroll = sqlOf(withKeys, FUNCTIONS.enroll)!
    // Кожна рука рівня — над носіями політики.
    expect(
      enroll.split(
        ` h WHERE ${machineActor("h.actor")}) h JOIN simetra.rights_full_access_roles() f`
      ).length - 1
    ).toBe(withKeys.contracts.rightsCatalogs.length)
    for (const sql of [put, enroll]) expect(sql).not.toContain("'system'")
  })

  it("adds no key function without principals", () => {
    expect(
      withoutKeys.sqlUnits.filter((u) =>
        /principal_key|principal_enroll|principal_session/.test(u.identity)
      )
    ).toEqual([])
  })
})
