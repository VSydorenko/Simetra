import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { buildRuntimeCatalog } from "simetra/compiler"
import type { MetadataRef, RuntimeCatalog } from "simetra/model"
import {
  INVITATIONS,
  cappedRoles,
  policyDomain,
  profileLayer,
  runTag,
  tenantSelfService,
} from "../../../simetra/test/support"
import { createTestUser, type TestUser } from "../testing/identity"
import { addMember } from "../testing/member"
import {
  compileProject,
  createRunDatabase,
  prepareRunTemplate,
  type RunDatabase,
  runDatabaseDsn,
  type RunTemplate,
} from "../testing/run-database"
import { createTestRuntime } from "../testing/runtime"
import { query } from "./support/db"
import {
  ADMIN,
  appFactory,
  logins,
  refusal,
  resetFlag,
} from "./support/testing-entry"

// DB-рівень: тенант, учасник у режимі обслуговування й читання від його
// імені судить справжня база — права, RLS і ознаку бази розробника

const ORGANIZATION: MetadataRef = { kind: "Catalog", name: "Organization" }

let project: string
let catalog: RuntimeCatalog
let template: RunTemplate

/**
 * Проєкт із видом скоупу `org`: корінь `Organization` створює кожен
 * користувач (`TenantOwner` — `rootCreator`), `TenantReader` читає корінь;
 * запрошення увімкнено.
 */
beforeAll(async () => {
  const root = await mkdtemp(join(tmpdir(), "simetra-testing-runtime-"))
  project = join(root, "metadata")
  for (const [path, content] of policyDomain(
    tenantSelfService(),
    cappedRoles(),
    INVITATIONS,
    profileLayer()
  )) {
    await mkdir(dirname(join(project, path)), { recursive: true })
    await writeFile(join(project, path), content)
  }
  catalog = buildRuntimeCatalog(await compileProject(project))
  template = await prepareRunTemplate({
    adminUrl: ADMIN,
    project,
    auth: appFactory,
    tag: runTag(),
    logins: logins(),
  })
}, 180_000)

afterAll(async () => {
  await template?.drop()
  if (project !== undefined)
    await rm(dirname(project), { recursive: true, force: true })
})

const runDatabase = () =>
  createRunDatabase({
    adminUrl: ADMIN,
    template: template.name,
    tag: runTag(),
    logins: logins(),
  })

async function withRunDatabase(fn: (db: RunDatabase) => Promise<void>) {
  const db = await runDatabase()
  try {
    await fn(db)
  } finally {
    await db.drop()
  }
}

const user = (db: RunDatabase, email: string): Promise<TestUser> =>
  createTestUser(db, { auth: appFactory, email })

/** Запит суперкористувача до бази прогону — повз ролі й ознаку. */
const asAdmin = (db: RunDatabase, sql: string, params: unknown[] = []) =>
  query<Record<string, unknown>>(runDatabaseDsn(ADMIN, db.name), sql, params)

const membersOf = async (db: RunDatabase, org: string) =>
  (
    await asAdmin(
      db,
      "SELECT user_id::text AS user FROM public.org_member WHERE org_id = $1 ORDER BY 1",
      [org]
    )
  ).map((r) => r.user)

describe("createTestRuntime and addMember", () => {
  it("a tenant created by a, b added with a role, then b reads the root and lists the scope", async () => {
    await withRunDatabase(async (db) => {
      const a = await user(db, "a@example.test")
      const b = await user(db, "b@example.test")
      const rt = await createTestRuntime({ db, catalog })
      try {
        const created = await rt.as(a).run({
          action: "create",
          object: ORGANIZATION,
          values: { description: "Org" },
          creatorMember: {},
        })
        const org = created.operations[0]!.row!.ref as string
        expect(org).toEqual(expect.any(String))
        // До `addMember` b не бачить кореня: читання після нього доводить роль
        const before = await rt.as(b).read({ object: ORGANIZATION, id: org })
        expect(before.rows).toEqual([])

        const member = await addMember(db, {
          project,
          scopeKind: "org",
          scope: org,
          user: b,
          roles: ["TenantReader"],
        })
        expect(
          await asAdmin(
            db,
            "SELECT user_id::text AS user, org_id::text AS org FROM public.org_member WHERE id = $1",
            [member]
          )
        ).toEqual([{ user: b.id, org }])

        const read = await rt.as(b).read({ object: ORGANIZATION, id: org })
        expect(read.rows.map((r) => r.ref)).toEqual([org])
        expect(await rt.as(b).workspaces()).toEqual([
          expect.objectContaining({ scope: org, member }),
        ])
      } finally {
        await rt.close()
      }
    })
  })

  it("member-exists: b added twice is refused and stays one member", async () => {
    await withRunDatabase(async (db) => {
      const a = await user(db, "a@example.test")
      const b = await user(db, "b@example.test")
      const rt = await createTestRuntime({ db, catalog })
      try {
        const created = await rt.as(a).run({
          action: "create",
          object: ORGANIZATION,
          values: { description: "Org" },
          creatorMember: {},
        })
        const org = created.operations[0]!.row!.ref as string
        const add = () =>
          addMember(db, {
            project,
            scopeKind: "org",
            scope: org,
            user: b,
            roles: ["TenantReader"],
          })
        await add()
        await expect(add()).rejects.toMatchObject(
          refusal("maintenance.member-exists")
        )
        expect(await membersOf(db, org)).toEqual([a.id, b.id].sort())
      } finally {
        await rt.close()
      }
    })
  })

  // Межа `maxHolders` (`docs/architecture/rights-administration.md` «Носії»)
  // діє в режимі обслуговування, яким `addMember` пише: код відмови рушія іде
  // як є, учасника не записано.
  it("maxHolders: the second holder of a one-seat role is refused and not added", async () => {
    await withRunDatabase(async (db) => {
      const a = await user(db, "a@example.test")
      const b = await user(db, "b@example.test")
      const c = await user(db, "c@example.test")
      const rt = await createTestRuntime({ db, catalog })
      try {
        const created = await rt.as(a).run({
          action: "create",
          object: ORGANIZATION,
          values: { description: "Org" },
          creatorMember: {},
        })
        const org = created.operations[0]!.row!.ref as string
        const add = (who: TestUser) =>
          addMember(db, {
            project,
            scopeKind: "org",
            scope: org,
            user: who,
            roles: ["OrgCapped"],
          })
        await add(b)
        // Причина відмови TestingError лишає лише в повідомленні.
        await expect(add(c)).rejects.toMatchObject({
          ...refusal("maintenance.refused"),
          message: expect.stringContaining("(max-holders)"),
        })
        expect(await membersOf(db, org)).toEqual([a.id, b.id].sort())
      } finally {
        await rt.close()
      }
    })
  })

  // Спека тестового входу §3: перевірка — до створення рантайму й на транзакції запису обслуговування
  describe("on a run database without the development flag", () => {
    it("createTestRuntime refuses with testing.not-development", async () => {
      await withRunDatabase(async (db) => {
        await resetFlag(db.name)
        await expect(createTestRuntime({ db, catalog })).rejects.toMatchObject(
          refusal("testing.not-development")
        )
      })
    })

    it("addMember refuses with testing.not-development and writes no member", async () => {
      await withRunDatabase(async (db) => {
        const a = await user(db, "a@example.test")
        const b = await user(db, "b@example.test")
        const rt = await createTestRuntime({ db, catalog })
        let org: string
        try {
          const created = await rt.as(a).run({
            action: "create",
            object: ORGANIZATION,
            values: { description: "Org" },
            creatorMember: {},
          })
          org = created.operations[0]!.row!.ref as string
        } finally {
          await rt.close()
        }
        await resetFlag(db.name)
        // Код обгортки входу, а не `maintenance.not-development` дії: так
        // видно, що перевіряє саме транзакція порту `addMember`
        await expect(
          addMember(db, {
            project,
            scopeKind: "org",
            scope: org,
            user: b,
            roles: ["TenantReader"],
          })
        ).rejects.toMatchObject(refusal("testing.not-development"))
        expect(await membersOf(db, org)).toEqual([a.id])
      })
    })
  })
})
