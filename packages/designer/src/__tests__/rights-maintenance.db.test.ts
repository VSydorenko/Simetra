import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { holderRows } from "simetra/compiler"
import { PLATFORM_ROLES } from "simetra/model"
import {
  APPLY_ADVISORY_LOCK,
  runRightsMaintenance,
  type EngineDiagnostic,
  type RightsMaintenanceDone,
  type RightsMaintenanceRequest,
} from "simetra/schema"
import { readRoleOf } from "simetra/server"
import { createApplyDatabase } from "../schema-engine"
import { runTool } from "../cli/command"
import { rightsMaintenanceTool } from "../tools/rights-maintenance-tool"
import {
  GLOBAL_ADMIN_ID,
  MEMBER_FOCUS,
  MEMBER_REGIONS,
  MEMBER_TITLE,
  ORG_ADMIN_ID,
  ORG_CAPPED_ID,
  testSuperuserUrl,
} from "../../../simetra/test/support"
import {
  heldResource,
  markDevelopmentDatabase,
  ownerLoginOf,
  query,
  seedUnderMaintenance,
  withCopy,
  withRuntimeLogin,
} from "./support/db"

import {
  asOwner,
  countOf,
  doneOf,
  ENV,
  type Env,
  globalAssignments,
  heldEnv,
  journalOf,
  maintain,
  ORG,
  refusalOf,
  signUps,
} from "./rights-maintenance.support"

/**
 * Інструмент обслуговування прав (`docs/architecture/rights-administration.md`
 * «Обслуговування під мігратором») над справжньою базою: режим обслуговування
 * вирішує `session_user` справжньої сесії, а запобіжники прав судять на
 * `COMMIT` — порт-фейк unit-тестів ядра цього не доводить. Розгортання одне
 * (бажаний стан застосування й marker з хешем моделі); глобальні сценарії —
 * кожен у своїй копії: глобальний `fullAccess`, раз записаний, не зняти навіть
 * у режимі (`last-full-access`). Сценарії рівня скоупу — на розгортанні, кожен
 * у своїй організації. Спільна підготовка — `rights-maintenance.support.ts`.
 */

const REQUEST_ROLE = readRoleOf()!

describe("rights-maintenance tool over a real database", () => {
  const target = heldEnv()
  let env: Env

  beforeAll(async () => {
    env = await target.open()
  }, 180_000)
  afterAll(() => target.close(), 60_000)

  /** Дієві носії `fullAccess` рівня — тим самим SQL, що й запобіжник. */
  const holders = async (
    url: string,
    level: "global" | "scope",
    scope?: string
  ) => {
    const catalog = env.model.contracts.rightsCatalogs.find(
      (c) => c.level.level === level
    )!
    const sql = holderRows(
      "all",
      { fullAccess: true },
      catalog,
      env.model.contracts,
      env.model.physical,
      env.model.project.naming.attributeCase
    )
    const rows = await query<{ actor: string }>(
      url,
      scope === undefined
        ? `SELECT h.actor::text AS actor FROM (${sql}) h`
        : `SELECT h.actor::text AS actor FROM (${sql}) h WHERE h.scope = $1`,
      scope === undefined ? [] : [scope]
    )
    return rows.map((r) => r.actor).sort()
  }

  /**
   * Копія цілі: глобальний сценарій пише те, чого не зняти. `fn` бере адресу
   * копії й ту саму копію від входу мігратора.
   */
  const inCopy = <T>(fn: (url: string, migrator: string) => Promise<T>) =>
    withCopy(`template "${new URL(env.url).pathname.slice(1)}"`, (url) =>
      fn(url, ownerLoginOf(url))
    )

  const unique = <T>(values: T[]) => {
    expect(values).toHaveLength(1)
    return values[0]!
  }

  it("first global: busy under the apply lock, then done, then not-first from the CLI", async () => {
    await inCopy(async (url, migrator) => {
      const [user, other] = await signUps(url, 2)
      const first: RightsMaintenanceRequest = {
        action: "firstGlobalAssignment",
        user,
        role: "GlobalAdmin",
      }
      // Замок `apply` тримає інша сесія: інструмент не чекає й не пише
      await asOwner(url, async (holder) => {
        await holder.query("BEGIN")
        await holder.query(
          `SELECT pg_advisory_xact_lock(${APPLY_ADVISORY_LOCK})`
        )
        try {
          expect(refusalOf(await maintain(env.dir, migrator, first)).code).toBe(
            "maintenance.busy"
          )
        } finally {
          await holder.query("ROLLBACK")
        }
      })
      expect(await globalAssignments(url)).toBe(0)

      // Замок звільнено: мігратор записує перше призначення
      const done = doneOf(await maintain(env.dir, migrator, first))
      expect(
        await query(
          url,
          "SELECT subject::text AS subject, archetype::text AS archetype FROM public.global_role_assignments WHERE id = $1",
          [done.assignment]
        )
      ).toEqual([{ subject: user, archetype: GLOBAL_ADMIN_ID }])
      expect(await journalOf(url, done.assignment)).toEqual([
        { actor: null, reason: "maintenance", action: null },
      ])

      // Повтор — уже не перше призначення: відмова з ненульовим кодом виходу
      const again = await runTool(
        rightsMaintenanceTool,
        {
          _: [JSON.stringify({ ...first, user: other }), env.dir],
          yes: true,
          format: "json",
        },
        () => Promise.resolve(""),
        process.cwd(),
        { [ENV]: migrator }
      )
      expect(again.exitCode, again.stderr + again.stdout).toBe(1)
      expect(
        (JSON.parse(again.stdout) as { code: string }[]).map((d) => d.code)
      ).toEqual(["maintenance.not-first"])
      expect(await globalAssignments(url)).toBe(1)
    })
  })

  it("restore: holder-exists, then not-effective for an invalid user, then a valid user becomes the holder", async () => {
    await inCopy(async (url, migrator) => {
      const [holder, invalid, user] = (await signUps(url, 3)) as [
        string,
        string,
        string,
      ]
      await asOwner(url, (owner) =>
        seedUnderMaintenance(owner, async () => {
          await owner.query(
            "INSERT INTO public.global_role_assignments (id, subject, archetype) VALUES ($1, $2, $3)",
            [randomUUID(), holder, GLOBAL_ADMIN_ID]
          )
        })
      )
      const restore = (who: string): RightsMaintenanceRequest => ({
        action: "restoreGlobalFullAccess",
        user: who,
      })
      expect(
        refusalOf(await maintain(env.dir, migrator, restore(user)))
      ).toEqual({
        code: "maintenance.holder-exists",
        params: { level: "global" },
      })

      // Носій став недійсним поза командою — дозволений виняток провізії
      await query(
        url,
        "UPDATE public.users SET invalid = true WHERE id = ANY ($1::uuid[])",
        [[holder, invalid]]
      )
      expect(await holders(url, "global")).toEqual([])
      expect(
        refusalOf(await maintain(env.dir, migrator, restore(invalid)))
      ).toEqual({
        code: "maintenance.not-effective",
        params: { user: invalid },
      })
      expect(await globalAssignments(url)).toBe(1)

      doneOf(await maintain(env.dir, migrator, restore(user)))
      expect(await holders(url, "global")).toEqual([user])
    })
  })

  /** Організація-корінь і її учасники; призначення — під режимом обслуговування. */
  const seedOrg = (members: { user: string; holder?: true }[] = []) =>
    asOwner(env.url, async (owner) => {
      const org = randomUUID()
      const ids: string[] = []
      await seedUnderMaintenance(owner, async () => {
        await owner.query("INSERT INTO public.organization (id) VALUES ($1)", [
          org,
        ])
        for (const { user, holder } of members) {
          const member = randomUUID()
          ids.push(member)
          await owner.query(
            `INSERT INTO public.org_member (id, org_id, user_id, ${MEMBER_TITLE}) VALUES ($1, $2, $3, 'seeded')`,
            [member, org, user]
          )
          if (holder)
            await owner.query(
              "INSERT INTO public.org_role_assignments (id, org_id, subject, archetype) VALUES ($1, $2, $3, $4)",
              [randomUUID(), org, member, ORG_ADMIN_ID]
            )
        }
      })
      return { org, members: ids }
    })

  const users = (n: number) => signUps(env.url, n)

  const tenant = (
    scope: string,
    user: string,
    member?: Record<string, unknown>
  ): RightsMaintenanceRequest => ({
    action: "tenantFullAccess",
    scopeKind: ORG,
    scope,
    user,
    role: "OrgAdmin",
    ...(member === undefined ? {} : { member }),
  })

  const orgRows = async (org: string) => ({
    members: await countOf(env.url, "public.org_member WHERE org_id = $1", [
      org,
    ]),
    assignments: await countOf(
      env.url,
      "public.org_role_assignments WHERE org_id = $1",
      [org]
    ),
  })

  it("tenant: member-required without the member values, then a new member owns the scope, then holder-exists", async () => {
    const [user] = await users(1)
    const { org } = await seedOrg()

    // Обов'язковий реквізит застосунку без значення відхиляє база (`23502`)
    expect(
      refusalOf(await maintain(env.dir, env.migrator, tenant(org, user!)))
    ).toEqual({
      code: "maintenance.member-required",
      params: { attribute: MEMBER_TITLE },
    })
    expect(await orgRows(org)).toEqual({ members: 0, assignments: 0 })

    const done = doneOf(
      await maintain(
        env.dir,
        env.migrator,
        tenant(org, user!, { [MEMBER_TITLE]: "Owner" })
      )
    )
    expect(
      await query(
        env.url,
        `SELECT id::text AS id, org_id::text AS org, user_id::text AS "user", ${MEMBER_TITLE} AS title FROM public.org_member WHERE org_id = $1`,
        [org]
      )
    ).toEqual([{ id: done.member, org, user, title: "Owner" }])
    expect(await holders(env.url, "scope", org)).toEqual([user])
    expect(await journalOf(env.url, done.assignment)).toEqual([
      { actor: null, reason: "maintenance", action: null },
    ])

    expect(
      refusalOf(await maintain(env.dir, env.migrator, tenant(org, user!)))
    ).toEqual({
      code: "maintenance.holder-exists",
      params: { level: `scope:${ORG}` },
    })
    expect(await orgRows(org)).toEqual({ members: 1, assignments: 1 })
  })

  it("tenant restore: the sole holder became invalid, an existing member gets the role without a new member row", async () => {
    const [holder, user] = await users(2)
    const {
      org,
      members: [, member],
    } = await seedOrg([{ user: holder!, holder: true }, { user: user! }])
    await query(
      env.url,
      "UPDATE public.users SET invalid = true WHERE id = $1",
      [holder]
    )
    expect(await holders(env.url, "scope", org)).toEqual([])

    // Значення рядка наявному учаснику не застосовуються — відмова, не тихий пропуск
    expect(
      refusalOf(
        await maintain(
          env.dir,
          env.migrator,
          tenant(org, user!, { [MEMBER_TITLE]: "Ignored" })
        )
      )
    ).toEqual({
      code: "maintenance.invalid-member",
      params: { path: "member" },
    })
    expect(await orgRows(org)).toEqual({ members: 2, assignments: 1 })

    const done = doneOf(
      await maintain(env.dir, env.migrator, tenant(org, user!))
    )
    expect(done.member).toBe(member)
    expect(await orgRows(org)).toEqual({ members: 2, assignments: 2 })
    expect(await holders(env.url, "scope", org)).toEqual([user])
  })

  /** Рядок `Region` тенанта `org` — ціль посилань нового учасника. */
  const seedRegion = (org: string) =>
    asOwner(env.url, async (owner) => {
      const id = randomUUID()
      await owner.query(
        "INSERT INTO public.region (id, org_id) VALUES ($1, $2)",
        [id, org]
      )
      return id
    })

  // Масив і пара не мають FK зі скоупом: «ціль існує в тому самому скоупі»
  // судить лише згенерована перевірка рядка членства — до першого
  // запису, тож відмова нічого не лишає.
  it.each<[string, "missing" | "foreign", string]>([
    ["an array Ref to a missing row", "missing", MEMBER_REGIONS],
    ["an array Ref to a row of another scope", "foreign", MEMBER_REGIONS],
    ["a polymorphic pair to a missing row", "missing", MEMBER_FOCUS],
    ["a polymorphic pair to a row of another scope", "foreign", MEMBER_FOCUS],
  ])("tenant: %s is invalid-member", async (_, target, attribute) => {
    const [user] = await users(1)
    const { org } = await seedOrg()
    const region =
      target === "missing"
        ? randomUUID()
        : await seedRegion((await seedOrg()).org)
    const value =
      attribute === MEMBER_REGIONS
        ? [region]
        : { type: "Catalog.Region", id: region }
    expect(
      refusalOf(
        await maintain(
          env.dir,
          env.migrator,
          tenant(org, user!, { [MEMBER_TITLE]: "Owner", [attribute]: value })
        )
      )
    ).toEqual({
      code: "maintenance.invalid-member",
      params: { path: attribute },
    })
    expect(await orgRows(org)).toEqual({ members: 0, assignments: 0 })
  })

  it("tenant: an array Ref and a pair to rows of the same scope pass", async () => {
    const [user] = await users(1)
    const { org } = await seedOrg()
    const region = await seedRegion(org)
    const done = doneOf(
      await maintain(
        env.dir,
        env.migrator,
        tenant(org, user!, {
          [MEMBER_TITLE]: "Owner",
          [MEMBER_REGIONS]: [region],
          [MEMBER_FOCUS]: { type: "Catalog.Region", id: region },
        })
      )
    )
    expect(
      await query(
        env.url,
        `SELECT ${MEMBER_REGIONS}::text[] AS regions FROM public.org_member WHERE id = $1`,
        [done.member]
      )
    ).toEqual([{ regions: [region] }])
    expect(await holders(env.url, "scope", org)).toEqual([user])
  })

  it("scope missing", async () => {
    const [user] = await users(1)
    const scope = randomUUID()
    expect(
      refusalOf(
        await maintain(
          env.dir,
          env.migrator,
          tenant(scope, user!, { [MEMBER_TITLE]: "Owner" })
        )
      )
    ).toEqual({ code: "maintenance.scope-missing", params: { scope } })
    expect(
      await countOf(env.url, "public.org_member WHERE user_id = $1", [user])
    ).toBe(0)
  })

  /**
   * Вид користувача під режимом обслуговування, як у риштуванні ПМ1
   * (`service-users.db.test.ts`): рядок «Користувачів» дає `signUps`, вид
   * ставить власник, факт рівня (`fact`) пише власник так, як його пише
   * `simetra.principal_provision`.
   */
  const asKind = (
    url: string,
    user: string,
    kind: "machine" | "system" | "agent",
    fact?: { org: string; member: string } | "global"
  ) =>
    asOwner(url, (owner) =>
      seedUnderMaintenance(owner, async () => {
        await owner.query(
          "UPDATE public.users SET user_kind = $2 WHERE id = $1",
          [user, kind]
        )
        if (fact === "global")
          await owner.query(
            "INSERT INTO simetra.service_users (user_id, kind) VALUES ($1, $2)",
            [user, kind]
          )
        else if (fact !== undefined)
          await owner.query(
            "INSERT INTO simetra.service_users (user_id, kind, scope_kind_id, scope, member) VALUES ($1, $2, $3, $4, $5)",
            [user, kind, orgKindId(), fact.org, fact.member]
          )
      })
    )
  const orgKindId = () => env.model.scopeKinds.find((k) => k.name === ORG)!.id
  const SERVICE_USER = (user: string) => ({
    code: "maintenance.service-user",
    params: { user },
  })

  // І15: службовий S рівня скоупу — кожна дія відмовляє саме
  // `maintenance.service-user` до запису. Режим обслуговування знімає
  // правила членства й рівня, тож без передперевірки `tenantFullAccess`
  // записав би S `fullAccess` у його скоупі.
  it("tenant: a service user of the scope is service-user, nothing written", async () => {
    const [service] = await users(1)
    const {
      org,
      members: [member],
    } = await seedOrg([{ user: service! }])
    await asKind(env.url, service!, "machine", { org, member: member! })
    expect(
      refusalOf(await maintain(env.dir, env.migrator, tenant(org, service!)))
    ).toEqual(SERVICE_USER(service!))
    expect(await orgRows(org)).toEqual({ members: 1, assignments: 0 })
  })

  // І15 на глобальних діях: S рівня скоупу. Без передперевірки
  // `firstGlobalAssignment` записав би службовому S глобальний `fullAccess`
  // (правило рівня режим знімає), а відновлення — так само.
  it("global: a service user of a scope is service-user for the first assignment and the restore", async () => {
    await inCopy(async (url, migrator) => {
      const [service] = await signUps(url, 1)
      const org = randomUUID()
      const member = randomUUID()
      await asOwner(url, (owner) =>
        seedUnderMaintenance(owner, async () => {
          await owner.query(
            "INSERT INTO public.organization (id) VALUES ($1)",
            [org]
          )
          await owner.query(
            `INSERT INTO public.org_member (id, org_id, user_id, ${MEMBER_TITLE}) VALUES ($1, $2, $3, 'seeded')`,
            [member, org, service]
          )
        })
      )
      await asKind(url, service!, "machine", { org, member })
      for (const request of [
        {
          action: "firstGlobalAssignment",
          user: service!,
          role: "GlobalAdmin",
        },
        { action: "restoreGlobalFullAccess", user: service! },
      ] satisfies RightsMaintenanceRequest[])
        expect(refusalOf(await maintain(env.dir, migrator, request))).toEqual(
          SERVICE_USER(service!)
        )
      expect(await globalAssignments(url)).toBe(0)
    })
  })

  // І8, Р-ПМ1-3: службовий носій `fullAccess` рівня не блокує відновлення —
  // `holder-exists` судить не службових носіїв; він лишається носієм.
  it("restore: a service fullAccess holder does not block, the user becomes the holder next to it", async () => {
    await inCopy(async (url, migrator) => {
      const [holder, service, user] = (await signUps(url, 3)) as [
        string,
        string,
        string,
      ]
      await asOwner(url, (owner) =>
        seedUnderMaintenance(owner, async () => {
          for (const subject of [holder, service])
            await owner.query(
              "INSERT INTO public.global_role_assignments (id, subject, archetype) VALUES ($1, $2, $3)",
              [randomUUID(), subject, GLOBAL_ADMIN_ID]
            )
        })
      )
      await asKind(url, service, "system", "global")
      await query(url, "UPDATE public.users SET invalid = true WHERE id = $1", [
        holder,
      ])
      expect(await holders(url, "global")).toEqual([service])
      doneOf(
        await maintain(env.dir, migrator, {
          action: "restoreGlobalFullAccess",
          user,
        })
      )
      expect(await holders(url, "global")).toEqual([service, user].sort())
    })
  })

  it("tenant restore: a service fullAccess holder does not block, an agent holder does", async () => {
    const [holder, service, agent, user] = await users(4)
    const {
      org,
      members: [, serviceMember],
    } = await seedOrg([
      { user: holder!, holder: true },
      { user: service!, holder: true },
    ])
    await asKind(env.url, service!, "machine", {
      org,
      member: serviceMember!,
    })
    await query(
      env.url,
      "UPDATE public.users SET invalid = true WHERE id = $1",
      [holder]
    )
    expect(await holders(env.url, "scope", org)).toEqual([service])
    doneOf(
      await maintain(
        env.dir,
        env.migrator,
        tenant(org, user!, { [MEMBER_TITLE]: "Owner" })
      )
    )
    expect(await holders(env.url, "scope", org)).toEqual(
      [service!, user!].sort()
    )

    // Агент — не службовий вид: його носійство рахується
    const { org: agentOrg } = await seedOrg([{ user: agent!, holder: true }])
    await asKind(env.url, agent!, "agent")
    expect(
      refusalOf(
        await maintain(
          env.dir,
          env.migrator,
          tenant(agentOrg, user!, { [MEMBER_TITLE]: "Owner" })
        )
      )
    ).toEqual({
      code: "maintenance.holder-exists",
      params: { level: `scope:${ORG}` },
    })
  })

  /**
   * Дія `member` (`docs/architecture/rights-administration.md` «Інструмент
   * `rights-maintenance`») напряму через `runRightsMaintenance`: інструмент CLI
   * її не відкриває. Ціль позначено базою розробника; копія `inCopy`
   * налаштувань бази не успадковує — це база без ознаки.
   */
  describe("the member action", () => {
    beforeAll(() => markDevelopmentDatabase(env.url))

    const member = (
      scope: string,
      user: string,
      roles: string[],
      values: Record<string, unknown> = { [MEMBER_TITLE]: "Member" }
    ): RightsMaintenanceRequest => ({
      action: "member",
      scopeKind: ORG,
      scope,
      user,
      roles,
      member: values,
    })
    const roleIdOf = (name: string) =>
      env.model.contracts.roles.find((r) => r.name === name)!.roleId
    const runMember = (url: string, request: RightsMaintenanceRequest) =>
      runRightsMaintenance(
        createApplyDatabase({ readOnly: false }),
        { url },
        env.model,
        request
      )
    const refused = async (
      ran: Awaited<ReturnType<typeof runMember>>
    ): Promise<{ code: string; params: Record<string, unknown> }> => {
      expect(ran.ok, JSON.stringify(ran)).toBe(false)
      const { code, params } = (
        ran as { ok: false; diagnostic: EngineDiagnostic }
      ).diagnostic
      return { code, params }
    }

    it("adds a member with every named role of the scope kind, next to an existing holder", async () => {
      const [holder, user] = await users(2)
      const { org } = await seedOrg([{ user: holder!, holder: true }])
      const ran = await runMember(
        env.migrator,
        member(org, user!, ["TaskViewer", "TaskEditor"])
      )
      expect(ran.ok, JSON.stringify(ran)).toBe(true)
      const done = (ran as { ok: true; done: RightsMaintenanceDone }).done
      expect(
        await query(
          env.url,
          `SELECT id::text AS id, user_id::text AS "user", ${MEMBER_TITLE} AS title FROM public.org_member WHERE org_id = $1 AND user_id = $2`,
          [org, user]
        )
      ).toEqual([{ id: done.member, user, title: "Member" }])
      expect(
        await query(
          env.url,
          "SELECT id::text AS id, subject::text AS subject, archetype::text AS archetype FROM public.org_role_assignments WHERE org_id = $1 AND subject = $2 ORDER BY archetype",
          [org, done.member]
        )
      ).toEqual(
        [
          { id: done.assignments![0], archetype: roleIdOf("TaskViewer") },
          { id: done.assignments![1], archetype: roleIdOf("TaskEditor") },
        ]
          .map((r) => ({ ...r, subject: done.member }))
          .sort((x, y) => x.archetype.localeCompare(y.archetype))
      )
      expect(done.assignment).toBe(done.assignments![0])
      for (const id of done.assignments!)
        expect(await journalOf(env.url, id)).toEqual([
          { actor: null, reason: "maintenance", action: null },
        ])
      // Носій лишився той самий: дія учасника не відновлює доступ
      expect(await holders(env.url, "scope", org)).toEqual([holder])
    })

    it.each<
      [
        string,
        (org: string, user: string) => RightsMaintenanceRequest,
        string,
        Record<string, unknown>,
      ]
    >([
      [
        "a role of another level",
        (org, user) => member(org, user, ["TaskViewer", "GlobalAdmin"]),
        "maintenance.role-level",
        { role: "GlobalAdmin" },
      ],
      [
        "a member reference to a missing row",
        (org, user) =>
          member(org, user, ["TaskViewer"], {
            [MEMBER_TITLE]: "Member",
            [MEMBER_REGIONS]: [randomUUID()],
          }),
        "maintenance.invalid-member",
        { path: MEMBER_REGIONS },
      ],
    ])("%s: refused, nothing written", async (_, request, code, params) => {
      const [user] = await users(1)
      const { org } = await seedOrg()
      expect(
        await refused(await runMember(env.migrator, request(org, user!)))
      ).toEqual({
        code,
        params: expect.objectContaining(params),
      })
      expect(await orgRows(org)).toEqual({ members: 0, assignments: 0 })
    })

    // Межа `maxHolders` (`docs/architecture/rights-administration.md` «Носії»)
    // діє й у режимі обслуговування: гейт `NOT maintenance` її не обгортає.
    // Перший носій `OrgCapped` — рівно на межі, другий — понад: відмова рушія
    // як є, нічого не записано.
    it("maxHolders: the first holder of a one-seat role passes, the second is refused and nothing is written", async () => {
      const [first, second] = await users(2)
      const { org } = await seedOrg()
      const ran = await runMember(
        env.migrator,
        member(org, first!, ["OrgCapped"])
      )
      expect(ran.ok, JSON.stringify(ran)).toBe(true)
      expect(
        await refused(
          await runMember(env.migrator, member(org, second!, ["OrgCapped"]))
        )
      ).toEqual({
        code: "maintenance.refused",
        params: { reason: "max-holders" },
      })
      expect(await orgRows(org)).toEqual({ members: 1, assignments: 1 })
      expect(
        await query(
          env.url,
          "SELECT archetype::text AS archetype FROM public.org_role_assignments WHERE org_id = $1",
          [org]
        )
      ).toEqual([{ archetype: ORG_CAPPED_ID }])
    })

    it("member-exists: an existing member gets no second row and no role", async () => {
      const [user] = await users(1)
      const { org } = await seedOrg([{ user: user! }])
      expect(
        await refused(
          await runMember(env.migrator, member(org, user!, ["TaskViewer"]))
        )
      ).toEqual({ code: "maintenance.member-exists", params: { user } })
      expect(await orgRows(org)).toEqual({ members: 1, assignments: 0 })
    })

    // І15: без передперевірки дія записала б членство службового S в
    // чужому скоупі — правило членства режим обслуговування знімає.
    it("a service user of another scope is service-user, no member", async () => {
      const [service] = await users(1)
      const {
        org: own,
        members: [ownMember],
      } = await seedOrg([{ user: service! }])
      await asKind(env.url, service!, "machine", {
        org: own,
        member: ownMember!,
      })
      const { org } = await seedOrg()
      expect(
        await refused(
          await runMember(env.migrator, member(org, service!, ["TaskViewer"]))
        )
      ).toEqual(SERVICE_USER(service!))
      expect(await orgRows(org)).toEqual({ members: 0, assignments: 0 })
    })

    // Спека тестового входу §4, п. 4: обхід запрошення — лише записи режиму від мігратора на базі розробника
    it("from the runtime role the database refuses, no member", async () => {
      const [user] = await users(1)
      const { org } = await seedOrg()
      await withRuntimeLogin(
        env.url,
        [PLATFORM_ROLES.command, REQUEST_ROLE],
        async (login) => {
          expect(
            (
              await refused(
                await runMember(login, member(org, user!, ["TaskViewer"]))
              )
            ).code
          ).toBe("maintenance.refused")
        }
      )
      expect(await orgRows(org)).toEqual({ members: 0, assignments: 0 })
    })

    it("on a database without the development flag: not-development, no member", async () => {
      await inCopy(async (url, migrator) => {
        const [user] = await signUps(url, 1)
        const org = randomUUID()
        await asOwner(url, (owner) =>
          seedUnderMaintenance(owner, async () => {
            await owner.query(
              "INSERT INTO public.organization (id) VALUES ($1)",
              [org]
            )
          })
        )
        expect(
          await refused(
            await runMember(migrator, member(org, user!, ["TaskViewer"]))
          )
        ).toEqual({ code: "maintenance.not-development", params: {} })
        expect(
          await countOf(url, "public.org_member WHERE org_id = $1", [org])
        ).toBe(0)
      })
    })
  })

  /**
   * Межа режиму на шляху інструмента: тегований суперкористувач обходить RLS і
   * гранти, не входить у `PROVIDER_LOGIN_ROLES`, але не є власником функцій
   * запобіжника, тож `session_user = current_user` у `SECURITY DEFINER` хибне.
   * Червоніє лише від цієї умови (М3). Роль кластерна — лише в
   * `beforeAll`/`afterAll`; останній блок: під мутацією запис лишився б у цілі.
   */
  describe("a superuser that is not the migrator", () => {
    const login = heldResource<string>((use) =>
      withRuntimeLogin(
        env.url,
        [],
        async (url) => {
          await query(
            testSuperuserUrl(),
            `ALTER ROLE "${new URL(url).username}" SUPERUSER`
          )
          await use(url)
        },
        "superuser"
      )
    )
    let superuser: string

    beforeAll(async () => {
      superuser = await login.open()
    }, 60_000)
    afterAll(() => login.close(), 60_000)

    it("cannot enable maintenance", async () => {
      const [user] = await users(1)
      const identity = await query<{ login: string; su: string }>(
        superuser,
        "SELECT session_user AS login, current_setting('is_superuser') AS su"
      )
      expect(unique(identity)).toEqual({
        login: new URL(superuser).username,
        su: "on",
      })
      expect(
        refusalOf(
          await maintain(env.dir, superuser, {
            action: "firstGlobalAssignment",
            user: user!,
            role: "GlobalAdmin",
          })
        )
      ).toEqual({
        code: "maintenance.refused",
        params: { reason: "rights-context" },
      })
      expect(await globalAssignments(env.url)).toBe(0)
    })
  })
})
