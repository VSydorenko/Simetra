import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { PLATFORM_ROLES, ZERO_UUID, type CommandContext } from "simetra/model"
import {
  BULLETIN_TABLE,
  GLOBAL_ADMIN_ID,
  INVITATIONS,
  ORG_KIND_ID,
  RIGHTS_ADMIN_ID,
  ROLE_FILE,
  TASK_WRITER_ID,
  adminRoles,
  compileRights,
  grant,
  objects,
  policyDomain,
  role,
  writeRoles,
  type Layer,
} from "../../src/compiler/__tests__/fixtures/rights"
import { uuid } from "../../src/compiler/__tests__/helpers"
import { signUp } from "./auth"
import {
  claimsFor,
  commandSteps,
  queryAs,
  testRoleFor,
  type CommandStep,
} from "./connection"
import {
  type Seed,
  assignmentRow,
  deploy,
  describeTransaction,
  insert,
  profileLayer,
} from "./rights-seed"
import { withPin } from "./scope-pin.support"

/**
 * Аналіз прав під закріпленням (Р-F1-5, Р-F1-7, И-F1-8): функції `_of`
 * рахують чужі права без закріплення, а B не відкриває закріплений гейт
 * викликача — кейс на кожен рядок таблиці «Виклики `_of`» плану F1. DB-рівень:
 * гейт читає факти актора диспетчером (жива гілка й гілка знімка), а що
 * повернуть функції аналізу під роллю запиту й роллю команд — вирішує Postgres.
 */

const ANNOUNCEMENT_READER_ID = uuid(9891)

/**
 * Роль рівня `org`, що читає нескоуплене `Announcement`: рядки пояснення
 * нескопленого об'єкта несуть права `p_user` з його ролі в B.
 */
const announcementReader = (): Layer => ({
  [ROLE_FILE("AnnouncementReader")]: role(
    ANNOUNCEMENT_READER_ID,
    "AnnouncementReader",
    { scopeKind: "org" },
    {
      grants: [grant(objects(["Document", "Announcement"]), ["read"], "any")],
    }
  ),
})

const ZERO = ZERO_UUID

/**
 * Запис без зміни рядків у джерело фактів (`org_member`) від власника під
 * контекстом команди: тригер знімка знімає факти актора під claims кроку,
 * тож наступний крок гейта читає гілку знімка.
 */
const context = (root: string): CommandContext => ({
  action: "update",
  object: "org_member",
  root,
})
const takeSnapshot = (): CommandStep => ({
  context: context(randomUUID()),
  sql: "UPDATE public.org_member SET org_id = org_id WHERE false",
  asOwner: true,
})

/** Гілка читання: роль запиту, роль команд без знімка й зі знімком. */
const BRANCHES = ["user", "command", "snapshot"] as const
type Branch = (typeof BRANCHES)[number]

describe("the scope pin in the analysis of rights", () => {
  const tx = describeTransaction()
  const ids: Seed = {}
  const key = (name: string) => {
    const id = ids[name]
    // Невідомий ключ дав би `NULL` і порожню відповідь без причини
    if (id === undefined) throw new Error(`unknown seed key ${name}`)
    return id
  }

  beforeAll(async () => {
    const result = await compileRights(
      policyDomain(
        INVITATIONS,
        writeRoles(),
        adminRoles(),
        announcementReader(),
        profileLayer()
      )
    )
    expect(result.diagnostics).toEqual([])
    const client = await tx.open()
    await deploy(client, result.model!)
    for (const user of ["u", "g", "other"]) ids[user] = await signUp(client)
    for (const org of ["A", "B"]) {
      ids[org] = randomUUID()
      await insert(client, "organization", { id: key(org) })
    }
    const join = async (
      user: string,
      org: string,
      archetypes: readonly string[]
    ) => {
      const name = `${user}@${org}`
      ids[name] = randomUUID()
      await insert(client, "org_member", {
        id: key(name),
        org_id: key(org),
        user_id: key(user),
      })
      for (const archetype of archetypes)
        await insert(client, "org_role_assignments", {
          org_id: key(org),
          ...assignmentRow(key(name), { archetype }),
        })
    }
    // `u` — адміністратор прав A і B; лише в B — читач нескопленого
    // `Announcement`. `other` пише задачі в A і B. `g` — глобальний власник
    // (`fullAccess`) і учасник A без ролей.
    await join("u", "A", [RIGHTS_ADMIN_ID])
    await join("u", "B", [RIGHTS_ADMIN_ID, ANNOUNCEMENT_READER_ID])
    await join("other", "A", [TASK_WRITER_ID])
    await join("other", "B", [TASK_WRITER_ID])
    await join("g", "A", [])
    await insert(
      client,
      "global_role_assignments",
      assignmentRow(key("g"), { archetype: GLOBAL_ADMIN_ID })
    )
    for (const org of ["A", "B"]) {
      ids[`t${org}`] = randomUUID()
      await insert(client, "task", {
        id: key(`t${org}`),
        org_id: key(org),
        date: new Date(),
      })
      // `Bulletin` відкритий кожному автентифікованому: видимість викликача
      // його рядок не відсіює, тож B стереже лише гейт.
      ids[`b${org}`] = randomUUID()
      await insert(client, BULLETIN_TABLE, {
        id: key(`b${org}`),
        org_id: key(org),
        text: "note",
      })
      // Рядки журналів скоупу: власник засіву пише їх прямо, як подію
      // скасування запрошення й зміну призначення.
      await client.query(
        "INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member) VALUES ('cancelled', 'deleted', $1, $2, $3)",
        [ORG_KIND_ID, key(org), key(`other@${org}`)]
      )
    }
    ids.ann = randomUUID()
    await insert(client, "announcement", { id: key("ann"), date: new Date() })
    await client.query("SET CONSTRAINTS ALL IMMEDIATE")
    await client.query("SET CONSTRAINTS ALL DEFERRED")
  }, 120_000)
  afterAll(() => tx.close())

  /**
   * Скільки рядків повертає `sql` від імені `caller` за закріпленням `pin`
   * гілкою `branch`; відмова — її код.
   */
  const count = async (
    branch: Branch,
    caller: string,
    pin: string | undefined,
    sql: string,
    params: unknown[]
  ): Promise<number | string> => {
    const claims = withPin(
      claimsFor("user", key(caller)),
      pin === undefined ? pin : key(pin)
    )
    if (branch === "user") {
      const result = await queryAs(tx.client(), "user", claims, sql, params)
      return "rows" in result ? result.rows.length : result.code
    }
    const steps: CommandStep[] = [
      ...(branch === "snapshot" ? [takeSnapshot()] : []),
      { sql, params },
    ]
    const { completed, refusal } = await commandSteps(
      tx.client(),
      claims,
      steps
    )
    if (refusal !== undefined) return refusal.code
    return (completed.at(-1) as { rowCount: number }).rowCount
  }

  /**
   * Кейс: виклик від імені `caller`; `withoutPin` — чи непорожній він без
   * claim, `pinned` — під закріпленням за A (контроль непорожньої A).
   */
  interface Case {
    name: string
    caller: string
    sql: string
    params: () => unknown[]
    withoutPin: boolean
    pinned: boolean
  }

  /** Рядок таблиці «Виклики `_of`»: B — порожньо під закріпленням за A. */
  const tableRows = (): Case[] => [
    {
      name: "rights_member: other in B",
      caller: "u",
      sql: "SELECT * FROM simetra.rights_member($1, $2, $3)",
      params: () => [ORG_KIND_ID, key("B"), key("other@B")],
      withoutPin: true,
      pinned: false,
    },
    {
      name: "rights_member: other in A",
      caller: "u",
      sql: "SELECT * FROM simetra.rights_member($1, $2, $3)",
      params: () => [ORG_KIND_ID, key("A"), key("other@A")],
      withoutPin: true,
      pinned: true,
    },
    {
      name: "rights_who: B",
      caller: "u",
      sql: "SELECT * FROM simetra.rights_who('read', 'task', $1, $2)",
      params: () => [ORG_KIND_ID, key("B")],
      withoutPin: true,
      pinned: false,
    },
    {
      name: "rights_who: A",
      caller: "u",
      sql: "SELECT * FROM simetra.rights_who('read', 'task', $1, $2)",
      params: () => [ORG_KIND_ID, key("A")],
      withoutPin: true,
      pinned: true,
    },
    {
      name: "rights_journal_of: B",
      caller: "u",
      sql: "SELECT * FROM simetra.rights_journal_of($1, $2, 100)",
      params: () => [ORG_KIND_ID, key("B")],
      withoutPin: true,
      pinned: false,
    },
    {
      name: "rights_journal_of: A",
      caller: "u",
      sql: "SELECT * FROM simetra.rights_journal_of($1, $2, 100)",
      params: () => [ORG_KIND_ID, key("A")],
      withoutPin: true,
      pinned: true,
    },
    {
      name: "invitation_journal_of: B",
      caller: "u",
      sql: "SELECT * FROM simetra.invitation_journal_of($1, $2)",
      params: () => [ORG_KIND_ID, key("B")],
      withoutPin: true,
      pinned: false,
    },
    {
      name: "invitation_journal_of: A",
      caller: "u",
      sql: "SELECT * FROM simetra.invitation_journal_of($1, $2)",
      params: () => [ORG_KIND_ID, key("A")],
      withoutPin: true,
      pinned: true,
    },
    {
      name: "rights_explain: task of B for other",
      caller: "u",
      sql: "SELECT * FROM simetra.rights_explain('task', $1, $2)",
      params: () => [key("tB"), key("other")],
      withoutPin: true,
      pinned: false,
    },
    {
      name: "rights_explain: task of B for self",
      caller: "u",
      sql: "SELECT * FROM simetra.rights_explain('task', $1, $2)",
      params: () => [key("tB"), key("u")],
      withoutPin: true,
      pinned: false,
    },
    {
      name: "rights_explain: public bulletin of B for other",
      caller: "u",
      sql: `SELECT * FROM simetra.rights_explain('${BULLETIN_TABLE}', $1, $2)`,
      params: () => [key("bB"), key("other")],
      withoutPin: true,
      pinned: false,
    },
    {
      name: "rights_explain: public bulletin of B for self",
      caller: "u",
      sql: `SELECT * FROM simetra.rights_explain('${BULLETIN_TABLE}', $1, $2)`,
      params: () => [key("bB"), key("u")],
      withoutPin: true,
      pinned: false,
    },
    {
      name: "rights_explain: task of A for other",
      caller: "u",
      sql: "SELECT * FROM simetra.rights_explain('task', $1, $2)",
      params: () => [key("tA"), key("other")],
      withoutPin: true,
      pinned: true,
    },
  ]

  /** Р-F1-7: глобальний запит закріпленого глобального адміністратора. */
  const globalRows = (): Case[] => [
    {
      name: "rights_explain: unscoped announcement for u",
      caller: "g",
      sql: "SELECT * FROM simetra.rights_explain('announcement', $1, $2)",
      params: () => [key("ann"), key("u")],
      withoutPin: true,
      pinned: false,
    },
    {
      name: "rights_member: global u",
      caller: "g",
      sql: "SELECT * FROM simetra.rights_member($1, $2, $3)",
      params: () => [ZERO, ZERO, key("u")],
      withoutPin: true,
      pinned: false,
    },
    {
      name: "rights_who: global",
      caller: "g",
      // Нескоуплений об'єкт: глобальний власник `fullAccess` має на ньому
      // рядок глобального рівня.
      sql: "SELECT * FROM simetra.rights_who('read', 'announcement', $1, $2)",
      params: () => [ZERO, ZERO],
      withoutPin: true,
      pinned: false,
    },
  ]

  /** Кожен кейс кожною гілкою: без claim і під закріпленням за A. */
  const run = async (cases: readonly Case[]) => {
    const actual: [string, Branch, string, boolean | string][] = []
    const expected: typeof actual = []
    for (const c of cases)
      for (const branch of BRANCHES)
        for (const pin of [undefined, "A"] as const) {
          const n = await count(branch, c.caller, pin, c.sql, c.params())
          const tag = pin ?? "none"
          actual.push([c.name, branch, tag, typeof n === "number" ? n > 0 : n])
          expected.push([
            c.name,
            branch,
            tag,
            pin === undefined ? c.withoutPin : c.pinned,
          ])
        }
    expect(actual).toEqual(expected)
  }

  it("an administrator of A and B pinned at A gets nothing of B from each analysis call (И-F1-8)", async () => {
    await run(tableRows())
  })

  it("a global administrator pinned at A gets nothing from a global request (Р-F1-7)", async () => {
    await run(globalRows())
  })

  it("the _of variants stay without EXECUTE for the session roles", async () => {
    // Останній рядок таблиці «Виклики `_of`»: варіанти — будівельні блоки
    // функцій аналізу від власника, тож закріпленого викликача вони не
    // минають. Право від claims не залежить — перевірка каталогу.
    const variants = [
      "rights_detail_of",
      "rights_scopes_of",
      "rights_members_of",
      "rights_dimension_values_of",
      "rights_scope_set_of",
      "rights_visible_users_of",
      "rights_container_held_of",
    ]
    const roles = [testRoleFor("user")!, PLATFORM_ROLES.command]
    const { rows } = await tx.client().query<{
      name: string
      executable: boolean
    }>(
      `SELECT p.proname AS name, bool_or(has_function_privilege(r.role, p.oid, 'EXECUTE')) AS executable
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
        CROSS JOIN unnest($2::text[]) AS r(role)
        WHERE n.nspname = 'simetra' AND p.proname = ANY ($1::text[])
        GROUP BY p.proname ORDER BY 1`,
      [variants, roles]
    )
    expect(rows).toEqual(
      [...variants].sort().map((name) => ({ name, executable: false }))
    )
  })
})
