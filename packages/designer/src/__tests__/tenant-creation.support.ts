import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import pg from "pg"
import { afterAll, beforeAll, expect, it } from "vitest"
import {
  buildRuntimeCatalog,
  compile,
  holderRows,
  type CompiledModel,
} from "simetra/compiler"
import {
  PLATFORM_ROLES,
  defineObjectModule,
  type MetadataRef,
  type ObjectModule,
  type Operation,
  type RuntimeCatalog,
} from "simetra/model"
import {
  createCommandRuntime,
  fromPgPool,
  readRoleOf,
  type CommandDatabase,
  type CommandRuntime,
  type CommandRuntimeOptions,
} from "simetra/server"
import {
  ORG_KIND_ID,
  TENANT_AUDITOR_ID,
  TENANT_OWNER_ID,
  TENANT_READER_ID,
  signUp,
  GLOBAL_FOUNDER_ID,
  TENANT_OPERATOR_ID,
  policyDomain,
  profileLayer,
  tenantOperator,
  tenantSelfService,
  type Layer,
} from "../../../simetra/test/support"
import {
  endPool,
  commandRefusal as refusal,
  committed,
  heldResource,
  recordingDatabase,
  seedMarker,
  seedUnderMaintenance,
  withModelTarget,
  withRuntimeLogin,
  sessionOf,
} from "./support/db"
import { expectClean } from "../../../simetra/src/compiler/__tests__/helpers"
import type { RuleCode } from "../../../simetra/src/compiler/diagnostics"

/**
 * Спільна підготовка тестів створення тенанта через `runtime.run`: моделі,
 * цілі з бажаним станом застосування й засівом, роль входу форми
 * `simetra_runtime` і кейси над її пулом.
 */

export const ORGANIZATION: MetadataRef = {
  kind: "Catalog",
  name: "Organization",
}
export const BRANCH: MetadataRef = { kind: "Catalog", name: "Branch" }
export const ASSIGNMENTS: MetadataRef = {
  kind: "Catalog",
  name: "OrgRoleAssignments",
}
export const ORGANIZATION_KEY = "Catalog.Organization"
export const MEMBER_KEY = "Catalog.OrgMember"
/**
 * Корінь без автонумерації: ці моделі судять права й замки, а не нумерацію.
 * Автонумерований корінь тримає рядок лічильника до `COMMIT`, тож паралельні
 * створення стають у чергу (`docs/architecture/numbering.md` «Порядок замків»).
 */
const plainRoot: Layer = {
  "catalogs/Organization/Organization.meta.json": {
    numbering: { autonumber: false },
  },
}

export const REQUEST_ROLE = readRoleOf()!

export interface Env {
  /** Тека метаданих моделі — для інструмента `data-command`. */
  dir: string
  /** Ціль від імені мігратора й роль входу форми `simetra_runtime`. */
  url: string
  login: string
  model: CompiledModel
  catalog: RuntimeCatalog
  owner: pg.Client
  direct: pg.Pool
  /** Засіяні актори моделі: ім'я → id користувача. */
  users: Record<string, string>
}

/** Ціль моделі без ролі входу рантайму. */
type Target = Omit<Env, "login" | "direct">

/** Роль входу рантайму цілі та її пул. */
type Login = Pick<Env, "login" | "direct">

/**
 * Ціль з моделлю `files` (`withModelTarget`) і marker та засів `seed`
 * (глобальні призначення — у режимі обслуговування), без ролі входу
 * рантайму: план наступної цілі відмовляє `plan.platform-role-shape`, доки
 * роль команд має чужого члена, тож роль входу — окремий ресурс (`heldLogin`).
 */
export const heldTarget = (
  files: () => Map<string, string> | Promise<Map<string, string>>,
  seed: (owner: pg.Client) => Promise<Record<string, string>>,
  // Діагностики, які модель фікстури лишає свідомо (напр. вид скоупу без
  // читача): решта діагностик, як і раніше, — помилка тесту
  allow: readonly RuleCode[] = []
) =>
  heldResource<Target>(async (use) => {
    const metadata = await files()
    const result = await compile(metadata)
    expectClean(result, { allow })
    const model = result.model!
    const dir = join(await mkdtemp(join(tmpdir(), "simetra-tenant-")), "md")
    for (const [path, content] of metadata) {
      await mkdir(dirname(join(dir, path)), { recursive: true })
      await writeFile(join(dir, path), content)
    }
    try {
      await withModelTarget(model, async (url) => {
        const owner = new pg.Client({ connectionString: url })
        await owner.connect()
        try {
          await seedMarker(owner, buildRuntimeCatalog(model))
          const users = await seed(owner)
          await use({
            dir,
            url,
            model,
            catalog: buildRuntimeCatalog(model),
            owner,
            users,
          })
        } finally {
          await owner.end()
        }
      })
    } finally {
      await rm(dirname(dir), { recursive: true, force: true })
    }
  })

/** Роль входу форми `simetra_runtime` на ціль `url`. */
export const heldLogin = (url: () => string, label: string) =>
  heldResource<Login>((use) =>
    withRuntimeLogin(
      url(),
      [PLATFORM_ROLES.command, REQUEST_ROLE],
      async (login) => {
        const direct = new pg.Pool({ connectionString: login })
        try {
          await use({ login, direct })
        } finally {
          await endPool(direct)
        }
      },
      label
    )
  )

/** Користувачі з глобальними призначеннями `archetypes` (ім'я → архетип). */
export async function seedGlobal(
  owner: pg.Client,
  archetypes: Record<string, string>
): Promise<Record<string, string>> {
  const users: Record<string, string> = {}
  await seedUnderMaintenance(owner, async () => {
    for (const [name, archetype] of Object.entries(archetypes)) {
      users[name] = await signUp(owner)
      await owner.query(
        "INSERT INTO public.global_role_assignments (id, subject, archetype) VALUES ($1, $2, $3)",
        [randomUUID(), users[name], archetype]
      )
    }
  })
  return users
}

/** Порт, що віддає порт пулу `env` за назвою способу підключення. */
export type Port = (env: Env) => pg.Pool
export const DIRECT_PORT: [string, Port] = [
  "the direct port",
  (env) => env.direct,
]
/**
 * Порт, що на першому `COMMIT` після `arm()` замість нього виконує в тій
 * самій транзакції оператор із `SQLSTATE 40001`: відмову повтору дає сама
 * база, а не підроблена помилка (власний виняток хука — `command.internal`,
 * `docs/architecture/server-transaction.md` «Інваріанти оболонки»).
 */
export function serializationFailureOnce(inner: CommandDatabase): {
  database: CommandDatabase
  arm: () => void
} {
  let armed = false
  return {
    arm: () => {
      armed = true
    },
    database: {
      async connect() {
        const client = await inner.connect()
        return {
          query(text, params) {
            if (text === "COMMIT" && armed) {
              armed = false
              return client.query(
                "DO $$ BEGIN RAISE EXCEPTION 'injected' USING ERRCODE = '40001'; END $$",
                []
              )
            }
            return client.query(text, params)
          },
          release: (destroy) => client.release(destroy),
        }
      },
    },
  }
}

export const runtime = (
  env: Env,
  database: CommandDatabase,
  options: Partial<CommandRuntimeOptions> = {}
): Promise<CommandRuntime> =>
  createCommandRuntime({ database, catalog: env.catalog, ...options })

export const objectOf = (env: Env, ref: MetadataRef) =>
  env.catalog.objects.find((o) => o.kind === ref.kind && o.name === ref.name)!

/**
 * Новий користувач цілі. Реєстрація закомічена: її читають сесії рантайму, а
 * `signUp` профілю `postgres` перемикає роль лише в транзакції.
 */
export async function user(env: Env): Promise<string> {
  let id = ""
  await committed(env.owner, async () => {
    id = await signUp(env.owner)
  })
  return id
}

export const createOrganization = (
  creatorMember?: Record<string, unknown>
): Extract<Operation, { action: "create" }> => ({
  action: "create",
  object: ORGANIZATION,
  values: { description: "Org" },
  ...(creatorMember === undefined ? {} : { creatorMember }),
})

/** Скоупи, де `actor` — дієвий носій `fullAccess` рівня `org` (модель А). */
export const fullAccessScopes = async (env: Env, actor: string) => {
  const catalog = env.model.contracts.rightsCatalogs.find(
    (c) => c.level.level === "scope" && c.level.scopeKindId === ORG_KIND_ID
  )!
  const sql = holderRows(
    "all",
    { fullAccess: true },
    catalog,
    env.model.contracts,
    env.model.physical,
    env.model.project.naming.attributeCase
  )
  const { rows } = await env.owner.query<{ scope: string }>(
    `SELECT h.scope::text AS scope FROM (${sql}) h WHERE h.actor = $1 ORDER BY 1`,
    [actor]
  )
  return rows.map((r) => r.scope)
}

/** Призначення тенанта `org` з причиною журналу й актором першого запису. */
export const assignmentsOf = async (env: Env, org: string) =>
  (
    await env.owner.query(
      `SELECT a.id::text AS id, m.user_id::text AS "user", a.archetype::text AS archetype,
              j.reason, j.actor::text AS actor
         FROM public.org_role_assignments a
         JOIN public.org_member m ON m.id = a.subject
         JOIN simetra.rights_journal j ON j.row_id = a.id
        WHERE a.org_id = $1
        ORDER BY a.archetype`,
      [org]
    )
  ).rows

/** Цілі моделей А, Б і В: їх відкривають хуки файлу. */
export interface Targets {
  a: () => Env
  b: () => Env
  c: () => Env
  /** Модель з автонумерованим коренем; є лише за `withNumberedRoot`. */
  d?: () => Env
}

/**
 * Цілі моделей А, Б і В на час блоку, що кличе це: хуки відкривають їх до
 * кейсів і закривають після.
 */
export function heldTargets(withNumberedRoot = false): Targets {
  // Модель А: «кожен користувач» створює `Organization` з `creatorMember`
  // (обов'язковий `title`), `TenantOwner` з `fullAccess` — творець;
  // `TenantOperator` створює `Branch` без творця.
  const targetA = heldTarget(
    () =>
      policyDomain(
        tenantSelfService({ requiredMember: true }),
        plainRoot,
        tenantOperator(),
        profileLayer()
      ),
    (owner) => seedGlobal(owner, { operator: TENANT_OPERATOR_ID })
  )
  // Модель Б: лише `GlobalFounder` створює `Organization`; `TenantOwner` без
  // `fullAccess` адмініструє призначення в межах своїх прав.
  const targetB = heldTarget(
    () =>
      policyDomain(
        tenantSelfService({ fullAccess: false, founder: false }),
        plainRoot,
        tenantOperator(),
        profileLayer()
      ),
    (owner) => seedGlobal(owner, { founder: GLOBAL_FOUNDER_ID })
  )
  // Модель В: `TenantOwner` без `fullAccess` і без гранту на `OrgMember` —
  // рядок членства творця невидимий йому й після гранту.
  const targetC = heldTarget(
    () =>
      policyDomain(
        tenantSelfService({ fullAccess: false, memberRead: false }),
        plainRoot,
        profileLayer()
      ),
    async () => ({})
  )
  // Модель Г: корінь зі стандартною автонумерацією; лише для кейсу черги на
  // лічильнику
  const targetD = withNumberedRoot
    ? heldTarget(
        () => policyDomain(tenantSelfService(), profileLayer()),
        async () => ({})
      )
    : undefined
  let ta: Target
  let tb: Target
  let tc: Target
  const loginA = heldLogin(() => ta.url, "tenant_a")
  const loginB = heldLogin(() => tb.url, "tenant_b")
  const loginC = heldLogin(() => tc.url, "tenant_c")
  let td: Target | undefined
  const loginD = heldLogin(() => td!.url, "tenant_d")
  let a: Env
  let b: Env
  let c: Env
  let d: Env | undefined

  // Спершу всі цілі (план кожної — без ролей входу), потім ролі входу
  beforeAll(async () => {
    ta = await targetA.open()
    tb = await targetB.open()
    tc = await targetC.open()
    td = await targetD?.open()
    a = { ...ta, ...(await loginA.open()) }
    b = { ...tb, ...(await loginB.open()) }
    c = { ...tc, ...(await loginC.open()) }
    if (td !== undefined) d = { ...td, ...(await loginD.open()) }
  }, 360_000)
  // Кожен ресурс закривається, навіть коли інший впав: послідовне закриття
  // лишило б решту відкритими до сторожа стека. Ролі входу — раніше за цілі:
  // їхнє прибирання відкликає `CONNECT` на базі цілі
  afterAll(async () => {
    const logins = await Promise.allSettled([
      loginA.close(),
      loginB.close(),
      loginC.close(),
      ...(td === undefined ? [] : [loginD.close()]),
    ])
    const targets = await Promise.allSettled([
      targetA.close(),
      targetB.close(),
      targetC.close(),
      ...(targetD === undefined ? [] : [targetD.close()]),
    ])
    const failed = [...logins, ...targets].flatMap((r) =>
      r.status === "rejected" ? [r.reason as unknown] : []
    )
    if (failed.length > 0)
      throw new AggregateError(failed, "a tenant target did not close")
  }, 60_000)

  return { a: () => a, b: () => b, c: () => c, d: () => d! }
}

/**
 * Кейси створення тенанта портом `port` (`tenant-creation.db.test.ts`).
 */
export function throughCases(target: Targets, port: Port): void {
  let a!: Env
  let b!: Env
  let c!: Env
  beforeAll(() => {
    a = target.a()
    b = target.b()
    c = target.c()
  })

  // Корінь видно творцю лише за правом нового скоупу: повний рядок у
  // результаті й читання наступною транзакцією доводять, що права творця
  // діють уже в транзакції створення й пережили справжній COMMIT.
  it("self-service tenant: the full root row, read by the next transaction, journal root-creator", async () => {
    const creator = await user(a)
    const rt = await runtime(a, fromPgPool(port(a)))
    const organization = objectOf(a, ORGANIZATION)
    const created = await rt.run(
      sessionOf(creator),
      createOrganization({ title: "founder" })
    )
    const row = created.operations[0]!.row
    const id = row![organization.keyName] as string
    const author = organization.attributes.find(
      (attribute) => attribute.column === "created_by_id"
    )!.name
    expect(row).toMatchObject({
      // Версія з послідовності, а не `1`
      [organization.versionName]: expect.any(Number),
      [author]: creator,
    })
    expect(created.changes).toEqual([
      {
        object: ORGANIZATION,
        scopeKind: organization.scopeKindId,
        scope: id,
        id,
        version: row![organization.versionName],
        operation: "create",
      },
    ])
    expect(
      await rt.read(sessionOf(creator), { object: ORGANIZATION, id })
    ).toEqual({ rows: [row] })
    expect(await assignmentsOf(a, id)).toEqual([
      {
        id: expect.any(String),
        user: creator,
        archetype: TENANT_OWNER_ID,
        reason: "root-creator",
        actor: creator,
      },
    ])
    expect(await fullAccessScopes(a, creator)).toEqual([id])
  })

  it("operator tenant: the root without a creator carries the version stored in the row", async () => {
    const rt = await runtime(a, fromPgPool(port(a)))
    const branch = objectOf(a, BRANCH)
    const created = await rt.run(sessionOf(a.users.operator!), {
      action: "create",
      object: BRANCH,
      values: { description: "Branch" },
    })
    const id = created.operations[0]!.row![branch.keyName] as string
    // Невидимий після створення корінь повертає версію, яку видав тригер
    // механіки, а не літерал: її читаємо під власником схеми
    const stored = await a.owner.query(
      "SELECT version::text AS v FROM public.branch WHERE id = $1",
      [id]
    )
    expect(created.operations.map(({ row }) => row)).toEqual([
      {
        [branch.keyName]: id,
        [branch.versionName]: expect.toSatisfy(
          (v: unknown) => String(v) === stored.rows[0]!.v
        ),
      },
    ])
    const { rows } = await a.owner.query(
      "SELECT (SELECT count(*)::int FROM public.branch WHERE id = $1) AS roots, (SELECT count(*)::int FROM public.branch_member WHERE branch_id = $1) AS members",
      [id]
    )
    expect(rows).toEqual([{ roots: 1, members: 0 }])
  })

  it.each<[string, Operation, Record<string, unknown>]>([
    [
      "an id in the input",
      { ...createOrganization({ title: "x" }), id: randomUUID() },
      // Ключ запису в шляху — `keyName` об'єкта, не структурне `id`
      // (`docs/architecture/data-read.md` «Дві форми»).
      { path: "ref", pathKind: "attribute" },
    ],
    [
      "tabularSections",
      {
        ...createOrganization({ title: "x" }),
        tabularSections: { lines: [] },
      },
      { path: "tabularSections", pathKind: "structural" },
    ],
    [
      // `23502` таблиці членства в фазі кореня — реквізит `creatorMember`
      "creatorMember without the required attribute",
      createOrganization({}),
      { path: "creatorMember.title", pathKind: "creatorMember" },
    ],
  ])("%s is command.invalid and writes nothing", async (_, op, error) => {
    const creator = await user(a)
    const rt = await runtime(a, fromPgPool(port(a)))
    expect(await refusal(rt.run(sessionOf(creator), op))).toEqual({
      code: "command.invalid",
      fate: "not_applied",
      object: ORGANIZATION,
      ...error,
    })
    const { rows } = await a.owner.query(
      "SELECT count(*)::int AS n FROM public.organization WHERE created_by_id = $1",
      [creator]
    )
    expect(rows).toEqual([{ n: 0 }])
  })

  // Два маркери й два гранти одного актора в одній транзакції: права —
  // рівно в X і Y (Review Focus 2).
  it("two tenants in one batch: the creator holds TenantOwner exactly in both", async () => {
    const creator = await user(a)
    const rt = await runtime(a, fromPgPool(port(a)))
    const key = objectOf(a, ORGANIZATION).keyName
    const created = await rt.run(sessionOf(creator), [
      createOrganization({ title: "x" }),
      createOrganization({ title: "y" }),
    ])
    const ids = created.operations.map(({ row: r }) => r![key] as string)
    expect(new Set(ids).size).toBe(2)
    expect(await fullAccessScopes(a, creator)).toEqual([...ids].sort())
  })

  // Відкат першої спроби прибирає корінь, членство й маркер; повтор бере ті
  // самі id, і другий маркер того самого кореня не конфліктує.
  it("retry keeps ids: a 40001 on the first COMMIT, the second attempt commits", async () => {
    const creator = await user(a)
    const failing = serializationFailureOnce(fromPgPool(port(a)))
    const recorded = recordingDatabase(failing.database)
    const seen: string[] = []
    const module = defineObjectModule({
      onWrite: ({ ctx }) => {
        seen.push(ctx.id)
        if (seen.length === 1) failing.arm()
      },
    })
    const rt = await runtime(a, recorded.database, {
      objectModules: { [ORGANIZATION_KEY]: module as ObjectModule<object> },
    })
    recorded.statements.length = 0
    const created = await rt.run(
      sessionOf(creator),
      createOrganization({ title: "retry" })
    )
    const id = created.operations[0]!.row![
      objectOf(a, ORGANIZATION).keyName
    ] as string
    const cores = recorded.statements.filter((s) =>
      s.text.includes("_create_root")
    )
    expect(cores).toHaveLength(2)
    expect(cores[1]!.params).toEqual(cores[0]!.params)
    expect(JSON.parse(cores[0]!.params[0]!)).toEqual({ id, description: "Org" })
    expect(seen).toEqual([id, id])
    expect(
      recorded.statements
        .filter((s) => s.text === "COMMIT")
        .map((s) => s.failed?.code)
    ).toEqual(["40001", undefined])
    const { rows } = await a.owner.query(
      "SELECT count(*)::int AS n FROM simetra.rights_tx_root_marker"
    )
    expect(rows).toEqual([{ n: 0 }])
    expect(await fullAccessScopes(a, creator)).toEqual([id])
  })

  // Ядро віддає невидимий рядок членства формою `{ключ, версія}` без
  // скоупу (`docs/architecture/rights-administration.md` «Фаза й ядро»): T3
  // приймає його, `onWrite` членства отримує цю форму, а творець має права в
  // новому скоупі після справжнього COMMIT.
  it("invisible member row: membership onWrite gets { id, version } with the stored version, the creator reads the root next", async () => {
    const creator = await user(c)
    const member = objectOf(c, { kind: "Catalog", name: "OrgMember" })
    const seen: { id: string; row: unknown }[] = []
    const module = defineObjectModule({
      onWrite: ({ ctx, row }) => {
        seen.push({ id: ctx.id, row })
      },
    })
    const rt = await runtime(c, fromPgPool(port(c)), {
      objectModules: { [MEMBER_KEY]: module as ObjectModule<object> },
    })
    const created = await rt.run(sessionOf(creator), createOrganization({}))
    const row = created.operations[0]!.row
    const id = row![objectOf(c, ORGANIZATION).keyName] as string
    // Версію видав тригер механіки: порівнюємо з прочитаною під власником схеми
    const stored = await c.owner.query(
      "SELECT version::text AS v FROM public.org_member WHERE id = $1",
      [seen[0]!.id]
    )
    expect(seen).toEqual([
      {
        id: expect.any(String),
        row: {
          [member.keyName]: seen[0]!.id,
          [member.versionName]: expect.toSatisfy(
            (v: unknown) => String(v) === stored.rows[0]!.v
          ),
        },
      },
    ])
    const { rows } = await c.owner.query(
      "SELECT count(*)::int AS n FROM public.org_member WHERE id = $1 AND org_id = $2 AND user_id = $3",
      [seen[0]!.id, id, creator]
    )
    expect(rows).toEqual([{ n: 1 }])
    expect(
      await rt.read(sessionOf(creator), { object: ORGANIZATION, id })
    ).toEqual({ rows: [row] })
    expect(await assignmentsOf(c, id)).toEqual([
      {
        id: expect.any(String),
        user: creator,
        archetype: TENANT_OWNER_ID,
        reason: "root-creator",
        actor: creator,
      },
    ])
  })

  // Хук членства пише командою в межах прав творця, що діють у тій самій
  // транзакції; ⊆ на COMMIT судить призначення як дію творця (`command`).
  // Модель Б: корінь створює лише засновник. Право судять раз, за корінь, тож
  // не йде жоден із двох хуків.
  it("a creator without the right: no hook of the root or of the membership runs", async () => {
    const seen: string[] = []
    const watch = (key: string) =>
      defineObjectModule({
        beforeWrite: ({ draft }) => {
          seen.push(key)
          return draft
        },
      }) as ObjectModule<object>
    const rt = await runtime(b, fromPgPool(port(b)), {
      objectModules: {
        [ORGANIZATION_KEY]: watch("root"),
        [MEMBER_KEY]: watch("member"),
      },
    })
    expect(
      await refusal(rt.run(sessionOf(await user(b)), createOrganization({})))
    ).toEqual({
      code: "command.forbidden",
      reason: "no-right",
      operation: "create",
      fate: "not_applied",
    })
    expect(seen).toEqual([])
    // Контроль: хто має право, запускає обидва.
    await rt.run(sessionOf(b.users.founder!), createOrganization({}))
    expect(seen).toEqual(["root", "member"])
  })

  it("membership hook assigns a role: TenantReader commits with journal command, TenantAuditor is escalation", async () => {
    const founder = b.users.founder!
    const member = objectOf(b, { kind: "Catalog", name: "OrgMember" })
    const assignOnWrite = (archetype: string, id: string) =>
      defineObjectModule({
        onWrite: async ({ ctx, row }) => {
          const scope = member.attributes.find(
            (attribute) => attribute.column === "org_id"
          )!.name
          await ctx.run({
            action: "create",
            object: ASSIGNMENTS,
            id,
            values: {
              org: (row as Record<string, unknown>)[scope],
              subject: (row as Record<string, unknown>)[member.keyName],
              archetype,
            },
          })
        },
      })
    const run = async (archetype: string, id: string) =>
      (
        await runtime(b, fromPgPool(port(b)), {
          objectModules: {
            [MEMBER_KEY]: assignOnWrite(archetype, id) as ObjectModule<object>,
          },
        })
      ).run(sessionOf(founder), createOrganization({}))

    const reader = randomUUID()
    const created = await run(TENANT_READER_ID, reader)
    const org = created.operations[0]!.row![
      objectOf(b, ORGANIZATION).keyName
    ] as string
    expect(await assignmentsOf(b, org)).toEqual([
      {
        id: expect.any(String),
        user: founder,
        archetype: TENANT_OWNER_ID,
        reason: "root-creator",
        actor: founder,
      },
      {
        id: reader,
        user: founder,
        archetype: TENANT_READER_ID,
        reason: "command",
        actor: founder,
      },
    ])

    const auditor = randomUUID()
    expect(await refusal(run(TENANT_AUDITOR_ID, auditor))).toEqual({
      code: "command.forbidden",
      fate: "not_applied",
      reason: "escalation",
    })
    const { rows } = await b.owner.query(
      "SELECT count(*)::int AS n FROM public.org_role_assignments WHERE id = $1",
      [auditor]
    )
    expect(rows).toEqual([{ n: 0 }])
  })
}

/**
 * Паралельне створення тенантів портом `port`: перша транзакція тримає
 * вставлений корінь, а друга іншого актора мусить завершитися, не чекаючи
 * на неї.
 */
export function parallelCases(target: Targets, port: Port): void {
  let a!: Env
  beforeAll(() => {
    a = target.a()
  })

  it("does not block: the second creator commits while the first holds its transaction", async () => {
    const [first, second] = [await user(a), await user(a)]
    let entered!: () => void
    const inHook = new Promise<void>((resolve) => (entered = resolve))
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const holding = defineObjectModule({
      onWrite: async () => {
        entered()
        await gate
      },
    })
    const blocked = await runtime(a, fromPgPool(port(a)), {
      objectModules: { [ORGANIZATION_KEY]: holding as ObjectModule<object> },
    })
    const free = await runtime(a, fromPgPool(port(a)))
    const key = objectOf(a, ORGANIZATION).keyName
    let firstDone = false
    const firstRun = blocked
      .run(sessionOf(first), createOrganization({ title: "first" }))
      .finally(() => {
        firstDone = true
      })
    try {
      await inHook
      const secondRun = free.run(
        sessionOf(second),
        createOrganization({ title: "second" })
      )
      let timer: NodeJS.Timeout | undefined
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("the second creation waited")),
          15_000
        )
      })
      const y = (
        await Promise.race([secondRun, timeout]).finally(() =>
          clearTimeout(timer)
        )
      ).operations[0]!.row![key] as string
      expect(firstDone).toBe(false)
      expect(await fullAccessScopes(a, second)).toEqual([y])
    } finally {
      release()
    }
    const x = (await firstRun).operations[0]!.row![key] as string
    expect(await fullAccessScopes(a, first)).toEqual([x])
  })
}

/**
 * Автонумерований корінь: другий творець чекає на рядок лічильника першого,
 * поки той не закомітиться, і бере наступний номер. Це не `command.busy` — він
 * лише коли транзакція довша за `lock_timeout` (нумерація «Порядок замків»).
 * Окрема ціль: інші моделі файлу знімають автонумерацію кореня.
 */
export function numberedRootCases(target: Targets, port: Port): void {
  let env: Env
  beforeAll(() => {
    env = target.d!()
  })

  it("two parallel creations of an autonumbered root queue on the counter and get different numbers", async () => {
    const [first, second] = [await user(env), await user(env)]
    let entered!: () => void
    const inHook = new Promise<void>((resolve) => (entered = resolve))
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const holding = defineObjectModule({
      onWrite: async () => {
        entered()
        await gate
      },
    })
    const blocked = await runtime(env, fromPgPool(port(env)), {
      objectModules: { [ORGANIZATION_KEY]: holding as ObjectModule<object> },
    })
    const free = await runtime(env, fromPgPool(port(env)))
    const key = objectOf(env, ORGANIZATION).keyName
    const firstRun = blocked.run(sessionOf(first), createOrganization())
    await inHook
    const secondRun = free.run(sessionOf(second), createOrganization())
    // Коротка транзакція першого: друга чекає значно менше за `lock_timeout`
    await new Promise((resolve) => setTimeout(resolve, 500))
    release()
    const ids = [
      (await firstRun).operations[0]!.row![key] as string,
      (await secondRun).operations[0]!.row![key] as string,
    ]
    const { rows } = await env.owner.query<{ code: string }>(
      "SELECT code FROM public.organization WHERE id = ANY($1::uuid[]) ORDER BY code",
      [ids]
    )
    expect(rows.map((r) => r.code)).toEqual(["000000001", "000000002"])
  })
}
