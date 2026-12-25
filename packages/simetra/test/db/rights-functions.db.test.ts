import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type pg from "pg"
import type { CompiledModel } from "simetra/compiler"
import { COMMAND_SETTING, SESSION_CLAIMS_SETTING } from "simetra/model"
import {
  DENIAL_CASES,
  EVERYONE_ID,
  GRANT_FILE,
  ORG_ADMIN_ID,
  ORG_KIND_ID,
  ORG_MEMBER_ROLE_ID,
  PROJECT_FILE,
  PROJECT_ID,
  PROJECT_LEAD_ID,
  REGION_DIMENSION_ID,
  REGION_NOTES_TABLE,
  REGION_WRITER_ID,
  ROLE_FILE,
  SUPPORT_ID,
  TASK_ID,
  compileRights,
  denialRoleId,
  denialRoles,
  dimensionFunction,
  globalGrantsSource,
  grant,
  grantTable,
  objects,
  policyDomain,
  role,
  signalTopicDomain,
  singleTenantRights,
  writableRegister,
} from "../../src/compiler/__tests__/fixtures/rights"
import { uuid } from "../../src/compiler/__tests__/helpers"
import { tableRights, mainTableOf } from "../../src/compiler/contracts"
import { SNAPSHOT_TABLES } from "../../src/compiler/rights/actor-snapshot"
import {
  renderCondition,
  rightsPredicates,
} from "../../src/compiler/rights/predicates"
import { pinnedSettingsClause } from "../../src/compiler/sql/head-settings"
import { signUp } from "./auth"
import {
  expectEquivalent,
  installClosureOracle,
  mineEquivalence,
  roleGrantsEquivalence,
} from "./closure-oracle"
import {
  asRole,
  claimsFor,
  queryAs,
  queryAsOwner,
  setLocalSetting,
} from "./connection"
import { TASK, scopeKindModel, seedScopeKind } from "./rights-functions.support"
import {
  type Delta,
  type Seed,
  actorClaims,
  assignmentRow,
  describeTransaction,
  globalDeltaRow,
  inMaintenance,
  insert,
  orgDeltaRow,
  outcome,
  principalsLayer,
  profileLayer,
  serviceUser,
  set,
  deploy,
} from "./rights-seed"

/**
 * Функції прав на справжньому Postgres (`docs/architecture/rights.md`
 * «Функції прав»): множини, які функції повертають під роллю запиту
 * користувача, вирішує Postgres над даними довідників прав — компілятор їх не
 * бачить. Кожен опис розгортає й засіває схему раз у власній транзакції й
 * відкочує її в кінці; кожен запит — від ролі API в точці збереження.
 */

/**
 * Додатковий засів еквівалентності замикання (`docs/architecture/rights.md`
 * «Складання») поверх засіву опису: учасники A з кастомними ролями, де
 * замикання знімає рядки обсягу `dimension` (`d1`, `d2`), тримає їх тим самим
 * обсягом (`d3`), і кастомна роль контейнерного архетипу на P1 (`l1`). Повертає
 * всіх користувачів засіву — ключ → id.
 */
async function seedClosureExtras(
  client: pg.Client,
  ids: Seed
): Promise<Record<string, string>> {
  const region: Delta = [
    "deny",
    "task",
    "read",
    "dimension",
    REGION_DIMENSION_ID,
  ]
  const extras: [
    user: string,
    archetype: string,
    deltas: Delta[],
    container?: string,
  ][] = [
    ["d1", ORG_ADMIN_ID, [["deny", "task", "read", "any"], region]],
    [
      "d2",
      ORG_MEMBER_ROLE_ID,
      [
        ["deny", "task", "read", "any"],
        region,
        ["allow", "task", "update", "dimension", REGION_DIMENSION_ID],
      ],
    ],
    [
      "d3",
      ORG_MEMBER_ROLE_ID,
      [
        ["deny", "task", "read", "any"],
        ["allow", "task", "update", "dimension", REGION_DIMENSION_ID],
      ],
    ],
    [
      "l1",
      PROJECT_LEAD_ID,
      [
        ["deny", "task", "read", "any"],
        ["allow", "task", "update", "any"],
      ],
      ids.P1,
    ],
  ]
  const users: Record<string, string> = Object.fromEntries(
    Object.entries(ids).filter(([key]) => /^[ux]\d+$/.test(key))
  )
  for (const [user, archetype, deltas, container] of extras) {
    const sub = await signUp(client)
    const member = randomUUID()
    const role = randomUUID()
    users[user] = sub
    await insert(client, "org_member", {
      id: member,
      org_id: ids.A,
      user_id: sub,
    })
    await insert(client, "org_roles", { id: role, org_id: ids.A, archetype })
    for (const [i, delta] of deltas.entries())
      await insert(
        client,
        "org_roles_delta",
        orgDeltaRow(ids.A!, role, i + 1, delta)
      )
    await insert(client, "org_role_assignments", {
      org_id: ids.A,
      ...assignmentRow(member, {
        customRole: role,
        container: container ?? null,
      }),
    })
  }
  return users
}

const value = (expr: string) => `SELECT ${expr} AS v`
const mineCount = (where: string) =>
  `SELECT count(*)::int AS v FROM simetra.rights_mine() WHERE ${where}`
const any = (action: string, object = "task") =>
  set(`simetra.rights_any('${action}','${object}')`)
const own = (action: string) => set(`simetra.rights_own('${action}','task')`)
const containers = set(
  "simetra.rights_container('read','task','any',NULL::uuid)"
)
const hasRight = (action: string, object: string, extent = "any") =>
  value(`simetra.has_right('${action}','${object}','${extent}',NULL::uuid)`)

/**
 * Перевірка: користувач, запит з одним значенням `v` і очікування — масив
 * ключів засіву (множина) чи стала.
 */
type Check = [user: string, sql: string, expected: string[] | boolean | number]

/**
 * Задачі, які відкривають предикати читання `Task` (OR предикатів,
 * `docs/architecture/rights.md` «Політики читання»).
 */
let readableTasks = ""

const CASES: [name: string, checks: (() => Check[]) | Check[]][] = [
  ["any", [["u1", any("read"), ["A"]]]],
  ["foreign-tenant", [["u4", any("read"), []]]],
  [
    "deny-keeps-own",
    [
      ["u2", any("read"), []],
      ["u2", own("read"), ["A"]],
    ],
  ],
  ["closure", [["u2", any("update"), []]]],
  [
    "closure-same-assignment",
    [
      ["u22", any("update"), []],
      ["u22", any("read"), ["A"]],
    ],
  ],
  [
    "closure-chain",
    [
      ["u9", any("post"), []],
      ["u9", any("unpost"), []],
      ["u9", own("post"), ["A"]],
    ],
  ],
  [
    "closure-extents",
    [
      ["u10", own("post"), []],
      ["u10", any("update"), []],
    ],
  ],
  [
    "domain",
    [
      ["u2", hasRight("read", "announcement"), true],
      ["u2", hasRight("create", "announcement"), false],
    ],
  ],
  [
    "global-catalog",
    [
      ["u2", hasRight("read", "global_role_assignments"), false],
      ["u3", hasRight("read", "global_role_assignments"), false],
    ],
  ],
  [
    "level-mismatch",
    [
      ["u11", hasRight("read", "announcement"), false],
      ["u12", any("delete"), []],
      ["u13", containers, []],
      ["u14", hasRight("read", "announcement"), false],
    ],
  ],
  ["orphan", [["u2", hasRight("read", "gone"), false]]],
  [
    "full-access",
    [
      ["u3", any("delete"), ["A"]],
      ["u3", hasRight("read", "announcement"), true],
    ],
  ],
  ["container", [["u1", containers, ["P1"]]]],
  ["foreign-container", [["u8", containers, []]]],
  ["cross-kind-assignment", [["x1", any("delete"), []]]],
  [
    "cross-kind-own",
    () => [
      ["x2", readableTasks, ["tx2"]],
      [
        "x2",
        set(`simetra.rights_my_members('${ORG_KIND_ID}'::uuid)`),
        ["x2@A"],
      ],
    ],
  ],
  [
    "container-null",
    [
      ["u16", containers, []],
      ["u16", any("read"), []],
    ],
  ],
  [
    "container-ignored",
    [
      ["u17", mineCount("level <> 'container' AND container IS NOT NULL"), 0],
      ["u17", containers, []],
    ],
  ],
  [
    "container-only",
    [
      ["u18", any("read"), []],
      ["u18", own("read"), []],
      [
        "u18",
        set(`simetra.rights_dim('read','task','${REGION_DIMENSION_ID}'::uuid)`),
        [],
      ],
      ["u18", containers, ["P1"]],
    ],
  ],
  // Позначка видалення контейнера прав не відкликає — мутації
  // немає, бо це відсутність фільтра, а не запобіжник
  // (`docs/architecture/rights-administration.md` «Системні об'єкти прав»).
  ["container-deletion-mark", [["u21", containers, ["P3"]]]],
  [
    "every-user-archetype",
    [["u19", mineCount("scope IS NOT NULL AND level = 'everyUser'"), 0]],
  ],
  [
    "other-scope-kind",
    [
      ["u20", any("read", "team_note"), []],
      ["u20", mineCount("object = 'team_note'"), 0],
    ],
  ],
  [
    "global",
    [
      ["u5", hasRight("read", "announcement"), true],
      ["u5", any("read"), []],
    ],
  ],
  [
    "global-custom-allow",
    [
      ["u23", hasRight("create", "announcement"), true],
      ["u5", hasRight("create", "announcement"), false],
    ],
  ],
  ["every-user", [["u4", hasRight("read", "users", "own"), true]]],
  ["deletion-mark", [["u6", any("read"), []]]],
  ["custom-deletion-mark", [["u15", own("read"), []]]],
  [
    "invalid-user",
    [
      ["u7", any("read"), []],
      ["u7", hasRight("read", "users", "own"), false],
    ],
  ],
  [
    "dimension-values",
    [
      [
        "u1",
        set(`simetra.rights_dimension_values('${REGION_DIMENSION_ID}'::uuid)`),
        ["R1", "R2"],
      ],
    ],
  ],
  ["predicate", () => [["u2", readableTasks, ["t2"]]]],
]

describe("rights functions with a scope kind", () => {
  const tx = describeTransaction()
  let ids: Seed = {}

  beforeAll(async () => {
    const model = await scopeKindModel()
    const client = await tx.open()
    await deploy(client, model)
    ids = await seedScopeKind(client)
    const contract = tableRights(model.contracts.rights).find(
      (c) => c.objectId === TASK_ID
    )!
    const main = mainTableOf(model.physical, TASK_ID)!
    const predicates = rightsPredicates(
      contract,
      "read",
      main,
      main,
      "select"
    ).map(
      (p) => `(${p.conditions.map((c) => renderCondition(c)).join(" AND ")})`
    )
    readableTasks = `SELECT coalesce(array_agg(t.id::text), '{}') AS v FROM public.task t WHERE ${predicates.join(" OR ")}`
  })

  afterAll(() => tx.close())

  it.each(CASES)("%s", async (_, checks) => {
    for (const [user, sql, expected] of typeof checks === "function"
      ? checks()
      : checks) {
      // Невідомий ключ дав би claims без `sub` — і порожні множини без причини.
      const sub = ids[user]
      if (sub === undefined) throw new Error(`unknown seed key ${user}`)
      const result = await queryAs<{ v: unknown }>(
        tx.client(),
        "user",
        claimsFor("user", sub),
        sql
      )
      const want = Array.isArray(expected)
        ? expected.map((key) => ids[key]!).sort()
        : expected
      // Мʼяка перевірка: червоні всі розбіжності кейсу, а не лише перша.
      expect.soft(outcome(result), `${user}: ${sql}`).toEqual(want)
    }
  })

  // Замикання після переписування дає рівно рядки тіла до нього
  // (`docs/architecture/rights.md` «Складання»). Засів опису плюс кастомні ролі
  // з дельтами виміру й кастомна контейнерна роль: замикання знімає рядки й на
  // обсязі `dimension`, і в контейнері.
  it("closure-equivalence: the rows of the closure before the rewrite", async () => {
    const client = tx.client()
    await client.query("SAVEPOINT closure_oracle")
    try {
      await installClosureOracle(client, "scope-kind")
      const users = await seedClosureExtras(client, ids)
      expectEquivalent("rights_mine", await mineEquivalence(client, users))
      const scope = { level: "scope", levelId: ORG_KIND_ID }
      const dim = (effect: string, action: string) => ({
        effect,
        object: "task",
        action,
        extent: "dimension",
        dimension: REGION_DIMENSION_ID,
      })
      const anyDelta = (effect: string, action: string) => ({
        effect,
        object: "task",
        action,
        extent: "any",
        dimension: null,
      })
      expectEquivalent(
        "rights_role_grants",
        await roleGrantsEquivalence(client, {
          admin: { ...scope, archetype: ORG_ADMIN_ID, delta: [] },
          adminDimDeny: {
            ...scope,
            archetype: ORG_ADMIN_ID,
            delta: [anyDelta("deny", "read"), dim("deny", "read")],
          },
          member: { ...scope, archetype: ORG_MEMBER_ROLE_ID, delta: [] },
          memberUpdate: {
            ...scope,
            archetype: ORG_MEMBER_ROLE_ID,
            delta: [anyDelta("deny", "read"), anyDelta("allow", "update")],
          },
          memberDim: {
            ...scope,
            archetype: ORG_MEMBER_ROLE_ID,
            delta: [
              anyDelta("deny", "read"),
              dim("deny", "read"),
              dim("allow", "update"),
            ],
          },
          memberDimKept: {
            ...scope,
            archetype: ORG_MEMBER_ROLE_ID,
            delta: [anyDelta("deny", "read"), dim("allow", "update")],
          },
          lead: {
            level: "container",
            levelId: PROJECT_ID,
            archetype: PROJECT_LEAD_ID,
            delta: [anyDelta("deny", "read"), anyDelta("allow", "update")],
          },
          support: {
            level: "global",
            levelId: null,
            archetype: SUPPORT_ID,
            delta: [],
          },
          everyone: {
            level: "everyUser",
            levelId: null,
            archetype: EVERYONE_ID,
            delta: [],
          },
        })
      )
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT closure_oracle")
    }
  })

  it("anon may not execute a set function", async () => {
    expect(
      await queryAs(
        tx.client(),
        "anonymous",
        claimsFor("anonymous"),
        "SELECT simetra.rights_any('read','task')"
      )
    ).toEqual({ code: "42501" })
  })
})

/**
 * І8 (Р-ПМ1b-5), поряд із кейсом `dimension-values`: дослівна функція значень
 * виміру — читач без суду рівня (`dimensionNarrows`), бо вимір лише звужує
 * всередині гранту й межі (`docs/architecture/rights-administration.md`
 * «Аналіз прав»). Доказ: `region_ids` віддає регіони всіх організацій, вид
 * `org` має дослівну функцію множини (`org_ids`), а службовий `S` з фактом
 * рівня A має рядок учасника й `RegionReader` і в B (засів режиму
 * обслуговування). Грант і вимір рядок B пропускають — ховає його лише межа
 * тенанта; людина `h` з тими самими рядками — контроль. Межу політики виконує
 * лише Postgres.
 */
describe("dimension value function of a service user", () => {
  const tx = describeTransaction()
  const ids: Seed = {}
  const key = (name: string) => {
    const id = ids[name]
    if (id === undefined) throw new Error(`unknown seed key ${name}`)
    return id
  }
  const REGION_READER_ID = uuid(9981)
  const as = async (user: string, sql: string) =>
    outcome(
      await queryAs<{ v: unknown }>(
        tx.client(),
        "user",
        actorClaims(key(user)),
        sql
      )
    )

  beforeAll(async () => {
    const files = signalTopicDomain(
      dimensionFunction(),
      profileLayer(),
      principalsLayer(),
      {
        [ROLE_FILE("RegionReader")]: role(
          REGION_READER_ID,
          "RegionReader",
          { scopeKind: "org" },
          { grants: [grant(TASK, ["read"], { dimension: "region" })] }
        ),
      }
    )
    files.set(
      "sql/public/region.sql",
      `CREATE FUNCTION public.region_ids() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${pinnedSettingsClause()} AS $$ SELECT r.id FROM public.region r $$;`
    )
    const result = await compileRights(files)
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    const client = await tx.open()
    await deploy(client, result.model!)
    for (const org of ["A", "B"]) {
      ids[org] = randomUUID()
      await insert(client, "organization", { id: ids[org] })
      ids[`r${org}`] = randomUUID()
      await insert(client, "region", { id: ids[`r${org}`], org_id: ids[org] })
    }
    ids["S@A"] = randomUUID()
    ids.h = await signUp(client)
    ids.S = await serviceUser(client, "machine", {
      kind: ORG_KIND_ID,
      scope: key("A"),
      member: key("S@A"),
    })
    for (const user of ["h", "S"])
      for (const org of ["A", "B"]) {
        const member = `${user}@${org}`
        ids[member] ??= randomUUID()
        await inMaintenance(client, () =>
          insert(client, "org_member", {
            id: key(member),
            org_id: key(org),
            user_id: key(user),
          })
        )
        await insert(client, "org_role_assignments", {
          org_id: key(org),
          ...assignmentRow(key(member), { archetype: REGION_READER_ID }),
        })
      }
    for (const org of ["A", "B"]) {
      ids[`t${org}`] = randomUUID()
      await insert(client, "task", {
        id: key(`t${org}`),
        org_id: key(org),
        date: new Date(),
        assignee_id: key(`h@${org}`),
        region_id: key(`r${org}`),
      })
    }
    await client.query("SET CONSTRAINTS ALL IMMEDIATE")
    await client.query("SET CONSTRAINTS ALL DEFERRED")
  }, 120_000)

  afterAll(() => tx.close())

  it("dimension-values-service: rows outside the service user's boundary stay hidden", async () => {
    const keys = (names: string[]) => names.map(key).sort()
    const tasks = `SELECT coalesce(array_agg(t.id::text), '{}') AS v FROM public.task t WHERE t.id IN ('${key("tA")}', '${key("tB")}')`
    // Передумови: функція значень дає S регіон B, грант виміру і функція
    // множини — скоуп B; без межі рядок B пройшов би.
    expect
      .soft(
        await as(
          "S",
          set(`simetra.rights_dimension_values('${REGION_DIMENSION_ID}'::uuid)`)
        )
      )
      .toEqual(keys(["rA", "rB"]))
    expect
      .soft(
        await as(
          "S",
          set(
            `simetra.rights_dim('read','task','${REGION_DIMENSION_ID}'::uuid)`
          )
        )
      )
      .toEqual(keys(["A", "B"]))
    // Функцію множини кличе лише власник: її вихід для S — з claims S.
    expect
      .soft(
        outcome({
          rows: await queryAsOwner<{ v: unknown }>(
            tx.client(),
            actorClaims(key("S")),
            set("public.org_ids()")
          ),
        })
      )
      .toEqual(keys(["A", "B"]))
    expect.soft(await as("h", tasks)).toEqual(keys(["tA", "tB"]))
    expect.soft(await as("S", tasks)).toEqual(keys(["tA"]))
  })
})

/**
 * `read` від імені `user` у точці збереження; `snapshot` — після запису в
 * джерело прав, коли функції фактів читають знімок транзакції, а не живі
 * таблиці.
 */
async function underRights<T>(
  client: pg.Client,
  user: string,
  snapshot: boolean,
  read: () => Promise<T>
): Promise<T> {
  const claims = claimsFor("user", user)
  await client.query("SAVEPOINT under_rights")
  try {
    if (snapshot) {
      await setLocalSetting(
        client,
        SESSION_CLAIMS_SETTING,
        JSON.stringify(claims)
      )
      await setLocalSetting(
        client,
        COMMAND_SETTING,
        JSON.stringify({
          action: "update",
          object: "users",
          root: randomUUID(),
        })
      )
      // Тригер оператора бере знімок і на нулі рядків.
      await client.query("UPDATE public.users SET id = id WHERE false")
    }
    const { rows: taken } = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM simetra.${SNAPSHOT_TABLES.header.name} WHERE xid = txid_current() AND fact = 'rights'`
    )
    expect(taken[0]!.n, "the rights snapshot is taken").toBe(snapshot ? 1 : 0)
    await asRole(client, "user", claims)
    return await read()
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT under_rights")
  }
}

/**
 * Дельта `deny write` чи `deny read` знімає `append` (ADR-0205). Віднімання в
 * базі має дві форми — вікно тіла прав і `EXCEPT` у `rights_role_grants`, —
 * тож кожен випадок читають усі шляхи: живе, збережене й парне. Таблиця та
 * сама, що для ролі в коді (`rights-expand.test.ts`).
 */
describe("a denial delta of write or read removes append (ADR-0205)", () => {
  const tx = describeTransaction()
  const users: string[] = []
  let late = ""
  let lateRole = ""

  beforeAll(async () => {
    const result = await compileRights(
      policyDomain(denialRoles(false), profileLayer())
    )
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    const client = await tx.open()
    await deploy(client, result.model!)
    const org = randomUUID()
    await insert(client, "organization", { id: org })
    const holder = async (archetype: string, deltas: Delta[]) => {
      const user = await signUp(client)
      const member = randomUUID()
      const customRole = randomUUID()
      await insert(client, "org_member", {
        id: member,
        org_id: org,
        user_id: user,
      })
      await insert(client, "org_roles", {
        id: customRole,
        org_id: org,
        archetype,
      })
      for (const [i, delta] of deltas.entries())
        await insert(
          client,
          "org_roles_delta",
          orgDeltaRow(org, customRole, i + 1, delta)
        )
      await insert(client, "org_role_assignments", {
        org_id: org,
        ...assignmentRow(member, { customRole }),
      })
      return { user, customRole }
    }
    for (const [index, { change }] of DENIAL_CASES.entries())
      users.push((await holder(denialRoleId(index), change.map(delta))).user)
    // Архетип без прав на регістр: заборона стоїть у ролі наперед.
    const early = await holder(ORG_MEMBER_ROLE_ID, [
      delta(["deny", "write", "region"]),
    ])
    late = early.user
    lateRole = early.customRole
  })

  afterAll(() => tx.close())

  type Change = (typeof DENIAL_CASES)[number]["change"][number]
  function delta([effect, action, extent]: Change): Delta {
    return extent === "any"
      ? [effect, REGION_NOTES_TABLE, action, extent]
      : [effect, REGION_NOTES_TABLE, action, "dimension", REGION_DIMENSION_ID]
  }
  const ROWS = `SELECT coalesce(json_agg(json_build_array(m.action, CASE m.extent WHEN 'dimension' THEN 'region' ELSE m.extent END) ORDER BY m.action, m.extent), '[]') AS v FROM`
  const mineOf = (args: string) =>
    `${ROWS} simetra.rights_mine(${args}) m WHERE m.object = '${REGION_NOTES_TABLE}'`
  const READS = {
    all: mineOf(""),
    append: mineOf(`'append', '${REGION_NOTES_TABLE}'`),
    write: mineOf(`'write', '${REGION_NOTES_TABLE}'`),
    hasAppend: value(
      `simetra.has_right('append', '${REGION_NOTES_TABLE}', 'dimension', '${REGION_DIMENSION_ID}'::uuid)`
    ),
  }

  /** Відповіді `READS` від імені `user`; `snapshot` — після запису прав. */
  const readsOf = (user: string, snapshot: boolean) =>
    underRights(tx.client(), user, snapshot, async () => {
      const out: Record<string, unknown> = {}
      for (const [name, sql] of Object.entries(READS)) {
        const { rows } = await tx.client().query<{ v: unknown }>(sql)
        out[name] = rows[0]!.v
      }
      return out
    })
  const expectedReads = (rows: (typeof DENIAL_CASES)[number]["expected"]) => ({
    all: rows,
    append: rows.filter(([action]) => action === "append"),
    write: rows,
    // `has_right` питає рівно свій обсяг: рядок `any` за нього не відповідає.
    hasAppend: rows.some(
      ([action, extent]) => action === "append" && extent === "region"
    ),
  })

  it.each(DENIAL_CASES.map((c, index) => ({ ...c, index })))(
    "$name",
    async ({ index, change, expected }) => {
      const want = expectedReads(expected)
      expect.soft(await readsOf(users[index]!, false), "live").toEqual(want)
      expect.soft(await readsOf(users[index]!, true), "snapshot").toEqual(want)
      const deltas = change
        .map(delta)
        .map(([effect, object, action, extent, dimension = null]) => ({
          effect,
          object,
          action,
          extent,
          dimension,
        }))
      const { rows } = await tx
        .client()
        .query<{ v: unknown }>(
          `${ROWS} simetra.rights_role_grants('scope', $1, $2, $3::jsonb) m`,
          [ORG_KIND_ID, denialRoleId(index), JSON.stringify(deltas)]
        )
      expect.soft(rows[0]!.v, "rights_role_grants").toEqual(expected)
    }
  )

  it("an earlier deny write removes append the archetype gets later", async () => {
    expect(await readsOf(late, false)).toEqual(expectedReads([]))
    await inMaintenance(tx.client(), () =>
      tx
        .client()
        .query("UPDATE public.org_roles SET archetype = $1 WHERE id = $2", [
          REGION_WRITER_ID,
          lateRole,
        ])
    )
    const want = expectedReads([["read", "region"]])
    expect.soft(await readsOf(late, false), "live").toEqual(want)
    expect.soft(await readsOf(late, true), "snapshot").toEqual(want)
  })
})

/**
 * Тіло прав читає дельти `deny` лише кастомних ролей актора. Повний набір прав
 * від цього не залежить: кожна роль знімає лише своє, а чужа — нічого.
 * Очікування — літерали, а не друга копія запиту.
 */
describe("a denial delta applies to its own custom role only", () => {
  const tx = describeTransaction()
  const NOTES_ALL_ID = uuid(6890)
  const users: Record<string, string> = {}
  const scopes: Record<string, string> = {}

  beforeAll(async () => {
    const result = await compileRights(
      policyDomain(
        writableRegister(),
        {
          [ROLE_FILE("NotesAll")]: role(
            NOTES_ALL_ID,
            "NotesAll",
            { scopeKind: "org" },
            {
              grants: [
                grant(
                  objects(["InformationRegister", "RegionNotes"]),
                  ["read", "append", "write"],
                  "any"
                ),
              ],
            }
          ),
          [ROLE_FILE("Support")]: {
            grants: [
              grant(
                objects(["Document", "Announcement"]),
                ["read", "create"],
                "any"
              ),
            ],
          },
        },
        profileLayer()
      )
    )
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    const client = await tx.open()
    await deploy(client, result.model!)
    for (const org of ["A", "B"]) {
      scopes[org] = randomUUID()
      await insert(client, "organization", { id: scopes[org] })
    }
    const orgRole = async (org: string, deltas: Delta[]) => {
      const id = randomUUID()
      await insert(client, "org_roles", {
        id,
        org_id: scopes[org],
        archetype: NOTES_ALL_ID,
      })
      for (const [i, delta] of deltas.entries())
        await insert(
          client,
          "org_roles_delta",
          orgDeltaRow(scopes[org]!, id, i + 1, delta)
        )
      return id
    }
    const globalRole = async (delta: Delta) => {
      const id = randomUUID()
      await insert(client, "global_roles", { id, archetype: SUPPORT_ID })
      await insert(client, "global_roles_delta", globalDeltaRow(id, 1, delta))
      return id
    }
    const member = async (
      user: string,
      org: string,
      assignment: { archetype: string } | { customRole: string }
    ) => {
      users[user] ??= await signUp(client)
      const id = randomUUID()
      await insert(client, "org_member", {
        id,
        org_id: scopes[org],
        user_id: users[user],
      })
      await insert(client, "org_role_assignments", {
        org_id: scopes[org],
        ...assignmentRow(id, assignment),
      })
    }
    // Три кастомні ролі двох рівнів, у кожної своя заборона.
    await member("several", "A", {
      customRole: await orgRole("A", [
        notes("deny", "write", "any"),
        notes("deny", "write", "dimension"),
      ]),
    })
    await member("several", "B", {
      customRole: await orgRole("B", [notes("deny", "append", "dimension")]),
    })
    const held = await globalRole(["deny", "announcement", "create", "any"])
    await insert(
      client,
      "global_role_assignments",
      assignmentRow(users.several!, { customRole: held })
    )
    // Чужі ролі того самого архетипу: сусід у тому самому тенанті знімає все, а
    // глобальну роль без носія не має ніхто.
    await member("denied", "A", {
      customRole: await orgRole("A", [
        notes("deny", "read", "any"),
        notes("deny", "read", "dimension"),
        notes("deny", "write", "any"),
        notes("deny", "write", "dimension"),
      ]),
    })
    await globalRole(["deny", "announcement", "read", "any"])
    await member("undenied", "A", { customRole: await orgRole("A", []) })
    await member("plain", "A", { archetype: NOTES_ALL_ID })
  })

  afterAll(() => tx.close())

  function notes(
    effect: Delta[0],
    action: string,
    extent: "any" | "dimension"
  ): Delta {
    return extent === "any"
      ? [effect, REGION_NOTES_TABLE, action, extent]
      : [effect, REGION_NOTES_TABLE, action, extent, REGION_DIMENSION_ID]
  }

  /** Усі права на `RegionNotes` у тенанті `org`. */
  const ALL = (org: string) =>
    ["append", "read", "write"].flatMap((action) =>
      ["any", "dimension"].map(
        (extent) => `scope ${org} ${REGION_NOTES_TABLE} ${action} ${extent}`
      )
    )
  /** Роль «кожного користувача» домену: кожен читає власний рядок. */
  const SELF = "everyUser - users read own"
  const EXPECTED: [user: string, rights: string[]][] = [
    [
      "several",
      [
        SELF,
        "global - announcement read any",
        "scope A region_notes read any",
        "scope A region_notes read dimension",
        "scope B region_notes append any",
        "scope B region_notes read any",
        "scope B region_notes read dimension",
        "scope B region_notes write any",
        "scope B region_notes write dimension",
      ],
    ],
    ["denied", [SELF]],
    ["undenied", [SELF, ...ALL("A")]],
    ["plain", [SELF, ...ALL("A")]],
  ]

  it.each(EXPECTED)("%s: the full set of rights", async (user, expected) => {
    for (const snapshot of [false, true]) {
      const rights = await underRights(
        tx.client(),
        users[user]!,
        snapshot,
        async () => {
          const { rows } = await tx.client().query<{
            level: string
            scope: string | null
            right: string
          }>(`SELECT m.level, m.scope, concat_ws(' ', m.object, m.action, m.extent) AS "right" FROM simetra.rights_mine() m`)
          return rows
            .map(({ level, scope, right }) => {
              const org = Object.keys(scopes).find((k) => scopes[k] === scope)
              return `${level} ${org ?? "-"} ${right}`
            })
            .sort()
        }
      )
      expect.soft(rights, snapshot ? "snapshot" : "live").toEqual(expected)
    }
  })
})

/**
 * Однотенантний проєкт, де глобальний рівень призначень покриває прийняте
 * джерело, а глобальні довідники лишаються за контейнерний рівень `Project`
 * (`docs/architecture/rights.md` «Джерела членства й призначень»): так поруч
 * живуть глобальне призначення й архетип покритого рівня — обидва з
 * `storage_id` `NULL`, і розрізняє їх лише рівень зберігання.
 */
async function singleTenantModel(): Promise<CompiledModel> {
  const result = await compileRights(
    singleTenantRights({
      [PROJECT_FILE]: { assignmentSources: [globalGrantsSource()] },
      [GRANT_FILE]: grantTable(),
      [ROLE_FILE("Support")]: role(SUPPORT_ID, "Support", "global", {
        grants: [grant(TASK, ["read"], "any")],
      }),
    })
  )
  expect(result.diagnostics.map((d) => [d.severity, d.code])).toEqual([
    ["warning", "rights.adopted-source-writes"],
  ])
  return result.model!
}

describe("rights functions without scope kinds", () => {
  const tx = describeTransaction()
  let s1 = ""
  let s2 = ""
  let p1 = ""

  beforeAll(async () => {
    const model = await singleTenantModel()
    const client = await tx.open()
    await deploy(client, model)
    s1 = await signUp(client)
    s2 = await signUp(client)
    p1 = randomUUID()
    await insert(client, "project", { id: p1 })
    await insert(client, "project", { id: randomUUID() })
    await insert(
      client,
      "global_role_assignments",
      assignmentRow(s1, { archetype: PROJECT_LEAD_ID, container: p1 })
    )
    await insert(
      client,
      "global_role_assignments",
      assignmentRow(s2, { archetype: SUPPORT_ID })
    )
  })

  const as = (sub: string, sql: string) =>
    queryAs<{ v: unknown }>(tx.client(), "user", claimsFor("user", sub), sql)

  afterAll(() => tx.close())

  it("single-tenant-container: a container role opens its container only", async () => {
    expect.soft(outcome(await as(s1, hasRight("read", "task")))).toBe(false)
    expect.soft(outcome(await as(s1, containers))).toEqual([p1])
  })

  // Рядок глобального довідника не вмикає архетип рівня,
  // покритого джерелом, хоч `storage_id` обох — `NULL`
  // (`docs/architecture/rights.md` «Джерела членства й призначень»).
  it("covered-level-archetype: a global catalog row does not enable it", async () => {
    expect.soft(outcome(await as(s2, hasRight("read", "task")))).toBe(false)
    expect.soft(outcome(await as(s2, mineCount("true")))).toBe(0)
  })
})
