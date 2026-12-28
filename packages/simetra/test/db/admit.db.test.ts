import { randomUUID } from "node:crypto"
import type pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { CommandContext } from "simetra/model"
import { compileWithCodeNames } from "../../src/compiler/__tests__/fixtures/name-scope"
import {
  VARIANTS,
  VARIANTS_FILE,
  VARIANTS_TABLE,
  personalVariants,
} from "../../src/compiler/__tests__/fixtures/personal-variants"
import {
  EVERYONE_ID,
  GLOBAL_FULL_ID,
  ORG_KIND_ID,
  PROJECT_TICKET_WRITER_ID,
  ROLE_FILE,
  TENANT_OPERATOR_ID,
  TENANT_OWNER_ID,
  TICKET_TABLE,
  TICKET_TARGETS_READER_ID,
  commandCoreLayer,
  compileRights,
  grant,
  policyDomain,
  role,
  tenantOperator,
  tenantSelfService,
  ticketTree,
  unmarkedOrgScope,
  withSql,
  writeRoles,
} from "../../src/compiler/__tests__/fixtures/rights"
import { signUp } from "./auth"
import {
  asRole,
  asStackSuperuser,
  claimsFor,
  commandAs,
  type Refusal,
} from "./connection"
import {
  COMMAND_CORE_MEMBERS,
  assignmentRow,
  deploy,
  describeTransaction,
  insert,
  profileLayer,
  seedCommandCore,
  type Seed,
} from "./rights-seed"

/**
 * `<t>_admit` на справжньому Postgres: право до першого рядка коду застосунку.
 * Рівень DB, бо відповідь складають множини прав, межа тенанта й політики
 * читання разом. Повного гранту роль команд тут не дістає: функція виконується
 * з її власними правами, і нестача гранту — теж дефект.
 *
 * Кожен виклик іде в транзакції лише для читання й без контексту команди: у
 * такому режимі її й кличе заповнення.
 */

/** Одна відмова на всі причини: літерал, а не стала генератора. */
const NO_RIGHT: Refusal = {
  code: "42501",
  message: "command.forbidden",
  detail: "no-right",
}
const ADMITTED = "admitted"

type Outcome = typeof ADMITTED | Refusal

interface Call {
  table: string
  action: string | null
  id?: string | null
  scope?: string | null
  /** Сире налаштування контексту; типово його немає зовсім. */
  context?: string
}

async function admit(
  client: pg.Client,
  claims: Record<string, unknown>,
  { table, action, id = null, scope = null, context }: Call
): Promise<Outcome> {
  await client.query("SAVEPOINT admit")
  try {
    await client.query("SET TRANSACTION READ ONLY")
    const result = await commandAs(
      client,
      claims,
      context,
      `SELECT public.${table}_admit($1, $2, $3) AS result, current_setting('transaction_read_only') AS read_only`,
      { params: [action, id, scope] }
    )
    if (!("rows" in result)) return result
    // Успіх не несе даних, а транзакція справді була лише для читання
    expect(result.rows).toEqual([{ result: "", read_only: "on" }])
    return ADMITTED
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT admit")
  }
}

/** План `plpgsql_check` усіх тіл допуску; розширення ставить суперкористувач. */
async function bodyErrors(client: pg.Client) {
  await asStackSuperuser(client, () =>
    client.query(
      "CREATE EXTENSION IF NOT EXISTS plpgsql_check SCHEMA extensions"
    )
  )
  const { rows } = await client.query<{ name: string; errors: string[] }>(
    `SELECT p.proname AS name,
            ARRAY(SELECT c.message FROM extensions.plpgsql_check_function_tb(p.oid::regprocedure) c WHERE c.level = 'error') AS errors
       FROM pg_proc p
      WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE '%\\_admit'
      ORDER BY p.proname`
  )
  return {
    names: rows.map((r) => r.name),
    failed: rows.filter((r) => r.errors.length > 0),
  }
}

/** Ключ засіву: невідомий дав би `NULL` — і зелений кейс без причини. */
const keyOf = (ids: Seed) => (name: string) => {
  const id = ids[name]
  if (id === undefined) throw new Error(`unknown seed key ${name}`)
  return id
}

describe("<t>_admit of scoped objects", () => {
  const tx = describeTransaction()
  const ids: Seed = {}
  const key = keyOf(ids)
  const claims = (user: string) => claimsFor("user", key(user))
  const call = (user: string, options: Call) =>
    admit(tx.client(), claims(user), options)
  const create = (user: string, scope: string | null) =>
    call(user, { table: TICKET_TABLE, action: "create", scope })
  const onRow = (user: string, action: string, id: string) =>
    call(user, { table: TICKET_TABLE, action, id })

  beforeAll(async () => {
    const scope = unmarkedOrgScope()
    const result = await compileWithCodeNames(
      withSql(
        policyDomain(
          writeRoles(),
          commandCoreLayer(),
          ticketTree(),
          scope.layer,
          profileLayer()
        ),
        scope
      )
    )
    expect(result.diagnostics).toEqual([])
    const client = await tx.open()
    await deploy(client, result.model!)
    Object.assign(ids, await seedCommandCore(client))

    const member = async (
      user: string,
      org: string,
      assignment: Parameters<typeof assignmentRow>[1]
    ) => {
      const id = (ids[`${user}@${org}`] = randomUUID())
      await insert(client, "org_member", {
        id,
        org_id: key(org),
        user_id: key(user),
      })
      await insert(client, "org_role_assignments", {
        org_id: key(org),
        ...assignmentRow(id, assignment),
      })
    }
    for (const user of ["solo", "both", "stranger"])
      ids[user] = await signUp(client)
    // `solo` має лише контейнерну роль: читання контейнера дає вона сама.
    // `both` у B бачить проєкти, але створювати там не може.
    const inP1 = {
      archetype: PROJECT_TICKET_WRITER_ID,
      container: key("P1"),
    }
    await member("solo", "A", inP1)
    await member("both", "A", inP1)
    await member("both", "B", { archetype: TICKET_TARGETS_READER_ID })
  }, 120_000)

  afterAll(() => tx.close())

  it("every body passes plpgsql_check", async () => {
    const { names, failed } = await bodyErrors(tx.client())
    expect(names).toEqual(
      expect.arrayContaining(["project_admit", "task_admit", "ticket_admit"])
    )
    expect(failed).toEqual([])
  })

  it.each([
    ["any", "tw"],
    ["own, no owner given yet", "to"],
    ["a dimension, no value given yet", "tr"],
    ["a container of the scope", "tp"],
    ["a container and no other role", "solo"],
  ])("create: the right in one extent is enough: %s", async (_, user) => {
    expect(await create(user, key("A"))).toBe(ADMITTED)
  })

  it("create: a role that only reads is refused", async () => {
    expect(await onRow("rd", "read", key("K1"))).toBe(ADMITTED)
    expect(await create("rd", key("A"))).toEqual(NO_RIGHT)
  })

  it("create: a container role of one tenant does not open another tenant of the same person", async () => {
    // Стан: B — теж скоуп людини, і контейнер B вона бачить. Відмовити може
    // лише те, що контейнер з правом належить A.
    expect(
      await commandAs(
        tx.client(),
        claims("both"),
        undefined,
        "SELECT $1 IN (SELECT simetra.rights_scope_set($3)::text) AS mine, EXISTS (SELECT 1 FROM public.project WHERE id = $2) AS seen",
        { params: [key("B"), key("PB"), ORG_KIND_ID] }
      )
    ).toEqual({ rows: [{ mine: true, seen: true }] })
    expect(await create("both", key("A"))).toBe(ADMITTED)
    expect(await create("both", key("B"))).toEqual(NO_RIGHT)
  })

  it("create: a foreign, an unknown and an absent scope are one refusal", async () => {
    for (const scope of [key("B"), randomUUID(), null])
      expect.soft(await create("tw", scope), String(scope)).toEqual(NO_RIGHT)
    expect(await create("stranger", key("A"))).toEqual(NO_RIGHT)
  })

  it("create: a taken key does not change the answer", async () => {
    for (const id of [key("K1"), key("KB"), randomUUID()])
      expect
        .soft(
          await call("tw", {
            table: TICKET_TABLE,
            action: "create",
            id,
            scope: key("A"),
          }),
          id
        )
        .toBe(ADMITTED)
  })

  it("create: the tenant boundary holds when the right in the scope remains", async () => {
    const client = tx.client()
    await client.query("SAVEPOINT marked")
    try {
      await client.query(
        "UPDATE public.organization SET deletion_mark = true WHERE id = $1",
        [key("A")]
      )
      // Стан: скоуп зник з множини межі, а право в ньому лишилось.
      expect(
        await commandAs(
          client,
          claims("tw"),
          undefined,
          `SELECT $1 IN (SELECT simetra.rights_any('create', '${TICKET_TABLE}')::text) AS held`,
          { params: [key("A")] }
        )
      ).toEqual({ rows: [{ held: true }] })
      expect(await create("tw", key("A"))).toEqual(NO_RIGHT)
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT marked")
    }
  })

  it("update: judges the row; a visible row without the right is refused", async () => {
    expect(await onRow("tw", "update", key("K1"))).toBe(ADMITTED)
    expect(await onRow("to", "update", key("K2"))).toBe(ADMITTED)
    expect(await onRow("tr", "update", key("KR"))).toBe(ADMITTED)
    expect(await onRow("tp", "update", key("KR"))).toBe(ADMITTED)

    expect(await onRow("rd", "read", key("K1"))).toBe(ADMITTED)
    expect(await onRow("rd", "update", key("K1"))).toEqual(NO_RIGHT)
  })

  it.each(["update", "read"])(
    "%s: a hidden, a foreign, an unknown and an absent row are one refusal",
    async (action) => {
      expect(await onRow("tw", action, key("K1"))).toBe(ADMITTED)
      for (const id of [key("KB"), randomUUID(), null])
        expect
          .soft(await onRow("tw", action, id!), String(id))
          .toEqual(NO_RIGHT)
      // Свій тенант, але чужий рядок: `to` судить власність.
      expect(await onRow("to", action, key("K1"))).toEqual(NO_RIGHT)
    }
  )

  it("read: a document as a source is judged by its own right", async () => {
    const read = (user: string, id: string) =>
      call(user, { table: "task", action: "read", id })
    expect(await read("tw", key("TO"))).toBe(ADMITTED)
    expect(await read("tb", key("TO"))).toEqual(NO_RIGHT)
    expect(await read("tb", randomUUID())).toEqual(NO_RIGHT)
  })

  it.each([null, "", "CREATE", "markDeletion", "post", "unknown"])(
    "the action %j is refused like a missing right",
    async (action) => {
      const options = { id: key("K1"), scope: key("A") }
      for (const known of ["create", "update", "read"])
        expect(
          await call("tw", { table: TICKET_TABLE, action: known, ...options })
        ).toBe(ADMITTED)
      expect(
        await call("tw", { table: TICKET_TABLE, action, ...options })
      ).toEqual(NO_RIGHT)
    }
  )

  it("an empty command context does not matter", async () => {
    const options = { table: TICKET_TABLE, id: key("K1"), scope: key("A") }
    for (const action of ["create", "update", "read"]) {
      expect
        .soft(await call("tw", { ...options, action, context: "" }), action)
        .toBe(ADMITTED)
      expect
        .soft(await call("tb", { ...options, action, context: "" }), action)
        .toEqual(NO_RIGHT)
    }
  })

  it("is closed to the API role", async () => {
    const client = tx.client()
    await client.query("SAVEPOINT api_role")
    try {
      await asRole(client, "user", claims("tw"))
      await expect(
        client.query("SELECT public.ticket_admit('create', NULL, $1)", [
          key("A"),
        ])
      ).rejects.toMatchObject({
        code: "42501",
        message: "permission denied for function ticket_admit",
      })
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT api_role")
    }
  })

  it("admits everyone whose create the save kernel accepts", async () => {
    // Носії, за якими ядро може пустити: без жодного, свій виконавець, свій
    // регіон, свій контейнер.
    const carriers = (user: string, org: string) => [
      {},
      { assignee_id: key(`${user}@${org}`) },
      ...(org === "A"
        ? [{ region_id: key("r1") }, { project_id: key("P1") }]
        : []),
    ]
    const points = COMMAND_CORE_MEMBERS.flatMap(([user, org]) =>
      ["A", "B"].flatMap((scope) =>
        carriers(user, org).map((carrier) => ({ user, scope, carrier }))
      )
    )
    const seen = { both: 0, admitOnly: 0, neither: 0 }
    for (const { user, scope, carrier } of points) {
      const id = randomUUID()
      const context: CommandContext = {
        action: "create",
        object: TICKET_TABLE,
        root: id,
      }
      const saved = await commandAs(
        tx.client(),
        claims(user),
        context,
        "SELECT public.ticket_save($1::jsonb, NULL::bigint, NULL::jsonb)",
        { params: [JSON.stringify({ id, org_id: key(scope), ...carrier })] }
      )
      if (!("rows" in saved)) expect(saved).toEqual(NO_RIGHT)
      const admitted = (await create(user, key(scope))) === ADMITTED
      const label = `${user} ${scope} ${Object.keys(carrier).join()}`
      if ("rows" in saved) expect.soft(admitted, label).toBe(true)
      if (admitted) seen["rows" in saved ? "both" : "admitOnly"]++
      else seen.neither++
    }
    // Сітка бачить усі три випадки, інакше рівність нічого б не довела.
    expect(Math.min(...Object.values(seen))).toBeGreaterThan(0)
  })
})

describe("<t>_admit of scope roots and unscoped objects", () => {
  const tx = describeTransaction()
  const ids: Seed = {}
  const key = keyOf(ids)
  const claims = (user: string) => claimsFor("user", key(user))
  const call = (
    user: string,
    options: Call,
    extra: Record<string, unknown> = {}
  ) => admit(tx.client(), { ...claims(user), ...extra }, options)

  beforeAll(async () => {
    // Без колонок з іменами коду: файл ролі власних реквізитів не має.
    const result = await compileRights(
      policyDomain(
        tenantSelfService(),
        tenantOperator(),
        {
          [VARIANTS_FILE]: personalVariants(),
          [ROLE_FILE("Everyone")]: role(EVERYONE_ID, "Everyone", "everyUser", {
            grants: [
              grant(
                [VARIANTS],
                ["read", "create", "update", "markDeletion"],
                "own"
              ),
            ],
          }),
        },
        profileLayer()
      )
    )
    expect(result.diagnostics).toEqual([])
    const client = await tx.open()
    await deploy(client, result.model!)
    for (const user of ["founder", "owner", "operator", "full"])
      ids[user] = await signUp(client)
    ids.T = randomUUID()
    ids["owner@T"] = randomUUID()
    await insert(client, "organization", { id: ids.T })
    await insert(client, "org_member", {
      id: ids["owner@T"],
      org_id: ids.T,
      user_id: ids.owner,
    })
    await insert(client, "org_role_assignments", {
      org_id: ids.T,
      ...assignmentRow(ids["owner@T"], { archetype: TENANT_OWNER_ID }),
    })
    for (const [user, archetype] of [
      ["operator", TENANT_OPERATOR_ID],
      ["full", GLOBAL_FULL_ID],
    ] as const)
      await insert(
        client,
        "global_role_assignments",
        assignmentRow(key(user), { archetype })
      )
  }, 120_000)

  afterAll(() => tx.close())

  it("every body passes plpgsql_check", async () => {
    const { names, failed } = await bodyErrors(tx.client())
    expect(names).toEqual(
      expect.arrayContaining(["branch_admit", "organization_admit"])
    )
    expect(failed).toEqual([])
  })

  it("a scope root: the right to create it, without a scope and without the author condition", async () => {
    const root = { table: "branch", action: "create" }
    expect(await call("operator", root)).toBe(ADMITTED)
    expect(await call("founder", root)).toEqual(NO_RIGHT)
    // Повні права в одному тенанті кореня іншого виду не дають.
    expect(await call("owner", root)).toEqual(NO_RIGHT)
    // `create@own` кореня: автора ще немає, судить його ядро.
    expect(
      await call("founder", { table: "organization", action: "create" })
    ).toBe(ADMITTED)
  })

  it("a scope root: an actor pinned to a scope creates none", async () => {
    const root = { table: "branch", action: "create" }
    expect(await call("operator", root)).toBe(ADMITTED)
    expect(await call("operator", root, { pin: key("T") })).toEqual(NO_RIGHT)
  })

  it("role assignments are created under administerRights, as in the kernel", async () => {
    const assignment = {
      table: "org_role_assignments",
      action: "create",
      scope: key("T"),
    }
    expect(await call("owner", assignment)).toBe(ADMITTED)
    expect(await call("founder", assignment)).toEqual(NO_RIGHT)
  })

  it("an object without the action refuses it even to full access", async () => {
    // Рядок користувача створює провізія, тож дії `create` в об'єкта немає.
    const row = { table: "users", id: key("full") }
    expect(await call("full", { ...row, action: "update" })).toBe(ADMITTED)
    expect(await call("full", { ...row, action: "create" })).toEqual(NO_RIGHT)
  })

  it("an object closed to the agent refuses its create", async () => {
    const variant = { table: VARIANTS_TABLE, action: "create" }
    expect(await call("founder", variant)).toBe(ADMITTED)
    expect(await call("founder", variant, { act: { sub: "agent" } })).toEqual(
      NO_RIGHT
    )
  })
})
