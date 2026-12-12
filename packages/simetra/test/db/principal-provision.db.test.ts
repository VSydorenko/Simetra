import { createHash, randomBytes, randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  PLATFORM_ROLES,
  PROVIDER_API_ROLES,
  type CommandContext,
} from "simetra/model"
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
  type CommandStep,
  type Refusal,
} from "./connection"
import { testProvider } from "./profile"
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
  /** Учасник тенанта A, що очікує; `archetype` — його живе призначення. */
  const pending = async (
    name: string,
    archetype?: string,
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
    if (archetype !== undefined)
      await insert(client, ASSIGNMENTS, {
        org_id: key("A"),
        ...assignmentRow(key(name), { archetype }),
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
      : context("provisionPrincipal", MEMBER, key(member))
  ): CommandStep => ({
    context: at,
    sql: "SELECT simetra.principal_provision($1, $2, 'machine', 'robot') AS r",
    params: [member === null ? null : key(member), user],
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
    const result = await compileRights(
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
      id: key("P"),
      user_id: user,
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

    // І11 і І9 функції: кожна перевірка ядра повторена у функції.
    it.each([
      ["without the update right on the member", "reader", "bare"],
      ["without administerRights", "editor", "bare"],
      ["over a filled member", "root", "narrow@A"],
      ["over a marked member", "root", "marked"],
    ] as const)("refuses a call %s", async (_, actor, member) => {
      expect(await steps(actor, [direct(member, randomUUID())])).toEqual({
        completed: [],
        refusal: rightsContext,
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

    it.each([
      ["another action", () => context("update", MEMBER, key("bare"))],
      ["another root", () => context("provisionPrincipal", MEMBER, key("P"))],
      [
        "the global level under a member context",
        () => context("provisionPrincipal", MEMBER, key("bare")),
        null,
      ],
    ] as const)(
      "refuses a call under %s",
      async (_, at, member: string | null = "bare") => {
        const user = randomUUID()
        expect(await steps("root", [direct(member, user, at())])).toEqual({
          completed: [],
          refusal: rightsContext,
        })
      }
    )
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
    const api = PROVIDER_API_ROLES[testProvider()]
    const roles = [api.user, api.anonymous, api.service, PLATFORM_ROLES.command]
      .filter((role): role is string => typeof role === "string")
      .sort()
    expect(
      await rows(
        "SELECT r.role, has_table_privilege(r.role, 'simetra.service_users', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE') AS any FROM unnest($1::text[]) AS r(role) ORDER BY 1",
        [roles]
      )
    ).toEqual(roles.map((role) => ({ role, any: false })))
  })
})
