import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type pg from "pg"
import { buildRuntimeCatalog, type CompiledModel } from "simetra/compiler"
import {
  RIGHTS_CLIENT_SNAPSHOT_FUNCTION_NAME,
  SIGNAL_OUTBOX,
  ZERO_UUID,
  channelTopic,
} from "simetra/model"
import {
  VARIANTS,
  VARIANTS_FILE,
  VARIANTS_ID,
  personalVariants,
} from "../../src/compiler/__tests__/fixtures/personal-variants"
import {
  EVERYONE_ID,
  GLOBAL_ADMIN_ID,
  ROLE_FILE,
  SUPPORT_ID,
  clientOwner,
  compileRights,
  grant,
  grantAll,
  objects,
  role,
  singleTenantRights,
} from "../../src/compiler/__tests__/fixtures/rights"
import { uuid } from "../../src/compiler/__tests__/helpers"
import { signUp } from "./auth"
import {
  type CommandStep,
  type Refusal,
  commandAs,
  commandSteps,
  queryAs,
  claimsFor,
} from "./connection"
import {
  type Delta,
  type Seed,
  actorClaims,
  assignmentRow,
  deploy,
  describeTransaction,
  globalDeltaRow,
  inMaintenance,
  insert,
  insertOrphan,
  principalsLayer,
  serviceUser,
} from "./rights-seed"

/**
 * Довідник ролі `personalVariants` на справжньому Postgres (#1405, спека
 * налаштувань інтерфейсу §5.7). Причина рівня DB: хто бачить і пише рядок,
 * вирішують політики, гранти, тригери й `CHECK`, а компілятор бачить їх лише
 * текстом. Одне розгортання на файл; кожен запит — у точці збереження
 * помічника. Оракули — літерали, а не константи генератора.
 */

const GRANT_ALL_ID = uuid(6502)
const CLIENT_ID = uuid(7600)
const TABLE = "public.personal_variants"
const KIND = "defaultVariant"

const refused = (code: string, message: string, detail: string): Refusal => ({
  code,
  message,
  detail,
})
const NO_RIGHT = refused("42501", "command.forbidden", "no-right")
const FORMAT_OLDER = refused("22023", "command.invalid", "format-older")
const invalidKey = (key: string) => refused("22023", "command.invalid", key)
/** Відмова саме гранту: RLS і тригери дають той самий код іншим текстом. */
const GRANT_DENIAL = {
  code: "42501",
  message: "permission denied for table personal_variants",
}

const tx = describeTransaction()
const ids: Seed = {}
let model: CompiledModel

const key = (name: string) => {
  // Невідомий ключ дав би `NULL` замість id — і зелений кейс без причини.
  const id = ids[name]
  if (id === undefined) throw new Error(`unknown seed key ${name}`)
  return id
}

const body = (format: unknown = 1, kind: unknown = KIND) => ({ kind, format })

/** Рядок у таблицю повз ядро: автора ставить власник таблиці. */
async function seedVariant(name: string, owner: string, format = 1) {
  ids[name] = randomUUID()
  await insert(tx.client(), "personal_variants", {
    id: ids[name],
    description: name,
    document_kind: KIND,
    target_id: randomUUID(),
    body: JSON.stringify(body(format)),
    created_by_id: key(owner),
  })
}

/** Рядок `Client`: звичайний об'єкт, що має `own` поруч з іншими обсягами. */
async function seedClient(name: string, owner: string) {
  ids[name] = randomUUID()
  await insert(tx.client(), "client", { id: ids[name], owner_id: key(owner) })
}

/** Судить чергу відкладених перевірок зараз, як на COMMIT. */
async function flushConstraints(client: pg.Client) {
  await client.query("SET CONSTRAINTS ALL IMMEDIATE")
  await client.query("SET CONSTRAINTS ALL DEFERRED")
}

const READ_CREATE_UPDATE = ["read", "create", "update"]

beforeAll(async () => {
  const result = await compileRights(
    singleTenantRights({
      ...(principalsLayer() as Record<string, Record<string, unknown>>),
      ...clientOwner(),
      [VARIANTS_FILE]: personalVariants(),
      [ROLE_FILE("Everyone")]: role(EVERYONE_ID, "Everyone", "everyUser", {
        grants: [
          grant(
            [VARIANTS],
            [...READ_CREATE_UPDATE, "markDeletion", "delete"],
            "own"
          ),
          grant(objects(["Catalog", "Client"]), READ_CREATE_UPDATE, "own"),
        ],
      }),
      [ROLE_FILE("Admin")]: role(GLOBAL_ADMIN_ID, "Admin", "global", {
        fullAccess: true,
      }),
      [ROLE_FILE("GrantAll")]: role(GRANT_ALL_ID, "GrantAll", "global", {
        grants: [grantAll("any")],
      }),
      [ROLE_FILE("Support")]: role(SUPPORT_ID, "Support", "global"),
    })
  )
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  model = result.model!
  const client = await tx.open()
  await deploy(client, model)

  for (const user of ["owner", "other", "admin", "grantAll", "custom"])
    ids[user] = await signUp(client)
  ids.serviceBare = await serviceUser(client, "system", "global")
  ids.serviceAdmin = await serviceUser(client, "system", "global")
  const assign = async (user: string, archetype: string) => {
    const row = assignmentRow(key(user), { archetype })
    ids[`${user}:role`] = row.id
    await insert(client, "global_role_assignments", row)
  }
  await assign("admin", GLOBAL_ADMIN_ID)
  await assign("grantAll", GRANT_ALL_ID)
  await assign("serviceAdmin", GLOBAL_ADMIN_ID)

  // `plainRole` дельт не має: її суд бачить лише дельту кейсу.
  ids.plainRole = randomUUID()
  await insert(client, "global_roles", {
    id: ids.plainRole,
    archetype: SUPPORT_ID,
  })
  // Роль із дельтами понад домен, записана повз перевірки. Разом із роллю:
  // суд нової ролі взяв би всі її дельти.
  ids.wideRole = randomUUID()
  await insertOrphan(client, "global_roles", {
    id: ids.wideRole,
    archetype: SUPPORT_ID,
  })
  const wide: Delta[] = [
    ...["read", "create", "update", "markDeletion", "delete"].map(
      (action): Delta => ["allow", "personal_variants", action, "any"]
    ),
    ["allow", "client", "read", "any"],
  ]
  for (const [index, delta] of wide.entries())
    await insertOrphan(
      client,
      "global_roles_delta",
      globalDeltaRow(ids.wideRole, index + 1, delta)
    )
  await insert(
    client,
    "global_role_assignments",
    assignmentRow(key("custom"), { customRole: ids.wideRole })
  )

  await seedVariant("row", "owner", 3)
  for (const user of ["admin", "grantAll", "serviceAdmin"])
    await seedVariant(`${user}:row`, user)
  await seedClient("client", "owner")
  // Черга відкладених перевірок засіву не має дістатися першому кейсу.
  await flushConstraints(client)
}, 120_000)

afterAll(() => tx.close())

// --- Помічники -------------------------------------------------------------

const claims = (user: string, act = false) => ({
  ...actorClaims(key(user)),
  ...(act ? { act: { sub: "agent" } } : {}),
})

/** Які з рядків бачить `user` під роллю запиту. */
const seen = async (user: string, id: string, act = false) => {
  const result = await queryAs<{ id: string }>(
    tx.client(),
    "user",
    claims(user, act),
    `SELECT id::text AS id FROM ${TABLE} WHERE id = $1`,
    [id]
  )
  return "rows" in result ? result.rows.length : result
}

const createStep = (
  id: string,
  item: Record<string, unknown> = {}
): CommandStep => ({
  context: { action: "create", object: "personal_variants", root: id },
  sql: "SELECT public.personal_variants_save($1::jsonb, NULL::bigint, NULL::jsonb)",
  params: [
    JSON.stringify({
      id,
      description: "new",
      document_kind: KIND,
      target_id: randomUUID(),
      body: body(),
      ...item,
    }),
  ],
})

/** Версію читає власник: `null` чужого рядка дав би іншу відмову. */
const versionOf = async (id: string) =>
  (
    await tx
      .client()
      .query<{ version: string }>(
        `SELECT version FROM ${TABLE} WHERE id = $1`,
        [id]
      )
  ).rows[0]?.version ?? "1"

const updateStep = (
  id: string,
  version: string,
  item: Record<string, unknown> = { description: "renamed" }
): CommandStep => ({
  context: { action: "update", object: "personal_variants", root: id },
  sql: "SELECT public.personal_variants_save($1::jsonb, $2::bigint, NULL::jsonb)",
  params: [JSON.stringify({ id, ...item }), version],
})
const markStep = (id: string, version: string | null): CommandStep => ({
  context: { action: "markDeletion", object: "personal_variants", root: id },
  sql: "SELECT public.personal_variants_mark_deletion($1::uuid, $2::bigint, true)",
  params: [id, version],
})
const deleteStep = (id: string, version: string | null): CommandStep => ({
  context: { action: "delete", object: "personal_variants", root: id },
  sql: "SELECT public.personal_variants_delete($1::uuid, $2::bigint)",
  params: [id, version],
})

/** Стан рядка після кроків — від власника таблиці. */
const stateOf = (id: string): CommandStep => ({
  check: async (client) =>
    (
      await client.query(
        `SELECT description, deletion_mark, body FROM ${TABLE} WHERE id = $1`,
        [id]
      )
    ).rows,
})

const run = (
  user: string,
  steps: readonly CommandStep[],
  options: { act?: boolean } = {}
) => commandSteps(tx.client(), claims(user, options.act), steps)

const refusalOf = async (
  user: string,
  steps: readonly CommandStep[],
  options: { act?: boolean } = {}
) => (await run(user, steps, options)).refusal

const KERNELS: [name: string, step: typeof markStep][] = [
  ["save", (id, version) => updateStep(id, version!)],
  ["mark_deletion", markStep],
  ["delete", deleteStep],
]

// --- Кейси -----------------------------------------------------------------

describe("personal variants: rows belong to their author", () => {
  it.each(["other", "admin", "grantAll"])(
    "I-1: %s neither sees nor writes a row of another person, with the refusal of an absent row",
    async (user) => {
      const row = key("row")
      const version = await versionOf(row)
      expect(await seen(user, row)).toBe(0)
      for (const [name, step] of KERNELS) {
        expect([name, await refusalOf(user, [step(row, version)])]).toEqual([
          name,
          NO_RIGHT,
        ])
        expect([
          name,
          await refusalOf(user, [step(randomUUID(), version)]),
        ]).toEqual([name, NO_RIGHT])
      }
    }
  )

  it.each([
    ["owner", "row"],
    ["admin", "admin:row"],
    ["grantAll", "grantAll:row"],
  ])("I-1: %s reads, renames, marks and erases an own row", async (user, r) => {
    const row = key(r)
    const version = await versionOf(row)
    expect(await seen(user, row)).toBe(1)
    const renamed = await run(user, [updateStep(row, version), stateOf(row)])
    expect(renamed.refusal).toBeUndefined()
    expect(renamed.completed[1]).toMatchObject([{ description: "renamed" }])
    const marked = await run(user, [markStep(row, version), stateOf(row)])
    expect(marked.refusal).toBeUndefined()
    expect(marked.completed[1]).toMatchObject([{ deletion_mark: true }])
    const erased = await run(user, [deleteStep(row, version), stateOf(row)])
    expect(erased.refusal).toBeUndefined()
    expect(erased.completed[1]).toEqual([])
  })

  it("I-1: a created row belongs to its author and nobody else sees it", async () => {
    const id = randomUUID()
    const check = (user: string): CommandStep => ({
      check: () => seen(user, id),
    })
    const outcome = await run("admin", [
      createStep(id),
      check("admin"),
      check("owner"),
      check("grantAll"),
    ])
    expect(outcome.refusal).toBeUndefined()
    expect(outcome.completed.slice(1)).toEqual([1, 0, 0])
  })

  it("I-2: a role delta with the any extent is refused on commit", async () => {
    const client = tx.client()
    const written = async (object: string) => {
      await client.query("SAVEPOINT delta")
      try {
        await insert(
          client,
          "global_roles_delta",
          globalDeltaRow(key("plainRole"), 1, ["allow", object, "read", "any"])
        )
        await client.query("SET CONSTRAINTS ALL IMMEDIATE")
        return undefined
      } catch (error) {
        return error
      } finally {
        await client.query("ROLLBACK TO SAVEPOINT delta")
      }
    }
    expect(await written("client")).toBeUndefined()
    expect(await written("personal_variants")).toMatchObject({
      code: "42501",
      message: "command.forbidden",
      detail: "delta-domain",
    })
  })

  it("I-2: a role delta with the any extent in the table opens nothing", async () => {
    // Дельти тієї самої ролі діють: на звичайному об'єкті `any` відкриває рядок.
    const control = await queryAs(
      tx.client(),
      "user",
      claims("custom"),
      "SELECT id FROM public.client WHERE id = $1",
      [key("client")]
    )
    expect(control).toMatchObject({ rows: [{ id: key("client") }] })

    const row = key("row")
    const version = await versionOf(row)
    expect(await seen("custom", row)).toBe(0)
    for (const [name, step] of KERNELS)
      expect([name, await refusalOf("custom", [step(row, version)])]).toEqual([
        name,
        NO_RIGHT,
      ])
  })
})

describe("personal variants: a request with act", () => {
  const direct = (id: string): [name: string, step: CommandStep][] => {
    const context = (action: string) => ({
      action,
      object: "personal_variants",
      root: id,
    })
    return [
      [
        "select",
        {
          context: context("update"),
          sql: `SELECT id FROM ${TABLE} WHERE id = $1`,
          params: [id],
        },
      ],
      [
        "update",
        {
          context: context("update"),
          sql: `UPDATE ${TABLE} SET description = 'direct' WHERE id = $1`,
          params: [id],
        },
      ],
      [
        "delete",
        {
          context: context("delete"),
          sql: `DELETE FROM ${TABLE} WHERE id = $1`,
          params: [id],
        },
      ],
    ]
  }
  const insertDirect = (id: string): CommandStep => ({
    context: { action: "create", object: "personal_variants", root: id },
    sql: `INSERT INTO ${TABLE} (id, document_kind, target_id, body) VALUES ($1, $2, $3, $4)`,
    params: [id, KIND, randomUUID(), JSON.stringify(body())],
  })

  it("I-3: RLS closes reading for the request role, and only for act", async () => {
    expect(await seen("owner", key("row"))).toBe(1)
    expect(await seen("owner", key("row"), true)).toBe(0)
  })

  it("I-3: RLS closes direct SQL of the command role, and only for act", async () => {
    for (const [name, step] of direct(key("row"))) {
      const rows = async (act: boolean) => {
        const { completed, refusal } = await run("owner", [step], { act })
        expect(refusal, name).toBeUndefined()
        return (completed[0] as { rowCount: number }).rowCount
      }
      expect([name, await rows(false), await rows(true)]).toEqual([name, 1, 0])
    }
    expect(
      await refusalOf("owner", [insertDirect(randomUUID())])
    ).toBeUndefined()
    expect(
      await refusalOf("owner", [insertDirect(randomUUID())], { act: true })
    ).toEqual({
      code: "42501",
      message:
        'new row violates row-level security policy "personal_variants_act_closed" for table "personal_variants"',
    })
  })

  // Політику знято в точці збереження кейсу: інакше RLS дала б ту саму
  // відмову замість ядра.
  const withoutPolicy: CommandStep[] = [
    {
      sql: `DROP POLICY personal_variants_act_closed ON ${TABLE}`,
      asOwner: true,
    },
    { check: () => seen("owner", key("row"), true) },
  ]

  it.each([
    ["save, create", () => createStep(randomUUID())],
    ...KERNELS.map(
      ([name, step]) =>
        [name, (version: string | null) => step(key("row"), version)] as const
    ),
  ] as [string, (version: string | null) => CommandStep][])(
    "I-4: the %s kernel itself refuses act",
    async (_, step) => {
      const version = await versionOf(key("row"))
      const steps = [...withoutPolicy, step(version)]
      const control = await run("owner", steps)
      expect(control.refusal).toBeUndefined()
      const refusedRun = await run("owner", steps, { act: true })
      // Рядок уже видно запиту з `act`, тож відмовляє саме ядро.
      expect(refusedRun.completed[1]).toBe(1)
      expect(refusedRun.refusal).toEqual(NO_RIGHT)
    }
  )

  it.each<[string, CommandStep, string]>([
    [
      "save",
      {
        sql: "SELECT public.personal_variants_save('[]'::jsonb, NULL::bigint, NULL::jsonb)",
      },
      "p_item",
    ],
    [
      "mark_deletion",
      {
        sql: `SELECT public.personal_variants_mark_deletion('${ZERO_UUID}'::uuid, NULL::bigint, true)`,
      },
      "p_expected_version",
    ],
    [
      "delete",
      {
        sql: `SELECT public.personal_variants_delete('${ZERO_UUID}'::uuid, NULL::bigint)`,
      },
      "p_expected_version",
    ],
  ])(
    "I-4: the %s kernel refuses act before it judges the input",
    async (_, step, detail) => {
      expect(await refusalOf("owner", [step])).toEqual(invalidKey(detail))
      expect(await refusalOf("owner", [step], { act: true })).toEqual(NO_RIGHT)
    }
  )

  it("the explanation of rights shows the closure, and a request with act gets none", async () => {
    const explain = (act: boolean) =>
      queryAs(
        tx.client(),
        "user",
        claims("admin", act),
        "SELECT policy, kind, has_right, carrier_match FROM simetra.rights_explain('personal_variants', $1, $2) WHERE policy = 'personal_variants_act_closed'",
        [key("admin:row"), key("admin")]
      )
    expect(await explain(false)).toEqual({
      rows: [
        {
          policy: "personal_variants_act_closed",
          kind: "restrictive",
          has_right: true,
          carrier_match: true,
        },
      ],
    })
    expect(await explain(true)).not.toMatchObject({ rows: [{}] })
  })
})

describe("personal variants: rights of a user", () => {
  interface Right {
    level: string
    object: string
    action: string
    extent: string
  }
  /** Права на об'єкт у знімку прав клієнта. */
  const rightsOf = async (user: string): Promise<Right[]> => {
    const result = await queryAs<{ v: { rights: Right[] } }>(
      tx.client(),
      "user",
      claims(user),
      `SELECT simetra.${RIGHTS_CLIENT_SNAPSHOT_FUNCTION_NAME}() AS v`
    )
    if (!("rows" in result)) throw new Error(`snapshot refused: ${result.code}`)
    return result.rows[0]!.v.rights.filter(
      (r) => r.object === "personal_variants"
    )
  }

  it("I-5: the client snapshot of an administrator has only own, and the lost role takes its rows away", async () => {
    const before = await rightsOf("admin")
    const global = before.filter((r) => r.level === "global")
    expect(global.map((r) => [r.action, r.extent]).sort()).toEqual([
      ["create", "own"],
      ["delete", "own"],
      ["markDeletion", "own"],
      ["read", "own"],
      ["update", "own"],
    ])
    expect(new Set(before.map((r) => r.extent))).toEqual(new Set(["own"]))

    const client = tx.client()
    await client.query("SAVEPOINT role_lost")
    try {
      await inMaintenance(client, () =>
        client.query(
          "DELETE FROM public.global_role_assignments WHERE id = $1",
          [key("admin:role")]
        )
      )
      const after = await rightsOf("admin")
      expect(after.filter((r) => r.level === "global")).toEqual([])
      // Грант рівня «кожен користувач» лишається: зникло саме те, що давала роль.
      expect(after.length).toBe(before.length - global.length)
      expect(after.length).toBeGreaterThan(0)
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT role_lost")
    }
  })

  it("I-8: a guest gets the refusal of a privilege, not zero rows", async () => {
    const guest = (sql: string) =>
      queryAs(tx.client(), "anonymous", claimsFor("anonymous"), sql)
    expect(await guest(`SELECT id FROM ${TABLE}`)).toEqual({ code: "42501" })
    expect(
      await guest(
        "SELECT public.personal_variants_save('{}'::jsonb, NULL::bigint, NULL::jsonb)"
      )
    ).toEqual({ code: "42501" })
  })

  it("I-8: a service user has no rights of every user", async () => {
    expect(await rightsOf("serviceBare")).toEqual([])
    expect(await refusalOf("serviceBare", [createStep(randomUUID())])).toEqual(
      NO_RIGHT
    )
  })

  it("I-8: a service user with a global role sees only own rows", async () => {
    expect(await seen("serviceAdmin", key("serviceAdmin:row"))).toBe(1)
    expect(await seen("serviceAdmin", key("row"))).toBe(0)
    expect(await seen("admin", key("serviceAdmin:row"))).toBe(0)
  })
})

describe("personal variants: fixed attributes and the body", () => {
  /**
   * Кожна зміна проходить `CHECK` і лишає рядок власникові, тож відмовити може
   * лише грант колонки.
   */
  const FIXED: [column: string, set: string, value: () => unknown][] = [
    [
      "document_kind",
      `document_kind = $2, body = jsonb_build_object('kind', $2::text, 'format', 3)`,
      () => "other",
    ],
    ["target_id", "target_id = $2", () => randomUUID()],
    ["sharing", "sharing = $2", () => "personal"],
    ["created_by_id", "created_by_id = $2", () => key("owner")],
  ]

  it.each(FIXED)(
    "I-6: %s is outside the grants of the command role",
    async (_, assignment, value) => {
      const result = await commandAs(
        tx.client(),
        claims("owner"),
        { action: "update", object: "personal_variants", root: key("row") },
        `UPDATE ${TABLE} SET ${assignment} WHERE id = $1`,
        { params: [key("row"), value()] }
      )
      expect(result).toEqual(GRANT_DENIAL)
    }
  )

  it.each(FIXED)(
    "I-6: the kernel refuses the key %s of a change",
    async (column, _, value) => {
      const item = {
        [column]: value(),
        ...(column === "document_kind" ? { body: body(3, "other") } : {}),
      }
      const version = await versionOf(key("row"))
      expect(
        await refusalOf("owner", [updateStep(key("row"), version, item)])
      ).toEqual(invalidKey(column))
    }
  )

  it("I-6: a new row does not name its author", async () => {
    const id = randomUUID()
    expect(
      await refusalOf("owner", [
        createStep(id, { created_by_id: key("owner") }),
      ])
    ).toEqual(invalidKey("created_by_id"))
    const direct = await commandAs(
      tx.client(),
      claims("owner"),
      { action: "create", object: "personal_variants", root: id },
      `INSERT INTO ${TABLE} (id, document_kind, target_id, body, created_by_id) VALUES ($1, $2, $3, $4, $5)`,
      { params: [id, KIND, randomUUID(), body(), key("owner")] }
    )
    expect(direct).toEqual(GRANT_DENIAL)
  })

  // Рядок має `format` 3. Відмова без ключа й з `null` — теж тригера: він
  // спрацьовує до `CHECK`.
  it.each<[string, Record<string, unknown>]>([
    ["1", body(1)],
    ["null", body(null)],
    ["no format", { kind: KIND }],
  ])("I-7: a body with format 3 is not replaced by %s", async (_, next) => {
    const row = key("row")
    expect(
      await refusalOf("owner", [
        updateStep(row, await versionOf(row), { body: next }),
      ])
    ).toEqual(FORMAT_OLDER)
  })

  it.each([
    ["the same format", { ...body(3), changed: true }],
    ["a newer format", body(10)],
  ])("I-7: a body with %s replaces the stored one", async (_, next) => {
    const row = key("row")
    const outcome = await run("owner", [
      updateStep(row, await versionOf(row), { body: next }),
      stateOf(row),
    ])
    expect(outcome.refusal).toBeUndefined()
    expect(outcome.completed[1]).toMatchObject([{ body: next }])
  })

  it.each<[string, Record<string, unknown>]>([
    ["no format", { kind: KIND }],
    ["a null format", body(null)],
    ["a fractional format", body(1.5)],
    ["a text format", body("1")],
    ["a zero format", body(0)],
    ["another kind", body(1, "other")],
    ["no kind", { format: 1 }],
  ])("I-12: a new row with %s is refused by the check", async (_, value) => {
    expect(
      await refusalOf("owner", [createStep(randomUUID(), { body: value })])
    ).toMatchObject({ code: "23514" })
  })
})

describe("personal variants: no change signal", () => {
  const topic = (object: string) =>
    channelTopic({
      kind: "changes",
      scopeKindId: ZERO_UUID,
      scope: ZERO_UUID,
      object,
    })
  const allowed = async (user: string, object: string, act = false) => {
    const result = await queryAs<{ v: boolean }>(
      tx.client(),
      "user",
      claims(user, act),
      "SELECT simetra.signal_topic_allowed($1, false) AS v",
      [topic(object)]
    )
    return "rows" in result ? result.rows[0]!.v : result
  }
  const outbox: CommandStep = {
    check: async (client: pg.Client) =>
      Number(
        (
          await client.query<{ n: string }>(
            `SELECT count(*) AS n FROM ${SIGNAL_OUTBOX.schema}.${SIGNAL_OUTBOX.name}`
          )
        ).rows[0]!.n
      ),
  }

  it("I-11: nobody subscribes to the channel of the object", async () => {
    // Канал звичайного об'єкта відкрито: оракул відповідає не лише «ні».
    expect(await allowed("grantAll", CLIENT_ID)).toBe(true)
    for (const user of ["owner", "other", "admin", "grantAll"])
      expect([user, await allowed(user, VARIANTS_ID)]).toEqual([user, false])
    expect(await allowed("admin", VARIANTS_ID, true)).toBe(false)
  })

  it("I-11: a write leaves no row in the outbox, unlike a write of an ordinary object", async () => {
    const id = randomUUID()
    const row = key("row")
    const version = await versionOf(row)
    const counts = async (user: string, steps: CommandStep[]) => {
      const outcome = await run(user, [outbox, ...steps, outbox])
      expect(outcome.refusal).toBeUndefined()
      return Number(outcome.completed.at(-1)) - Number(outcome.completed[0])
    }
    expect(
      await counts("owner", [
        {
          context: { action: "create", object: "client", root: id },
          sql: "SELECT public.client_save($1::jsonb, NULL::bigint, NULL::jsonb)",
          params: [JSON.stringify({ id, owner_id: key("owner") })],
        },
      ])
    ).toBe(1)
    expect(await counts("owner", [createStep(randomUUID())])).toBe(0)
    for (const [name, step] of KERNELS)
      expect([name, await counts("owner", [step(row, version)])]).toEqual([
        name,
        0,
      ])
  })

  it("I-11: the runtime catalog says that the object has no signal", () => {
    const signals = Object.fromEntries(
      buildRuntimeCatalog(model).objects.map((o) => [o.name, o.signal])
    )
    expect(signals).toMatchObject({ PersonalVariants: false, Client: true })
  })
})
