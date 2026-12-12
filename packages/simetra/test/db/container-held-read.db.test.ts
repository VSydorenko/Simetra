import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { COMMAND_SETTING, SESSION_CLAIMS_SETTING } from "simetra/model"
import {
  ORG_ADMIN_ID,
  PROJECT_CATALOG_FILE,
  PROJECT_LEAD_ID,
  REGION_DIMENSION_ID,
  ROLE_FILE,
  catalog,
  role,
} from "../../src/compiler/__tests__/fixtures/rights"
import { uuid } from "../../src/compiler/__tests__/helpers"
import { signUp } from "./auth"
import { claimsFor, commandAs, queryAs, setLocalSetting } from "./connection"
import { scopeKindModel, seedScopeKind } from "./rights-functions.support"
import {
  type Assignment,
  type Delta,
  type Seed,
  assignmentRow,
  deploy,
  describeTransaction,
  inMaintenance,
  insert,
  orgDeltaRow,
  outcome,
} from "./rights-seed"

/**
 * Неявне читання рядка контейнера на справжньому Postgres (спека прав
 * контейнера §1, §4): власник будь-якої ролі контейнера читає рядок цього
 * контейнера політикою `<t>_read_as_container` — не грант, тож без запису, без
 * ТЧ і в межі тенанта. Опис розгортає модель «rights functions with a scope
 * kind» з ТЧ `milestones` проєкту й другим видом-контейнером `Board` у власній
 * транзакції й відкочує її в кінці.
 */

/** Контейнерна роль `Project` без жодного гранту. */
const WATCHER_ID = uuid(6219)
const BOARD_FILE = "catalogs/Board/Board.meta.json"
const BOARD_WATCHER_ID = uuid(6993)
const MILESTONES = "project_milestones"

const BOARD_REF = { kind: "Catalog", name: "Board" }

/** Видимі `user` рядки `table` з `rows` — відсортовані ключі засіву. */
const READ = (table: string) =>
  `SELECT coalesce(array_agg(t.id::text), '{}') AS v FROM public.${table} t WHERE t.id = ANY ($1::uuid[])`

const held =
  "SELECT coalesce(array_agg(h.container::text), '{}') AS v FROM simetra.rights_container_held('project') h"

describe("implicit read of a container row (read_as_container)", () => {
  const tx = describeTransaction()
  let ids: Seed = {}
  const key = (name: string) => {
    // Невідомий ключ дав би claims без `sub` — і порожню множину без причини
    const id = ids[name]
    if (id === undefined) throw new Error(`unknown seed key ${name}`)
    return id
  }
  const keys = (...names: string[]) => names.map(key).sort()
  /** Які з рядків `names` таблиці `table` бачить `user`. */
  const reads = async (user: string, table: string, names: string[]) =>
    outcome(
      await queryAs<{ v: unknown }>(
        tx.client(),
        "user",
        claimsFor("user", key(user)),
        READ(table),
        [names.map(key)]
      )
    )
  const as = async (user: string, sql: string) =>
    outcome(
      await queryAs<{ v: unknown }>(
        tx.client(),
        "user",
        claimsFor("user", key(user)),
        sql
      )
    )

  beforeAll(async () => {
    const model = await scopeKindModel({
      [ROLE_FILE("ProjectWatcher")]: role(WATCHER_ID, "ProjectWatcher", {
        container: { kind: "Catalog", name: "Project" },
      }),
      [PROJECT_CATALOG_FILE]: {
        // Без автонумерації: кейс переносить проєкт між тенантами, а номер
        // унікальний у межах скоупу — проєкт зіткнувся б з номером проєкту B.
        numbering: { autonumber: false },
        tabularSections: [
          {
            id: uuid(6994),
            name: "milestones",
            physicalName: MILESTONES,
            attributes: [
              {
                id: uuid(6995),
                name: "title",
                physicalName: "title",
                type: "String",
                length: 200,
              },
            ],
          },
        ],
      },
      // Другий вид-контейнер: рядок дошки з тим самим id, що й проєкт P4,
      // розрізняє предикат без мітки об'єкта.
      [BOARD_FILE]: catalog(uuid(6991), "Board", "board", {
        rightsContainer: true,
      }),
      [ROLE_FILE("BoardWatcher")]: role(BOARD_WATCHER_ID, "BoardWatcher", {
        container: BOARD_REF,
      }),
    })
    const client = await tx.open()
    await deploy(client, model)
    ids = await seedScopeKind(client)
    ids.P4 = randomUUID()
    await insert(client, "project", { id: ids.P4, org_id: ids.A })
    await insert(client, "board", { id: ids.P4, org_id: ids.A })
    ids["P1.m"] = randomUUID()
    await insert(client, MILESTONES, {
      id: ids["P1.m"],
      org_id: ids.A,
      parent_id: ids.P1,
      line_number: 1,
      title: "first",
    })
    const memberOf = async (org: string, user: string, ...as: Assignment[]) => {
      ids[user] = await signUp(client)
      const id = randomUUID()
      ids[`${user}@${org}`] = id
      await insert(client, "org_member", {
        id,
        org_id: ids[org],
        user_id: ids[user],
      })
      for (const a of as) {
        await insert(client, "org_role_assignments", {
          org_id: ids[org],
          ...assignmentRow(id, a),
        })
      }
    }
    const member = (user: string, ...as: Assignment[]) =>
      memberOf("A", user, ...as)
    // Кастомна роль контейнерного архетипу, що знімає кожне читання задачі:
    // `read@own` і `read@dimension` породжені з `read@any`, тож знято кожен обсяг.
    ids.leadNoRead = randomUUID()
    await insert(client, "org_roles", {
      id: ids.leadNoRead,
      org_id: ids.A,
      archetype: PROJECT_LEAD_ID,
    })
    const denies: Delta[] = [
      ["deny", "task", "read", "any"],
      ["deny", "task", "read", "own"],
      ["deny", "task", "read", "dimension", REGION_DIMENSION_ID],
    ]
    for (const [i, delta] of denies.entries())
      await insert(
        client,
        "org_roles_delta",
        orgDeltaRow(ids.A!, ids.leadNoRead, i + 1, delta)
      )
    await member("watcher", { archetype: WATCHER_ID, container: ids.P1 })
    await member("denied", { customRole: ids.leadNoRead, container: ids.P1 })
    await member("marked", {
      archetype: WATCHER_ID,
      container: ids.P1,
      deletionMark: true,
    })
    await member("bare")
    await member("boardWatcher", {
      archetype: BOARD_WATCHER_ID,
      container: ids.P4,
    })
    // Учасник A з призначенням на проєкт тенанта B.
    await member("foreign", { archetype: WATCHER_ID, container: ids.P2 })
    await memberOf("B", "bWatcher", {
      archetype: WATCHER_ID,
      container: ids.P2,
    })
    // Аналітик прав A, що сам тримає роль проєкту P1.
    await member(
      "analyst",
      { archetype: ORG_ADMIN_ID },
      { archetype: WATCHER_ID, container: ids.P1 }
    )
  })

  afterAll(() => tx.close())

  // Контроль кожного «не читає»: рядки є, і їх читає роль рівня скоупу.
  it("the rows exist: the scope level reads them", async () => {
    expect
      .soft(await reads("u3", "project", ["P1", "P4"]))
      .toEqual(keys("P1", "P4"))
    expect.soft(await reads("u3", MILESTONES, ["P1.m"])).toEqual(keys("P1.m"))
  })

  it("a holder of any container role reads that container's row", async () => {
    for (const user of ["watcher", "denied", "u1"])
      expect
        .soft(await reads(user, "project", ["P1", "P4"]), user)
        .toEqual(keys("P1"))
  })

  // Спека прав контейнера §1: критерій — призначення, а не рядки прав.
  it("a role without grants and a role with a deny read delta still read the row", async () => {
    const rights =
      "SELECT count(*)::int AS v FROM simetra.rights_mine() WHERE level = 'container'"
    for (const user of ["watcher", "denied"]) {
      expect.soft(await as(user, rights), user).toBe(0)
      expect
        .soft(await reads(user, "project", ["P1"]), user)
        .toEqual(keys("P1"))
    }
  })

  it("without an assignment the row is not read", async () => {
    expect.soft(await reads("bare", "project", ["P1", "P4"])).toEqual([])
  })

  it("a deletion-marked assignment gives no read", async () => {
    expect.soft(await reads("marked", "project", ["P1"])).toEqual([])
  })

  // Спека прав контейнера §1: ні інший рядок того самого виду й тенанта, ні рядок іншого виду-
  // контейнера з тим самим id.
  it("a role in one container does not read another container's row", async () => {
    expect.soft(await reads("watcher", "project", ["P4"])).toEqual([])
    // Контроль: дошку з id P4 її власник тримає.
    expect
      .soft(
        await as(
          "boardWatcher",
          "SELECT coalesce(array_agg(h.container::text), '{}') AS v FROM simetra.rights_container_held('board') h"
        )
      )
      .toEqual(keys("P4"))
    expect.soft(await reads("boardWatcher", "project", ["P4"])).toEqual([])
  })

  // Спека прав контейнера §1: межа тенанта діє і на неявне читання.
  it("the tenant boundary holds the implicit read", async () => {
    // Призначення в A на проєкт B функція не дає (той самий тенант), а
    // учасник B читає свій контейнер — контроль рядка P2.
    expect.soft(await reads("foreign", "project", ["P2"])).toEqual([])
    expect.soft(await reads("bWatcher", "project", ["P2"])).toEqual(keys("P2"))
    // Знімок актора тримає контейнер P1, а сам рядок P1 уже в тенанті B, де
    // актор не учасник: межа тенанта рядка не пускає, хоч функція його й дає.
    // Без знімка функція й межа читають те саме членство, і стану, де вони
    // розходяться, немає.
    const client = tx.client()
    await client.query("SAVEPOINT boundary")
    try {
      await setLocalSetting(
        client,
        SESSION_CLAIMS_SETTING,
        JSON.stringify(claimsFor("user", key("watcher")))
      )
      await setLocalSetting(
        client,
        COMMAND_SETTING,
        JSON.stringify({
          action: "update",
          object: "users",
          root: key("watcher"),
        })
      )
      await client.query(
        "UPDATE public.users SET version = version WHERE false"
      )
      await setLocalSetting(client, COMMAND_SETTING, "")
      // Рядок ТЧ посилається на власника разом із тенантом — прибираємо його,
      // щоб перенести рядок власника.
      await inMaintenance(client, async () => {
        await client.query(
          `DELETE FROM public.${MILESTONES} WHERE parent_id = $1`,
          [key("P1")]
        )
        await client.query(
          "UPDATE public.project SET org_id = $2 WHERE id = $1",
          [key("P1"), key("B")]
        )
      })
      expect.soft(await as("watcher", held)).toEqual(keys("P1"))
      expect.soft(await reads("watcher", "project", ["P1"])).toEqual([])
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT boundary")
    }
  })

  // Спека прав контейнера §1: ТЧ контейнера неявного читання не мають, запису воно не дає.
  it("gives neither the tabular section rows nor a write", async () => {
    expect.soft(await reads("watcher", MILESTONES, ["P1.m"])).toEqual([])
    const update = (user: string) =>
      commandAs<{ id: string }>(
        tx.client(),
        claimsFor("user", key(user)),
        { action: "update", object: "project", root: key("P1") },
        "UPDATE public.project SET description = description WHERE id = $1 RETURNING id::text AS id",
        { params: [key("P1")] }
      )
    expect.soft(await update("watcher")).toEqual({ rows: [] })
    // Контроль: роль рівня скоупу з `update` той самий оператор проходить.
    expect.soft(await update("u3")).toEqual({ rows: [{ id: key("P1") }] })
  })

  // Спека прав контейнера §1: збіг іншого користувача — живий варіант
  // `rights_container_held_of`, як інші функції аналізу `_of`.
  it("rights_explain names read_as_container; another user's match is known", async () => {
    const explain = (analyst: string, user: string, row: string) =>
      queryAs<{ carrier_match: boolean | null; has_right: boolean }>(
        tx.client(),
        "user",
        claimsFor("user", key(analyst)),
        "SELECT e.has_right, e.carrier_match FROM simetra.rights_explain('project', $1, $2) e WHERE e.policy = 'project_read_as_container'",
        [key(row), key(user)]
      )
    const match = (carrier_match: boolean) => ({
      rows: [{ has_right: true, carrier_match }],
    })
    expect.soft(await explain("analyst", "analyst", "P1")).toEqual(match(true))
    expect.soft(await explain("analyst", "analyst", "P4")).toEqual(match(false))
    // Інший користувач: власник ролі P1 і учасник без призначення — збіг за
    // `p_user`, а не за аналітиком, що сам тримає P1.
    expect.soft(await explain("analyst", "watcher", "P1")).toEqual(match(true))
    expect.soft(await explain("analyst", "bare", "P1")).toEqual(match(false))
    expect.soft(await explain("analyst", "watcher", "P4")).toEqual(match(false))
  })

  it("a non-admin of rights gets the refusal of the other _of functions", async () => {
    // Гейт аналізу: без `administerRights` пояснення порожнє.
    expect
      .soft(
        await queryAs(
          tx.client(),
          "user",
          claimsFor("user", key("watcher")),
          "SELECT * FROM simetra.rights_explain('project', $1, $2)",
          [key("P1"), key("bare")]
        )
      )
      .toEqual({ rows: [] })
    // Варіант `_of` без `EXECUTE`, як `rights_detail_of`: прямий виклик
    // роль запиту не виконує.
    const direct = (sql: string) =>
      queryAs(tx.client(), "user", claimsFor("user", key("watcher")), sql, [
        key("watcher"),
      ])
    const sibling = await direct("SELECT * FROM simetra.rights_detail_of($1)")
    expect.soft(sibling).toEqual({ code: "42501" })
    expect
      .soft(
        await direct(
          "SELECT * FROM simetra.rights_container_held_of($1, 'project')"
        )
      )
      .toEqual(sibling)
  })
})
