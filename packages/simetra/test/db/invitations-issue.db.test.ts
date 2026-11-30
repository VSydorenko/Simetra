import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { CommandContext } from "simetra/model"
import {
  INVITATIONS,
  MEMBER_FILE,
  ORG_ADMIN_ID,
  compileRights,
  policyDomain,
} from "../../src/compiler/__tests__/fixtures/rights"
import { signUp } from "./auth"
import {
  claimsFor,
  commandSteps,
  type CommandStep,
  type Refusal,
} from "./connection"
import {
  assignmentRow,
  deploy,
  describeTransaction,
  inMaintenance,
  insert,
  profileLayer,
  type Seed,
} from "./rights-seed"

/**
 * Видача запрошень (спека запрошень §3, §4): правила тригера ефектів на
 * довіднику членства виду з запрошеннями. Тригер `AFTER` бачить остаточний
 * рядок після RLS, механіки й ключів, а ядро `delete` — справжнє, тож доказ —
 * DB-рівня.
 */

/** Відмова тригера ефектів з колонкою — оракул тесту, а не генератора. */
const effect = (column: string): Refusal => ({
  code: "42501",
  message: "command.forbidden",
  detail: "effect",
  column,
})

const MEMBER = "org_member"
const SECTION = "org_member_devices"

// ТЧ довідника членства: скасування учасника, що має рядки ТЧ, — каскад FK
// власника, який тригер ТЧ пропускає (спека прав §6.2: рядок ТЧ без власника
// видаляється лише каскадом).
const MEMBER_SECTION = {
  [MEMBER_FILE]: {
    tabularSections: [
      {
        id: "00000000-0000-4000-8000-000000007601",
        name: "devices",
        physicalName: SECTION,
        attributes: [
          {
            id: "00000000-0000-4000-8000-000000007602",
            name: "label",
            physicalName: "label",
            type: "String",
            length: 50,
          },
        ],
      },
    ],
  },
}

const context = (
  action: string,
  object: string,
  root: string
): CommandContext => ({ action, object, root })

describe("invitations: membership rules of the effects trigger", () => {
  const tx = describeTransaction()
  const ids: Seed = {}
  const key = (name: string) => {
    const id = ids[name]
    if (id === undefined) throw new Error(`unknown seed key ${name}`)
    return id
  }
  const steps = (user: string, list: readonly CommandStep[]) =>
    commandSteps(tx.client(), claimsFor("user", key(user)), list, {
      immediate: true,
    })
  const create = (item: Record<string, unknown>): CommandStep => ({
    context: context("create", MEMBER, item.id as string),
    sql: `SELECT public.${MEMBER}_save($1::jsonb, NULL, NULL) AS r`,
    params: [JSON.stringify(item)],
  })
  const remove = (member: string): CommandStep => ({
    context: context("delete", MEMBER, key(member)),
    sql: `SELECT public.${MEMBER}_delete($1, (SELECT version FROM public.${MEMBER} WHERE id = $1)) AS r`,
    params: [key(member)],
  })
  const rows = (sql: string, params: unknown[]) =>
    tx
      .client()
      .query(sql, params)
      .then((r) => r.rows)

  beforeAll(async () => {
    const result = await compileRights(
      policyDomain(INVITATIONS, MEMBER_SECTION, profileLayer())
    )
    expect(result.diagnostics).toEqual([])
    const client = await tx.open()
    await deploy(client, result.model!)
    for (const user of ["root", "other", "outsider", "stranger"])
      ids[user] = await signUp(client)
    ids.A = randomUUID()
    await insert(client, "organization", { id: ids.A })
    for (const [name, user] of [
      ["root@A", key("root")],
      ["other@A", key("other")],
      ["pending@A", null],
    ] as const) {
      ids[name] = randomUUID()
      await insert(client, MEMBER, {
        id: ids[name],
        org_id: ids.A,
        user_id: user,
      })
    }
    await insert(client, "org_role_assignments", {
      org_id: ids.A,
      ...assignmentRow(key("root@A"), { archetype: ORG_ADMIN_ID }),
    })
    await insert(client, SECTION, {
      id: randomUUID(),
      parent_id: key("pending@A"),
      org_id: ids.A,
      line_number: 1,
      label: "phone",
    })
    // Відкладені перевірки засіву — зараз: кейси починають з порожньої черги
    await client.query("SET CONSTRAINTS ALL IMMEDIATE")
    await client.query("SET CONSTRAINTS ALL DEFERRED")
  }, 120_000)
  afterAll(() => tx.close())

  // І6 (спека запрошень §3): ядро `save` ключа користувача не бере, а
  // колонковий грант ролі команд його не відкриває, тож тригер ефектів —
  // останній рубіж для сирого SQL під командою; крок — від власника під
  // контекстом, щоб відмову дав саме тригер. Чужий користувач — додати людину
  // до тенанта за id без згоди; себе вставляє актор, як творець тенанта.
  it("a command inserts a member only without a user or with the actor", async () => {
    const insertAs = (actor: string, user: string | null) => {
      const id = randomUUID()
      return commandSteps(tx.client(), claimsFor("user", key(actor)), [
        {
          context: context("create", MEMBER, id),
          sql: `INSERT INTO public.${MEMBER} (id, org_id, user_id) VALUES ($1, $2, $3)`,
          params: [id, key("A"), user === null ? null : key(user)],
          asOwner: true,
        },
      ])
    }
    expect(await insertAs("root", "outsider")).toEqual({
      completed: [],
      refusal: effect("user_id"),
    })
    const inserted = { completed: [{ rows: [], rowCount: 1 }] }
    expect(await insertAs("outsider", "outsider")).toEqual(inserted)
    expect(await insertAs("root", null)).toEqual(inserted)
    // Запрошення створює звичайне ядро `save` — без ключа користувача.
    const id = randomUUID()
    const pending = await steps("root", [
      create({ id, org_id: key("A") }),
      {
        check: (c) =>
          c
            .query(`SELECT user_id FROM public.${MEMBER} WHERE id = $1`, [id])
            .then((r) => r.rows),
      },
    ])
    expect(pending.refusal).toBeUndefined()
    expect(pending.completed[1]).toEqual([{ user_id: null }])
  })

  // І8: `delete` скасовує лише запрошення; рядок з користувачем — чинний
  // учасник, і ядро видалення його не прибирає навіть під `fullAccess`.
  it("delete removes only a pending member, its section rows by cascade", async () => {
    expect(await steps("root", [remove("other@A")])).toEqual({
      completed: [],
      refusal: effect("user_id"),
    })
    const cancelled = await steps("root", [
      remove("pending@A"),
      {
        check: (c) =>
          c
            .query(
              `SELECT (SELECT count(*) FROM public.${MEMBER} WHERE id = $1)::int AS members, (SELECT count(*) FROM public.${SECTION} WHERE parent_id = $1)::int AS sections`,
              [key("pending@A")]
            )
            .then((r) => r.rows),
      },
    ])
    expect(cancelled.refusal).toBeUndefined()
    expect(cancelled.completed[1]).toEqual([{ members: 0, sections: 0 }])
  })

  // Платформна дія змінює лише колонку користувача (спека запрошень §5,
  // крок 7). Дію не дає жоден грант — її виконує функція прийняття від
  // власника, тож кроки — від власника під контекстом.
  it("acceptInvitation changes only the user column", async () => {
    const accept = (set: string): CommandStep => ({
      context: context("acceptInvitation", MEMBER, key("pending@A")),
      sql: `UPDATE public.${MEMBER} SET ${set} WHERE id = $1`,
      params: [key("pending@A")],
      asOwner: true,
    })
    const as = (list: CommandStep[]) =>
      commandSteps(tx.client(), claimsFor("user", key("outsider")), list)
    const outsider = `user_id = '${key("outsider")}'`
    expect(await as([accept(`${outsider}, description = 'x'`)])).toEqual({
      completed: [],
      refusal: effect("description"),
    })
    expect(await as([accept(`user_id = '${key("stranger")}'`)])).toEqual({
      completed: [],
      refusal: effect("user_id"),
    })
    expect(await as([accept(outsider)])).toEqual({
      completed: [{ rows: [], rowCount: 1 }],
    })
  })

  // Поза командою правила не діють: учасника з користувачем вставляє й
  // видаляє режим обслуговування (спека запрошень §3, спека прав §7).
  it("maintenance inserts and deletes a member with a user", async () => {
    const client = tx.client()
    await client.query("SAVEPOINT maintenance")
    try {
      const id = randomUUID()
      await inMaintenance(client, async () => {
        await client.query(
          `INSERT INTO public.${MEMBER} (id, org_id, user_id) VALUES ($1, $2, $3)`,
          [id, key("A"), key("outsider")]
        )
        await client.query(`DELETE FROM public.${MEMBER} WHERE id = $1`, [
          key("other@A"),
        ])
      })
      await client.query("SET CONSTRAINTS ALL IMMEDIATE")
      expect(
        await rows(
          `SELECT id FROM public.${MEMBER} WHERE id IN ($1, $2) ORDER BY id`,
          [id, key("other@A")]
        )
      ).toEqual([{ id }])
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT maintenance")
    }
  })
})
