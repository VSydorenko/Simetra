import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { canonicalSnapshot, type CompiledModel } from "simetra/compiler"
import {
  COMMAND_SETTING,
  channelTopic,
  PROVIDER_IDENTITY_SOURCES,
  SESSION_CLAIMS_SETTING,
  type CommandContext,
} from "simetra/model"
import {
  ADOPTED_SUPPORT_KEY,
  INVITATIONS,
  ORG_ADMIN_ID,
  ORG_KIND_ID,
  ORG_SCOPE_KIND,
  PROJECT_FILE,
  ROLE_FILE,
  SUPPORT_ID,
  TASK_ID,
  TEAM_KIND_ID,
  TENANT_OWNER_ID,
  adoptedSourcesDomain,
  catalog,
  compileRights,
  grant,
  objects,
  policyDomain,
  role,
  secondScopeKind,
  signalTopicDomain,
  tenantSelfService,
  type Layer,
} from "../../src/compiler/__tests__/fixtures/rights"
import { uuid } from "../../src/compiler/__tests__/helpers"
import { holderRows } from "../../src/compiler/rights/holders"
import {
  objectRefs,
  readRightsSourceFacts,
  fullAccessLossItems,
  rightsSourceInput,
} from "../../src/schema/apply/rights-sources"
import { signUp } from "./auth"
import { invitationSecret } from "./invitation-secret"
import {
  claimsFor,
  commandSteps,
  queryAs,
  queryAsOwner,
  rollbackDatabase,
  setLocalSetting,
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
  actorClaims,
  identityOf,
  principalsLayer,
  serviceUser,
} from "./rights-seed"

/**
 * Правила службових користувачів, що діють завжди (спека М9 §5.2,
 * `docs/architecture/rights-administration.md`
 * «Ролі, дельти й рядки членства»): правило членства й правило рівня тригера
 * ефектів, умова виду `everyUser`, лічба `last-full-access` без службових
 * носіїв і фільтр рівня рядків прийнятих джерел. Тригери, знімок і відкладені
 * перевірки виконує лише Postgres, тож доказ — DB-рівня. Сценарії — у точці
 * збереження `commandSteps`, засів — у транзакції опису.
 *
 * Службовий актор — рядок «Користувачів» службового виду без
 * ідентичності провайдера й рядок факту `simetra.service_users`; сесія —
 * службовою гілкою `current_user_id()` (`actorClaims`), яка є лише з
 * `principals`. Тож випадки від службового актора — лише в половині «with
 * principals»; половина без `principals` судить ті самі правила
 * від власника й сирим SQL, а службові claims там — `NULL`.
 */

const MEMBER = "org_member"
const ASSIGNMENTS = "org_role_assignments"
const GLOBAL_ASSIGNMENTS = "global_role_assignments"

const STUDIO_ID = uuid(9961)
const STUDIO_LEAD_ID = uuid(9962)
const PRINCIPALS = { keyExpiresInDays: 90, entryKeyExpiresInHours: 24 }

const context = (
  action: string,
  object: string,
  root: string
): CommandContext => ({ action, object, root })

/**
 * Відмова тригера ефектів (`docs/architecture/rights.md`
 * «Політики запису й ядро команди»): колонка — правило, що відмовило.
 */
const effect = (column?: string): Refusal => ({
  code: "42501",
  message: "command.forbidden",
  detail: "effect",
  ...(column === undefined ? {} : { column }),
})

/** Контейнер без виду скоупу: його призначення лежать у глобальному довіднику. */
const unscopedContainer = (): Layer => ({
  "catalogs/Studio/Studio.meta.json": catalog(STUDIO_ID, "Studio", "studio", {
    scope: "none",
    rightsContainer: true,
  }),
  [ROLE_FILE("StudioLead")]: role(STUDIO_LEAD_ID, "StudioLead", {
    container: { kind: "Catalog", name: "Studio" },
  }),
})

/** Налаштування `principals` поверх профілю прогону (поля проєкту — разом). */
const project = (principals: boolean): Layer => ({
  [PROJECT_FILE]: {
    ...profileLayer()[PROJECT_FILE],
    ...INVITATIONS[PROJECT_FILE],
    ...(principals ? { principals: PRINCIPALS } : {}),
  },
})

/** Крок від власника з режимом обслуговування — засів посеред сценарію. */
const maintained = (sql: string, params: unknown[]): CommandStep => ({
  check: (client) =>
    inMaintenance(
      client,
      async () => (await client.query(sql, params)).rowCount
    ),
})

describe.each([
  ["with principals", true],
  ["without principals", false],
] as const)("service users: rules that always hold (%s)", (_, principals) => {
  const tx = describeTransaction()
  const ids: Seed = {}
  let model: CompiledModel | undefined
  const key = (name: string) => {
    const id = ids[name]
    if (id === undefined) throw new Error(`unknown seed key ${name}`)
    return id
  }
  const steps = (
    user: string,
    list: readonly CommandStep[],
    immediate = true
  ) =>
    commandSteps(tx.client(), actorClaims(key(user)), list, {
      immediate,
    })
  const as = async (user: string, sql: string) => {
    const result = await queryAs<{ v: unknown }>(
      tx.client(),
      "user",
      actorClaims(key(user)),
      sql
    )
    if (!("rows" in result)) throw new Error(`query refused: ${result.code}`)
    return result.rows[0]!.v
  }
  /** Учасник `name` тенанта A; `user` — заповнений, інакше очікує. */
  const member = async (name: string, user?: string, archetype?: string) => {
    const client = tx.client()
    ids[name] = randomUUID()
    await inMaintenance(client, () =>
      client.query(
        `INSERT INTO public.${MEMBER} (id, org_id, user_id) VALUES ($1, $2, $3)`,
        [key(name), key("A"), user === undefined ? null : key(user)]
      )
    )
    if (archetype !== undefined) {
      const row = assignmentRow(key(name), { archetype })
      ids[`${name}:assignment`] = row.id
      await insert(client, ASSIGNMENTS, { org_id: key("A"), ...row })
    }
  }

  beforeAll(async () => {
    const result = await compileRights(
      policyDomain(
        tenantSelfService(),
        unscopedContainer(),
        project(principals)
      )
    )
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    model = result.model!
    const client = await tx.open()
    await deploy(client, model)
    ids.A = randomUUID()
    await insert(client, "organization", { id: ids.A })
    ids.studio = randomUUID()
    await insert(client, "studio", { id: ids.studio })
    ids.root = await signUp(client)
    await member("root@A", "root", ORG_ADMIN_ID)
    // Провізований службовий учасник A з `fullAccess`.
    ids.MS = randomUUID()
    ids.S = await serviceUser(client, "machine", {
      kind: ORG_KIND_ID,
      scope: key("A"),
      member: key("MS"),
    })
    {
      const id = key("MS")
      await inMaintenance(client, () =>
        client.query(
          `INSERT INTO public.${MEMBER} (id, org_id, user_id) VALUES ($1, $2, $3)`,
          [id, key("A"), key("S")]
        )
      )
      const row = assignmentRow(id, { archetype: ORG_ADMIN_ID })
      ids["MS:assignment"] = row.id
      await insert(client, ASSIGNMENTS, { org_id: key("A"), ...row })
    }
    // Факт S1 уже називає учасника P1, що очікує, — правилу лишається лише
    // контекст провізії.
    await member("P1")
    ids.S1 = await serviceUser(client, "machine", {
      kind: ORG_KIND_ID,
      scope: key("A"),
      member: key("P1"),
    })
    // Факт S3 називає вже заповнений рядок root@A: провізія його не
    // перезаписує.
    ids.S3 = await serviceUser(client, "machine", {
      kind: ORG_KIND_ID,
      scope: key("A"),
      member: key("root@A"),
    })
    // S4 — провізований учасник A без призначень: його рядок переносять у B.
    ids.B = randomUUID()
    await insert(client, "organization", { id: ids.B })
    ids.M4 = randomUUID()
    ids.S4 = await serviceUser(client, "machine", {
      kind: ORG_KIND_ID,
      scope: key("A"),
      member: key("M4"),
    })
    await inMaintenance(client, () =>
      client.query(
        `INSERT INTO public.${MEMBER} (id, org_id, user_id) VALUES ($1, $2, $3)`,
        [key("M4"), key("A"), key("S4")]
      )
    )
    // Факти S5 і S6 називають рядки, яких ще немає: правило рівня їх
    // пропускає, тож вставку судить лише правило входу (провізія — лише
    // заповнення).
    ids.X5 = randomUUID()
    ids.S5 = await serviceUser(client, "machine", {
      kind: ORG_KIND_ID,
      scope: key("A"),
      member: key("X5"),
    })
    ids.R6 = randomUUID()
    ids.X6 = randomUUID()
    ids.S6 = await serviceUser(client, "machine", {
      kind: ORG_KIND_ID,
      scope: key("R6"),
      member: key("X6"),
    })
    ids.G = await serviceUser(client, "system", "global")
    ids.N = await serviceUser(client, "machine", undefined)
    // Агент — людська гілка: обліковий запис провайдера й вид `agent`.
    ids.agent = await signUp(client)
    await inMaintenance(client, () =>
      client.query(
        "UPDATE public.users SET user_kind = 'agent' WHERE id = $1",
        [key("agent")]
      )
    )
    await member("agent@A", "agent")
    await member("X")
    await member("PI")
    // Без «COMMIT» засіву кейси почали б з чужої черги перевірок.
    await client.query("SET CONSTRAINTS ALL IMMEDIATE")
    await client.query("SET CONSTRAINTS ALL DEFERRED")
  }, 120_000)
  afterAll(() => tx.close())

  if (principals)
    it("resolves the scaffolded service actor, and not a service row without identities", async () => {
      expect(await as("S", "SELECT simetra.current_user_id() AS v")).toBe(
        key("S")
      )
      // Службовий рядок без `simetra.identities` людська гілка не розв'язує.
      const bare = randomUUID()
      const client = tx.client()
      await client.query("SAVEPOINT bare")
      try {
        await inMaintenance(client, () =>
          client.query(
            "INSERT INTO public.users (id, description, user_kind) VALUES ($1, 'bare', 'machine')",
            [bare]
          )
        )
        const result = await queryAs<{ v: unknown }>(
          client,
          "user",
          claimsFor("user", bare),
          "SELECT simetra.current_user_id() AS v"
        )
        expect(result).toEqual({ rows: [{ v: null }] })
      } finally {
        await client.query("ROLLBACK TO SAVEPOINT bare")
      }
    })

  // Без `principals` службових гілок немає (спека ключів §5.4): сесія
  // службового актора — `NULL`, а не він сам.
  if (!principals)
    it("gives service claims no user", async () => {
      for (const user of ["S", "G"])
        expect(
          await as(user, "SELECT simetra.current_user_id() AS v"),
          user
        ).toBeNull()
    })

  // Умова виду людської гілки діє й без `principals` (спека ключів §5.4):
  // службовий рядок з ідентичністю провайдера, яку вставив власник, людською
  // гілкою не входить.
  if (!principals)
    it("gives human claims of a service row with an identity no user", async () => {
      const client = tx.client()
      await client.query("SAVEPOINT identity")
      try {
        await identityOf(client, key("S"))
        const result = await queryAs<{ v: unknown }>(
          client,
          "user",
          claimsFor("user", key("S")),
          "SELECT simetra.current_user_id() AS v"
        )
        expect(result).toEqual({ rows: [{ v: null }] })
      } finally {
        await client.query("ROLLBACK TO SAVEPOINT identity")
      }
    })

  // І14: провізія облікового запису не прив'язує ідентичність до службового
  // рядка «Користувачів» без ідентичності — а саме такий рядок дає провізія
  // принципала; людська гілка його так і не розв'яже.
  it("provision_user refuses an identity for a service row and provisions a fresh user", async () => {
    const provider = PROVIDER_IDENTITY_SOURCES.providerKey
    const provision = (user: string): CommandStep => ({
      sql: "SELECT simetra.provision_user($1, $2, $3, 'principal') AS r",
      params: [provider, randomUUID(), user],
      asOwner: true,
    })
    const bare = randomUUID()
    const refused = await steps(
      "root",
      [
        maintained(
          "INSERT INTO public.users (id, description, user_kind) VALUES ($1, 'principal', 'machine')",
          [bare]
        ),
        provision(bare),
      ],
      false
    )
    expect(refused.refusal).toEqual({
      code: "42501",
      message: "command.forbidden",
      detail: "effect",
    })
    const fresh = randomUUID()
    const passed = await steps("root", [provision(fresh)], false)
    expect(passed.refusal).toBeUndefined()
    expect((passed.completed[0] as { rows: { r: string }[] }).rows[0]!.r).toBe(
      fresh
    )
  })

  describe("membership rule", () => {
    const fill = (user: string, member: string): string =>
      `UPDATE public.${MEMBER} SET user_id = '${key(user)}' WHERE id = '${key(member)}'`

    // І1: факт є, але звичайне `update` — не провізія. Оракул — суб'єкт
    // рядка, а не актор: без `principals` службової сесії немає, тож
    // заповнює `root`.
    it("refuses an ordinary update filling a row with a service user", async () => {
      const outcome = await steps(principals ? "S1" : "root", [
        {
          context: context("update", MEMBER, key("P1")),
          sql: fill("S1", "P1"),
          asOwner: true,
        },
      ])
      expect(outcome.refusal).toEqual(effect("user_id"))
    })

    // Виняток провізії: правило членства пропускає. Без `principals` пари
    // `provisionPrincipal` серед дій немає — контекст відмовляє раніше.
    it("lets the provision context with the fact fill the row", async () => {
      const outcome = await steps("root", [
        {
          context: context("provisionPrincipal", MEMBER, key("P1")),
          sql: fill("S1", "P1"),
          asOwner: true,
        },
      ])
      expect(outcome.refusal).toEqual(
        principals
          ? undefined
          : {
              code: "42501",
              message: "command.context",
              detail: "unknown-action",
            }
      )
    })

    // Факт прив'язує рядок, а не лише вид і скоуп: S1 (факт — P1) не
    // заповнює іншого рядка того самого тенанта й під провізією.
    it("refuses the provision context filling a row other than the fact names", async () => {
      const outcome = await steps("root", [
        {
          context: context("provisionPrincipal", MEMBER, key("X")),
          sql: fill("S1", "X"),
          asOwner: true,
        },
      ])
      expect(outcome.refusal).toEqual(
        principals
          ? effect("user_id")
          : {
              code: "42501",
              message: "command.context",
              detail: "unknown-action",
            }
      )
    })

    // Непорожній користувач незмінний і під провізією.
    it("refuses the provision context over a filled row", async () => {
      const outcome = await steps("root", [
        {
          context: context("provisionPrincipal", MEMBER, key("root@A")),
          sql: fill("S3", "root@A"),
          asOwner: true,
        },
      ])
      expect(outcome.refusal).toEqual(
        principals
          ? effect("user_id")
          : {
              code: "42501",
              message: "command.context",
              detail: "unknown-action",
            }
      )
    })

    // Рівень — факт, а не колонка рядка: перенесення рядка службового
    // учасника в інший скоуп поза командою відмовляє правилом членства, а під
    // командою — раніше, незмінністю колонки скоупу.
    it("refuses moving a service member row to another scope", async () => {
      const move = `UPDATE public.${MEMBER} SET org_id = '${key("B")}' WHERE id = '${key("M4")}'`
      expect(
        (await steps("root", [{ sql: move, asOwner: true }])).refusal
      ).toEqual(effect("user_id"))
      expect(
        (
          await steps("root", [
            {
              context: context("update", MEMBER, key("M4")),
              sql: move,
              asOwner: true,
            },
          ])
        ).refusal
      ).toEqual(effect("org_id"))
      // Режим обслуговування — єдиний виняток.
      expect(await steps("root", [maintained(move, [])], false)).toEqual({
        completed: [1],
      })
    })

    // І3: перевірка стоїть до виходу без контексту.
    it("refuses a fill or an insert with a service user without a command context, except in maintenance", async () => {
      expect(
        (await steps("root", [{ sql: fill("S1", "P1"), asOwner: true }]))
          .refusal
      ).toEqual(effect("user_id"))
      expect(
        (
          await steps("root", [
            {
              sql: `INSERT INTO public.${MEMBER} (id, org_id, user_id) VALUES ('${randomUUID()}', '${key("A")}', '${key("N")}')`,
              asOwner: true,
            },
          ])
        ).refusal
      ).toEqual(effect("user_id"))
      const outcome = await steps(
        "root",
        [maintained(fill("S1", "P1"), [])],
        false
      )
      expect(outcome).toEqual({ completed: [1] })
    })

    // І4: самовставка, прийняття запрошення й творець кореня — усе це
    // вставка чи заповнення не під провізією. Самовставку судить суб'єкт
    // рядка: без `principals` той самий рядок вставляє `root`.
    it("refuses a service actor inserting itself", async () => {
      const id = key("X5")
      const outcome = await steps(principals ? "S5" : "root", [
        {
          context: context("create", MEMBER, id),
          sql: `INSERT INTO public.${MEMBER} (id, org_id, user_id) VALUES ('${id}', '${key("A")}', '${key("S5")}')`,
          asOwner: true,
        },
      ])
      expect(outcome.refusal).toEqual(effect("user_id"))
    })

    if (principals)
      it("refuses a service actor accepting an invitation", async () => {
        const secret = invitationSecret()
        const issued = await steps("root", [
          {
            context: context("update", MEMBER, key("PI")),
            sql: `SELECT public.${MEMBER}_invitation_issue($1, $2) AS r`,
            params: [key("PI"), secret.hash],
          },
          {
            check: (c) =>
              c
                .query(
                  "SELECT to_jsonb(i) AS row FROM simetra.invitations i WHERE i.member = $1",
                  [key("PI")]
                )
                .then((r) => r.rows),
          },
        ])
        expect(issued.refusal).toBeUndefined()
        const [record] = issued.completed[1] as { row: unknown }[]
        // Запис — як закомічений видачею: прийняття в транзакції видачі
        // відмовило б `rights-context`.
        const client = tx.client()
        await client.query("SAVEPOINT planted")
        try {
          await client.query(
            "INSERT INTO simetra.invitations SELECT * FROM jsonb_populate_record(NULL::simetra.invitations, $1::jsonb)",
            [JSON.stringify(record!.row)]
          )
          const outcome = await steps("S1", [
            {
              sql: "SELECT simetra.invitation_accept($1) AS r",
              params: [secret.hash],
            },
          ])
          expect(outcome.refusal).toEqual(effect("user_id"))
        } finally {
          await client.query("ROLLBACK TO SAVEPOINT planted")
        }
      })

    if (principals)
      it("refuses a service actor as the creator of a root", async () => {
        const root = key("R6")
        const outcome = await steps("S6", [
          {
            context: context("create", "organization", root),
            sql: "INSERT INTO public.organization (id) VALUES ($1)",
            params: [root],
            asOwner: true,
          },
          {
            sql: "SELECT simetra.org_id_root_creator($1::uuid, $2::uuid, $3::jsonb)",
            params: [root, key("X6"), JSON.stringify({})],
            asOwner: true,
          },
        ])
        expect(outcome.refusal).toEqual(effect("user_id"))
      })
  })

  // І5, І6: суб'єкт глобальних «Призначень ролей» — службовий лише свого рівня.
  describe("level rule of global role assignments", () => {
    const insertGlobal = (
      user: string,
      a: { archetype: string; container?: string },
      withContext = true
    ): CommandStep => {
      const row = assignmentRow(key(user), a)
      return {
        ...(withContext
          ? { context: context("administerRights", GLOBAL_ASSIGNMENTS, row.id) }
          : {}),
        sql: `INSERT INTO public.${GLOBAL_ASSIGNMENTS} (id, subject, archetype, container) VALUES ($1, $2, $3, $4)`,
        params: [row.id, row.subject, row.archetype, row.container],
        asOwner: true,
      }
    }
    const SUPPORT = { archetype: SUPPORT_ID }
    const studio = () => ({
      archetype: STUDIO_LEAD_ID,
      container: key("studio"),
    })

    it.each([
      ["without a container", false],
      ["with a container of an unscoped kind", true],
    ])(
      "refuses a scope-level service user %s, and passes a global one",
      async (_, container) => {
        const a = container ? studio() : SUPPORT
        expect((await steps("root", [insertGlobal("S", a)])).refusal).toEqual(
          effect("subject")
        )
        expect((await steps("root", [insertGlobal("G", a)])).refusal).toBe(
          undefined
        )
      }
    )

    it("refuses an update of a row of a scope-level service user", async () => {
      const row = assignmentRow(key("S"), SUPPORT)
      const outcome = await steps("root", [
        maintained(
          `INSERT INTO public.${GLOBAL_ASSIGNMENTS} (id, subject, archetype) VALUES ($1, $2, $3)`,
          [row.id, row.subject, row.archetype]
        ),
        {
          context: context("administerRights", GLOBAL_ASSIGNMENTS, row.id),
          sql: `UPDATE public.${GLOBAL_ASSIGNMENTS} SET deletion_mark = true WHERE id = $1`,
          params: [row.id],
          asOwner: true,
        },
      ])
      expect(outcome.refusal).toEqual(effect("subject"))
    })

    // Рівень — незмінний факт, а не поточний стан членства.
    it("refuses after the deletion mark and the unmark of the member row", async () => {
      const mark = (value: boolean) =>
        maintained(
          `UPDATE public.${MEMBER} SET deletion_mark = $2 WHERE id = $1`,
          [key("MS"), value]
        )
      for (const list of [
        [mark(true)],
        [mark(true), mark(false)],
      ] as CommandStep[][]) {
        const outcome = await steps("root", [
          ...list,
          insertGlobal("S", SUPPORT),
        ])
        expect(outcome.refusal).toEqual(effect("subject"))
      }
    })

    it("refuses outside a command, except in maintenance", async () => {
      expect(
        (await steps("root", [insertGlobal("S", SUPPORT, false)])).refusal
      ).toEqual(effect("subject"))
      const row = assignmentRow(key("S"), SUPPORT)
      expect(
        await steps(
          "root",
          [
            maintained(
              `INSERT INTO public.${GLOBAL_ASSIGNMENTS} (id, subject, archetype) VALUES ($1, $2, $3)`,
              [row.id, row.subject, row.archetype]
            ),
          ],
          false
        )
      ).toEqual({ completed: [1] })
    })

    // І6: без факту — fail-closed.
    it("refuses a service user without a fact row", async () => {
      expect(
        (await steps("root", [insertGlobal("N", SUPPORT)])).refusal
      ).toEqual(effect("subject"))
      expect(
        (await steps("root", [insertGlobal("root", SUPPORT)])).refusal
      ).toBe(undefined)
    })
  })

  // І7: рядків «кожного користувача» службовий користувач не має.
  describe("everyUser rights", () => {
    const EVERY_USER =
      "SELECT count(*)::int AS v FROM simetra.rights_mine() WHERE level = 'everyUser'"

    if (principals)
      it("gives a human everyUser rows and a service user none, live and from the snapshot", async () => {
        expect(await as("root", EVERY_USER)).toBeGreaterThan(0)
        expect(await as("S", EVERY_USER)).toBe(0)
        expect(await as("G", EVERY_USER)).toBe(0)
        const client = tx.client()
        for (const [user, positive] of [
          ["root", true],
          ["S", false],
        ] as const) {
          await client.query("SAVEPOINT snapshot")
          try {
            await setLocalSetting(
              client,
              SESSION_CLAIMS_SETTING,
              JSON.stringify(actorClaims(key(user)))
            )
            await setLocalSetting(
              client,
              COMMAND_SETTING,
              JSON.stringify(context("update", "users", key(user)))
            )
            await client.query(
              "UPDATE public.users SET version = version WHERE false"
            )
            const { rows } = await client.query<{ n: number }>(
              "SELECT count(*)::int AS n FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact = 'rights'"
            )
            expect(rows).toEqual([{ n: 1 }])
            const n = await as(user, EVERY_USER)
            if (positive) expect(n).toBeGreaterThan(0)
            else expect(n).toBe(0)
          } finally {
            await client.query("ROLLBACK TO SAVEPOINT snapshot")
          }
        }
      })

    it("gives rights_detail_of no everyUser rows for a service user", async () => {
      const detail = async (user: string) =>
        (
          await tx
            .client()
            .query<{ n: number }>(
              "SELECT count(*)::int AS n FROM simetra.rights_detail_of($1) WHERE level = 'everyUser'",
              [key(user)]
            )
        ).rows[0]!.n
      expect(await detail("root")).toBeGreaterThan(0)
      expect(await detail("S")).toBe(0)
    })
  })

  // І8: службовий носій не рятує від `last-full-access`, але лишається
  // носієм у ⊆; агент рахується.
  describe("last full-access holder", () => {
    const remove = (): CommandStep => ({
      context: context(
        "administerRights",
        ASSIGNMENTS,
        key("root@A:assignment")
      ),
      sql: `DELETE FROM public.${ASSIGNMENTS} WHERE id = $1`,
      params: [key("root@A:assignment")],
      asOwner: true,
    })

    it("does not count the service holder", async () => {
      expect((await steps("root", [remove()])).refusal).toEqual({
        code: "42501",
        message: "command.forbidden",
        detail: "last-full-access",
      })
    })

    it("counts an agent holder", async () => {
      const row = assignmentRow(key("agent@A"), { archetype: ORG_ADMIN_ID })
      const outcome = await steps("root", [
        maintained(
          `INSERT INTO public.${ASSIGNMENTS} (id, org_id, subject, archetype) VALUES ($1, $2, $3, $4)`,
          [row.id, key("A"), row.subject, row.archetype]
        ),
        remove(),
      ])
      expect(outcome.refusal).toBeUndefined()
    })

    if (principals)
      it("keeps the service holder a full-access holder in the escalation check", async () => {
        const row = assignmentRow(key("X"), { archetype: ORG_ADMIN_ID })
        const outcome = await steps("S", [
          {
            context: context("administerRights", ASSIGNMENTS, row.id),
            sql: `INSERT INTO public.${ASSIGNMENTS} (id, org_id, subject, archetype) VALUES ($1, $2, $3, $4)`,
            params: [row.id, key("A"), row.subject, row.archetype],
            asOwner: true,
          },
          // Покриття ⊆ — носії знімка актора: службовий носій там лишається
          // (`holderRows` з політикою `all` — факт без винятків).
          {
            check: (c) =>
              c
                .query(
                  "SELECT level, level_id, scope FROM simetra.rights_tx_holders WHERE xid = txid_current()"
                )
                .then((r) => r.rows),
          },
        ])
        expect(outcome.refusal).toBeUndefined()
        expect(outcome.completed[1]).toEqual([
          { level: "scope", level_id: ORG_KIND_ID, scope: key("A") },
        ])
      })
  })
})

// І16: рядок прийнятого джерела зі службовим користувачем діє лише на рівні
// його провізії — живе читання, знімок і носії однаково.
describe("service users in adopted sources", () => {
  const tx = describeTransaction()
  const ids: Seed = {}
  let model: CompiledModel | undefined
  const key = (name: string) => {
    const id = ids[name]
    if (id === undefined) throw new Error(`unknown seed key ${name}`)
    return id
  }
  const SCOPES =
    "SELECT coalesce(array_agg(s.scope_kind_id::text || ':' || s.scope::text ORDER BY 1), '{}') AS v FROM simetra.rights_my_scopes() s"
  const GLOBAL_ROWS =
    "SELECT count(*)::int AS v FROM simetra.rights_mine() WHERE level = 'global'"
  /** Читання `sql` від `user` — живе чи зі знімка його транзакції. */
  const read = async (user: string, sql: string, snapshot: boolean) => {
    const client = tx.client()
    await client.query("SAVEPOINT read")
    try {
      if (snapshot) {
        await setLocalSetting(
          client,
          SESSION_CLAIMS_SETTING,
          JSON.stringify(actorClaims(key(user)))
        )
        await setLocalSetting(
          client,
          COMMAND_SETTING,
          JSON.stringify(context("update", "users", key(user)))
        )
        await client.query(
          "UPDATE public.users SET version = version WHERE false"
        )
        // Знімок справді взято: інакше «зі знімка» було б другим живим читанням.
        const { rows } = await client.query<{ fact: string }>(
          "SELECT fact FROM simetra.rights_tx_header WHERE xid = txid_current() AND fact IN ('rights', 'scopes') ORDER BY fact"
        )
        expect(rows).toEqual([{ fact: "rights" }, { fact: "scopes" }])
      }
      const result = await queryAs<{ v: unknown }>(
        client,
        "user",
        actorClaims(key(user)),
        sql
      )
      if (!("rows" in result)) throw new Error(`query refused: ${result.code}`)
      const v = result.rows[0]!.v
      return Array.isArray(v) ? [...(v as string[])].sort() : v
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT read")
    }
  }
  const scope = (kind: string, id: string) => `${kind}:${id}`

  beforeAll(async () => {
    const result = await compileRights(
      adoptedSourcesDomain(secondScopeKind(), {
        [PROJECT_FILE]: {
          scopeKinds: [
            {
              ...ORG_SCOPE_KIND,
              setFunction: { schema: "public", name: "org_ids" },
            },
            {
              id: TEAM_KIND_ID,
              name: "team",
              physicalName: "team_id",
              root: { object: { kind: "Catalog", name: "Team" } },
              setFunction: "membership",
            },
          ],
          ...profileLayer()[PROJECT_FILE],
          ...principalsLayer()[PROJECT_FILE],
        },
        [ROLE_FILE("Support")]: role(SUPPORT_ID, "Support", "global", {
          sourceKeys: [{ source: "globalGrants", key: ADOPTED_SUPPORT_KEY }],
          grants: [
            grant(objects(["Document", "Announcement"]), ["read"], "any"),
          ],
        }),
      })
    )
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    model = result.model!
    const client = await tx.open()
    await deploy(client, model)
    for (const org of ["A", "B"]) {
      ids[org] = randomUUID()
      await insert(client, "organization", { id: ids[org] })
    }
    ids.T = randomUUID()
    await insert(client, "team", { id: ids.T })
    const membership = async (name: string, org: string, user: string) => {
      ids[name] = randomUUID()
      await insert(client, "membership", {
        id: key(name),
        org_id: key(org),
        user_id: key(user),
        is_active: true,
      })
    }
    const globalGrant = async (user: string) =>
      insert(client, "global_grant", {
        id: randomUUID(),
        member_id: key(user),
        role_key: ADOPTED_SUPPORT_KEY,
      })
    ids.human = await signUp(client)
    await membership("human@A", "A", "human")
    await globalGrant("human")
    // S — рівня скоупу `team`: рядки виду `org` і глобальне джерело його не
    // стосуються.
    ids.TM = randomUUID()
    ids.S = await serviceUser(client, "machine", {
      kind: TEAM_KIND_ID,
      scope: key("T"),
      member: key("TM"),
    })
    await inMaintenance(client, () =>
      client.query(
        "INSERT INTO public.team_member (id, team_id, user_id) VALUES ($1, $2, $3)",
        [key("TM"), key("T"), key("S")]
      )
    )
    await membership("S@A", "A", "S")
    await globalGrant("S")
    // O — рівня скоупу A виду `org`: рядок A діє, рядок B — ні.
    ids.mO = randomUUID()
    ids.O = await serviceUser(client, "machine", {
      kind: ORG_KIND_ID,
      scope: key("A"),
      member: key("mO"),
    })
    await insert(client, "membership", {
      id: key("mO"),
      org_id: key("A"),
      user_id: key("O"),
      is_active: true,
    })
    await membership("O@B", "B", "O")
    // G — глобального рівня; N — без факту.
    ids.G = await serviceUser(client, "system", "global")
    await globalGrant("G")
    ids.N = await serviceUser(client, "machine", undefined)
    await membership("N@A", "A", "N")
    await globalGrant("N")
    // Носії `fullAccess` рівня `org`: призначення на рядки джерела.
    for (const subject of ["human@A", "S@A", "mO", "N@A"])
      await insert(client, "org_role_assignments", {
        org_id: key("A"),
        ...assignmentRow(key(subject), { archetype: ORG_ADMIN_ID }),
      })
    await client.query("SET CONSTRAINTS ALL IMMEDIATE")
    await client.query("SET CONSTRAINTS ALL DEFERRED")
  }, 120_000)
  afterAll(() => tx.close())

  it.each([
    ["live", false],
    ["from the snapshot", true],
  ])(
    "membership rows give a service user only its own level (%s)",
    async (_, snapshot) => {
      expect(await read("human", SCOPES, snapshot)).toEqual([
        scope(ORG_KIND_ID, key("A")),
      ])
      expect(await read("S", SCOPES, snapshot)).toEqual([
        scope(TEAM_KIND_ID, key("T")),
      ])
      expect(await read("O", SCOPES, snapshot)).toEqual([
        scope(ORG_KIND_ID, key("A")),
      ])
      expect(await read("N", SCOPES, snapshot)).toEqual([])
    }
  )

  it.each([
    ["live", false],
    ["from the snapshot", true],
  ])(
    "global source rows give a service user only the global level (%s)",
    async (_, snapshot) => {
      expect(await read("human", GLOBAL_ROWS, snapshot)).toBeGreaterThan(0)
      expect(await read("G", GLOBAL_ROWS, snapshot)).toBeGreaterThan(0)
      expect(await read("S", GLOBAL_ROWS, snapshot)).toBe(0)
      expect(await read("N", GLOBAL_ROWS, snapshot)).toBe(0)
    }
  )

  // Межа тенанта дослівної функції множини (спека М9 §5.2): функція
  // застосунку бачить рядок Membership службового S і дає йому org A, але
  // межа бере службовому актору лише скоупи його факту. Межу без прав
  // спостерігають оракул відправки сигналу (лише межа, без прав) і множини
  // скоупів знімка прав клієнта; людина з тим самим рядком — контроль.
  it("takes a service actor's tenant boundary only from its fact", async () => {
    const send = channelTopic({
      kind: "changes",
      scopeKindId: ORG_KIND_ID,
      scope: key("A"),
      object: TASK_ID,
    })
    const allowed = (user: string) =>
      read(
        user,
        `SELECT simetra.signal_topic_allowed('${send}', true) AS v`,
        false
      )
    expect(await allowed("human")).toBe(true)
    expect(await allowed("S")).toBe(false)
    expect(await allowed("O")).toBe(true)
    const orgSets = (user: string) =>
      read(
        user,
        `SELECT coalesce(jsonb_agg(e -> 'scope' ORDER BY e ->> 'scope') FILTER (WHERE e ->> 'scopeKind' = '${ORG_KIND_ID}'), '[]'::jsonb) AS v FROM jsonb_array_elements(simetra.rights_client_snapshot() -> 'scopeSets') e`,
        false
      )
    expect(await orgSets("human")).toEqual([key("A")])
    expect(await orgSets("S")).toEqual([])
    expect(await orgSets("O")).toEqual([key("A")])
  })

  it("source rows filtered out give no full-access holder", async () => {
    const catalog = model!.contracts.rightsCatalogs.find(
      (c) => c.level.level === "scope" && c.level.scopeKindId === ORG_KIND_ID
    )!
    const sql = holderRows(
      "all",
      { fullAccess: true },
      catalog,
      model!.contracts,
      model!.physical,
      model!.project.naming.attributeCase
    )
    const { rows } = await tx
      .client()
      .query<{ actor: string }>(`SELECT h.actor FROM (${sql}) h ORDER BY 1`)
    expect(rows.map((r) => r.actor).sort()).toEqual(
      [key("human"), key("O")].sort()
    )
  })
})

// Р-ПМ1-3: план розгортання рахує носіїв `fullAccess` тим самим предикатом не
// службових носіїв, що `last-full-access` і `holder-exists`. Людина H і машина
// M — носії різних архетипів одного скоупу C: зміна коду, що знімає
// `fullAccess` з архетипу H, лишає скоуп без носія, хоч архетип M його
// зберігає. Факти плану читає справжня база — текст запиту носіїв
// виконує лише Postgres (`docs/architecture/rights-administration.md`
// «Розгортання: перевірки плану»).
describe("deploy plan full-access holders", () => {
  const tx = describeTransaction()
  const ids: Seed = {}
  let model: CompiledModel | undefined
  const key = (name: string) => {
    const id = ids[name]
    if (id === undefined) throw new Error(`unknown seed key ${name}`)
    return id
  }
  const domain = (fullAccess: boolean) =>
    policyDomain(tenantSelfService({ fullAccess }), project(true))

  beforeAll(async () => {
    const result = await compileRights(domain(true))
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    model = result.model!
    const client = await tx.open()
    await deploy(client, model)
    ids.C = randomUUID()
    await insert(client, "organization", { id: ids.C })
    // H — людина з `TenantOwner` (A1); M — машина рівня C з `OrgAdmin` (A2).
    ids.H = await signUp(client)
    ids.mH = randomUUID()
    ids.mM = randomUUID()
    ids.M = await serviceUser(client, "machine", {
      kind: ORG_KIND_ID,
      scope: key("C"),
      member: key("mM"),
    })
    for (const [member, user, archetype] of [
      ["mH", "H", TENANT_OWNER_ID],
      ["mM", "M", ORG_ADMIN_ID],
    ] as const) {
      await inMaintenance(client, () =>
        client.query(
          `INSERT INTO public.${MEMBER} (id, org_id, user_id) VALUES ($1, $2, $3)`,
          [key(member), key("C"), key(user)]
        )
      )
      await insert(client, ASSIGNMENTS, {
        org_id: key("C"),
        ...assignmentRow(key(member), { archetype }),
      })
    }
    await client.query("SET CONSTRAINTS ALL IMMEDIATE")
    await client.query("SET CONSTRAINTS ALL DEFERRED")
  }, 120_000)
  afterAll(() => tx.close())

  it("asks permission for a code change that leaves the scope only a service holder", async () => {
    const desired = (await compileRights(domain(false))).model!
    const input = rightsSourceInput(
      desired.contracts,
      desired.physical,
      desired.project.naming.attributeCase,
      objectRefs(desired.objects),
      canonicalSnapshot(model!)
    )
    const client = tx.client()
    await client.query("SAVEPOINT plan_facts")
    try {
      const facts = await rollbackDatabase(client).transaction(
        { url: "" },
        "rollback",
        (t) => readRightsSourceFacts(t, input)
      )
      // Машина M не рахується ні до, ні після: носій до — лише H
      expect(facts.fullAccess).toContainEqual({
        scope: `scope:${ORG_KIND_ID}:${key("C")}`,
        before: 1,
        after: 0,
      })
      const [item] = await fullAccessLossItems(facts)
      expect(item?.summary).toContain(
        `leaves scope:${ORG_KIND_ID}:${key("C")} without fullAccess`
      )
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT plan_facts")
    }
  })
})

// Межа видимості викликача `rights_explain` — та сама, що межа RLS
// (`scopeSetSelect`): службовому актору дослівної функції виду — лише скоупи
// його факту. Риштування ПМ1: S — машина без факту, чий рядок членства A з
// `OrgAdmin` засіяно в режимі обслуговування; дослівна функція `org_ids`
// дає йому A, права в A він має, а RLS рядок A від нього ховає.
describe("rights_explain caller visibility of a service actor (verbatim set function)", () => {
  const tx = describeTransaction()
  const ids: Seed = {}
  const key = (name: string) => {
    const id = ids[name]
    if (id === undefined) throw new Error(`unknown seed key ${name}`)
    return id
  }
  const as = async (user: string, sql: string) => {
    const result = await queryAs<{ v: unknown }>(
      tx.client(),
      "user",
      actorClaims(key(user)),
      sql
    )
    if (!("rows" in result)) throw new Error(`query refused: ${result.code}`)
    return result.rows[0]!.v
  }

  beforeAll(async () => {
    const result = await compileRights(
      signalTopicDomain(profileLayer(), principalsLayer())
    )
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    const client = await tx.open()
    await deploy(client, result.model!)
    ids.A = randomUUID()
    await insert(client, "organization", { id: ids.A })
    ids.root = await signUp(client)
    ids.S = await serviceUser(client, "machine", undefined)
    for (const user of ["root", "S"]) {
      const member = randomUUID()
      await inMaintenance(client, () =>
        client.query(
          `INSERT INTO public.${MEMBER} (id, org_id, user_id) VALUES ($1, $2, $3)`,
          [member, key("A"), key(user)]
        )
      )
      await insert(client, ASSIGNMENTS, {
        org_id: key("A"),
        ...assignmentRow(member, { archetype: ORG_ADMIN_ID }),
      })
    }
    await client.query("SET CONSTRAINTS ALL IMMEDIATE")
    await client.query("SET CONSTRAINTS ALL DEFERRED")
  }, 120_000)
  afterAll(() => tx.close())

  it("gives a service caller no explanation of a row RLS hides from it", async () => {
    const A = key("A")
    const explained = `SELECT count(*)::int AS v FROM simetra.rights_explain('organization', '${A}', '${key("root")}')`
    // Передумови: дослівна функція дає S скоуп A, гейт аналізу S проходить
    // (`administerRights` довідника призначень в A), а RLS рядок A ховає.
    // Функцію множини кличе лише власник, тож передумову читає він з claims S.
    expect(
      await queryAsOwner(
        tx.client(),
        actorClaims(key("S")),
        `SELECT '${A}'::uuid IN (SELECT public.org_ids()) AS v`
      )
    ).toEqual([{ v: true }])
    expect(
      await as(
        "S",
        `SELECT EXISTS (SELECT 1 FROM simetra.rights_mine() m WHERE m.action = 'administerRights' AND m.object = '${ASSIGNMENTS}' AND m.scope = '${A}') AS v`
      )
    ).toBe(true)
    expect(
      await as(
        "S",
        `SELECT count(*)::int AS v FROM public.organization WHERE id = '${A}'`
      )
    ).toBe(0)
    // Контроль — людина з тим самим рядком: пояснення є.
    expect(await as("root", explained)).toBeGreaterThan(0)
    expect(await as("S", explained)).toBe(0)
  })
})
