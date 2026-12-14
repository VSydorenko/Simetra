import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  COMMAND_SETTING,
  NUMBER_PREFIX_SETTING,
  PLATFORM_ROLES,
  PROVIDER_API_ROLES,
} from "simetra/model"
import {
  CLIENT_OWNER_ID,
  clientOwner,
  compileRights,
  singleTenantRights,
} from "../../src/compiler/__tests__/fixtures/rights"
import { signUp } from "./auth"
import { claimsFor, commandSteps, setLocalSetting } from "./connection"
import { attempt } from "./numbering.support"
import { testProvider } from "./profile"
import {
  assignmentRow,
  deploy,
  describeTransaction,
  insert,
  type Seed,
} from "./rights-seed"

/**
 * Нумерація в проєкті з функціями прав (`docs/architecture/numbering.md`
 * «Префікс»): шлях ролі команд крізь `client_save`, префікс із
 * `simetra.number_prefix` і запис без контексту команди. Рівень DB, бо
 * `SECURITY DEFINER` тригера, розбір контексту `command_current` і порядок
 * тригерів вирішує Postgres. Один deploy на файл у транзакції опису; кожен кейс
 * — у точці збереження чи з відкотом налаштувань.
 */

const SAVE =
  "SELECT public.client_save($1::jsonb, NULL::bigint, NULL::jsonb) AS r"
const nine = (n: number) => String(n).padStart(9, "0")

describe("numbering with the rights functions", () => {
  const tx = describeTransaction()
  let ids: Seed = {}

  beforeAll(async () => {
    const result = await compileRights(
      singleTenantRights(clientOwner(), testProvider())
    )
    expect(result.diagnostics).toEqual([])
    const client = await tx.open()
    await deploy(client, result.model!)
    ids = { A: await signUp(client) }
    await insert(
      client,
      "global_role_assignments",
      assignmentRow(ids.A!, { archetype: CLIENT_OWNER_ID })
    )
  }, 120_000)

  afterAll(() => tx.close())

  /** Створення клієнта ролею команд; повертає код і число рядків реєстру. */
  const createAs = async (
    id: string,
    item: Record<string, unknown> = {},
    steps: { context?: Record<string, unknown> } = {}
  ) => {
    const { completed, refusal } = await commandSteps(
      tx.client(),
      claimsFor("user", ids.A!),
      [
        {
          context: {
            action: "create",
            object: "client",
            root: id,
            ...steps.context,
          } as never,
          sql: SAVE,
          params: [JSON.stringify({ id, owner_id: ids.A, ...item })],
        },
        {
          check: async (client) =>
            (
              await client.query<{ code: string; n: string }>(
                `SELECT c.code, (SELECT count(*) FROM simetra.numbers n WHERE n.row_id = c.id)::text AS n
                 FROM public.client c WHERE c.id = $1`,
                [id]
              )
            ).rows[0],
        },
      ]
    )
    return {
      row: completed[1] as { code: string; n: string } | undefined,
      refusal,
    }
  }

  /** Префікс на час `fn`: налаштування транзакційне, тож його скидають явно. */
  const withPrefix = async <T>(prefix: string, fn: () => Promise<T>) => {
    await setLocalSetting(tx.client(), NUMBER_PREFIX_SETTING, prefix)
    try {
      return await fn()
    } finally {
      await setLocalSetting(tx.client(), NUMBER_PREFIX_SETTING, "")
    }
  }

  // Тригер пише реєстр і лічильник від власника — роль команд не має
  // жодного гранту на службові таблиці
  it("I2: a catalog row written by the command role gets a number and a registry row", async () => {
    const { row, refusal } = await createAs(randomUUID())
    expect(refusal).toBeUndefined()
    expect(row).toEqual({ code: nine(1), n: "1" })
  })

  // Кейс 16: префікс діє лише на порожній номер кореневого рядка фази
  it("case 16: the prefix of the setting applies to the root row of the phase", async () => {
    const { row, refusal } = await withPrefix("AB-", () =>
      createAs(randomUUID())
    )
    expect(refusal).toBeUndefined()
    // Довжина 9: префікс із трьох знаків, решта — нулі й число
    expect(row?.code).toBe("AB-000001")
  })

  it("case 16: a row that is not the root of the phase gets no prefix", async () => {
    const root = randomUUID()
    const other = randomUUID()
    const { completed, refusal } = await withPrefix("AB-", () =>
      commandSteps(tx.client(), claimsFor("user", ids.A!), [
        {
          context: { action: "create", object: "client", root },
          asOwner: true,
          sql: "INSERT INTO public.client (id, description, owner_id) VALUES ($1, 'x', $2) RETURNING code",
          params: [other, ids.A],
        },
      ])
    )
    expect(refusal).toBeUndefined()
    expect((completed[0] as { rows: { code: string }[] }).rows[0]!.code).toBe(
      nine(1)
    )
  })

  it("case 16: a prefix that ends with a digit is refused as number-prefix, the value is not in the error", async () => {
    const { refusal } = await withPrefix("AB1", () => createAs(randomUUID()))
    expect(refusal).toMatchObject({
      code: "22023",
      message: "numbering.prefix",
    })
    expect(JSON.stringify(refusal)).not.toContain("AB1")
  })

  it("case 16: a manual number that fills the length makes the next automatic one overflow", async () => {
    const root = randomUUID()
    const { refusal } = await commandSteps(
      tx.client(),
      claimsFor("user", ids.A!),
      [
        {
          asOwner: true,
          sql: `INSERT INTO public.client (id, code, description, owner_id) VALUES (gen_random_uuid(), '${"9".repeat(9)}', 'x', $1)`,
          params: [ids.A],
        },
        {
          context: { action: "create", object: "client", root },
          sql: SAVE,
          params: [JSON.stringify({ id: root, owner_id: ids.A })],
        },
      ]
    )
    expect(refusal).toMatchObject({
      code: "22023",
      message: "numbering.overflow",
      column: "code",
    })
  })

  // Контекст із зайвим ключем і далі відхиляється: розбір контексту
  // `command_current` вимагає рівно три ключі. Тригер ефектів, який теж
  // розбирає контекст, вимкнено на час кейсу, щоб відмову дав саме номер, а не
  // він (інакше кейс лишився б зеленим, і коли номер читає контекст повз розбір).
  it("case 16: a context with an extra key is still refused by the numbering trigger itself", async () => {
    const id = randomUUID()
    const client = tx.client()
    await client.query("SAVEPOINT extra_key")
    try {
      await client.query(
        "ALTER TABLE public.client DISABLE TRIGGER client_simetra_effects"
      )
      await setLocalSetting(
        client,
        COMMAND_SETTING,
        JSON.stringify({
          action: "create",
          object: "client",
          root: id,
          extra: 1,
        })
      )
      const refusal = await withPrefix("AB-", () =>
        attempt(
          client,
          "INSERT INTO public.client (id, description, owner_id) VALUES ($1, 'x', $2)",
          [id, ids.A]
        )
      )
      expect(refusal).toMatchObject({
        code: "42501",
        message: "command.context",
      })
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT extra_key")
      await setLocalSetting(client, COMMAND_SETTING, "")
    }
  })

  // Кейс 17: імпорт і мігратор пишуть без контексту команди
  it("case 17: a write without a command context gets a number; historical numbers move the counter", async () => {
    const client = tx.client()
    await client.query("SAVEPOINT import")
    try {
      const auto = await client.query<{ code: string }>(
        "INSERT INTO public.client (id, description, owner_id) VALUES (gen_random_uuid(), 'x', $1) RETURNING code",
        [ids.A]
      )
      expect(auto.rows[0]!.code).toBe(nine(1))
      await client.query(
        "INSERT INTO public.client (id, code, description, owner_id) VALUES (gen_random_uuid(), $1, 'old', $2)",
        [nine(40), ids.A]
      )
      const next = await client.query<{ code: string }>(
        "INSERT INTO public.client (id, description, owner_id) VALUES (gen_random_uuid(), 'x', $1) RETURNING code",
        [ids.A]
      )
      expect(next.rows[0]!.code).toBe(nine(41))
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT import")
    }
  })

  // Спільні функції пишуть реєстр і лічильник від власника: жодна роль запиту
  // чи команд не кличе їх напряму й не може створити тригер, що їх називає
  // (створення тригера вимагає `EXECUTE` функції)
  const roleOf = (name: "command" | "request") =>
    name === "command"
      ? PLATFORM_ROLES.command
      : PROVIDER_API_ROLES[testProvider()].user
  // Цілі `SET LOCAL ROLE` — літеральні форми, які дозволяє `role-switch.test.ts`
  const switchTo = (name: "command" | "request" | "anonymous") =>
    name === "command"
      ? tx.client().query(`SET LOCAL ROLE ${PLATFORM_ROLES.command}`)
      : name === "request"
        ? tx
            .client()
            .query(`SET LOCAL ROLE ${PROVIDER_API_ROLES[testProvider()].user}`)
        : tx
            .client()
            .query(
              `SET LOCAL ROLE ${PROVIDER_API_ROLES[testProvider()].anonymous}`
            )
  describe.each(["command", "request"] as const)("the %s role", (name) => {
    it.each(["number_assign", "number_registry"])(
      "cannot call simetra.%s",
      async (fn) => {
        const client = tx.client()
        await client.query("SAVEPOINT roles")
        try {
          await switchTo(name)
          expect(await attempt(client, `SELECT simetra.${fn}()`)).toMatchObject(
            {
              code: "42501",
              message: `permission denied for function ${fn}`,
            }
          )
        } finally {
          await client.query("ROLLBACK TO SAVEPOINT roles")
        }
      }
    )

    // Роль має право `TRIGGER` на таблицю (її створив власник і дав це право),
    // тож відмову дає саме `EXECUTE` функції, а не право на таблицю, яке
    // перевіряється раніше
    it.each(["number_assign", "number_registry"])(
      "cannot create a trigger on a table it may trigger that names simetra.%s",
      async (fn) => {
        const client = tx.client()
        await client.query("SAVEPOINT roles")
        try {
          await client.query("CREATE TABLE public.forged_target (id integer)")
          await client.query(
            `GRANT TRIGGER ON public.forged_target TO ${roleOf(name)}`
          )
          await switchTo(name)
          expect(
            await attempt(
              client,
              `CREATE TRIGGER forged AFTER INSERT ON forged_target FOR EACH ROW EXECUTE FUNCTION simetra.${fn}()`
            )
          ).toMatchObject({
            code: "42501",
            message: `permission denied for function simetra.${fn}`,
          })
        } finally {
          await client.query("ROLLBACK TO SAVEPOINT roles")
        }
      }
    )
  })
  // Ролі профілю не мають жодного привілею на службові таблиці й
  // `EXECUTE` функцій обслуговування: їх кличе лише власник. Перевіряються
  // і каталог привілеїв за кожним типом, і сам виклик під роллю.
  describe.each([
    ["command", PLATFORM_ROLES.command],
    ["request", PROVIDER_API_ROLES[testProvider()].user],
    ["anonymous", PROVIDER_API_ROLES[testProvider()].anonymous],
  ] as const)(
    "I1: the %s role and the maintenance of numbering",
    (kind, role) => {
      it.each(["simetra.number_counters", "simetra.numbers"])(
        "has no privilege on %s",
        async (table) => {
          const { rows } = await tx.client().query<{ privilege: string }>(
            `SELECT p AS privilege FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) AS p
           WHERE has_table_privilege($1, $2, p)`,
            [role, table]
          )
          expect(rows).toEqual([])
        }
      )

      it.each([
        ["simetra.number_counter_reseed(uuid, uuid)", "(gen_random_uuid())"],
      ])("cannot execute %s", async (signature, args) => {
        const client = tx.client()
        expect(
          (
            await client.query<{ ok: boolean }>(
              "SELECT has_function_privilege($1, $2, 'EXECUTE') AS ok",
              [role, signature]
            )
          ).rows[0]!.ok
        ).toBe(false)
        await client.query("SAVEPOINT roles")
        try {
          await switchTo(kind)
          const name = signature.slice(0, signature.indexOf("("))
          expect(
            await attempt(client, `SELECT * FROM ${name}${args}`)
          ).toMatchObject({ code: "42501" })
        } finally {
          await client.query("ROLLBACK TO SAVEPOINT roles")
        }
      })
    }
  )
})
