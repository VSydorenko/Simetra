import { ApplyDbError, type ApplyTransaction } from "simetra/schema"
import { describe, expect, it } from "vitest"
import {
  neutralizeDefaultPrivileges,
  restoreDefaultPrivileges,
  type DefaultPrivilege,
} from "../default-privileges"

/**
 * Дужка глобальних типових привілеїв ролі (спека промоції §7.2 «Типові
 * привілеї ролі») на підставній базі: оператори, межі прочитаних видів і
 * кожна відмова окремо. Дію операторів на справжній базі тримає
 * `default-privileges.db.test.ts` designer.
 */

const row = (over: Partial<DefaultPrivilege> = {}): DefaultPrivilege => ({
  kind: "f",
  grantee: "simetra_owner",
  privilege: "EXECUTE",
  grantable: false,
  grantor: "simetra_owner",
  ...over,
})
/** Вид із порожнім переліком: рядок каталогу є, прав немає. */
const EMPTY_SEQUENCES = row({
  kind: "S",
  grantee: null,
  privilege: null,
  grantable: null,
  grantor: null,
})
const STATE = [
  row(),
  row({ grantee: '"PUBLIC"', grantable: true }),
  EMPTY_SEQUENCES,
]

const LOCKS = ["FUNCTIONS", "SCHEMAS", "TABLES", "SEQUENCES", "TYPES"].map(
  (on) =>
    `ALTER DEFAULT PRIVILEGES REVOKE GRANT OPTION FOR ALL ON ${on} FROM PUBLIC`
)

/** База, що віддає `reads` по черзі; `fail` — збій оператора. */
function fakeTx(
  reads: readonly (readonly (DefaultPrivilege & { locked?: boolean })[])[],
  fail?: { on: string; sqlstate: string }
) {
  const log: string[] = []
  let read = 0
  const tx: ApplyTransaction = {
    query: async <R extends Record<string, unknown>>(sql: string) => {
      if (fail !== undefined && sql.startsWith(fail.on))
        throw new ApplyDbError("failed", fail.sqlstate)
      if (!sql.includes("pg_default_acl")) {
        log.push(sql)
        return []
      }
      log.push("read")
      return reads[read++]!.map((r) => ({
        locked: true,
        ...r,
      })) as unknown as R[]
    },
    extract: () => Promise.reject(new Error("no extract expected")),
  }
  return { tx, log }
}

describe("neutralizeDefaultPrivileges", () => {
  it("locks, reads and returns only the read kinds to the built-in rights", async () => {
    const { tx, log } = fakeTx([STATE, []])
    expect(await neutralizeDefaultPrivileges(tx)).toMatchObject(STATE)
    expect(log).toEqual([
      ...LOCKS,
      "read",
      'ALTER DEFAULT PRIVILEGES REVOKE ALL ON FUNCTIONS FROM PUBLIC, CURRENT_USER, simetra_owner, "PUBLIC"',
      "ALTER DEFAULT PRIVILEGES GRANT ALL ON FUNCTIONS TO CURRENT_USER",
      "ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO PUBLIC",
      "ALTER DEFAULT PRIVILEGES REVOKE ALL ON SEQUENCES FROM PUBLIC, CURRENT_USER",
      "ALTER DEFAULT PRIVILEGES GRANT ALL ON SEQUENCES TO CURRENT_USER",
      "read",
    ])
  })

  it("changes nothing when the role has no global default privileges", async () => {
    const { tx, log } = fakeTx([[], []])
    const read = await neutralizeDefaultPrivileges(tx)
    await restoreDefaultPrivileges(tx, read)
    // Друге читання — звірка відновлення
    expect(log).toEqual([...LOCKS, "read", "read"])
  })

  it("refuses a row this transaction did not lock before changing anything", async () => {
    const { tx, log } = fakeTx([[row(), { ...EMPTY_SEQUENCES, locked: false }]])
    await expect(neutralizeDefaultPrivileges(tx)).rejects.toMatchObject({
      stage: "lock",
    })
    expect(log).toEqual([...LOCKS, "read"])
  })

  it("refuses when a global row is left", async () => {
    const { tx } = fakeTx([STATE, [EMPTY_SEQUENCES]])
    await expect(neutralizeDefaultPrivileges(tx)).rejects.toMatchObject({
      stage: "neutralize",
    })
  })
})

describe("restoreDefaultPrivileges", () => {
  it("restores the grant option and the empty list, and compares as a set", async () => {
    const { tx, log } = fakeTx([[...STATE].reverse()])
    await restoreDefaultPrivileges(tx, STATE)
    expect(log).toEqual([
      "ALTER DEFAULT PRIVILEGES REVOKE ALL ON FUNCTIONS FROM PUBLIC, CURRENT_USER",
      "ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO simetra_owner",
      'ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO "PUBLIC" WITH GRANT OPTION',
      "ALTER DEFAULT PRIVILEGES REVOKE ALL ON SEQUENCES FROM PUBLIC, CURRENT_USER",
      "read",
    ])
  })

  it.each([
    ["a lost grant", [STATE[0]!, STATE[2]!]],
    [
      "a lost grant option",
      [STATE[0]!, row({ grantee: '"PUBLIC"' }), STATE[2]!],
    ],
    ["a lost empty list", STATE.slice(0, 2)],
    [
      "another grantor",
      [row({ grantor: "simetra_user" }), STATE[1]!, STATE[2]!],
    ],
    ["a row of a new kind", [...STATE, row({ kind: "T", privilege: "USAGE" })]],
  ])("refuses %s", async (_, after) => {
    const { tx } = fakeTx([after])
    await expect(restoreDefaultPrivileges(tx, STATE)).rejects.toMatchObject({
      stage: "restore",
    })
  })
})

describe("a kind another session adds after the read", () => {
  it("is refused at the restore stage when nothing was read before the steps", async () => {
    const { tx } = fakeTx([[], [row()]])
    const read = await neutralizeDefaultPrivileges(tx)
    await expect(restoreDefaultPrivileges(tx, read)).rejects.toMatchObject({
      stage: "restore",
    })
  })
})

describe("a concurrent change of the row", () => {
  // Одна відмова на всю дужку: `XX000` каже лише, що рядок змінив хтось інший
  it.each([
    "ALTER DEFAULT PRIVILEGES REVOKE GRANT OPTION",
    "ALTER DEFAULT PRIVILEGES GRANT ALL",
    "ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO simetra_owner",
  ])("refuses at the lock stage when `%s` fails with XX000", async (on) => {
    const { tx } = fakeTx([STATE, [], STATE], { on, sqlstate: "XX000" })
    await expect(
      neutralizeDefaultPrivileges(tx).then((rows) =>
        restoreDefaultPrivileges(tx, rows)
      )
    ).rejects.toMatchObject({ stage: "lock" })
  })

  // `lock_timeout` повторює раннер, решту класифікує межа інструмента
  it("passes any other database error through", async () => {
    const { tx } = fakeTx([STATE], { on: LOCKS[0]!, sqlstate: "55P03" })
    await expect(neutralizeDefaultPrivileges(tx)).rejects.toMatchObject({
      sqlstate: "55P03",
    })
  })
})
