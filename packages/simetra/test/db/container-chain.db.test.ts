import { randomUUID } from "node:crypto"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { CompiledModel } from "simetra/compiler"
import {
  PROVIDER_IDENTITY_SOURCES,
  PROVIDER_OWNER_ROLES,
  quoteIdent,
} from "simetra/model"
import {
  COMMENT_FILE,
  PROJECT_CATALOG_FILE,
  ROLE_FILE,
  TASK_FILE,
  catalog,
  compileRights,
  grant,
  objects,
  refAttribute,
  role,
  withRoles,
} from "../../src/compiler/__tests__/fixtures/rights"
import { uuid } from "../../src/compiler/__tests__/helpers"
import { identityGrantSql } from "../../src/schema/apply/postgres-cluster"
import { authLoginRole, signUp } from "./auth"
import { migrateBetterAuth } from "./better-auth"
import {
  claimsFor,
  queryAs,
  superuserClient,
  testDatabaseName,
  testDatabaseUrl,
  testSuperuserUrl,
  withSessionOptions,
} from "./connection"
import {
  type Seed,
  assignmentRow,
  deploy,
  insert,
  outcome,
  profileLayer,
} from "./rights-seed"

/**
 * Ланцюжок прив'язок до контейнера на справжньому Postgres (спека прав
 * контейнера §2, §4): `Space` (контейнер) ← `Project` ← `Task` ←
 * `TaskComment`, тож коментар — рівень 3 і читає копію задачі. DB-рівень, бо
 * що тригери копій пишуть на вставці й зміні, що бачить політика за копією і
 * хто на чиєму замку чекає, вирішує Postgres. База — тегована: сценарій двох
 * сесій потребує закоміченої моделі, а спільну базу тестів комітом засмічувати
 * не можна; решта сценаріїв іде в транзакції, яку відкочує `afterAll`.
 */

const SPACE_FILE = "catalogs/Space/Space.meta.json"
const SPACE_LEAD_ID = uuid(7642)
/** Копії ланцюжка (Р-К1-3): колонка реквізиту й кінцева колонка `space_id`. */
const TASK_COPY = "project_id_space_id"
const COMMENT_COPY = "task_id_space_id"

const SPACE = { kind: "Catalog", name: "Space" }

const NUMBERED_TASK_FILE = "documents/NumberedTask/NumberedTask.meta.json"
const NUMBERED_COMMENT_FILE =
  "catalogs/NumberedComment/NumberedComment.meta.json"

/** Задача й коментар ланцюжка: таблиці, що їх пишуть сценарії І7. */
interface Chain {
  task: string
  comment: string
}
const PLAIN: Chain = { task: "task", comment: "task_comment" }
/** Типова нумерація з періодом — генерована колонка в унікальному ключі. */
const NUMBERED: Chain = { task: "numbered_task", comment: "numbered_comment" }

/**
 * Контейнер `Space` замість `Project`: проєкт прив'язаний до простору, задача
 * — до проєкту, коментар — до задачі. Роль простору читає коментарі.
 */
async function chainModel(): Promise<CompiledModel> {
  const result = await compileRights(
    withRoles(profileLayer(), {
      [SPACE_FILE]: catalog(uuid(7640), "Space", "space", {
        rightsContainer: true,
      }),
      [PROJECT_CATALOG_FILE]: {
        rightsContainer: undefined,
        containerBinding: "space",
        attributes: [refAttribute(7641, "space", "space_id", SPACE)],
      },
      // Нумерація з періодом — генерована колонка в унікальному ключі: тоді
      // кожен `UPDATE` задачі — зміна ключа рядка, і її замок `FOR UPDATE`
      // конфліктує з `FOR KEY SHARE` перевірки FK вставки коментаря. Такий
      // сторонній замок сховав би відсутність `FOR SHARE` у тригері виведення.
      [TASK_FILE]: { containerBinding: "project", numberPeriodicity: "None" },
      [COMMENT_FILE]: { containerBinding: "task" },
      // Та сама пара з типовою нумерацією: замок ключа задачі там справжній,
      // і І7 тримає лише порядок «спершу переприв'язування».
      [NUMBERED_TASK_FILE]: {
        id: uuid(7643),
        kind: "Document",
        name: "NumberedTask",
        physicalName: NUMBERED.task,
        kindLabel: NUMBERED.task,
        scope: "org",
        containerBinding: "project",
        attributes: [
          refAttribute(7644, "project", "project_id", {
            kind: "Catalog",
            name: "Project",
          }),
        ],
      },
      [NUMBERED_COMMENT_FILE]: catalog(
        uuid(7645),
        "NumberedComment",
        NUMBERED.comment,
        {
          containerBinding: "task",
          attributes: [
            refAttribute(7646, "task", "task_id", {
              kind: "Document",
              name: "NumberedTask",
            }),
          ],
        }
      ),
      [ROLE_FILE("ProjectLead")]: null,
      [ROLE_FILE("SpaceLead")]: role(
        SPACE_LEAD_ID,
        "SpaceLead",
        { container: SPACE },
        {
          grants: [grant(objects(["Catalog", "TaskComment"]), ["read"], "any")],
        }
      ),
    })
  )
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  // Без періоду в унікальному ключі нумерований випадок мовчки збігся б з
  // простим: генерована колонка ключа — те, що робить його іншим.
  const numbered = result.model!.physical.tables.find(
    (t) => t.name === NUMBERED.task
  )!
  const generated = new Set(
    numbered.columns.filter((c) => c.generated !== undefined).map((c) => c.name)
  )
  expect(
    numbered.uniques.some((u) => u.columns.some((c) => generated.has(c)))
  ).toBe(true)
  return result.model!
}

const database = testDatabaseName("chain")

/** Адреса тестів (суперкористувач з роллю власника) до тегованої бази. */
function ownerUrl(): string {
  const url = new URL(testDatabaseUrl())
  url.pathname = `/${database}`
  return url.toString()
}

async function connect(): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: ownerUrl() })
  await client.connect()
  return client
}

const ids: Seed = {}
let created = false

/** Значення `column` рядка `id` таблиці `table`, від власника. */
async function valueOf(
  client: pg.ClientBase,
  table: string,
  column: string,
  id: string
): Promise<unknown> {
  const { rows } = await client.query<{ v: unknown }>(
    `SELECT ${quoteIdent(column)}::text AS v FROM public.${table} WHERE id = $1`,
    [id]
  )
  return rows[0]?.v
}

/**
 * Новий проєкт простору `space` з задачею таблиці `chain.task`, закомічені;
 * ключі — `P<key>`, `T<key>`.
 */
async function committedChain(
  key: string,
  space: string,
  chain: Chain
): Promise<void> {
  const client = await connect()
  try {
    ids[`P${key}`] = randomUUID()
    ids[`T${key}`] = randomUUID()
    await client.query(
      "INSERT INTO public.project (id, org_id, space_id) VALUES ($1, $2, $3)",
      [ids[`P${key}`], ids.A, ids[space]]
    )
    await client.query(
      `INSERT INTO public.${chain.task} (id, org_id, date, project_id) VALUES ($1, $2, now(), $3)`,
      [ids[`T${key}`], ids.A, ids[`P${key}`]]
    )
  } finally {
    await client.end()
  }
}

beforeAll(async () => {
  const model = await chainModel()
  const owner = PROVIDER_OWNER_ROLES.postgres
  const identity = PROVIDER_IDENTITY_SOURCES.postgres.table
  const auth = authLoginRole()
  // Суперкористувач — лише на те, чого власник не зробить: база, схема
  // ідентичності ролі сервісу автентифікації й гранти власнику на неї, як
  // їх дає стеку `roles`.
  const admin = await superuserClient()
  try {
    await admin.query(
      `CREATE DATABASE ${quoteIdent(database)} OWNER ${quoteIdent(owner)}`
    )
    created = true
  } finally {
    await admin.end()
  }
  const inDatabase = await superuserClient(database)
  try {
    await inDatabase.query(
      `CREATE SCHEMA ${quoteIdent(identity.schema)} AUTHORIZATION ${quoteIdent(auth)}`
    )
    const url = new URL(testSuperuserUrl())
    url.pathname = `/${database}`
    await migrateBetterAuth(
      withSessionOptions(url.toString(), `-c role=${auth}`)
    )
    const grants = identityGrantSql(owner, identity)
    await inDatabase.query(grants.usage)
    await inDatabase.query(grants.table)
  } finally {
    await inDatabase.end()
  }
  const client = await connect()
  try {
    await client.query("BEGIN")
    await deploy(client, model)
    const row = async (key: string, table: string, values = {}) => {
      ids[key] = randomUUID()
      await insert(client, table, { id: ids[key], ...values })
    }
    await row("A", "organization")
    for (const space of ["S1", "S2"])
      await row(space, "space", { org_id: ids.A })
    for (const [n, space] of [
      ["1", "S1"],
      ["2", "S2"],
    ] as const) {
      await row(`P${n}`, "project", { org_id: ids.A, space_id: ids[space] })
      await row(`T${n}`, "task", {
        org_id: ids.A,
        date: new Date(),
        project_id: ids[`P${n}`],
      })
      await row(`C${n}`, "task_comment", {
        org_id: ids.A,
        task_id: ids[`T${n}`],
      })
    }
    for (const user of ["lead", "bare"]) {
      ids[user] = await signUp(client)
      await row(`${user}@A`, "org_member", {
        org_id: ids.A,
        user_id: ids[user],
      })
    }
    await insert(client, "org_role_assignments", {
      org_id: ids.A,
      ...assignmentRow(ids["lead@A"]!, {
        archetype: SPACE_LEAD_ID,
        container: ids.S1,
      }),
    })
    await client.query("COMMIT")
  } finally {
    await client.end()
  }
}, 120_000)

afterAll(async () => {
  if (!created) return
  const admin = await superuserClient()
  try {
    await admin.query(
      `DROP DATABASE IF EXISTS ${quoteIdent(database)} WITH (FORCE)`
    )
  } finally {
    await admin.end()
  }
}, 60_000)

describe("a chain of container bindings", () => {
  let tx: pg.Client
  const key = (name: string) => {
    const id = ids[name]
    if (id === undefined) throw new Error(`unknown seed key ${name}`)
    return id
  }
  const keys = (...names: string[]) => names.map(key).sort()
  const reads = async (user: string, table: string, names: string[]) =>
    outcome(
      await queryAs<{ v: unknown }>(
        tx,
        "user",
        claimsFor("user", key(user)),
        `SELECT coalesce(array_agg(t.id::text), '{}') AS v FROM public.${table} t WHERE t.id = ANY ($1::uuid[])`,
        [names.map(key)]
      )
    )
  /** Копії задачі й коментаря рядків `task`, `comment`. */
  const copies = async (task: string, comment: string) => ({
    task: await valueOf(tx, "task", TASK_COPY, key(task)),
    comment: await valueOf(tx, "task_comment", COMMENT_COPY, key(comment)),
  })
  /** `fn` у точці збереження, яку відкочує: сценарії не бачать змін один одного. */
  const scenario = async (fn: () => Promise<void>) => {
    await tx.query("SAVEPOINT scenario")
    try {
      await fn()
    } finally {
      await tx.query("ROLLBACK TO SAVEPOINT scenario")
    }
  }

  beforeAll(async () => {
    tx = await connect()
    await tx.query("BEGIN")
  })

  afterAll(async () => {
    await tx.query("ROLLBACK").catch(() => undefined)
    await tx.end()
  })

  it("a holder of a role in the container reads a level-3 row through its chain copy", async () => {
    expect(await copies("T1", "C1")).toEqual({
      task: key("S1"),
      comment: key("S1"),
    })
    expect(await copies("T2", "C2")).toEqual({
      task: key("S2"),
      comment: key("S2"),
    })
    expect(await reads("lead", "task_comment", ["C1", "C2"])).toEqual(
      keys("C1")
    )
    expect(await reads("bare", "task_comment", ["C1", "C2"])).toEqual([])
  })

  // І6: копію ланцюжка пише лише платформа.
  it("a chain copy given by INSERT or UPDATE is ignored", async () => {
    await scenario(async () => {
      ids.C3 = randomUUID()
      const { rows } = await tx.query<{ v: string }>(
        `INSERT INTO public.task_comment (id, org_id, task_id, ${COMMENT_COPY}) VALUES ($1, $2, $3, $4) RETURNING ${COMMENT_COPY}::text AS v`,
        [key("C3"), key("A"), key("T1"), key("S2")]
      )
      expect(rows).toEqual([{ v: key("S1") }])
      const forged = (table: string, copy: string, id: string) =>
        tx.query<{ v: string }>(
          `UPDATE public.${table} SET ${copy} = $2 WHERE id = $1 RETURNING ${copy}::text AS v`,
          [key(id), key("S2")]
        )
      expect((await forged("task_comment", COMMENT_COPY, "C1")).rows).toEqual([
        { v: key("S1") },
      ])
      expect((await forged("task", TASK_COPY, "T1")).rows).toEqual([
        { v: key("S1") },
      ])
      expect(await reads("lead", "task_comment", ["C1", "C3"])).toEqual(
        keys("C1", "C3")
      )
    })
  })

  // Спека прав контейнера §4: зміна прив'язки проєкту каскадує копії рівень
  // за рівнем у тій самій транзакції.
  it("rebinding a project moves the copies of its tasks and comments in the same transaction", async () => {
    await scenario(async () => {
      await tx.query("UPDATE public.project SET space_id = $2 WHERE id = $1", [
        key("P1"),
        key("S2"),
      ])
      expect(await copies("T1", "C1")).toEqual({
        task: key("S2"),
        comment: key("S2"),
      })
      expect(await reads("lead", "task_comment", ["C1"])).toEqual([])
    })
  })
})

/**
 * Чекає, доки бекенд `pid` стане на замок або його запит `pending` завершиться:
 * без замка тест бачить «завершився» одразу, а не тайм-аут.
 */
async function blockedOrDone(
  observer: pg.Client,
  pid: number,
  pending: Promise<unknown>
): Promise<"blocked" | "done"> {
  let done = false
  void pending.then(
    () => (done = true),
    () => (done = true)
  )
  for (let waited = 0; waited < 10_000; waited += 25) {
    if (done) return "done"
    const { rows } = await observer.query<{ wait: string | null }>(
      "SELECT wait_event_type AS wait FROM pg_catalog.pg_stat_activity WHERE pid = $1",
      [pid]
    )
    if (rows[0]?.wait === "Lock") return "blocked"
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`backend ${pid} neither finished nor waited on a lock`)
}

// І7: вставка коментаря паралельно з переприв'язуванням проєкту. Тригер
// виведення бере задачу `FOR SHARE`, тож та сесія, що друга, чекає на першу, і
// на `COMMIT` копія коментаря дорівнює прив'язці задачі за будь-якого порядку.
describe("a comment inserted while its project is rebound (two sessions)", () => {
  let a: pg.Client
  let b: pg.Client
  let observer: pg.Client

  beforeAll(async () => {
    a = await connect()
    b = await connect()
    observer = await superuserClient(database)
  })

  afterAll(async () => {
    for (const c of [a, b]) {
      await c.query("ROLLBACK").catch(() => undefined)
      await c.end()
    }
    await observer.end()
  })

  const pidOf = async (c: pg.Client) =>
    (await c.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!
      .pid
  const insertComment = (c: pg.Client, key: string, chain: Chain) => {
    ids[`C${key}`] = randomUUID()
    return c.query(
      `INSERT INTO public.${chain.comment} (id, org_id, task_id) VALUES ($1, $2, $3)`,
      [ids[`C${key}`], ids.A, ids[`T${key}`]]
    )
  }
  const rebind = (c: pg.Client, key: string) =>
    c.query("UPDATE public.project SET space_id = $2 WHERE id = $1", [
      ids[`P${key}`],
      ids.S2,
    ])
  /** Закомічений стан: копії задачі й коментаря ланцюжка `key`. */
  const committed = async (key: string, chain: Chain) => ({
    task: await valueOf(observer, chain.task, TASK_COPY, ids[`T${key}`]!),
    comment: await valueOf(
      observer,
      chain.comment,
      COMMENT_COPY,
      ids[`C${key}`]!
    ),
  })
  /**
   * `first` виконує свій оператор і тримає транзакцію; `second` стартує свій
   * і має стати на замок `first`; потім обидві комітять по черзі.
   */
  const race = async (
    first: { client: pg.Client; run: () => Promise<unknown> },
    second: { client: pg.Client; run: () => Promise<unknown> }
  ) => {
    await first.client.query("BEGIN")
    await first.run()
    await second.client.query("BEGIN")
    const pid = await pidOf(second.client)
    const pending = second.run()
    try {
      const state = await blockedOrDone(observer, pid, pending)
      await first.client.query("COMMIT")
      await pending
      await second.client.query("COMMIT")
      return state
    } finally {
      // Шлях збою: друга сесія не висить на замку першої після тесту
      await first.client.query("ROLLBACK").catch(() => undefined)
      await pending.catch(() => undefined)
      await second.client.query("ROLLBACK").catch(() => undefined)
    }
  }

  // Тайм-аут тесту більший за бюджет опитування `blockedOrDone` (10 с):
  // інакше Vitest обірвав би тест раніше, ніж той назве зависання.
  const RACE_TIMEOUT = 30_000

  it(
    "the comment inserted first: the rebinding waits for it and moves its copy",
    async () => {
      await committedChain("i", "S1", PLAIN)
      const state = await race(
        { client: a, run: () => insertComment(a, "i", PLAIN) },
        { client: b, run: () => rebind(b, "i") }
      )
      expect({ state, ...(await committed("i", PLAIN)) }).toEqual({
        state: "blocked",
        task: ids.S2,
        comment: ids.S2,
      })
    },
    RACE_TIMEOUT
  )

  it(
    "the rebinding first: the insert waits for it and reads the new binding",
    async () => {
      await committedChain("r", "S1", PLAIN)
      const state = await race(
        { client: b, run: () => rebind(b, "r") },
        { client: a, run: () => insertComment(a, "r", PLAIN) }
      )
      expect({ state, ...(await committed("r", PLAIN)) }).toEqual({
        state: "blocked",
        task: ids.S2,
        comment: ids.S2,
      })
    },
    RACE_TIMEOUT
  )

  // Нумерована задача: вставка коментаря чекає й на замок ключа задачі, тож
  // стан «blocked» тут нічого не розрізняє — розрізняє закомічена копія
  // коментаря, яку виведення бере з задачі під `FOR SHARE`.
  it(
    "a numbered task, the rebinding first: the comment copy follows the new binding",
    async () => {
      await committedChain("n", "S1", NUMBERED)
      const state = await race(
        { client: b, run: () => rebind(b, "n") },
        { client: a, run: () => insertComment(a, "n", NUMBERED) }
      )
      expect({ state, ...(await committed("n", NUMBERED)) }).toEqual({
        state: "blocked",
        task: ids.S2,
        comment: ids.S2,
      })
    },
    RACE_TIMEOUT
  )
})
