import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { COMMAND_SETTING, SESSION_CLAIMS_SETTING } from "simetra/model"
import {
  PROJECT_LEAD_ID,
  REGION_DIMENSION_ID,
  ROLE_FILE,
  role,
} from "../../src/compiler/__tests__/fixtures/rights"
import { uuid } from "../../src/compiler/__tests__/helpers"
import { signUp } from "./auth"
import { claimsFor, queryAs, setLocalSetting } from "./connection"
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
 * Факт неявного читання контейнера `rights_container_held` на справжньому
 * Postgres (спека прав контейнера §1): контейнери виду, у яких актор має
 * дієве контейнерне призначення, — незалежно від грантів ролі. Опис
 * розгортає модель і засів «rights functions with a scope kind» у власній
 * транзакції й відкочує її в кінці.
 */

/** Контейнерна роль без жодного гранту. */
const WATCHER_ID = uuid(6219)

const held = (object = "project") =>
  `SELECT coalesce(array_agg(h.container::text || '@' || h.scope::text), '{}') AS v FROM simetra.rights_container_held('${object}') h`

/** Рядки `rights_mine()` контейнерного рівня — контроль «роль прав не дає». */
const containerRights =
  "SELECT count(*)::int AS v FROM simetra.rights_mine() WHERE level = 'container'"

describe("rights_container_held", () => {
  const tx = describeTransaction()
  let ids: Seed = {}
  const key = (name: string) => {
    // Невідомий ключ дав би claims без `sub` — і порожню множину без причини
    const id = ids[name]
    if (id === undefined) throw new Error(`unknown seed key ${name}`)
    return id
  }
  const pair = (container: string, scope: string) =>
    `${key(container)}@${key(scope)}`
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
    })
    const client = await tx.open()
    await deploy(client, model)
    ids = await seedScopeKind(client)
    const member = async (user: string, a: Assignment) => {
      ids[user] = await signUp(client)
      ids[`${user}@A`] = randomUUID()
      await insert(client, "org_member", {
        id: ids[`${user}@A`],
        org_id: ids.A,
        user_id: ids[user],
      })
      ids[`${user}Assignment`] = randomUUID()
      await insert(client, "org_role_assignments", {
        org_id: ids.A,
        ...assignmentRow(ids[`${user}@A`]!, a),
        id: ids[`${user}Assignment`],
      })
    }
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
    // Учасник A з призначенням на проєкт тенанта B.
    await member("foreign", { archetype: WATCHER_ID, container: ids.P2 })
  })

  afterAll(() => tx.close())

  // Спека прав контейнера §1: критерій — призначення, а не рядки прав. Контроль — `rights_mine()`
  // справді не дає цим ролям жодного рядка контейнерного рівня.
  it("returns the container of a role without grants and of a deny read delta", async () => {
    for (const user of ["watcher", "denied"]) {
      expect.soft(await as(user, containerRights), user).toBe(0)
      expect.soft(await as(user, held()), user).toEqual([pair("P1", "A")])
    }
    // Роль з грантами — той самий контейнер.
    expect.soft(await as("u1", held())).toEqual([pair("P1", "A")])
  })

  // Спека прав контейнера §1: позначка видалення призначення знімає неявне читання; призначення,
  // чий архетип не належить рівню довідника (типізація `typed`), не діє.
  it("does not return the container of a marked or mistyped assignment", async () => {
    expect.soft(await as("marked", held())).toEqual([])
    // u13: контейнерна роль `org` у глобальному довіднику призначень.
    expect.soft(await as("u13", held())).toEqual([])
  })

  it("returns only the containers of the labelled kind and of the own tenant", async () => {
    expect.soft(await as("watcher", held("task"))).toEqual([])
    expect.soft(await as("foreign", held())).toEqual([])
    // Позначка видалення контейнера прав не відкликає
    // (`docs/architecture/rights-administration.md` «Системні об'єкти прав»).
    expect.soft(await as("u21", held())).toEqual([pair("P3", "A")])
  })

  // Гілка знімка (`docs/architecture/rights-administration.md`
  // «Знімок прав актора»): після знімка функція відповідає призначеннями
  // початку транзакції, а не живими таблицями. Позначка призначення після
  // знімка контейнера не знімає, а нове призначення його не дає; без знімка —
  // навпаки.
  it("answers from the actor snapshot once it is taken", async () => {
    const client = tx.client()
    const snapshotThen = async (
      user: string,
      snapshot: boolean,
      change: () => Promise<unknown>
    ) => {
      await client.query("SAVEPOINT held_snapshot")
      try {
        if (snapshot) {
          await setLocalSetting(
            client,
            SESSION_CLAIMS_SETTING,
            JSON.stringify(claimsFor("user", key(user)))
          )
          await setLocalSetting(
            client,
            COMMAND_SETTING,
            JSON.stringify({
              action: "update",
              object: "users",
              root: key(user),
            })
          )
          await client.query(
            "UPDATE public.users SET version = version WHERE false"
          )
          const { rows } = await client.query<{ n: number }>(
            "SELECT count(*)::int AS n FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights'"
          )
          expect(rows).toEqual([{ n: 1 }])
          await setLocalSetting(client, COMMAND_SETTING, "")
        }
        await change()
        return await as(user, held())
      } finally {
        await client.query("ROLLBACK TO SAVEPOINT held_snapshot")
      }
    }
    const mark = () =>
      inMaintenance(client, () =>
        client.query(
          "UPDATE public.org_role_assignments SET deletion_mark = true WHERE id = $1",
          [key("watcherAssignment")]
        )
      )
    // u3 — `OrgAdmin` без контейнерних призначень.
    const assign = () =>
      insert(client, "org_role_assignments", {
        org_id: key("A"),
        ...assignmentRow(key("u3@A"), {
          archetype: WATCHER_ID,
          container: key("P1"),
        }),
      })
    expect.soft(await as("u3", held())).toEqual([])
    expect
      .soft(await snapshotThen("watcher", true, mark))
      .toEqual([pair("P1", "A")])
    expect.soft(await snapshotThen("watcher", false, mark)).toEqual([])
    expect.soft(await snapshotThen("u3", true, assign)).toEqual([])
    expect
      .soft(await snapshotThen("u3", false, assign))
      .toEqual([pair("P1", "A")])
  })

  it("anon may not execute it", async () => {
    expect(
      await queryAs(
        tx.client(),
        "anonymous",
        claimsFor("anonymous"),
        "SELECT * FROM simetra.rights_container_held('project')"
      )
    ).toEqual({ code: "42501" })
  })
})
