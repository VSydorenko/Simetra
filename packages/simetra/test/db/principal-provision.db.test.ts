import { createHash, randomBytes, randomUUID } from "node:crypto"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  COMMAND_SETTING,
  PLATFORM_ROLES,
  SESSION_CLAIMS_SETTING,
  PROVIDER_API_ROLES,
  type CommandContext,
} from "simetra/model"
import { compileWithCodeNames } from "../../src/compiler/__tests__/fixtures/name-scope"
import {
  INVITATIONS,
  ORG_ADMIN_ID,
  ORG_KIND_ID,
  PROJECT_FILE,
  ROLE_FILE,
  compileRights,
  grant,
  objects,
  policyDomain,
  role,
  tenantSelfService,
  type Layer,
} from "../../src/compiler/__tests__/fixtures/rights"
import { uuid } from "../../src/compiler/__tests__/helpers"
import { signUp } from "./auth"
import {
  claimsFor,
  commandSteps,
  setLocalSetting,
  superuserClient,
  waitForLock,
  type CommandStep,
  type Refusal,
} from "./connection"
import {
  OUTSIDE_COLUMN,
  OUTSIDE_MARK,
  addOutsideColumn,
  wholeRowSql,
} from "./outside-column.support"
import { taggedModelDatabase } from "./tagged-model-database"
import {
  assignmentRow,
  deploy,
  describeTransaction,
  inMaintenance,
  insert,
  profileLayer,
  type Seed,
} from "./rights-seed"

/**
 * Провізія службового користувача (спека М9 §5.2): ядра рівня скоупу й
 * глобального, `simetra.principal_provision` і суд ключа
 * `principal-provision` на `COMMIT`. RLS ядра INVOKER, тригери ефектів і
 * відкладена перевірка діють лише в Postgres, тож доказ — DB-рівня. Кожен
 * кейс — у точці збереження `commandSteps`, засів — у транзакції опису.
 * Відмову функції провізії перевіряє прямий виклик під роллю команд, у якого
 * пройдено все, крім умови кейсу: інакше відмова ядра сховала б зняту
 * перевірку функції (і навпаки).
 */

const MEMBER = "org_member"
const ASSIGNMENTS = "org_role_assignments"
const GLOBAL_ASSIGNMENTS = "global_role_assignments"
const PRINCIPALS = { keyExpiresInDays: 90, entryKeyExpiresInHours: 24 }

const PROVISION_ADMIN_ID = uuid(9971)
const READING_ADMIN_ID = uuid(9972)
const MEMBER_EDITOR_ID = uuid(9973)
const VIEWER_ID = uuid(9974)
const GLOBAL_PROVISIONER_ID = uuid(9975)
const PROJECT_WRITER_ID = uuid(9976)
const PROJECT_READER_ID = uuid(9977)

/**
 * Актори провізії рівня `org`: `ProvisionAdmin` — адміністратор прав без
 * `fullAccess` з `update` учасника й читанням задач (рівно права `Viewer`,
 * яку він покриває; `OrgAdmin` — понад них); `ReadingAdmin` — адміністратор
 * прав, що читає учасників, але не змінює їх; `MemberEditor` — `update`
 * учасника без `administerRights`. `GlobalProvisioner` — адміністратор прав
 * глобального рівня без `fullAccess`.
 */
const ACTORS: Layer = {
  [ROLE_FILE("ProvisionAdmin")]: role(
    PROVISION_ADMIN_ID,
    "ProvisionAdmin",
    { scopeKind: "org" },
    {
      grants: [
        grant(
          objects(["Catalog", "OrgRoles"], ["Catalog", "OrgRoleAssignments"]),
          ["read", "administerRights"],
          "any"
        ),
        grant(objects(["Catalog", "OrgMember"]), ["read", "update"], "any"),
        grant(objects(["Document", "Task"]), ["read"], "any"),
      ],
    }
  ),
  [ROLE_FILE("ReadingAdmin")]: role(
    READING_ADMIN_ID,
    "ReadingAdmin",
    { scopeKind: "org" },
    {
      grants: [
        grant(
          objects(["Catalog", "OrgRoles"], ["Catalog", "OrgRoleAssignments"]),
          ["read", "administerRights"],
          "any"
        ),
        grant(objects(["Catalog", "OrgMember"]), ["read"], "any"),
      ],
    }
  ),
  [ROLE_FILE("MemberEditor")]: role(
    MEMBER_EDITOR_ID,
    "MemberEditor",
    { scopeKind: "org" },
    {
      grants: [
        grant(objects(["Catalog", "OrgMember"]), ["read", "update"], "any"),
      ],
    }
  ),
  [ROLE_FILE("GlobalProvisioner")]: role(
    GLOBAL_PROVISIONER_ID,
    "GlobalProvisioner",
    "global",
    {
      grants: [
        grant(
          objects(["Catalog", "GlobalRoleAssignments"]),
          ["read", "administerRights"],
          "any"
        ),
      ],
    }
  ),
  [ROLE_FILE("Viewer")]: role(
    VIEWER_ID,
    "Viewer",
    { scopeKind: "org" },
    { grants: [grant(objects(["Document", "Task"]), ["read"], "any")] }
  ),
  [ROLE_FILE("ProjectWriter")]: role(
    PROJECT_WRITER_ID,
    "ProjectWriter",
    { container: { kind: "Catalog", name: "Project" } },
    {
      grants: [grant(objects(["Document", "Task"]), ["read", "update"], "any")],
    }
  ),
  [ROLE_FILE("ProjectReader")]: role(
    PROJECT_READER_ID,
    "ProjectReader",
    { container: { kind: "Catalog", name: "Project" } },
    { grants: [grant(objects(["Document", "Task"]), ["read"], "any")] }
  ),
}

const PROJECT: Layer = {
  [PROJECT_FILE]: {
    ...profileLayer()[PROJECT_FILE],
    ...INVITATIONS[PROJECT_FILE],
    principals: PRINCIPALS,
  },
}

const context = (
  action: string,
  object: string,
  root: string
): CommandContext => ({ action, object, root })

const forbidden = (detail: string): Refusal => ({
  code: "42501",
  message: "command.forbidden",
  detail,
})
const noRight = forbidden("no-right")
const rightsContext = forbidden("rights-context")
const notPending: Refusal = { code: "P0001", message: "principal.not-pending" }
const exists: Refusal = {
  code: "P0001",
  message: "command.conflict",
  detail: "exists",
}

describe("principal provision", () => {
  const tx = describeTransaction()
  const ids: Seed = {}
  let usersLabel = ""
  const key = (name: string) => {
    const id = ids[name]
    if (id === undefined) throw new Error(`unknown seed key ${name}`)
    return id
  }
  const steps = (
    user: string,
    list: readonly CommandStep[],
    claims: Record<string, unknown> = {}
  ) =>
    commandSteps(
      tx.client(),
      { ...claimsFor("user", key(user)), ...claims },
      list,
      { immediate: true }
    )
  const rows = (sql: string, params: unknown[]) =>
    tx
      .client()
      .query(sql, params)
      .then((r) => r.rows)
  /**
   * Учасник тенанта A, що очікує; `assignment` — його живе призначення:
   * архетип рівня чи призначення з контейнером (ключ засіву).
   */
  const pending = async (
    name: string,
    assignment?: string | { archetype: string; container: string },
    deletionMark = false
  ) => {
    const client = tx.client()
    ids[name] = randomUUID()
    await insert(client, MEMBER, {
      id: key(name),
      org_id: key("A"),
      user_id: null,
      deletion_mark: deletionMark,
    })
    if (assignment !== undefined)
      await insert(client, ASSIGNMENTS, {
        org_id: key("A"),
        ...assignmentRow(
          key(name),
          typeof assignment === "string"
            ? { archetype: assignment }
            : { ...assignment, container: key(assignment.container) }
        ),
      })
  }
  /** Учасник A з користувачем `user` і призначенням `archetype`. */
  const filled = async (user: string, archetype: string) => {
    const client = tx.client()
    ids[user] = await signUp(client)
    ids[`${user}@A`] = randomUUID()
    await insert(client, MEMBER, {
      id: key(`${user}@A`),
      org_id: key("A"),
      user_id: key(user),
    })
    await insert(client, ASSIGNMENTS, {
      org_id: key("A"),
      ...assignmentRow(key(`${user}@A`), { archetype }),
    })
  }

  /** Ядро рівня скоупу під своїм контекстом. */
  const provision = (
    member: string,
    user: string,
    kind = "machine"
  ): CommandStep => ({
    context: context("provisionPrincipal", MEMBER, key(member)),
    sql: `SELECT public.${MEMBER}_principal_provision($1, $2, $3, 'robot') AS r`,
    params: [key(member), user, kind],
  })
  /** Ядро глобального рівня під своїм контекстом. */
  const provisionGlobal = (user: string, kind = "system"): CommandStep => ({
    context: context("provisionPrincipal", usersLabel, user),
    sql: "SELECT public.users_principal_provision($1, $2, 'executor') AS r",
    params: [user, kind],
  })
  /**
   * Прямий виклик функції провізії під роллю команд; контекст — типово той,
   * що ставить ядро.
   */
  const direct = (
    member: string | null,
    user: string,
    at: CommandContext = member === null
      ? context("provisionPrincipal", usersLabel, user)
      : context("provisionPrincipal", MEMBER, key(member)),
    kind = "machine"
  ): CommandStep => ({
    context: at,
    sql: "SELECT simetra.principal_provision($1, $2, $3, 'robot') AS r",
    params: [member === null ? null : key(member), user, kind],
  })
  const state = (user: string, member?: string): CommandStep => ({
    check: async () => ({
      user: await rows(
        "SELECT description, user_kind FROM public.users WHERE id = $1",
        [user]
      ),
      fact: await rows(
        "SELECT kind, scope_kind_id, scope, member FROM simetra.service_users WHERE user_id = $1",
        [user]
      ),
      // І14: службовому користувачу провізія ідентичності не дає.
      identities: await rows(
        "SELECT 1 FROM simetra.identities WHERE user_id = $1",
        [user]
      ),
      member:
        member === undefined
          ? undefined
          : await rows(`SELECT user_id FROM public.${MEMBER} WHERE id = $1`, [
              key(member),
            ]),
    }),
  })

  beforeAll(async () => {
    const result = await compileWithCodeNames(
      policyDomain(tenantSelfService(), ACTORS, PROJECT)
    )
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    const model = result.model!
    usersLabel = model.catalogCommands.find(
      (c) => c.table.name === "users"
    )!.kindLabel
    const client = await tx.open()
    await deploy(client, model)
    ids.A = randomUUID()
    await insert(client, "organization", { id: ids.A })
    await filled("root", ORG_ADMIN_ID)
    await filled("narrow", PROVISION_ADMIN_ID)
    await filled("reader", READING_ADMIN_ID)
    await filled("editor", MEMBER_EDITOR_ID)
    ids.global = await signUp(client)
    await insert(client, GLOBAL_ASSIGNMENTS, {
      ...assignmentRow(key("global"), { archetype: GLOBAL_PROVISIONER_ID }),
    })
    await pending("P", VIEWER_ID)
    await pending("owner-pending", ORG_ADMIN_ID)
    await pending("bare")
    await pending("marked", undefined, true)
    ids.P1 = randomUUID()
    await insert(client, "project", { id: ids.P1, org_id: key("A") })
    await pending("container-wider", {
      archetype: PROJECT_WRITER_ID,
      container: "P1",
    })
    await pending("container-covered", {
      archetype: PROJECT_READER_ID,
      container: "P1",
    })
    // Id учасника, якого немає.
    ids.ghost = randomUUID()
    // Учасник, що очікує, у тенанті B, де жоден актор прав не має.
    ids.B = randomUUID()
    await insert(client, "organization", { id: ids.B })
    ids.foreign = randomUUID()
    await insert(client, MEMBER, {
      id: key("foreign"),
      org_id: key("B"),
      user_id: null,
    })
    // Відкладені перевірки засіву — зараз: кейси починають з порожньої черги.
    await client.query("SET CONSTRAINTS ALL IMMEDIATE")
    await client.query("SET CONSTRAINTS ALL DEFERRED")
  }, 120_000)
  afterAll(() => tx.close())

  // Рівень скоупу: рядок «Користувачів» службового виду, факт рівня з видом,
  // скоупом і рядком учасника, заповнений учасник — і жодної ідентичності.
  // Ядро повертає рядок учасника після заповнення (Р-ПМ1-9).
  it("provisions a machine on a pending member", async () => {
    const user = randomUUID()
    const result = await steps("root", [provision("P", user), state(user, "P")])
    expect(result.refusal).toBeUndefined()
    const [core, after] = result.completed as [
      { rows: { r: string }[] },
      unknown,
    ]
    expect(JSON.parse(core.rows[0]!.r)).toMatchObject({
      row: { id: key("P"), user_id: user },
      previousVersion: expect.stringMatching(/^\d+$/) as string,
    })
    expect(after).toEqual({
      user: [{ description: "robot", user_kind: "machine" }],
      fact: [
        {
          kind: "machine",
          scope_kind_id: ORG_KIND_ID,
          scope: key("A"),
          member: key("P"),
        },
      ],
      identities: [],
      member: [{ user_id: user }],
    })
  })

  it("answers without a column outside the model", async () => {
    const { completed, refusal } = await steps("root", [
      { check: (c) => addOutsideColumn(c, MEMBER) },
      provision("P", randomUUID()),
      {
        check: async (c) =>
          (
            await c.query(
              `SELECT ${await wholeRowSql(c, MEMBER)} AS row, r.${OUTSIDE_COLUMN} AS mark FROM public.${MEMBER} r WHERE id = $1`,
              [key("P")]
            )
          ).rows[0],
      },
    ])
    expect(refusal).toBeUndefined()
    const [, core, stored] = completed as [
      unknown,
      { rows: { r: string }[] },
      { row: object; mark: string },
    ]
    expect(stored.mark).toBe(OUTSIDE_MARK)
    expect((JSON.parse(core.rows[0]!.r) as { row: object }).row).toEqual(
      stored.row
    )
  })

  // Політика читання може сховати вже заповнений рядок: тоді `row` — `null`, а не
  // об'єкт із порожніх полів. Запобіжники черги сигналів вимкнено: сигнал порожнього рядка
  // відмовив би раніше, а несигнальний довідник членства сюди доходить.
  it("answers a null row when the filled member is no longer visible", async () => {
    const { completed, refusal } = await steps("root", [
      {
        check: (c) =>
          c.query(
            `ALTER TABLE simetra.signal_outbox DISABLE ROW LEVEL SECURITY, DROP CONSTRAINT signal_outbox_payload_check; CREATE POLICY pending_only ON public.${MEMBER} AS RESTRICTIVE FOR SELECT USING (user_id IS NULL OR id = '${key("root@A")}')`
          ),
      },
      provision("P", randomUUID()),
    ])
    expect(refusal).toBeUndefined()
    const core = completed[1] as { rows: { r: string }[] }
    expect(JSON.parse(core.rows[0]!.r)).toMatchObject({ row: null })
  })

  // Глобальний рівень: рядок «Користувачів» і факт без рівня скоупу; рядка
  // ядро не повертає (Р-ПМ1-9).
  it("provisions a system user on the global level", async () => {
    const user = randomUUID()
    const result = await steps("global", [provisionGlobal(user), state(user)])
    expect(result).toEqual({
      completed: [
        { rows: [{ r: null }], rowCount: 1 },
        {
          user: [{ description: "executor", user_kind: "system" }],
          fact: [
            { kind: "system", scope_kind_id: null, scope: null, member: null },
          ],
          identities: [],
          member: undefined,
        },
      ],
    })
  })

  // Р-ПМ1-6: відкрите запрошення учасника, якого провізують, наявний тригер
  // запрошень скасовує як `filled` з рядком журналу.
  it("cancels an open invitation of the provisioned member as filled", async () => {
    const user = randomUUID()
    const hash = createHash("sha256").update(randomBytes(32)).digest()
    const result = await steps("root", [
      {
        check: (c) =>
          c.query(
            "INSERT INTO simetra.invitations (member, scope_kind_id, scope, secret_hash, assignments, issued_by, expires_at) VALUES ($1, $2, $3, $4, '[]', $5, now() + interval '1 hour')",
            [key("P"), ORG_KIND_ID, key("A"), hash, key("root")]
          ),
      },
      provision("P", user),
      {
        check: async () => ({
          invitations: await rows(
            "SELECT 1 FROM simetra.invitations WHERE member = $1",
            [key("P")]
          ),
          journal: await rows(
            "SELECT event, reason, member, actor FROM simetra.invitation_journal WHERE member = $1 ORDER BY seq",
            [key("P")]
          ),
        }),
      },
    ])
    expect(result.refusal).toBeUndefined()
    expect(result.completed[2]).toEqual({
      invitations: [],
      journal: [
        {
          event: "cancelled",
          reason: "filled",
          member: key("P"),
          actor: key("root"),
        },
      ],
    })
  })

  // І9, ядро: кожна відмова §5.2 своїм кодом.
  it.each([
    ["an actor without the update right", "reader", "P", noRight],
    ["an actor without administerRights", "editor", "P", noRight],
    ["a filled member", "root", "narrow@A", notPending],
    ["a member marked for deletion", "root", "marked", notPending],
    // Рядок іншого тенанта ховає політика читання: той самий `no-right`.
    ["a member of another tenant", "root", "foreign", noRight],
  ] as const)("refuses %s", async (_, actor, member, refusal) => {
    expect(await steps(actor, [provision(member, randomUUID())])).toEqual({
      completed: [],
      refusal,
    })
  })

  // І9, повтор: учасник уже заповнений першою провізією.
  it("refuses a repeated provision of the same member", async () => {
    const result = await steps("root", [
      provision("P", randomUUID()),
      provision("P", randomUUID()),
    ])
    expect(result.refusal).toEqual(notPending)
    expect(result.completed).toHaveLength(1)
  })

  // І9, `act`: T3 відмовляє до бази (задача 5); прямий виклик ядра в сесії з
  // `act` відмовляє функція провізії.
  it("refuses a provision in a session with an act claim", async () => {
    expect(
      await steps("root", [provision("P", randomUUID())], {
        act: { sub: "agent" },
      })
    ).toEqual({ completed: [], refusal: rightsContext })
  })

  it("refuses the global level without global administerRights", async () => {
    expect(await steps("root", [provisionGlobal(randomUUID())])).toEqual({
      completed: [],
      refusal: noRight,
    })
  })

  // Повтор `id`: наявний рядок «Користувачів» — `command.conflict`/`exists`,
  // на обох рівнях; учасник лишається тим, що очікує.
  it("refuses an existing user id as command.conflict exists", async () => {
    expect(await steps("root", [provision("P", key("editor"))])).toEqual({
      completed: [],
      refusal: exists,
    })
    expect(await steps("global", [provisionGlobal(key("editor"))])).toEqual({
      completed: [],
      refusal: exists,
    })
    const first = randomUUID()
    const repeated = await steps("global", [
      provisionGlobal(first),
      provisionGlobal(first),
    ])
    expect(repeated.refusal).toEqual(exists)
  })

  // І10: провізія вмикає права живих призначень учасника — вузький
  // адміністратор не поручається за `OrgAdmin`, а за `Viewer` — так.
  it("judges the member's live assignments against the provisioner", async () => {
    // Ядро пише, а відмову дає суд ключа на `COMMIT`.
    const wider = await steps("narrow", [
      provision("owner-pending", randomUUID()),
    ])
    expect(wider.refusal).toEqual(forbidden("escalation"))
    expect(wider.completed).toHaveLength(1)
    const covered = await steps("narrow", [provision("P", randomUUID())])
    expect(covered.refusal).toBeUndefined()
  })

  // І10 через контейнер скоупу: призначення учасника з контейнером проєкту
  // судиться так само — `update` задач у контейнері вузький адміністратор
  // не покриває, а читання покриває його читанням рівня скоупу.
  it("judges the member's container assignments against the provisioner", async () => {
    const wider = await steps("narrow", [
      provision("container-wider", randomUUID()),
    ])
    expect(wider.refusal).toEqual(forbidden("escalation"))
    expect(wider.completed).toHaveLength(1)
    const covered = await steps("narrow", [
      provision("container-covered", randomUUID()),
    ])
    expect(covered.refusal).toBeUndefined()
  })

  describe("direct call of the provision function", () => {
    // Контроль: прямий виклик з усіма умовами пройденими пише, тож відмови
    // нижче дає саме умова кейсу.
    it("provisions under the core's context", async () => {
      const user = randomUUID()
      const result = await steps("root", [direct("bare", user), state(user)])
      expect(result.refusal).toBeUndefined()
      const global = randomUUID()
      expect(
        (await steps("global", [direct(null, global)])).refusal
      ).toBeUndefined()
    })

    // І11 і І9 функції: кожна перевірка ядра повторена у функції після
    // замка; стан рядка — тим самим кодом, що в ядра.
    it.each([
      [
        "without the update right on the member",
        "reader",
        "bare",
        rightsContext,
      ],
      ["without administerRights", "editor", "bare", rightsContext],
      ["over a filled member", "root", "narrow@A", notPending],
      ["over a marked member", "root", "marked", notPending],
      ["over a member of another tenant", "root", "foreign", rightsContext],
      ["over a member that does not exist", "root", "ghost", rightsContext],
    ] as const)("refuses a call %s", async (_, actor, member, refusal) => {
      expect(await steps(actor, [direct(member, randomUUID())])).toEqual({
        completed: [],
        refusal,
      })
    })

    it("refuses a call in a session with an act claim", async () => {
      expect(
        await steps("root", [direct("bare", randomUUID())], {
          act: { sub: "agent" },
        })
      ).toEqual({ completed: [], refusal: rightsContext })
    })

    it("refuses a global call without global administerRights", async () => {
      expect(await steps("root", [direct(null, randomUUID())])).toEqual({
        completed: [],
        refusal: rightsContext,
      })
    })

    // Кожна відмова — від актора, що проходить усе інше: `root` на рівні
    // скоупу, `global` на глобальному.
    it.each([
      [
        "another action",
        "root",
        "bare",
        () => context("update", MEMBER, key("bare")),
      ],
      [
        "another root",
        "root",
        "bare",
        () => context("provisionPrincipal", MEMBER, key("P")),
      ],
      [
        "the global level under a member context",
        "global",
        null,
        () => context("provisionPrincipal", MEMBER, key("bare")),
      ],
      [
        "the Users context of another root",
        "global",
        null,
        () => context("provisionPrincipal", usersLabel, randomUUID()),
      ],
    ] as const)("refuses a call under %s", async (_, actor, member, at) => {
      expect(await steps(actor, [direct(member, randomUUID(), at())])).toEqual({
        completed: [],
        refusal: rightsContext,
      })
    })

    // Вид поза службовими: рядок людини без ідентичності провізія не дає.
    it("refuses a kind other than machine or system", async () => {
      const user = randomUUID()
      expect(
        await steps("root", [
          direct(
            "bare",
            user,
            context("provisionPrincipal", MEMBER, key("bare")),
            "human"
          ),
        ])
      ).toEqual({ completed: [], refusal: rightsContext })
      const global = randomUUID()
      expect(
        await steps("global", [
          direct(
            null,
            global,
            context("provisionPrincipal", usersLabel, global),
            "agent"
          ),
        ])
      ).toEqual({ completed: [], refusal: rightsContext })
    })
  })

  // І2: факт рівня пише лише функція провізії — ні ролі застосунку, ні роль
  // команд до таблиці доступу не мають, тож сирий SQL під роллю команд з
  // підробленим контекстом провізії ні факту не вставить, ні учасника не
  // заповнить: рядок під контекстом провізії ховає RLS (дії не дає жоден
  // грант), а заповнення від власника без факту відмовляє правило членства.
  it("gives a forged provision context neither a fact nor a filled member", async () => {
    const user = randomUUID()
    const client = tx.client()
    await inMaintenance(client, () =>
      client.query(
        "INSERT INTO public.users (id, description, user_kind) VALUES ($1, 'forged', 'machine')",
        [user]
      )
    )
    const forged = context("provisionPrincipal", MEMBER, key("bare"))
    expect(
      await steps("root", [
        {
          context: forged,
          sql: "INSERT INTO simetra.service_users (user_id, kind, scope_kind_id, scope, member) VALUES ($1, 'machine', $2, $3, $4)",
          params: [user, ORG_KIND_ID, key("A"), key("bare")],
        },
      ])
    ).toMatchObject({ completed: [], refusal: { code: "42501" } })
    const fill = `UPDATE public.${MEMBER} SET user_id = '${user}' WHERE id = '${key("bare")}'`
    expect(await steps("root", [{ context: forged, sql: fill }])).toEqual({
      completed: [{ rows: [], rowCount: 0 }],
    })
    expect(
      await steps("root", [{ context: forged, sql: fill, asOwner: true }])
    ).toEqual({
      completed: [],
      refusal: { ...forbidden("effect"), column: "user_id" },
    })
    const api = PROVIDER_API_ROLES
    const roles = [api.user, api.anonymous, PLATFORM_ROLES.command].sort()
    expect(
      await rows(
        "SELECT r.role, has_table_privilege(r.role, 'simetra.service_users', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE') AS any FROM unnest($1::text[]) AS r(role) ORDER BY 1",
        [roles]
      )
    ).toEqual(roles.map((role) => ({ role, any: false })))
  })
})

/**
 * Вікно між ядром і замком (відхилення §5.2, крок 2 ядра рівня скоупу): ядро
 * читає рядок учасника без замка, а замок і вирішальний суд — у функції
 * провізії. Зміна, закомічена іншою транзакцією в цьому вікні, мусить дійти
 * до суду після замка. Дві сесії бачать лише закомічену модель — окрема
 * база з міткою прогону.
 */
describe("principal provision: the window between the core and the lock", () => {
  const db = taggedModelDatabase("principal_provision")
  const ids: Seed = {}
  let first: pg.Client
  let second: pg.Client
  let locker: pg.Client
  let observer: pg.Client

  const begin = async (
    client: pg.Client,
    user: string,
    command: CommandContext
  ) => {
    await client.query("BEGIN")
    await setLocalSetting(
      client,
      SESSION_CLAIMS_SETTING,
      JSON.stringify(claimsFor("user", ids[user]!))
    )
    await setLocalSetting(client, COMMAND_SETTING, JSON.stringify(command))
    await client.query(`SET LOCAL ROLE ${PLATFORM_ROLES.command}`)
  }
  const provision = (client: pg.Client, member: string) =>
    client.query(
      `SELECT public.${MEMBER}_principal_provision($1, $2, 'machine', 'robot') AS r`,
      [ids[member], randomUUID()]
    )
  const refusalOf = (error: unknown): Refusal => {
    if (!(error instanceof pg.DatabaseError)) throw error
    return {
      code: error.code!,
      message: error.message,
      ...(error.detail === undefined ? {} : { detail: error.detail }),
    }
  }
  /** `pid` другої сесії — до її виклику: клієнт виконує запити по черзі. */
  let pid = 0

  beforeAll(async () => {
    const result = await compileRights(
      policyDomain(tenantSelfService(), ACTORS, PROJECT)
    )
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    await db.create()
    const client = await db.connect()
    try {
      await client.query("BEGIN")
      await deploy(client, result.model!)
      ids.A = randomUUID()
      ids.B = randomUUID()
      for (const org of [ids.A, ids.B])
        await insert(client, "organization", { id: org })
      for (const user of ["root", "narrow", "serial", "late", "lapsed"])
        ids[user] = await signUp(client)
      for (const [member, user, archetype, org = "A"] of [
        ["root@A", "root", ORG_ADMIN_ID],
        ["narrow@A", "narrow", PROVISION_ADMIN_ID],
        ["race", null, VIEWER_ID],
        ["revoked", null, VIEWER_ID],
        ["moved", null, VIEWER_ID],
        ["serial@A", "serial", PROVISION_ADMIN_ID],
        ["serialised", null, VIEWER_ID],
        ["late@A", "late", PROVISION_ADMIN_ID],
        ["late@B", "late", PROVISION_ADMIN_ID, "B"],
        ["pending@B", null, VIEWER_ID, "B"],
        ["at-start", null, VIEWER_ID],
        ["lapsed@A", "lapsed", PROVISION_ADMIN_ID],
        ["lapsed-first", null, VIEWER_ID],
        ["lapsed-next", null, VIEWER_ID],
      ] as const) {
        ids[member] = randomUUID()
        await insert(client, MEMBER, {
          id: ids[member],
          org_id: ids[org],
          user_id: user === null ? null : ids[user],
        })
        const row = assignmentRow(ids[member]!, { archetype })
        ids[`assignment:${member}`] = row.id
        await insert(client, ASSIGNMENTS, { org_id: ids[org], ...row })
      }
      await client.query("COMMIT")
    } finally {
      await client.end()
    }
    first = await db.connect()
    second = await db.connect()
    locker = await db.connect()
    observer = await superuserClient(db.database)
    pid = (
      await second.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
    ).rows[0]!.pid
  }, 120_000)

  afterAll(async () => {
    for (const c of [first, second, locker]) {
      await c?.query("ROLLBACK").catch(() => undefined)
      await c?.end()
    }
    await observer?.end()
    await db.drop()
  }, 60_000)

  // (а) Дві провізії одного рядка: друга пройшла ядро на рядку, що ще
  // очікував, і чекає на замок першої; після її COMMIT бачить заповнений
  // рядок — `principal.not-pending`, як ядро.
  it("refuses the second of two concurrent provisions with principal.not-pending", async () => {
    const at = context("provisionPrincipal", MEMBER, ids.race!)
    await begin(first, "root", at)
    await provision(first, "race")
    await begin(second, "root", at)
    const pending = provision(second, "race")
    // Обробник — одразу: відмова приходить, поки тест чекає на інші сесії.
    const settled = pending.then(
      () => "provisioned",
      (error: unknown) => refusalOf(error)
    )
    let outcome: unknown
    try {
      await waitForLock(observer, pid)
      await first.query("COMMIT")
      outcome = await settled
    } finally {
      await first.query("ROLLBACK").catch(() => undefined)
      await settled.catch(() => undefined)
      await second.query("ROLLBACK").catch(() => undefined)
    }
    expect(outcome).toEqual({ code: "P0001", message: "principal.not-pending" })
  }, 30_000)

  // Рядок змінено між читанням ядра й замком. Версія «до» — та, яку
  // застав замок: з версією ядра T3 не побачив би цієї зміни в пакеті.
  it("answers the version the lock found, not the one the core read before it", async () => {
    await locker.query("BEGIN")
    const { rows } = await locker.query<{ before: string; after: string }>(
      `WITH old AS (SELECT version FROM public.${MEMBER} WHERE id = $1)
       UPDATE public.${MEMBER} m SET org_id = m.org_id FROM old WHERE m.id = $1
       RETURNING old.version::text AS before, m.version::text AS after`,
      [ids.moved]
    )
    const { before, after } = rows[0]!
    expect(after).not.toBe(before)
    await begin(
      second,
      "root",
      context("provisionPrincipal", MEMBER, ids.moved!)
    )
    const settled = provision(second, "moved").then(
      (result) => JSON.parse((result.rows as { r: string }[])[0]!.r) as unknown,
      (error: unknown) => refusalOf(error)
    )
    let outcome: unknown
    try {
      await waitForLock(observer, pid)
      await locker.query("COMMIT")
      outcome = await settled
    } finally {
      await locker.query("ROLLBACK").catch(() => undefined)
      await settled.catch(() => undefined)
      await second.query("ROLLBACK").catch(() => undefined)
    }
    expect(outcome).toMatchObject({
      row: { id: ids.moved },
      previousVersion: after,
    })
  }, 30_000)

  // (б) Актор втрачає право між ядром і замком: власник знижує його
  // призначення й комітить, поки рядок учасника замкнено. Суд після замка
  // бачить пониження — `rights-context`, рядок лишається тим, що очікує.
  it("refuses a provisioner who lost the right between the core and the lock", async () => {
    await locker.query("BEGIN")
    await locker.query(
      `SELECT 1 FROM public.${MEMBER} WHERE id = $1 FOR UPDATE`,
      [ids.revoked]
    )
    await begin(
      second,
      "narrow",
      context("provisionPrincipal", MEMBER, ids.revoked!)
    )
    const pending = provision(second, "revoked")
    // Обробник — одразу: відмова приходить, поки тест чекає на інші сесії.
    const settled = pending.then(
      () => "provisioned",
      (error: unknown) => refusalOf(error)
    )
    let outcome: unknown
    try {
      await waitForLock(observer, pid)
      const assignment = ids["assignment:narrow@A"]!
      await begin(
        first,
        "root",
        context("administerRights", ASSIGNMENTS, assignment)
      )
      await first.query(
        `UPDATE public.${ASSIGNMENTS} SET archetype = $2 WHERE id = $1`,
        [assignment, VIEWER_ID]
      )
      await first.query("COMMIT")
      await locker.query("COMMIT")
      outcome = await settled
    } finally {
      await first.query("ROLLBACK").catch(() => undefined)
      await locker.query("ROLLBACK").catch(() => undefined)
      await settled.catch(() => undefined)
      await second.query("ROLLBACK").catch(() => undefined)
    }
    expect(outcome).toEqual(forbidden("rights-context"))
    expect(
      (
        await observer.query(
          `SELECT user_id FROM public.${MEMBER} WHERE id = $1`,
          [ids.revoked]
        )
      ).rows
    ).toEqual([{ user_id: null }])
  }, 30_000)

  /** Пониження призначення `member` до `Viewer` від `root` у сесії `first`. */
  const downgrade = async (member: string) => {
    const assignment = ids[`assignment:${member}`]!
    await begin(
      first,
      "root",
      context("administerRights", ASSIGNMENTS, assignment)
    )
    return first.query(
      `UPDATE public.${ASSIGNMENTS} SET archetype = $2 WHERE id = $1`,
      [assignment, VIEWER_ID]
    )
  }
  const userOf = async (member: string) =>
    (
      await observer.query(
        `SELECT user_id FROM public.${MEMBER} WHERE id = $1`,
        [ids[member]]
      )
    ).rows
  const archetypeOf = async (member: string) =>
    (
      await observer.query(
        `SELECT archetype FROM public.${ASSIGNMENTS} WHERE id = $1`,
        [ids[`assignment:${member}`]]
      )
    ).rows

  // (в) Відоме обмеження §5.2 (крок 2 функції провізії), частина «той самий
  // скоуп»: провізія тримає рядок `simetra.rights_versions` свого скоупу,
  // тож пониження призначення актора в цьому скоупі чекає кінця пакета й
  // між першим записом пакета й наступною провізією не комітиться.
  it("serialises a revocation in the provision's scope behind the batch", async () => {
    await begin(
      second,
      "serial",
      context("provisionPrincipal", MEMBER, ids.serialised!)
    )
    await provision(second, "serialised")
    const firstPid = (
      await first.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
    ).rows[0]!.pid
    // Обробник — одразу: пониження завершується, поки тест чекає на сесії.
    const revoked = downgrade("serial@A").then(
      () => "revoked",
      (error: unknown) => refusalOf(error)
    )
    let outcome: unknown
    try {
      await waitForLock(observer, firstPid)
      // Чекає саме на пакет, а не на будь-який замок
      expect(
        (
          await observer.query<{ blockers: number[] }>(
            "SELECT pg_blocking_pids($1) AS blockers",
            [firstPid]
          )
        ).rows
      ).toEqual([{ blockers: [pid] }])
      // Пониження чекає: ні призначення, ні рядка ще не змінено
      expect(await archetypeOf("serial@A")).toEqual([
        { archetype: PROVISION_ADMIN_ID },
      ])
      await second.query("COMMIT")
      outcome = await revoked
      await first.query("COMMIT")
    } finally {
      await second.query("ROLLBACK").catch(() => undefined)
      await revoked.catch(() => undefined)
      await first.query("ROLLBACK").catch(() => undefined)
    }
    expect(outcome).toBe("revoked")
    expect(await archetypeOf("serial@A")).toEqual([{ archetype: VIEWER_ID }])
    expect(await userOf("serialised")).not.toEqual([{ user_id: null }])
  }, 30_000)

  // (д) Відоме обмеження §5.2, частина «недійсність судиться живо»: знімок
  // прав пакета взято першим записом, але `current_user_id()` читає
  // «Користувачів» живо й недійсному актору дає `NULL`. Тож наступна
  // провізія пакета відмовляє вже в ядрі — `no-right` (рядок учасника під RLS
  // читання не видно без актора), до функції провізії (`rights-context`)
  // справа не доходить.
  it("refuses the next provision of the batch once the actor became invalid", async () => {
    let outcome: unknown
    try {
      await begin(
        second,
        "lapsed",
        context("provisionPrincipal", MEMBER, ids["lapsed-first"]!)
      )
      await provision(second, "lapsed-first")
      // Власник поза командою — дозволений шлях недійсності; не чекає на пакет
      await observer.query(
        "UPDATE public.users SET invalid = true WHERE id = $1",
        [ids.lapsed]
      )
      await setLocalSetting(
        second,
        COMMAND_SETTING,
        JSON.stringify(
          context("provisionPrincipal", MEMBER, ids["lapsed-next"]!)
        )
      )
      outcome = await provision(second, "lapsed-next").then(
        () => "provisioned",
        (error: unknown) => refusalOf(error)
      )
    } finally {
      await second.query("ROLLBACK").catch(() => undefined)
    }
    expect(outcome).toEqual(forbidden("no-right"))
    expect(await userOf("lapsed-next")).toEqual([{ user_id: null }])
  }, 30_000)

  // (г) Відоме обмеження §5.2, вікно, що лишається: пакет, чий перший запис —
  // в іншому скоупі (B), бере знімок прав початку, не тримаючи рядка версії
  // скоупу A. Пониження в A комітиться, а провізія в A того самого пакета
  // судить права початку транзакції — як кожна команда пакета.
  it("judges a provision by start-of-transaction rights after a first write in another scope", async () => {
    let outcome: unknown
    try {
      await begin(
        second,
        "late",
        context("provisionPrincipal", MEMBER, ids["pending@B"]!)
      )
      await provision(second, "pending@B")
      // Пониження не чекає на пакет: рядок версії A пакет не тримає
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        downgrade("late@A"),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("the revocation waited")),
            10_000
          )
        }),
      ]).finally(() => clearTimeout(timer))
      await first.query("COMMIT")
      await setLocalSetting(
        second,
        COMMAND_SETTING,
        JSON.stringify(context("provisionPrincipal", MEMBER, ids["at-start"]!))
      )
      outcome = await provision(second, "at-start").then(
        () => "provisioned",
        (error: unknown) => refusalOf(error)
      )
      await second.query("COMMIT")
    } finally {
      await second.query("ROLLBACK").catch(() => undefined)
      await first.query("ROLLBACK").catch(() => undefined)
    }
    expect(outcome).toBe("provisioned")
    expect(await archetypeOf("late@A")).toEqual([{ archetype: VIEWER_ID }])
    expect(await userOf("at-start")).not.toEqual([{ user_id: null }])
  }, 30_000)
})
