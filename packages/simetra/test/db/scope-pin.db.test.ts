import pg from "pg"
import { SESSION_CLAIMS_SETTING, type ApiRolePurpose } from "simetra/model"
import { describe, expect, it } from "vitest"
import { CURRENT_PIN } from "../../src/compiler/platform/names"
import {
  asRole,
  claimsFor,
  commandAs,
  setLocalSetting,
  withRollback,
} from "./connection"
import { deployMembership } from "./membership.support"

/**
 * Закріплення скоупу (Р-F1-2, П4-F §5.1): читач `simetra.current_pin()` на
 * справжньому Postgres. DB-рівень, бо відповідь на claims дають розбір `jsonb`,
 * регулярний вираз і `EXECUTE` ролей сесії — компілятор їх не виконує.
 */

const SUB = "00000000-0000-4000-8000-000000000001"
const PIN = "6f1c2a4e-3b5d-4e7f-8a9b-0c1d2e3f4a5b"

type Outcome = { pin: string | null } | { code: string; message: string }

/** Хибне значення ключа `pin`: кодована відмова, а не «без закріплення». */
const REFUSED = { code: "22023", message: "session.pin" }

/**
 * Значення ключа `pin` у claims → відповідь читача. `undefined` — ключа
 * немає. UUID приймається лише в тій формі, що й claim T0 (`z.guid()`):
 * дужки чи форма без дефісів, які прийняв би сам тип `uuid`, — відмова.
 */
const CASES: [label: string, value: unknown, expected: Outcome][] = [
  ["no pin key", undefined, { pin: null }],
  ["a uuid", PIN, { pin: PIN }],
  ["an upper-case uuid", PIN.toUpperCase(), { pin: PIN }],
  ["json null", null, REFUSED],
  ["an empty string", "", REFUSED],
  ["a number", 42, REFUSED],
  ["a boolean", true, REFUSED],
  ["an object", { id: PIN }, REFUSED],
  ["an array", [PIN], REFUSED],
  ["not a uuid", "tenant-a", REFUSED],
  ["a uuid in braces", `{${PIN}}`, REFUSED],
  ["a uuid without hyphens", PIN.replaceAll("-", ""), REFUSED],
  ["a uuid with a trailing newline", `${PIN}\n`, REFUSED],
  ["a uuid with a leading space", ` ${PIN}`, REFUSED],
]

const READ = `SELECT ${CURRENT_PIN} AS pin`

/** Відповідь читача від ролі API в точці збереження: код і текст відмови. */
async function readAs(
  client: pg.Client,
  purpose: ApiRolePurpose,
  claims: Record<string, unknown>
): Promise<Outcome> {
  await client.query("SAVEPOINT read_pin")
  try {
    await asRole(client, purpose, claims)
    const { rows } = await client.query<{ pin: string | null }>(READ)
    return rows[0]!
  } catch (error) {
    if (!(error instanceof pg.DatabaseError) || error.code === undefined)
      throw error
    return { code: error.code, message: error.message }
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT read_pin")
  }
}

const withPin = (claims: Record<string, unknown>, value: unknown) =>
  value === undefined ? claims : { ...claims, pin: value }

describe("the scope pin reader", () => {
  it("reads the pin of the claims under every session role, fail-closed on a bad value, NULL without claims", async () => {
    await withRollback(async (client) => {
      await deployMembership(client)
      // Сесія без claims (налаштування не задане чи порожнє, як після
      // `set_config(…, true)` попередньої транзакції) — `NULL`, не відмова.
      // До точок збереження: після їхнього відкату налаштування вже `''`.
      const unset = await client.query<{ pin: string | null }>(READ)
      await setLocalSetting(client, SESSION_CLAIMS_SETTING, "")
      const empty = await client.query<{ pin: string | null }>(READ)
      expect([unset.rows, empty.rows]).toEqual([
        [{ pin: null }],
        [{ pin: null }],
      ])
      const actual: [string, string, Outcome][] = []
      for (const [label, value] of CASES) {
        actual.push([
          label,
          "user",
          await readAs(client, "user", withPin(claimsFor("user", SUB), value)),
        ])
        actual.push([
          label,
          "anonymous",
          await readAs(
            client,
            "anonymous",
            withPin(claimsFor("anonymous"), value)
          ),
        ])
        const command = await commandAs<{ pin: string | null }>(
          client,
          withPin({ sub: SUB }, value),
          undefined,
          READ
        )
        actual.push([
          label,
          "command",
          "rows" in command
            ? command.rows[0]!
            : { code: command.code, message: command.message },
        ])
      }
      expect(actual).toEqual(
        CASES.flatMap(([label, , expected]) =>
          ["user", "anonymous", "command"].map((role) => [
            label,
            role,
            expected,
          ])
        )
      )
    })
  })
})
