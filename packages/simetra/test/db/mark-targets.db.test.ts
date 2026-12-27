import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  COMMAND_CORE_ERRORS,
  COMMAND_SETTING,
  PLATFORM_ROLES,
  SESSION_CLAIMS_SETTING,
  type CommandContext,
} from "simetra/model"
import {
  AREA_ROLE_ID,
  DEAL_ID,
  LINE_ID,
  MARK_ALL_ROLE_ID,
  MARK_OWN_DEALS_ROLE_ID,
  MARK_TARGETS_ONLY_ROLE_ID,
  PARTY_ID,
  PLOT_ID,
  SITE_ROLE_ID,
  markPropagationLayer,
} from "../../src/compiler/__tests__/fixtures/mark-propagation"
import { compileWithCodeNames } from "../../src/compiler/__tests__/fixtures/name-scope"
import { policyDomain } from "../../src/compiler/__tests__/fixtures/rights"
import { signUp } from "./auth"
import {
  asRole,
  asStackSuperuser,
  claimsFor,
  commandAs,
  restoreOwnerRole,
  setLocalSetting,
  type Refusal,
} from "./connection"
import {
  assignmentRow,
  deploy,
  describeTransaction,
  inMaintenance,
  insert,
  profileLayer,
  type Assignment,
  type Seed,
} from "./rights-seed"

/**
 * `<t>_mark_targets` і ядро позначки на справжньому Postgres
 * (`docs/architecture/write-core.md` «Поширення позначки»). Функція йде повз RLS, тож права й межу
 * тенанта тримає лише її тіло, а чи виконується воно й що бачить — вирішує
 * Postgres. Кличеться напряму: через `run` ту саму `subordinate` дала б і
 * фаза цілі, тож зелений кейс про саму функцію нічого не довів би. Відмову
 * звіряємо за `MESSAGE` і `DETAIL`: `42501` дають кілька запобіжників.
 */

const E = COMMAND_CORE_ERRORS
const refusal = (
  e: { errcode: string; message: string },
  detail: string
): Refusal => ({ code: e.errcode, message: e.message, detail })
const SUBORDINATE = refusal(E.forbidden, "subordinate")
const NO_RIGHT = refusal(E.forbidden, "no-right")
const TOO_MANY = refusal(E.invalid, "subordinates-too-many")
const CONTEXT = refusal(E.context, "phase")

interface Row {
  object: string
  key: string
}

describe("<t>_mark_targets", () => {
  const tx = describeTransaction()
  const ids: Seed = {}
  const key = (name: string) => {
    // Невідомий ключ дав би `NULL` замість id — і зелений кейс без причини
    const id = ids[name]
    if (id === undefined) throw new Error(`unknown seed key ${name}`)
    return id
  }

  beforeAll(async () => {
    const result = await compileWithCodeNames(
      policyDomain(markPropagationLayer(), profileLayer())
    )
    expect(result.diagnostics).toEqual([])
    const client = await tx.open()
    await deploy(client, result.model!)
    const create = async (
      name: string,
      table: string,
      values: Record<string, unknown> = {}
    ) => {
      ids[name] ??= randomUUID()
      await insert(client, table, { id: ids[name], ...values })
    }
    await create("A", "organization")
    await create("B", "organization")
    await create("S1", "site", { org_id: ids.A })
    const member = async (user: string, ...assignments: Assignment[]) => {
      ids[user] = await signUp(client)
      await create(`${user}@A`, "org_member", {
        org_id: ids.A,
        user_id: ids[user],
      })
      for (const assignment of assignments)
        await insert(client, "org_role_assignments", {
          org_id: ids.A,
          ...assignmentRow(key(`${user}@A`), assignment),
        })
    }
    await member("all", { archetype: MARK_ALL_ROLE_ID })
    await member("own", { archetype: MARK_OWN_DEALS_ROLE_ID })
    await member("targets", { archetype: MARK_TARGETS_ONLY_ROLE_ID })
    await member("keeper", { archetype: SITE_ROLE_ID, container: key("S1") })
    await insert(
      client,
      "global_role_assignments",
      assignmentRow(key("keeper"), { archetype: AREA_ROLE_ID })
    )

    const A = { org_id: ids.A }
    const under = (owner: string) => ({
      ...A,
      owner_type: "party",
      owner_id: key(owner),
    })
    // G → (G1, G2 позначена → G3); G1 → d1 → d2 → l1. Усі угоди — свої для `own`.
    const mine = { assignee_id: ids["own@A"] }
    const group = { ...A, is_folder: true }
    await create("G", "party", group)
    await create("G1", "party", { ...group, parent_id: ids.G })
    await create("G2", "party", {
      ...group,
      parent_id: ids.G,
      deletion_mark: true,
    })
    await create("G3", "party", { ...group, parent_id: ids.G2 })
    await create("d1", "deal", { ...under("G1"), ...mine })
    await create("d2", "deal", {
      ...under("G1"),
      ...mine,
      parent_id: ids.d1,
    })
    await create("l1", "aline", { ...A, owner_id: ids.d2 })
    // Постачальник з тим самим id, що й група: його угода групі не підлегла.
    ids.V = key("G1")
    await create("V", "vendor", A)
    await create("dV", "deal", { ...A, owner_type: "vendor", owner_id: ids.V })
    // H → H1 і чужа для `own` угода dX.
    await create("H", "party", group)
    await create("H1", "party", { ...group, parent_id: ids.H })
    await create("dX", "deal", { ...under("H"), assignee_id: ids["all@A"] })
    // Нескоуплений корінь з ділянкою в контейнері S1.
    await create("R", "area")
    await create("p1", "plot", { ...A, owner_id: ids.R, site_id: ids.S1 })
  }, 120_000)

  afterAll(() => tx.close())

  const claims = (user: string) => claimsFor("user", key(user))
  const markOf = (table: string, root: string): CommandContext => ({
    action: "markDeletion",
    object: table,
    root: key(root),
  })
  const TARGETS = (table: string) =>
    `SELECT object::text, key::text FROM public.${table}_mark_targets($1, $2, $3)`

  /** Рядки переліку в його порядку чи відмова. */
  const targets = async (
    user: string,
    table: string,
    root: string,
    options: {
      mark?: boolean
      limit?: number | null
      context?: CommandContext | null
    } = {}
  ): Promise<Row[] | Refusal> => {
    const { mark = true, limit = 100, context = markOf(table, root) } = options
    const result = await commandAs<Row>(
      tx.client(),
      claims(user),
      context ?? undefined,
      TARGETS(table),
      { params: [key(root), mark, limit] }
    )
    return "rows" in result ? result.rows : result
  }
  const rows = (object: string, ...names: string[]): Row[] =>
    names
      .map(key)
      .sort()
      .map((id) => ({ object, key: id }))

  /** Ядро позначки: рядок відповіді чи відмова. */
  const mark = async (
    user: string,
    table: string,
    root: string,
    version: string | null
  ): Promise<unknown> => {
    const result = await commandAs<{ r: string }>(
      tx.client(),
      claims(user),
      markOf(table, root),
      `SELECT public.${table}_mark_deletion($1, $2, true) AS r`,
      { params: [key(root), version] }
    )
    return "rows" in result ? JSON.parse(result.rows[0]!.r) : result
  }
  const versionOf = async (table: string, name: string) =>
    (
      await tx
        .client()
        .query<{ v: string }>(
          `SELECT version::text AS v FROM public.${table} WHERE id = $1`,
          [key(name)]
        )
    ).rows[0]!.v

  // План `plpgsql_check` цих тіл не запускає (`FIXED_BODY`). Розширення
  // ставить лише суперкористувач.
  it("every shape of the body passes plpgsql_check", async () => {
    const client = tx.client()
    await asStackSuperuser(client, () =>
      client.query(
        "CREATE EXTENSION IF NOT EXISTS plpgsql_check SCHEMA extensions"
      )
    )
    for (const fn of ["mark_targets", "mark_deletion"]) {
      const args =
        fn === "mark_targets"
          ? "uuid, boolean, integer"
          : "uuid, bigint, boolean"
      for (const table of ["party", "vendor", "deal", "area"]) {
        const { rows: found } = await client.query(
          "SELECT level, message FROM extensions.plpgsql_check_function_tb($1::regprocedure) WHERE level = 'error'",
          [`public.${table}_${fn}(${args})`]
        )
        expect.soft(found, `${table}_${fn}`).toEqual([])
      }
    }
  })

  // Обхід іде крізь уже позначену G2, а пара власника відрізняє
  // постачальника з id групи.
  it("lists the subordinate rows whose mark differs, in the project order", async () => {
    expect(await targets("all", "party", "G")).toEqual([
      ...rows(PARTY_ID, "G1", "G3"),
      ...rows(DEAL_ID, "d1", "d2"),
      ...rows(LINE_ID, "l1"),
    ])
    expect(await targets("all", "party", "G", { mark: false })).toEqual(
      rows(PARTY_ID, "G2")
    )
    expect(await targets("all", "vendor", "V")).toEqual(rows(DEAL_ID, "dV"))
  })

  it("a target without the right is subordinate, also over the limit", async () => {
    // Стан: право на сам корінь і на свої угоди є, а dX — чужа.
    expect(
      await mark("own", "party", "H", await versionOf("party", "H"))
    ).toMatchObject({ id: key("H"), deletion_mark: true })
    expect(await targets("own", "party", "G")).toHaveLength(5)
    expect(await targets("all", "party", "H")).toHaveLength(2)

    expect(await targets("own", "party", "H")).toEqual(SUBORDINATE)
    expect(await targets("own", "party", "H", { limit: 1 })).toEqual(
      SUBORDINATE
    )
  })

  it("the limit counts every target; NULL is a refusal", async () => {
    expect(await targets("all", "party", "G", { limit: 5 })).toHaveLength(5)
    expect(await targets("all", "party", "G", { limit: 4 })).toEqual(TOO_MANY)
    expect(await targets("all", "party", "G", { limit: null })).toEqual(
      TOO_MANY
    )
  })

  it("is closed to the API role, even with every right and the context", async () => {
    // Контекст стоїть: без нього роль API зупинив би і він.
    const client = tx.client()
    await client.query("SAVEPOINT api_role")
    try {
      await setLocalSetting(
        client,
        COMMAND_SETTING,
        JSON.stringify(markOf("party", "G"))
      )
      await asRole(client, "user", claims("all"))
      await expect(
        client.query(TARGETS("party"), [key("G"), true, 100])
      ).rejects.toMatchObject({
        code: "42501",
        message: "permission denied for function party_mark_targets",
      })
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT api_role")
    }
  })

  it("refuses the call without a context", async () => {
    // Немає жодного контексту — відмовляє вже його читач.
    expect(await targets("all", "party", "G", { context: null })).toEqual(
      refusal(E.context, "missing")
    )
  })

  it.each<[string, () => CommandContext]>([
    ["markDeletion of another root", () => markOf("party", "H")],
    [
      "update of this root",
      () => ({ ...markOf("party", "G"), action: "update" }),
    ],
    [
      "this id under another object",
      () => ({ ...markOf("party", "G"), object: "vendor" }),
    ],
  ])("refuses the call with %s", async (_, context) => {
    expect(await targets("all", "party", "G", { context: context() })).toEqual(
      CONTEXT
    )
  })

  it("the right to every target does not replace the right to the root", async () => {
    // Стан: під H для прав на цілі досить угоди, тож група H1 тут зайва.
    const client = tx.client()
    await client.query("SAVEPOINT leaf")
    try {
      await client.query("DELETE FROM public.party WHERE id = $1", [key("H1")])
      expect(await targets("all", "party", "H")).toEqual(rows(DEAL_ID, "dX"))
      expect(
        await mark("targets", "deal", "dX", await versionOf("deal", "dX"))
      ).toMatchObject({ id: key("dX"), deletion_mark: true })
      expect(await targets("targets", "party", "H")).toEqual(NO_RIGHT)
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT leaf")
    }
  })

  // Видимість дає `publicRead`, а не роль: читати ціль актор може, позначити —
  // ні.
  it("a target the user can read but not mark is subordinate", async () => {
    const client = tx.client()
    await client.query("SAVEPOINT readable")
    try {
      ids.R2 = randomUUID()
      ids.poster = randomUUID()
      await insert(client, "area", { id: ids.R2 })
      await insert(client, "poster", {
        id: ids.poster,
        org_id: ids.A,
        owner_id: ids.R2,
      })
      // Стан: команда бачить рядок.
      expect(
        await commandAs(
          client,
          claims("keeper"),
          markOf("area", "R2"),
          "SELECT id::text FROM public.poster WHERE id = $1",
          { params: [ids.poster] }
        )
      ).toMatchObject({ rows: [{ id: ids.poster }] })
      expect(await targets("keeper", "area", "R2")).toEqual(SUBORDINATE)
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT readable")
    }
  })

  // Предикат контейнерної ролі скоупу не має. Призначення діє лише в тенанті
  // учасника, тож право на рядок чужого тенанта лишається, коли контейнер
  // перенесли туди вже після того, як транзакція зняла знімок прав актора.
  it("the tenant boundary holds a target the container role still covers", async () => {
    const client = tx.client()
    await client.query("SAVEPOINT boundary")
    try {
      await setLocalSetting(
        client,
        SESSION_CLAIMS_SETTING,
        JSON.stringify(claims("keeper"))
      )
      await setLocalSetting(
        client,
        COMMAND_SETTING,
        JSON.stringify({
          action: "update",
          object: "users",
          root: key("keeper"),
        })
      )
      await client.query(
        "UPDATE public.users SET version = version WHERE false"
      )
      await setLocalSetting(client, COMMAND_SETTING, "")
      expect(await targets("keeper", "area", "R")).toEqual(rows(PLOT_ID, "p1"))

      // Складений FK не дає розвести тенант рядка й контейнера, навіть на мить.
      await inMaintenance(client, async () => {
        for (const sql of [
          "UPDATE public.plot SET site_id = NULL, org_id = $1",
          "UPDATE public.site SET org_id = $1",
        ])
          await client.query(sql, [key("B")])
        await client.query("UPDATE public.plot SET site_id = $1", [key("S1")])
      })
      // Стан: право актора покриває рядок і без межі, а тенант рядка — чужий.
      await setLocalSetting(
        client,
        SESSION_CLAIMS_SETTING,
        JSON.stringify(claims("keeper"))
      )
      await setLocalSetting(
        client,
        COMMAND_SETTING,
        JSON.stringify(markOf("area", "R"))
      )
      await client.query(`SET LOCAL ROLE ${PLATFORM_ROLES.command}`)
      const { rows: state } = await client.query(
        `SELECT ARRAY(SELECT simetra.rights_container('markDeletion', 'plot', 'any', NULL))::text[] AS sites,
                ARRAY(SELECT simetra.rights_container('read', 'plot', 'any', NULL))::text[] AS read,
                ARRAY(SELECT public.org_member_member_scopes())::text[] AS scopes`
      )
      expect(state).toEqual([
        { sites: [key("S1")], read: [key("S1")], scopes: [key("A")] },
      ])
      await restoreOwnerRole(client)

      expect(await targets("keeper", "area", "R")).toEqual(SUBORDINATE)
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT boundary")
    }
  })

  it("a NULL version returns the locked version; a version returns the bare row", async () => {
    const version = await versionOf("deal", "d1")
    expect(await mark("all", "deal", "d1", null)).toEqual({
      row: expect.objectContaining({ id: key("d1"), deletion_mark: true }),
      previousVersion: version,
    })
    const bare = await mark("all", "deal", "d1", version)
    expect(bare).toMatchObject({ id: key("d1"), deletion_mark: true })
    expect(bare).not.toHaveProperty("previousVersion")
    expect(await mark("all", "deal", "d1", "0")).toMatchObject({
      message: E.conflict.message,
      detail: E.conflict.version,
    })
    // `Vendor` ціллю не буває: ні ієрархії, ні власників.
    expect(await mark("all", "vendor", "V", null)).toEqual(
      refusal(E.invalid, "p_expected_version")
    )
  })
})
