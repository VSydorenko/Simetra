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
  withSql,
} from "../../src/compiler/__tests__/fixtures/rights"
import { uuid } from "../../src/compiler/__tests__/helpers"
import { identityGrantSql } from "../../src/schema/apply/postgres-cluster"
import { authLoginRole, signUp } from "./auth"
import { migrateBetterAuth } from "./better-auth"
import {
  claimsFor,
  commandAs,
  commandSteps,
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

/**
 * Окремий ланцюжок з довгою ціллю (І14): таблиця обрізається в іменах
 * тригерів, а останній збережений байт — цифра. Свій вид-нащадок, тож
 * перелік нащадків `Project` не росте.
 */
const LONG_TARGET_FILE = "catalogs/LongTarget/LongTarget.meta.json"
const LONG_LEAF_FILE = "catalogs/LongLeaf/LongLeaf.meta.json"
const LONG_TARGET = `rebind_${"x".repeat(34)}1_target_9`
const LONG_LEAF = "long_leaf"

/**
 * Вкладений контейнер (І12): дошка `Board` — сама контейнер із прямою
 * прив'язкою до простору, картка `BoardCard` — прив'язана до дошки. Ланцюжок
 * картки кінчається на дошці, тож роль простору прав на картки не дає.
 */
const BOARD_FILE = "catalogs/Board/Board.meta.json"
const BOARD_CARD_FILE = "catalogs/BoardCard/BoardCard.meta.json"
const BOARD_TABLE = "board"
const BOARD_CARD_TABLE = "board_card"
const BOARD = { kind: "Catalog", name: "Board" }

/** Ролі переприв'язування (спека прав контейнера §2, §4). */
const ROLES = {
  projectEditor: uuid(7660),
  chainEditor: uuid(7661),
  chainNoComment: uuid(7662),
  chainNoTask: uuid(7663),
  chainScope: uuid(7664),
  taskOwn: uuid(7665),
  /** Роль простору з читанням дошок — і нічого на картках. */
  spaceBoards: uuid(7680),
  /** Роль дошки з читанням карток — і нічого на самій дошці. */
  boardCards: uuid(7681),
  /** Роль простору з читанням усього, що прив'язане до простору (селектор). */
  spaceReader: uuid(7686),
}
const TASK = ["Document", "Task"] as const
const COMMENT = ["Catalog", "TaskComment"] as const
const NUMBERED_KINDS = [
  ["Document", "NumberedTask"],
  ["Catalog", "NumberedComment"],
] as const
/** Читання й зміна в обсязі `extent` видів `kinds`. */
const editing = (
  kinds: readonly (readonly [string, string])[],
  extent = "any"
) => ({
  grants: [
    grant(
      objects(...kinds.map(([kind, name]): [string, string] => [kind, name])),
      ["read", "update"],
      extent
    ),
  ],
})

/**
 * Обробник `beforeWrite` проєкту переносить рядок у простір `move_to`
 * присвоєнням `NEW.space_id`: оператор `UPDATE` колонки прив'язки не називає.
 * Ім'я тригера підписки сортується після `project_simetra_carriers_bnd`:
 * тригер переприв'язування як `BEFORE` спрацював би раніше за присвоєння й
 * не побачив би зміни — тест це розрізняє.
 */
const PROJECT_MOVE = {
  layer: {
    "event-subscriptions/ProjectMove/ProjectMove.meta.json": {
      id: uuid(7670),
      kind: "EventSubscription",
      name: "ProjectMove",
      physicalName: "project_zz_move",
      sources: objects(["Catalog", "Project"]),
      event: "beforeWrite",
      handler: { schema: "public", name: "project_move" },
    },
  },
  sql: {
    "sql/public/project-move.sql":
      "CREATE FUNCTION public.project_move() RETURNS trigger LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$ BEGIN IF NEW.move_to IS NOT NULL THEN NEW.space_id := NEW.move_to; NEW.move_to := NULL; END IF; RETURN NEW; END $$;",
  },
}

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
    withSql(
      withRoles(profileLayer(), PROJECT_MOVE.layer, {
        [SPACE_FILE]: catalog(uuid(7640), "Space", "space", {
          rightsContainer: true,
        }),
        [PROJECT_CATALOG_FILE]: {
          rightsContainer: undefined,
          containerBinding: "space",
          attributes: [
            refAttribute(7641, "space", "space_id", SPACE),
            refAttribute(7647, "moveTo", "move_to", SPACE),
          ],
        },
        // Нумерація з періодом — генерована колонка в унікальному ключі: тоді
        // кожен `UPDATE` задачі — зміна ключа рядка, і її замок `FOR UPDATE`
        // конфліктує з `FOR KEY SHARE` перевірки FK вставки коментаря. Такий
        // сторонній замок сховав би відсутність `FOR SHARE` у тригері виведення.
        // Власник задачі — виконавець: обсяг `own` права переприв'язування не дає.
        [TASK_FILE]: {
          containerBinding: "project",
          numberPeriodicity: "None",
          ownership: ["assignee"],
        },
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
        [LONG_TARGET_FILE]: catalog(uuid(7648), "LongTarget", LONG_TARGET, {
          containerBinding: "space",
          attributes: [refAttribute(7649, "space", "space_id", SPACE)],
        }),
        [LONG_LEAF_FILE]: catalog(uuid(7650), "LongLeaf", LONG_LEAF, {
          containerBinding: "target",
          attributes: [
            refAttribute(7651, "target", "target_id", {
              kind: "Catalog",
              name: "LongTarget",
            }),
          ],
        }),
        [BOARD_FILE]: catalog(uuid(7682), "Board", BOARD_TABLE, {
          rightsContainer: true,
          containerBinding: "space",
          attributes: [refAttribute(7683, "space", "space_id", SPACE)],
        }),
        [BOARD_CARD_FILE]: catalog(uuid(7684), "BoardCard", BOARD_CARD_TABLE, {
          containerBinding: "board",
          attributes: [refAttribute(7685, "board", "board_id", BOARD)],
        }),
        [ROLE_FILE("ProjectLead")]: null,
        [ROLE_FILE("SpaceLead")]: role(
          SPACE_LEAD_ID,
          "SpaceLead",
          { container: SPACE },
          {
            grants: [
              grant(objects(["Catalog", "TaskComment"]), ["read"], "any"),
            ],
          }
        ),
        // Право на сам рядок проєкту й довгої цілі — на рівні скоупу; права на
        // нащадків розрізняють сценарії переприв'язування.
        [ROLE_FILE("ProjectEditor")]: role(
          ROLES.projectEditor,
          "ProjectEditor",
          { scopeKind: "org" },
          editing([
            ["Catalog", "Project"],
            ["Catalog", "LongTarget"],
          ])
        ),
        [ROLE_FILE("ChainEditor")]: role(
          ROLES.chainEditor,
          "ChainEditor",
          { container: SPACE },
          editing([TASK, COMMENT, ...NUMBERED_KINDS])
        ),
        [ROLE_FILE("ChainNoComment")]: role(
          ROLES.chainNoComment,
          "ChainNoComment",
          { container: SPACE },
          editing([TASK, ...NUMBERED_KINDS])
        ),
        [ROLE_FILE("ChainNoTask")]: role(
          ROLES.chainNoTask,
          "ChainNoTask",
          { container: SPACE },
          editing([COMMENT, ...NUMBERED_KINDS])
        ),
        [ROLE_FILE("ChainScope")]: role(
          ROLES.chainScope,
          "ChainScope",
          { scopeKind: "org" },
          editing([TASK, COMMENT, ...NUMBERED_KINDS])
        ),
        [ROLE_FILE("SpaceBoards")]: role(
          ROLES.spaceBoards,
          "SpaceBoards",
          { container: SPACE },
          { grants: [grant(objects(["Catalog", "Board"]), ["read"], "any")] }
        ),
        // Селектор `withAction` бере лише види, прив'язані до контейнера ролі,
        // за ланцюжком стадії 3 і без діагностики на решті: якби ланцюжок ішов
        // крізь дошку, картка потрапила б до цієї ролі мовчки — тест читання
        // карток це ловить, а не компіляція фікстури.
        [ROLE_FILE("SpaceReader")]: role(
          ROLES.spaceReader,
          "SpaceReader",
          { container: SPACE },
          { grants: [grant({ withAction: "read" }, ["read"], "any")] }
        ),
        // Без гранту на дошку: рядок дошки читається лише неявно (as_container).
        // Селектор, а не явний список: явний грант на картку мутація ланцюжка
        // відхилила б ще в компіляції, і DB-асерція не мала б шансу почервоніти.
        [ROLE_FILE("BoardCards")]: role(
          ROLES.boardCards,
          "BoardCards",
          { container: BOARD },
          { grants: [grant({ withAction: "read" }, ["read"], "any")] }
        ),
        [ROLE_FILE("TaskOwn")]: role(
          ROLES.taskOwn,
          "TaskOwn",
          { scopeKind: "org" },
          editing([TASK], "own")
        ),
      }),
      PROJECT_MOVE
    )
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
    // Переприв'язування: проєкт без простору, другий проєкт простору S1 і
    // довга ціль з листом.
    await row("P0", "project", { org_id: ids.A })
    await row("P3", "project", { org_id: ids.A, space_id: ids.S1 })
    await row("LT1", LONG_TARGET, { org_id: ids.A, space_id: ids.S1 })
    await row("LL1", LONG_LEAF, { org_id: ids.A, target_id: ids.LT1 })
    // Вкладений контейнер: дві дошки простору S1, одна — S2, по картці на кожну.
    for (const [board, space] of [
      ["B1", "S1"],
      ["B1b", "S1"],
      ["B2", "S2"],
    ] as const) {
      await row(board, BOARD_TABLE, { org_id: ids.A, space_id: ids[space] })
      await row(`K${board}`, BOARD_CARD_TABLE, {
        org_id: ids.A,
        board_id: ids[board],
      })
    }
    // Актор — призначення: роль і простір (без простору — рівень скоупу).
    const actors: Record<string, [string, string?][]> = {
      lead: [[SPACE_LEAD_ID, "S1"]],
      bare: [],
      mover: [
        [ROLES.projectEditor],
        [ROLES.chainEditor, "S1"],
        [ROLES.chainEditor, "S2"],
      ],
      afterOnly: [[ROLES.projectEditor], [ROLES.chainEditor, "S2"]],
      beforeOnly: [[ROLES.projectEditor], [ROLES.chainEditor, "S1"]],
      noComment: [
        [ROLES.projectEditor],
        [ROLES.chainNoComment, "S1"],
        [ROLES.chainNoComment, "S2"],
      ],
      scoper: [[ROLES.projectEditor], [ROLES.chainScope]],
      ownTask: [
        [ROLES.projectEditor],
        [ROLES.chainNoTask, "S1"],
        [ROLES.chainNoTask, "S2"],
        [ROLES.taskOwn],
      ],
      spaceBoards: [[ROLES.spaceBoards, "S1"]],
      boardCards: [[ROLES.boardCards, "B1"]],
      spaceReader: [[ROLES.spaceReader, "S1"]],
    }
    for (const [user, assignments] of Object.entries(actors)) {
      ids[user] = await signUp(client)
      await row(`${user}@A`, "org_member", {
        org_id: ids.A,
        user_id: ids[user],
      })
      for (const [archetype, space] of assignments) {
        await insert(client, "org_role_assignments", {
          org_id: ids.A,
          ...assignmentRow(ids[`${user}@A`]!, {
            archetype,
            ...(space === undefined ? {} : { container: ids[space] }),
          }),
        })
      }
    }
    // Задача T1 — «своя» для `ownTask`: обсяг `own` її покриває.
    await client.query(
      "UPDATE public.task SET assignee_id = $2 WHERE id = $1",
      [ids.T1, ids["ownTask@A"]]
    )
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

  // І12, спека прав контейнера §4: ланцюжок кінчається на першому
  // контейнері. Грант ролі простору на вид дошки діє на рядки дошок свого
  // простору, а на картки, прив'язані до дошки, роль простору прав не дає —
  // їх дає роль дошки. `lead` — роль простору без гранту на дошку.
  it("a grant of an outer container role on the inner container kind acts on its rows", async () => {
    const boards = ["B1", "B1b", "B2"]
    expect(await reads("spaceBoards", BOARD_TABLE, boards)).toEqual(
      keys("B1", "B1b")
    )
    expect(await reads("lead", BOARD_TABLE, boards)).toEqual([])
  })

  it("an outer container role gives no right on the rows bound to the inner container", async () => {
    const cards = ["KB1", "KB1b", "KB2"]
    expect(await reads("spaceBoards", BOARD_CARD_TABLE, cards)).toEqual([])
    expect(await reads("lead", BOARD_CARD_TABLE, cards)).toEqual([])
    // Роль простору з читанням кожного прив'язаного до простору виду читає
    // дошки й коментарі свого простору, а картки — жодної.
    expect(
      await reads("spaceReader", BOARD_TABLE, ["B1", "B1b", "B2"])
    ).toEqual(keys("B1", "B1b"))
    expect(await reads("spaceReader", "task_comment", ["C1", "C2"])).toEqual(
      keys("C1")
    )
    expect(await reads("spaceReader", BOARD_CARD_TABLE, cards)).toEqual([])
    expect(await reads("boardCards", BOARD_CARD_TABLE, cards)).toEqual(
      keys("KB1")
    )
  })

  // Неявне читання (частина A): роль дошки без гранту на дошку читає рядок
  // своєї дошки, а не сусідньої того самого простору.
  it("a holder of a role in the inner container reads that container row", async () => {
    const boards = ["B1", "B1b", "B2"]
    expect(await reads("boardCards", BOARD_TABLE, boards)).toEqual(keys("B1"))
    expect(await reads("bare", BOARD_TABLE, boards)).toEqual([])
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

  /**
   * Зміна рядка `id` таблиці `table` командою `update` актора `user`:
   * `set` — колонка → ключ засіву (`null` — порожньо). `after` — копії задачі
   * й коментаря `T1`, `C1` від власника після оператора.
   */
  const update = (
    user: string,
    table: string,
    id: string,
    set: Record<string, string | null>
  ) => {
    const columns = Object.keys(set)
    const assignments = columns.map((c, i) => `${quoteIdent(c)} = $${i + 2}`)
    return commandAs<{ id: string }>(
      tx,
      claimsFor("user", key(user)),
      { action: "update", object: table, root: key(id) },
      `UPDATE public.${quoteIdent(table)} SET ${assignments.join(", ")} WHERE id = $1 RETURNING id::text AS id`,
      {
        params: [
          key(id),
          ...columns.map((c) => (set[c] === null ? null : key(set[c]!))),
        ],
        after: `SELECT t.${TASK_COPY}::text AS task, c.${COMMENT_COPY}::text AS comment FROM public.task t, public.task_comment c WHERE t.id = '${key("T1")}' AND c.id = '${key("C1")}'`,
      }
    )
  }
  /** Перенесення `P1` (простір S1) у S2 командою актора `user`. */
  const moveP1 = (user: string) =>
    update(user, "project", "P1", { space_id: "S2" })
  const passed = (id: string) => ({
    rows: [{ id: key(id) }],
    after: [{ task: key("S2"), comment: key("S2") }],
  })
  /** Відмова переприв'язування з видом-нащадком, на якому бракує права. */
  const noRight = (kind: string) => ({
    code: "42501",
    message: "command.forbidden",
    detail: "no-right",
    hint: kind,
  })

  // І8, спека прав контейнера §4: право `update@any` на кожен вид-нащадок
  // в обох контейнерах — контейнерна роль чи роль рівня скоупу; бракує в
  // одному — відмова з першим за міткою видом, якому бракує.
  it.each([
    ["in both containers", "mover", true, undefined],
    ["at the scope level", "scoper", true, undefined],
    ["only in the container after", "afterOnly", false, "numbered_comment"],
    ["only in the container before", "beforeOnly", false, "numbered_comment"],
    ["without the level-3 kind", "noComment", false, "task_comment"],
    ["at extent own on the task", "ownTask", false, "task"],
  ] as const)(
    "rebinding a project: update@any on descendants %s",
    async (_, user, passes, kind) => {
      expect(await moveP1(user)).toEqual(passes ? passed("P1") : noRight(kind!))
    }
  )

  // Порожня прив'язка «до» — право рівня скоупу: контейнерна роль в S2 її
  // не покриває.
  it("rebinding a project from no container needs the scope-level right", async () => {
    const fromNone = (user: string) =>
      update(user, "project", "P0", { space_id: "S2" })
    expect(await fromNone("mover")).toEqual(noRight("numbered_comment"))
    expect(await fromNone("scoper")).toMatchObject({
      rows: [{ id: key("P0") }],
    })
  })

  // Порожня прив'язка «після» — так само право рівня скоупу: контейнерна
  // роль у S1 відв'язування від простору не покриває.
  it("unbinding a project from its container needs the scope-level right", async () => {
    const toNone = (user: string) =>
      update(user, "project", "P1", { space_id: null })
    expect(await toNone("beforeOnly")).toEqual(noRight("numbered_comment"))
    expect(await toNone("scoper")).toEqual({
      rows: [{ id: key("P1") }],
      after: [{ task: null, comment: null }],
    })
  })

  // І9: прив'язку змінює присвоєння обробника `beforeWrite`, а оператор
  // колонки прив'язки не називає — `AFTER`-тригер бачить остаточний рядок.
  it("a rebinding assigned by a beforeWrite handler is judged the same way", async () => {
    const viaHandler = (user: string) =>
      update(user, "project", "P1", { move_to: "S2" })
    expect(await viaHandler("beforeOnly")).toEqual(noRight("numbered_comment"))
    expect(await viaHandler("mover")).toEqual(passed("P1"))
  })

  // І10: перенесення задачі між проєктами того самого простору нікого не
  // переносить між контейнерами — права на коментарі не треба. Документ
  // команда ще не пише (гранту `UPDATE` ролі команд немає), тож оператор —
  // від власника під контекстом команди: тригер судить за контекстом і
  // актором, не за роллю. Контроль — перенесення в проєкт іншого простору тим
  // самим шляхом відхилено.
  it("moving a task between projects of the same container needs no right on its comments", async () => {
    const moveT1 = (project: string) =>
      commandSteps(tx, claimsFor("user", key("noComment")), [
        {
          context: { action: "update", object: "task", root: key("T1") },
          sql: "UPDATE public.task SET project_id = $2 WHERE id = $1",
          params: [key("T1"), key(project)],
          asOwner: true,
        },
        {
          check: async (client) => ({
            task: await valueOf(client, "task", TASK_COPY, key("T1")),
            comment: await valueOf(
              client,
              "task_comment",
              COMMENT_COPY,
              key("C1")
            ),
          }),
        },
      ])
    expect(await moveT1("P3")).toEqual({
      completed: [
        { rows: [], rowCount: 1 },
        { task: key("S1"), comment: key("S1") },
      ],
    })
    expect((await moveT1("P2")).refusal).toEqual(noRight("task_comment"))
  })

  // І11: без контексту команди жодна роль запиту не змінює прив'язки — роль
  // команд відхиляє запобіжник контексту, роль користувача не має гранту
  // `UPDATE`; власник поза командою (сценарій каскаду вище) не судиться.
  it("no request role rebinds outside a command", async () => {
    const sql = "UPDATE public.project SET space_id = $2 WHERE id = $1"
    const params = [key("P1"), key("S2")]
    expect(
      await commandAs(tx, claimsFor("user", key("mover")), undefined, sql, {
        params,
      })
    ).toEqual({
      code: "42501",
      message: "command.context",
      detail: "missing",
    })
    expect(
      await queryAs(tx, "user", claimsFor("user", key("mover")), sql, params)
    ).toEqual({ code: "42501" })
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

// І14: тригер переприв'язування спрацьовує раніше за поширення копій навіть на
// обрізаному імені таблиці з цифрою в кінці — відмова не платить каскаду.
// Лист довгої цілі тримає замок іншої сесії: поширення стало б на нього, а
// відмова повертається без очікування.
describe("the rebind refusal precedes the copy cascade on a long table name", () => {
  let holder: pg.Client
  let actor: pg.Client
  let observer: pg.Client

  beforeAll(async () => {
    holder = await connect()
    actor = await connect()
    observer = await superuserClient(database)
  })

  afterAll(async () => {
    for (const c of [holder, actor]) {
      await c.query("ROLLBACK").catch(() => undefined)
      await c.end()
    }
    await observer.end()
  })

  it("refuses without waiting on a locked descendant", async () => {
    await holder.query("BEGIN")
    await holder.query(
      `SELECT 1 FROM public.${LONG_LEAF} WHERE id = $1 FOR UPDATE`,
      [ids.LL1]
    )
    await actor.query("BEGIN")
    const pid = (
      await actor.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
    ).rows[0]!.pid
    const pending = commandAs(
      actor,
      claimsFor("user", ids.mover!),
      { action: "update", object: LONG_TARGET, root: ids.LT1! },
      `UPDATE public.${LONG_TARGET} SET space_id = $2 WHERE id = $1`,
      { params: [ids.LT1, ids.S2] }
    )
    try {
      const state = await blockedOrDone(observer, pid, pending)
      // Замок знято до очікування відмови: на мутації порядку сесія актора
      // стоїть на ньому, і тест упав би за тайм-аутом, а не з відповіддю.
      await holder.query("ROLLBACK")
      expect({ state, outcome: await pending }).toEqual({
        state: "done",
        outcome: {
          code: "42501",
          message: "command.forbidden",
          detail: "no-right",
          hint: LONG_LEAF,
        },
      })
    } finally {
      // Шлях збою: сесія актора не висить на замку тримача після тесту
      await holder.query("ROLLBACK")
      await pending.catch(() => undefined)
      await actor.query("ROLLBACK")
    }
  }, 30_000)
})
