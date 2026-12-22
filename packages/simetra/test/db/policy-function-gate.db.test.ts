import { describe, expect, it } from "vitest"
import { loadSqlParser } from "simetra/compiler"
import { checkRoles } from "simetra/schema"
import {
  rollbackDatabase,
  testRoleName,
  testSuperuserUrl,
  withRollback,
} from "./connection"

/**
 * Форми членства, які судить гейт дієвого права на функції політик (спека
 * декларацій функцій §5.8, ADR-0194, рішення 4). Рівень бази — бо досяжність
 * ролі рахує Postgres (`pg_has_role`). Функцій у базі немає навмисно: ролі з
 * `EXECUTE` дає модель, а база — лише членства. Повний шлях плану —
 * `packages/designer/src/__tests__/policy-function-gate.db.test.ts`. Ролі й
 * членства створено у відкатній транзакції суперкористувача (`CREATE ROLE`):
 * інша сесія стека їх не бачить.
 */
const EXT = testRoleName("gate_ext")
const MID = testRoleName("gate_mid")
const ROLE = testRoleName("gate_role")
const OWNER = testRoleName("gate_owner")

const FUNCTIONS = [
  { schema: "sets", name: "f", roles: [EXT] },
  { schema: "sets", name: "g", roles: [MID, EXT] },
  { schema: "sets", name: "other", roles: ["pg_monitor"] },
]

/** Відмови гейта: роль, функції, ролі `EXECUTE`, ролі `USAGE`, виправлення. */
const judge = (grants: readonly string[], functions = FUNCTIONS) =>
  withRollback(async (client) => {
    for (const role of [EXT, MID, ROLE, OWNER])
      await client.query(`CREATE ROLE ${role} NOLOGIN NOINHERIT`)
    for (const sql of grants) await client.query(sql)
    await client.query(`SET LOCAL ROLE ${testRoleName("gate_owner")}`)
    const { refusal = [] } = await checkRoles(
      rollbackDatabase(client),
      { url: "" },
      "",
      functions,
      await loadSqlParser()
    )
    return refusal.map(({ code, params }) => {
      expect(code).toBe("plan.policy-function-reachable")
      return [
        params.role,
        params.functions,
        params.executeRoles,
        params.usageRoles,
        params.revoke,
      ]
    })
  }, testSuperuserUrl())

describe("the gate on the effective rights of policy functions", () => {
  it.each<{ name: string; grants: string[]; expected: string[][] }>([
    {
      name: "no memberships: the roles of the stack are no false alarm",
      grants: [],
      expected: [],
    },
    {
      name: "either side alone",
      grants: [
        `GRANT ${EXT} TO ${ROLE}`,
        `GRANT pg_read_all_data TO ${OWNER}`,
        `GRANT pg_monitor TO ${ROLE}`,
      ],
      expected: [],
    },
    {
      name: "a role with EXECUTE in pg_write_all_data",
      grants: [`GRANT pg_write_all_data TO ${EXT}`],
      expected: [
        [
          EXT,
          "sets.f, sets.g",
          EXT,
          "pg_write_all_data",
          `REVOKE pg_write_all_data FROM ${EXT};`,
        ],
      ],
    },
    {
      // Вирішальне членство — не своє: виправлення називає посередника, а не
      // роль, яку названо
      name: "a role that reaches both sides through others, without INHERIT and SET",
      grants: [
        `GRANT pg_read_all_data TO ${MID} WITH INHERIT FALSE, SET FALSE`,
        `GRANT ${MID} TO ${ROLE} WITH INHERIT FALSE, SET FALSE`,
        `GRANT ${EXT} TO ${ROLE} WITH INHERIT FALSE, SET FALSE`,
      ],
      expected: [
        [
          MID,
          "sets.g",
          MID,
          "pg_read_all_data",
          `REVOKE pg_read_all_data FROM ${MID};`,
        ],
        [
          ROLE,
          "sets.f, sets.g",
          `${EXT}, ${MID}`,
          "pg_read_all_data",
          `REVOKE pg_read_all_data FROM ${MID};`,
        ],
      ],
    },
    {
      // Сама вбудована роль `USAGE` не втратить: виправляє бік `EXECUTE`
      name: "the predefined role itself",
      grants: [`GRANT ${EXT} TO pg_read_all_data`],
      expected: [
        [
          "pg_read_all_data",
          "sets.f, sets.g",
          EXT,
          "pg_read_all_data",
          `REVOKE ${EXT} FROM pg_read_all_data;`,
        ],
      ],
    },
    {
      name: "the owner and a role that reaches the owner are exempt",
      grants: [
        `GRANT ${EXT}, pg_read_all_data TO ${OWNER}`,
        `GRANT ${OWNER} TO ${ROLE} WITH INHERIT FALSE, SET TRUE`,
      ],
      expected: [],
    },
  ])("$name", async ({ grants, expected }) => {
    expect(await judge(grants)).toEqual(expected)
  })

  it("asks nothing of a model without policy functions", async () => {
    expect(await judge([`GRANT pg_read_all_data TO ${EXT}`], [])).toEqual([])
  })
})
