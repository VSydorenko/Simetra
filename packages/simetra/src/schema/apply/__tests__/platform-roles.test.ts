import { describe, expect, it } from "vitest"
import { compile, loadSqlParser, localize } from "simetra/compiler"
import { PLATFORM_LOGIN_ROLES, PLATFORM_ROLES } from "simetra/model"
import {
  desiredForApply,
  ApplyDbError,
  ensurePlatformRoles,
  platformRoleRefusals,
  readPlatformRoles,
  platformRoleSet,
  checkRoles,
  requiredRoles,
  type ApplyDatabase,
  type PlatformRoleRow,
} from "simetra/schema"
import {
  catalog,
  metaFiles,
  project,
} from "../../../compiler/__tests__/helpers"
import {
  compileRights,
  rightsFiles,
} from "../../../compiler/__tests__/fixtures/rights"

type Member = PlatformRoleRow["members"][number]

const member = (over: Partial<Member> = {}): Member => ({
  role: "migrator",
  admin: true,
  inherit: false,
  set: false,
  manager: true,
  ...over,
})

type Membership = PlatformRoleRow["memberOf"][number]

const row = (
  over: {
    name?: string
    attributes?: Partial<PlatformRoleRow["attributes"]>
    memberOf?: Membership[]
    members?: Member[]
    requestPath?: string[]
    roleSetting?: string | null
  } = {}
): PlatformRoleRow => ({
  name: over.name ?? PLATFORM_ROLES.command,
  attributes: {
    login: false,
    inherit: false,
    superuser: false,
    bypassRls: false,
    createRole: false,
    createDb: false,
    replication: false,
    ...over.attributes,
  },
  memberOf: over.memberOf ?? [],
  members: over.members ?? [],
  requestPath: over.requestPath ?? [],
  roleSetting: over.roleSetting ?? null,
})

const RUNTIME = PLATFORM_LOGIN_ROLES.runtime
const COMMAND = PLATFORM_ROLES.command
const FILES = PLATFORM_ROLES.files

/** Рядок `pg_auth_members` ролі входу: типово — пара §6.2 від `postgres`. */
const pair = (role: string, over: Partial<Membership> = {}): Membership => ({
  role,
  grantor: "postgres",
  admin: false,
  inherit: false,
  set: true,
  ...over,
})

/** Роль входу рантайму безпечної форми з батьками `parents`. */
const loginRow = (
  over: {
    attributes?: Partial<PlatformRoleRow["attributes"]>
    memberOf?: Membership[]
    members?: Member[]
    requestPath?: string[]
  } = {}
): PlatformRoleRow =>
  row({
    name: RUNTIME,
    attributes: { login: true, ...over.attributes },
    memberOf: over.memberOf ?? [pair(COMMAND), pair("authenticated")],
    members: over.members ?? [member()],
    requestPath: over.requestPath ?? [],
  })

/** Роль команд, членом якої є роль входу з членствами `rows`. */
const commandWith = (rows: Partial<Member>[] = [{}]): PlatformRoleRow =>
  row({
    members: [
      member(),
      ...rows.map((over) =>
        member({
          role: RUNTIME,
          admin: false,
          set: true,
          manager: false,
          ...over,
        })
      ),
    ],
  })

const LOGIN = { name: RUNTIME, memberOf: [COMMAND, "authenticated"] }
const LOGINS = [LOGIN]

describe("platformRoleRefusals", () => {
  it.each([
    { case: "absent", found: [], codes: ["plan.platform-role-missing"] },
    {
      case: "login",
      found: [row({ attributes: { login: true } })],
      codes: ["plan.platform-role-shape"],
      violation: "login",
    },
    {
      case: "inherit",
      found: [row({ attributes: { inherit: true } })],
      codes: ["plan.platform-role-shape"],
      violation: "inherit",
    },
    {
      case: "superuser",
      found: [row({ attributes: { superuser: true } })],
      codes: ["plan.platform-role-shape"],
      violation: "superuser",
    },
    {
      case: "bypassRls",
      found: [row({ attributes: { bypassRls: true } })],
      codes: ["plan.platform-role-shape"],
      violation: "bypassRls",
    },
    {
      case: "createRole",
      found: [row({ attributes: { createRole: true } })],
      codes: ["plan.platform-role-shape"],
      violation: "createRole",
    },
    {
      case: "createDb",
      found: [row({ attributes: { createDb: true } })],
      codes: ["plan.platform-role-shape"],
      violation: "createDb",
    },
    {
      case: "replication",
      found: [row({ attributes: { replication: true } })],
      codes: ["plan.platform-role-shape"],
      violation: "replication",
    },
    {
      case: "member-of",
      found: [row({ memberOf: [pair("pg_read_all_data")] })],
      codes: ["plan.platform-role-shape"],
      violation: "member-of:pg_read_all_data",
    },
    {
      case: "set-member",
      found: [row({ members: [member({ set: true })] })],
      codes: ["plan.platform-role-shape"],
      violation: "member:migrator",
    },
    {
      case: "inherit-member",
      found: [row({ members: [member({ inherit: true })] })],
      codes: ["plan.platform-role-shape"],
      violation: "member:migrator",
    },
    {
      case: "admin-without-power",
      found: [row({ members: [member({ manager: false })] })],
      codes: ["plan.platform-role-shape"],
      violation: "member:migrator",
    },
    {
      case: "member-without-admin",
      found: [row({ members: [member({ admin: false })] })],
      codes: ["plan.platform-role-shape"],
      violation: "member:migrator",
    },
    {
      case: "admin-manager",
      found: [row({ members: [member({})] })],
      codes: [],
    },
    { case: "ok", found: [row({})], codes: [] },
  ])(
    "refuses a plan when the command role is $case",
    ({ found, codes, violation }) => {
      const refusals = platformRoleRefusals(
        [PLATFORM_ROLES.command],
        found,
        "shadow",
        LOGINS
      )
      expect(refusals.map((d) => [d.code, d.params?.server])).toEqual(
        codes.map((c) => [c, "shadow"])
      )
      if (violation !== undefined)
        expect(refusals[0]?.params?.violation).toBe(violation)
    }
  )

  // §6.16 п. 2: роль запиту й платформна роль не члени одна одної в жодній
  // формі — навіть ADMIN-керівник з CREATEROLE видав би запиту членство
  it.each([
    {
      case: "an ADMIN manager request role",
      found: [row({ members: [member(), member({ role: "authenticated" })] })],
      violation: "request-role:authenticated",
    },
    {
      case: "a SET member request role",
      found: [
        row({
          members: [
            member(),
            member({ role: "anon", admin: false, set: true, manager: false }),
          ],
        }),
      ],
      violation: "request-role:anon",
    },
    {
      case: "a member of a request role",
      found: [row({ memberOf: [pair("service_role", { set: false })] })],
      violation: "request-role:service_role",
    },
  ])("refuses the command role with $case", ({ found, violation }) => {
    expect(
      platformRoleRefusals([COMMAND], found, "target", LOGINS).map((d) => [
        d.code,
        d.params?.role,
        d.params?.violation,
      ])
    ).toEqual([["plan.platform-role-shape", COMMAND, violation]])
  })

  // Типовий перелік ролей запиту — без нього ADMIN-керівник з CREATEROLE
  // проходить як творець ролі. Імена Supabase в ньому — факт маршруту
  // прийому (ADR-0179): у прийнятому кластері ці ролі є.
  const REQUEST_NAMES = [
    "simetra_user",
    "simetra_anon",
    "authenticated",
    "anon",
    "service_role",
  ]

  it.each(REQUEST_NAMES)(
    "refuses %s as a manager of the command role by the default names",
    (role) => {
      expect(
        platformRoleRefusals(
          [COMMAND],
          [row({ members: [member(), member({ role })] })],
          "target",
          LOGINS
        ).map((d) => d.params?.violation)
      ).toEqual([`request-role:${role}`])
    }
  )

  it("walks the request paths from exactly the default names", async () => {
    let walked: unknown
    await readPlatformRoles(
      {
        query: (_sql: string, params?: readonly unknown[]) => {
          walked = params?.[1]
          return Promise.resolve([])
        },
      } as unknown as Parameters<typeof readPlatformRoles>[0],
      [COMMAND]
    )
    expect([...(walked as string[])].sort()).toEqual([...REQUEST_NAMES].sort())
  })

  it("refuses a request role that manages the login role", () => {
    const login = loginRow({
      members: [member(), member({ role: "authenticated" })],
    })
    expect(
      platformRoleRefusals(
        [COMMAND],
        [commandWith(), login],
        "target",
        LOGINS
      ).map((d) => [d.params?.role, d.params?.violation])
    ).toEqual([[RUNTIME, "request-role:authenticated"]])
  })

  // Роль запиту, з якої будь-яким ребром досяжний керівник ролі
  // платформи чи суперкористувач, через `SET ROLE` на посередника змінює її.
  it.each([
    {
      case: "a manager of the command role",
      found: [row({ requestPath: ["tagged_manager"] })],
      role: COMMAND,
      violation: "request-path:tagged_manager",
    },
    {
      case: "a manager of the login role",
      found: [commandWith(), loginRow({ requestPath: ["tagged_manager"] })],
      role: RUNTIME,
      violation: "request-path:tagged_manager",
    },
    {
      case: "a superuser",
      found: [row({ requestPath: ["tagged_super"] })],
      role: COMMAND,
      violation: "request-path:tagged_super",
    },
  ])("refuses a request path to $case", ({ found, role, violation }) => {
    expect(
      platformRoleRefusals([COMMAND], found, "target", LOGINS).map((d) => [
        d.code,
        d.params?.role,
        d.params?.violation,
      ])
    ).toEqual([["plan.platform-role-shape", role, violation]])
  })

  it("accepts a manager the request roles do not reach", () => {
    expect(
      platformRoleRefusals(
        [COMMAND],
        [commandWith(), loginRow()],
        "target",
        LOGINS
      )
    ).toEqual([])
  })

  it("checks the request roles it is given instead of the provider ones", () => {
    const found = [row({ members: [member(), member({ role: "tagged_req" })] })]
    expect(
      platformRoleRefusals([COMMAND], found, "target", LOGINS, [
        "tagged_req",
      ]).map((d) => d.params?.violation)
    ).toEqual(["request-role:tagged_req"])
  })

  it("names the first violation in a fixed order", () => {
    const refusals = platformRoleRefusals(
      [PLATFORM_ROLES.command],
      [row({ attributes: { login: true }, members: [member({ set: true })] })],
      "target",
      LOGINS
    )
    expect(refusals.map((d) => d.params?.violation)).toEqual(["login"])
  })

  it("asks for nothing when the model needs no platform role", () => {
    expect(platformRoleRefusals([], [], "target", LOGINS)).toEqual([])
  })

  // Повна звірка ролі входу (`login` передано, як кличе `roles`)
  it.each([
    { case: "the safe shape", found: loginRow(), violation: undefined },
    {
      case: "an inherit attribute",
      found: loginRow({ attributes: { inherit: true } }),
      violation: "inherit",
    },
    {
      case: "no LOGIN",
      found: loginRow({ attributes: { login: false } }),
      violation: "login",
    },
    {
      case: "a missing request role",
      found: loginRow({ memberOf: [pair(COMMAND)] }),
      violation: "membership-missing:authenticated",
    },
    {
      case: "an extra parent",
      found: loginRow({
        memberOf: [pair(COMMAND), pair("authenticated"), pair("anon")],
      }),
      violation: "member-of:anon",
    },
    {
      case: "a second grantor with INHERIT",
      found: loginRow({
        memberOf: [
          pair(COMMAND),
          pair(COMMAND, { grantor: "mgr", inherit: true }),
          pair("authenticated"),
        ],
      }),
      violation: `membership-option:${COMMAND}`,
    },
    {
      case: "an ADMIN membership",
      found: loginRow({
        memberOf: [pair(COMMAND), pair("authenticated", { admin: true })],
      }),
      violation: "membership-option:authenticated",
    },
    {
      case: "a member with SET",
      found: loginRow({ members: [member({ role: "x", set: true })] }),
      violation: "member:x",
    },
  ])("checks the login role with $case", ({ found, violation }) => {
    const refusals = platformRoleRefusals([RUNTIME], [found], "target", LOGINS)
    expect(refusals.map((d) => [d.params?.role, d.params?.violation])).toEqual(
      violation === undefined ? [] : [[RUNTIME, violation]]
    )
  })

  // Роль команд з членом-роллю входу (без `login`, як кличе `checkRoles`)
  it.each([
    {
      case: "accepts the pair of a safe login role",
      found: [commandWith(), loginRow()],
      login: LOGINS,
      refusals: [],
    },
    {
      case: "a second grantor of the pair with INHERIT",
      found: [commandWith([{}, { inherit: true }]), loginRow()],
      login: LOGINS,
      refusals: [[COMMAND, `member:${RUNTIME}`]],
    },
    {
      case: "the pair of a role that is not a platform login",
      found: [commandWith(), loginRow()],
      login: [{ name: "other_login", memberOf: [COMMAND] }],
      refusals: [[COMMAND, `member:${RUNTIME}`]],
    },
    {
      case: "a SET member of the login role",
      found: [
        commandWith(),
        loginRow({ members: [member(), member({ role: "x", set: true })] }),
      ],
      login: LOGINS,
      refusals: [[RUNTIME, "member:x"]],
    },
    {
      case: "the pair without the login role row",
      found: [commandWith()],
      login: LOGINS,
      refusals: [[COMMAND, `member:${RUNTIME}`]],
    },
    {
      case: "a request role membership with INHERIT",
      found: [
        commandWith(),
        loginRow({
          memberOf: [pair(COMMAND), pair("authenticated", { inherit: true })],
        }),
      ],
      login: LOGINS,
      refusals: [[RUNTIME, "membership-option:authenticated"]],
    },
    {
      case: "a login role with CREATEROLE",
      found: [commandWith(), loginRow({ attributes: { createRole: true } })],
      login: LOGINS,
      refusals: [[RUNTIME, "createRole"]],
    },
    {
      case: "a login role in a parent outside the platform and request roles",
      found: [
        commandWith(),
        loginRow({
          memberOf: [
            pair(COMMAND),
            pair("authenticated"),
            pair("service_role"),
          ],
        }),
      ],
      login: LOGINS,
      refusals: [[RUNTIME, "member-of:service_role"]],
    },
  ])("the command role: $case", ({ found, login, refusals }) => {
    expect(
      platformRoleRefusals([COMMAND], found, "target", login).map((d) => [
        d.params?.role,
        d.params?.violation,
      ])
    ).toEqual(refusals)
  })

  it("accepts the pair of the platform login role by default", () => {
    expect(
      platformRoleRefusals(
        [COMMAND],
        [commandWith(), loginRow()],
        "target",
        LOGINS
      )
    ).toEqual([])
  })
  // Гейт звіряє кожну роль входу з власними батьками (спека профілю §3.1):
  // батько, дозволений іншій ролі входу, цій не належить
  describe("with several login roles", () => {
    const OTHER = "tagged_other_login"
    const both = [LOGIN, { name: OTHER, memberOf: ["authenticated"] }]
    const otherRow = (memberOf: Membership[]): PlatformRoleRow =>
      row({
        name: OTHER,
        attributes: { login: true },
        memberOf,
        members: [member()],
      })
    const otherPair = (over: Partial<Member> = {}) =>
      member({ role: OTHER, admin: false, set: true, manager: false, ...over })

    it.each([
      {
        case: "a parent allowed only to the other login role",
        memberOf: [pair("authenticated"), pair(COMMAND)],
        refusals: [[OTHER, `member-of:${COMMAND}`]],
      },
      {
        case: "its own parents",
        memberOf: [pair("authenticated")],
        refusals: [] as string[][],
      },
    ])("the command role with a login member holding $case", (c) => {
      const found = [
        row({ members: [member(), otherPair()] }),
        otherRow(c.memberOf),
      ]
      expect(
        platformRoleRefusals([COMMAND], found, "target", both).map((d) => [
          d.params?.role,
          d.params?.violation,
        ])
      ).toEqual(c.refusals)
    })

    it("checks a required login role against its own parents only", () => {
      expect(
        platformRoleRefusals(
          [OTHER],
          [otherRow([pair("authenticated"), pair(COMMAND)])],
          "target",
          both
        ).map((d) => [d.params?.role, d.params?.violation])
      ).toEqual([[OTHER, `member-of:${COMMAND}`]])
    })
  })

  // §3.1 профілю postgres: роль запиту не досяжна через посередника з
  // CREATEROLE — це справедливо для кожної ролі запиту профілю. Тут
  // `requestPath` — готовий рядок; сам обхід `pg_auth_members` у SQL доводить
  // DB-тест `packages/designer/src/__tests__/roles-tool.db.test.ts` («the gate
  // refuses a request role that reaches a manager of the command role through
  // any membership»)
  it.each(["simetra_user", "simetra_anon"])(
    "maps a precomputed requestPath row for the request role %s to a refusal",
    (requestRole) => {
      const runtime = {
        name: RUNTIME,
        memberOf: [COMMAND, FILES, "simetra_user", "simetra_anon"],
      }
      const found = [
        row({ requestPath: ["tagged_intermediary"] }),
        loginRow({
          memberOf: [pair(COMMAND), pair("simetra_user"), pair("simetra_anon")],
        }),
      ]
      expect(
        platformRoleRefusals(
          [COMMAND],
          found,
          "target",
          [runtime],
          [requestRole]
        ).map((d) => [d.params?.role, d.params?.violation])
      ).toEqual([[COMMAND, "request-path:tagged_intermediary"]])
    }
  )
})

/** Роль входу без провайдера: лише звірка за об'єднанням батьків усіх профілів. */
const CHECK_RUNTIME = {
  name: RUNTIME,
  memberOf: [
    "anon",
    "authenticated",
    "simetra_anon",
    COMMAND,
    FILES,
    "simetra_user",
  ],
  checkOnly: true as const,
}

describe("platformRoleRefusals of a check-only login role", () => {
  it.each([
    {
      title: "SET-only pair with supabase parents",
      memberOf: ["authenticated"],
      want: [],
    },
    {
      title: "SET-only pair with postgres parents",
      memberOf: ["simetra_user", "simetra_anon"],
      want: [],
    },
    {
      title: "a parent outside the union",
      memberOf: ["authenticated", "stranger"],
      want: [[RUNTIME, "member-of:stranger"]],
    },
  ])("$title", ({ memberOf, want }) => {
    const found = [
      commandWith(),
      loginRow({ memberOf: [pair(COMMAND), ...memberOf.map((p) => pair(p))] }),
    ]
    expect(
      platformRoleRefusals([COMMAND], found, "target", [CHECK_RUNTIME]).map(
        (d) => [d.params?.role, d.params?.violation]
      )
    ).toEqual(want)
  })

  it("does not demand the parents of a login role it checks", () => {
    const found = [commandWith(), loginRow({ memberOf: [pair(COMMAND)] })]
    expect(
      platformRoleRefusals([COMMAND, RUNTIME], found, "target", [CHECK_RUNTIME])
    ).toEqual([])
  })

  it("still refuses wrong options and a missing login row", () => {
    const wrong = [
      commandWith(),
      loginRow({ memberOf: [pair(COMMAND, { inherit: true })] }),
    ]
    expect(
      platformRoleRefusals([COMMAND], wrong, "target", [CHECK_RUNTIME]).map(
        (d) => d.params?.violation
      )
    ).toEqual([`membership-option:${COMMAND}`])
    expect(
      platformRoleRefusals([COMMAND], [commandWith()], "target", [
        CHECK_RUNTIME,
      ]).map((d) => d.params?.violation)
    ).toEqual([`member:${RUNTIME}`])
  })
})

/**
 * Роль входу споживача сигналів (профіль postgres §3.1): лише пара з групою споживача, налаштування `role` на неї і
 * жодного члена. Кожна форма порушення — власна відмова.
 */
describe("platformRoleRefusals of the signals login role", () => {
  const SIGNALS = PLATFORM_LOGIN_ROLES.signals
  const CONSUMER = PLATFORM_ROLES.signalConsumer
  const login = platformRoleSet("postgres").login
  const consumer = row({
    name: CONSUMER,
    members: [
      member(),
      member({ role: SIGNALS, admin: false, set: true, manager: false }),
    ],
  })
  const signals = (
    over: {
      memberOf?: Membership[]
      members?: Member[]
      roleSetting?: string | null
    } = {}
  ): PlatformRoleRow =>
    row({
      name: SIGNALS,
      attributes: { login: true },
      memberOf: over.memberOf ?? [pair(CONSUMER)],
      members: over.members ?? [member()],
      roleSetting: over.roleSetting === undefined ? CONSUMER : over.roleSetting,
    })
  const refusals = (found: PlatformRoleRow[]) =>
    platformRoleRefusals([CONSUMER, SIGNALS], found, "target", login).map(
      (d) => [d.params?.role, d.params?.violation]
    )

  it("accepts the pair with the role setting of the T0 data", () => {
    expect(refusals([consumer, signals()])).toEqual([])
  })

  it.each([
    {
      case: "a foreign parent",
      found: [consumer, signals({ memberOf: [pair(CONSUMER), pair(COMMAND)] })],
      want: [[SIGNALS, `member-of:${COMMAND}`]],
    },
    {
      case: "no role setting",
      found: [consumer, signals({ roleSetting: null })],
      want: [[SIGNALS, "setting:role"]],
    },
    {
      case: "a role setting on another role",
      found: [consumer, signals({ roleSetting: COMMAND })],
      want: [[SIGNALS, "setting:role"]],
    },
    {
      case: "a membership with INHERIT TRUE",
      found: [
        row({
          name: CONSUMER,
          members: [
            member(),
            member({
              role: SIGNALS,
              admin: false,
              inherit: true,
              set: true,
              manager: false,
            }),
          ],
        }),
        signals({ memberOf: [pair(CONSUMER, { inherit: true })] }),
      ],
      want: [
        [CONSUMER, `member:${SIGNALS}`],
        [SIGNALS, `membership-option:${CONSUMER}`],
      ],
    },
    {
      case: "a membership into it (GRANT signals TO authenticated)",
      found: [
        consumer,
        signals({
          members: [
            member(),
            member({
              role: "authenticated",
              admin: false,
              set: true,
              manager: false,
            }),
          ],
        }),
      ],
      want: [[SIGNALS, "request-role:authenticated"]],
    },
  ])("refuses $case", ({ found, want }) => {
    expect(refusals(found)).toEqual(want)
  })

  // Гейт `plan` бачить роль входу лише як члена ролі грантів (виняток пари)
  it("refuses a missing role setting through the pair of the consumer role", () => {
    expect(
      platformRoleRefusals(
        [CONSUMER],
        [consumer, signals({ roleSetting: null })],
        "target",
        login
      ).map((d) => [d.params?.role, d.params?.violation])
    ).toEqual([[SIGNALS, "setting:role"]])
  })

  it("refuses a role setting on a login role that has none in the T0 data", () => {
    expect(
      platformRoleRefusals(
        [RUNTIME],
        [loginRow({ memberOf: [pair(COMMAND)] })].map((r) => ({
          ...r,
          roleSetting: COMMAND,
        })),
        "target",
        [{ name: RUNTIME, memberOf: [COMMAND] }]
      ).map((d) => d.params?.violation)
    ).toEqual(["setting:role"])
  })
})

describe("platformRoleSet", () => {
  it("adds the runtime login role only when the provider is known", () => {
    expect(platformRoleSet("postgres")).toEqual({
      names: Object.values(PLATFORM_ROLES),
      login: [
        {
          name: RUNTIME,
          memberOf: [COMMAND, FILES, "simetra_user", "simetra_anon"],
        },
        {
          name: PLATFORM_LOGIN_ROLES.signals,
          memberOf: [PLATFORM_ROLES.signalConsumer],
          settings: { role: PLATFORM_ROLES.signalConsumer },
        },
      ],
      checkLogin: [],
    })
    expect(platformRoleSet(undefined)).toEqual({
      names: Object.values(PLATFORM_ROLES),
      login: [],
      checkLogin: [
        CHECK_RUNTIME,
        {
          name: PLATFORM_LOGIN_ROLES.signals,
          memberOf: [PLATFORM_ROLES.signalConsumer],
          settings: { role: PLATFORM_ROLES.signalConsumer },
          checkOnly: true,
        },
      ],
    })
  })
})

describe("requiredRoles", () => {
  it("finds the command role in the apply state of a project without users", async () => {
    const parse = await loadSqlParser()
    // Без «Користувачів» гранти схеми `simetra` вставляє стан застосування
    const plain = await compile(
      metaFiles({
        "project.meta.json": project(),
        "catalogs/Party/Party.meta.json": catalog("Party"),
      })
    )
    expect(plain.diagnostics).toEqual([])
    const withoutUsers = await desiredForApply(plain.model!)
    // Група споживача сигналів — з грантів outbox, що є в кожному проєкті
    expect(requiredRoles(withoutUsers.sql, parse)).toEqual({
      platform: [PLATFORM_ROLES.command, PLATFORM_ROLES.signalConsumer],
      // Ролі запиту API провайдера
      other: ["simetra_anon", "simetra_user"],
    })
    // З «Користувачами» ті самі гранти дає платформний шар
    const users = await compileRights(rightsFiles())
    expect(users.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    const withUsers = await desiredForApply(users.model!)
    expect(requiredRoles(withUsers.sql, parse)).toEqual({
      platform: [PLATFORM_ROLES.command, PLATFORM_ROLES.signalConsumer],
      // Ролі запиту API провайдера
      other: ["simetra_anon", "simetra_user"],
    })
  })

  it("lists every named role and none of the nameless ones", async () => {
    const parse = await loadSqlParser()
    const sql = [
      "GRANT SELECT ON TABLE public.t TO app_writer, PUBLIC, CURRENT_USER, CURRENT_ROLE, SESSION_USER;",
      `GRANT USAGE ON SCHEMA public TO ${PLATFORM_ROLES.command}, "Zeta Writer";`,
      "REVOKE ALL ON TABLE public.t FROM app_writer;",
    ].join("\n")
    expect(requiredRoles(sql, parse)).toEqual({
      platform: [PLATFORM_ROLES.command],
      other: ["Zeta Writer", "app_writer"],
    })
  })
})

describe("checkRoles", () => {
  const SQL = [
    "GRANT SELECT ON TABLE public.t TO app_writer, simetra_user, zeta_writer;",
    `GRANT USAGE ON SCHEMA public TO ${PLATFORM_ROLES.command};`,
  ].join("\n")

  /** Фейк сервера: роль є в `pg_roles`, якщо її ім'я в `present` цього URL. */
  const cluster = (present: Record<string, string[]>) => {
    const seen: string[] = []
    const dbs: ApplyDatabase = {
      statement: () => Promise.reject(new Error("no statement expected")),
      transaction: (db, _end, fn) =>
        fn({
          query: async <R extends Record<string, unknown>>(
            sql: string,
            params?: unknown[]
          ) => {
            seen.push(db.url)
            const names = (params?.[0] ?? []) as string[]
            const has = present[db.url] ?? []
            if (sql.includes("pg_auth_members"))
              return names
                .filter((n) => has.includes(n))
                .map((name) => ({
                  name,
                  attributes: {},
                  memberOf: [],
                  members: [],
                  requestPath: [],
                })) as unknown as R[]
            return names
              .filter((n) => has.includes(n))
              .map((name) => ({ name })) as unknown as R[]
          },
          extract: () => Promise.reject(new Error("no extract expected")),
        }),
    }
    return { dbs, seen }
  }

  const check = async (present: Record<string, string[]>, shadow: boolean) => {
    const parse = await loadSqlParser()
    const { dbs } = cluster(present)
    return checkRoles(
      dbs,
      { url: "postgres://target" },
      shadow ? { url: "postgres://shadow" } : undefined,
      SQL,
      parse,
      "postgres"
    )
  }

  const OK = [PLATFORM_ROLES.command]

  it("passes when every named role exists on the target and on shadowBase", async () => {
    const all = [...OK, "app_writer", "simetra_user", "zeta_writer"]
    expect(
      await check({ "postgres://target": all, "postgres://shadow": all }, true)
    ).toEqual({})
  })

  it("refuses per server with one sorted list; the hint follows the origin of each role", async () => {
    const outcome = await check(
      {
        "postgres://target": [...OK, "app_writer"],
        "postgres://shadow": [
          ...OK,
          "app_writer",
          "simetra_user",
          "zeta_writer",
        ],
      },
      true
    )
    expect(outcome.refusal).toHaveLength(1)
    const [d] = outcome.refusal!
    expect(d).toMatchObject({
      code: "plan.role-missing",
      severity: "error",
      params: {
        roles: "simetra_user, zeta_writer",
        server: "target",
        providerRoles: "simetra_user",
        operatorRoles: "zeta_writer",
      },
    })
    expect(d?.message).toContain("simetra_user, zeta_writer")
    const hint = localize({ code: d!.code, params: d!.params }, "en").hint
    // Роль запиту API провайдера — `roles`, інша — оператор
    expect(hint).toContain("`simetra roles`")
    expect(hint).toContain("create simetra_user,")
    expect(hint).toContain("for zeta_writer; see docs/external-writer.md")
  })

  it("hint, operator branch alone: no `roles` advice", async () => {
    // Лише роль оператора: поради про `roles` немає
    const outcome = await check(
      {
        "postgres://target": [...OK, "simetra_user", "zeta_writer"],
      },
      false
    )
    const [d] = outcome.refusal!
    const hint = localize({ code: d!.code, params: d!.params }, "en").hint
    expect(d?.params).toMatchObject({
      roles: "app_writer",
      providerRoles: "",
      operatorRoles: "app_writer",
    })
    expect(hint).toContain("The operator creates the login and CONNECT")
    expect(hint).not.toContain("simetra roles")
  })

  it("hint, provider branch alone: no operator advice", async () => {
    const outcome = await check(
      { "postgres://target": [...OK, "app_writer", "zeta_writer"] },
      false
    )
    const [d] = outcome.refusal!
    const hint = localize({ code: d!.code, params: d!.params }, "en").hint
    expect(hint).toContain("`simetra roles`")
    expect(hint).not.toContain("external-writer")
  })

  it("refuses a role missing only on shadowBase, naming the shadow server", async () => {
    const all = [...OK, "app_writer", "simetra_user", "zeta_writer"]
    const outcome = await check(
      { "postgres://target": all, "postgres://shadow": [...OK, "app_writer"] },
      true
    )
    expect(outcome.refusal).toHaveLength(1)
    expect(outcome.refusal?.[0]?.params).toMatchObject({
      roles: "simetra_user, zeta_writer",
      server: "shadow",
    })
  })

  it("checks only the target without shadowBase", async () => {
    const outcome = await check({ "postgres://target": OK }, false)
    expect(outcome.refusal?.map((d) => d.params.server)).toEqual(["target"])
  })
})

/**
 * Фейковий кластер ролей: кожен сервер — URL, `shared` зводить кілька URL в
 * один кластер. Відповідає лише на запити `ensurePlatformRoles`.
 */
function fakeCluster(o: {
  canCreate: Record<string, boolean>
  roles?: Record<string, PlatformRoleRow[]>
  shared?: boolean
  /** Ролі, на які роль сесії має `ADMIN` (`pg_has_role`). */
  admin?: readonly string[]
  /**
   * Роль, що з'являється між фазами: `read` — до першої транзакції запису
   * (її бачить читання фази запису), `create` — разом із чужим
   * `CREATE ROLE`, тож власний падає `42710`.
   */
  appear?: { row: PlatformRoleRow; on: "read" | "create" }
  /**
   * Батько, `GRANT` якого фаза запису отримує `42501`: право відкликали
   * між фазами, хоч читання його бачило.
   */
  grantDenied?: string
}): { dbs: ApplyDatabase; writes: { url: string; sql: string }[] } {
  const roles = new Map<string, PlatformRoleRow[]>(
    Object.entries(o.roles ?? {})
  )
  const clusterOf = (url: string) => (o.shared === true ? "cluster" : url)
  const writes: { url: string; sql: string }[] = []
  let pending = o.appear
  const arrive = (key: string) => {
    if (pending === undefined) return
    roles.set(key, [...(roles.get(key) ?? []), pending.row])
    pending = undefined
  }
  const dbs: ApplyDatabase = {
    statement: () => Promise.reject(new Error("no statement expected")),
    transaction: async (db, end, fn) => {
      if (end === "commit" && pending?.on === "read") arrive(clusterOf(db.url))
      return fn({
        query: async <R extends Record<string, unknown>>(
          sql: string,
          params?: readonly unknown[]
        ) => {
          const key = clusterOf(db.url)
          const cluster = roles.get(key) ?? []
          if (sql.includes("rolcreaterole OR"))
            return [{ allowed: o.canCreate[db.url] ?? false }] as unknown as R[]
          if (sql.includes("pg_has_role"))
            return (params?.[0] as string[]).map((role) => ({
              role,
              present: cluster.some((r) => r.name === role),
              admin: o.admin?.includes(role) ?? false,
            })) as unknown as R[]
          if (sql.includes("pg_auth_members")) {
            const names = params?.[0] as string[]
            return cluster.filter((r) =>
              names.includes(r.name)
            ) as unknown as R[]
          }
          if (end !== "commit")
            throw new Error(`write in a read transaction: ${sql}`)
          writes.push({ url: db.url, sql })
          const created = /^CREATE ROLE "?([a-z0-9_]+)"?( LOGIN)?/.exec(sql)
          if (created !== null && pending?.on === "create") {
            arrive(key)
            throw new ApplyDbError("role already exists", "42710")
          }
          if (created !== null)
            roles.set(key, [
              ...cluster,
              row({
                name: created[1]!,
                attributes: { login: created[2] !== undefined },
                members: [member()],
              }),
            ])
          const granted = /^GRANT "?([a-z0-9_]+)"? TO "?([a-z0-9_]+)"?/.exec(
            sql
          )
          if (granted !== null && granted[1] === o.grantDenied)
            throw new ApplyDbError("must have admin option", "42501")
          if (granted !== null) {
            const child = cluster.find((r) => r.name === granted[2])
            child?.memberOf.push(pair(granted[1]!))
          }
          const setting =
            /^ALTER ROLE "?([a-z0-9_]+)"? SET role = '([a-z0-9_]+)'$/.exec(sql)
          if (setting !== null) {
            const login = (roles.get(key) ?? []).find(
              (r) => r.name === setting[1]
            )
            if (login !== undefined) login.roleSetting = setting[2]!
          }
          return [] as R[]
        },
        extract: () => Promise.reject(new Error("no extract expected")),
      })
    },
  }
  return { dbs, writes }
}

const TARGET = { url: "postgres://target" }
const SHADOW = { url: "postgres://shadow" }
const BOTH = [
  { server: "target" as const, db: TARGET },
  { server: "shadow" as const, db: SHADOW },
]
const NAMES = { names: [COMMAND], login: [] }
const WITH_LOGIN = { names: [COMMAND], login: LOGINS }
const CHECK_ONLY = { names: [COMMAND], login: [], checkLogin: [CHECK_RUNTIME] }

describe("ensurePlatformRoles", () => {
  it("accepts an existing SET-only login pair and never creates the login role without a provider", async () => {
    const present = fakeCluster({
      canCreate: { [TARGET.url]: true },
      roles: {
        [TARGET.url]: [
          commandWith(),
          loginRow({ memberOf: [pair(COMMAND), pair("authenticated")] }),
        ],
      },
    })
    const outcome = await ensurePlatformRoles(
      present.dbs,
      [BOTH[0]!],
      CHECK_ONLY
    )
    expect(outcome.refusal).toBeUndefined()
    expect(outcome.created.map((c) => [c.name, c.outcome])).toEqual([
      [COMMAND, "present"],
    ])

    const absent = fakeCluster({
      canCreate: { [TARGET.url]: true },
      roles: { [TARGET.url]: [row()] },
    })
    await ensurePlatformRoles(absent.dbs, [BOTH[0]!], CHECK_ONLY)
    expect(absent.writes.filter((w) => w.sql.includes(RUNTIME))).toEqual([])
  })

  it("refuses an existing login role with a parent outside the union", async () => {
    const { dbs } = fakeCluster({
      canCreate: { [TARGET.url]: true },
      roles: {
        [TARGET.url]: [
          commandWith(),
          loginRow({ memberOf: [pair(COMMAND), pair("stranger")] }),
        ],
      },
    })
    const outcome = await ensurePlatformRoles(dbs, [BOTH[0]!], CHECK_ONLY)
    expect(
      (outcome.refusal ?? []).map((d) => [d.code, d.params?.violation])
    ).toEqual([["plan.platform-role-shape", "member-of:stranger"]])
  })

  it("checks CREATEROLE on every server before creating anything", async () => {
    const { dbs, writes } = fakeCluster({
      canCreate: { [TARGET.url]: true, [SHADOW.url]: false },
    })
    const outcome = await ensurePlatformRoles(dbs, BOTH, NAMES)
    expect(outcome).toMatchObject({
      created: [],
      refusal: [
        {
          code: "roles.create-role-denied",
          params: { role: COMMAND, server: "shadow" },
        },
      ],
    })
    expect(writes).toEqual([])
  })

  it("reports a present role of the wrong shape instead of present", async () => {
    const { dbs, writes } = fakeCluster({
      canCreate: { [TARGET.url]: true },
      roles: { [TARGET.url]: [row({ attributes: { login: true } })] },
    })
    const outcome = await ensurePlatformRoles(dbs, [BOTH[0]!], NAMES)
    expect(outcome).toMatchObject({
      refusal: [
        {
          code: "plan.platform-role-shape",
          params: { server: "target", violation: "login" },
        },
      ],
    })
    expect(writes).toEqual([])
  })

  it("reports a violation of the present login role once", async () => {
    // Роль входу звіряють і виняток пари ролі команд, і повна звірка `roles`
    const { dbs } = fakeCluster({
      canCreate: { [TARGET.url]: true },
      roles: {
        [TARGET.url]: [
          commandWith(),
          loginRow({ members: [member(), member({ role: "x", set: true })] }),
        ],
      },
    })
    const outcome = await ensurePlatformRoles(dbs, [BOTH[0]!], WITH_LOGIN)
    expect(
      (outcome.refusal ?? []).map((d) => [d.code, d.params?.violation])
    ).toEqual([["plan.platform-role-shape", "member:x"]])
  })

  it("creates once when target and shadow share a cluster", async () => {
    const { dbs, writes } = fakeCluster({
      canCreate: { [TARGET.url]: true, [SHADOW.url]: true },
      shared: true,
    })
    expect(await ensurePlatformRoles(dbs, BOTH, NAMES)).toEqual({
      created: [
        { server: "target", name: COMMAND, outcome: "created" },
        { server: "shadow", name: COMMAND, outcome: "present" },
      ],
    })
    expect(writes.filter((w) => w.sql.startsWith("CREATE ROLE"))).toEqual([
      { url: TARGET.url, sql: expect.stringContaining("NOLOGIN NOINHERIT") },
    ])
  })

  it.each(["read", "create"] as const)(
    "checks the shape of a role that appeared between the phases (on %s)",
    async (on) => {
      const { dbs } = fakeCluster({
        canCreate: { [TARGET.url]: true },
        appear: { row: row({ attributes: { login: true } }), on },
      })
      expect(await ensurePlatformRoles(dbs, [BOTH[0]!], NAMES)).toMatchObject({
        refusal: [
          {
            code: "plan.platform-role-shape",
            params: { server: "target", violation: "login" },
          },
        ],
      })
    }
  )

  it("creates the login role on the target only, after the grant roles", async () => {
    const { dbs, writes } = fakeCluster({
      canCreate: { [TARGET.url]: true, [SHADOW.url]: true },
      roles: { [TARGET.url]: [row({ name: "authenticated" })] },
      admin: ["authenticated"],
    })
    expect(await ensurePlatformRoles(dbs, BOTH, WITH_LOGIN)).toEqual({
      created: [
        { server: "target", name: COMMAND, outcome: "created" },
        { server: "target", name: RUNTIME, outcome: "created" },
        { server: "shadow", name: COMMAND, outcome: "created" },
      ],
    })
    expect(
      writes.filter((w) => w.url === TARGET.url).map((w) => w.sql)
    ).toEqual(
      expect.arrayContaining([
        `CREATE ROLE ${RUNTIME} LOGIN NOINHERIT`,
        `GRANT ${COMMAND} TO ${RUNTIME} WITH INHERIT FALSE, SET TRUE`,
        `GRANT authenticated TO ${RUNTIME} WITH INHERIT FALSE, SET TRUE`,
      ])
    )
    expect(
      writes.filter((w) => w.url === SHADOW.url).map((w) => w.sql)
    ).not.toContain(`CREATE ROLE ${RUNTIME} LOGIN NOINHERIT`)
  })

  it("refuses the login role without ADMIN on a parent but still creates the grant roles", async () => {
    // Батько поза `names` без ADMIN; `COMMAND` цей виклик створює сам, тож
    // його ADMIN не перевіряється
    const { dbs, writes } = fakeCluster({
      canCreate: { [TARGET.url]: true },
      roles: { [TARGET.url]: [row({ name: "authenticated" })] },
    })
    expect(await ensurePlatformRoles(dbs, [BOTH[0]!], WITH_LOGIN)).toEqual({
      created: [{ server: "target", name: COMMAND, outcome: "created" }],
      refusal: [
        expect.objectContaining({
          code: "roles.admin-option-missing",
          params: { role: "authenticated", server: "target" },
        }),
      ],
    })
    expect(writes.map((w) => w.sql)).toContain(
      `CREATE ROLE ${COMMAND} NOLOGIN NOINHERIT`
    )
    expect(writes.filter((w) => w.sql.includes(RUNTIME))).toEqual([])
  })

  describe("the login roles of the T0 data", () => {
    const SIGNALS = PLATFORM_LOGIN_ROLES.signals
    const CONSUMER = PLATFORM_ROLES.signalConsumer
    const roles = platformRoleSet("postgres")

    it("creates the signals login role with its pair and its role setting, then finds it present", async () => {
      const { dbs, writes } = fakeCluster({
        canCreate: { [TARGET.url]: true },
        roles: {
          [TARGET.url]: [
            row({ name: "simetra_user" }),
            row({ name: "simetra_anon" }),
          ],
        },
        admin: ["simetra_user", "simetra_anon"],
      })
      expect(await ensurePlatformRoles(dbs, [BOTH[0]!], roles)).toEqual({
        created: [
          { server: "target", name: COMMAND, outcome: "created" },
          { server: "target", name: CONSUMER, outcome: "created" },
          { server: "target", name: FILES, outcome: "created" },
          { server: "target", name: RUNTIME, outcome: "created" },
          { server: "target", name: SIGNALS, outcome: "created" },
        ],
      })
      expect(writes.map((w) => w.sql)).toEqual(
        expect.arrayContaining([
          `CREATE ROLE ${CONSUMER} NOLOGIN NOINHERIT`,
          `CREATE ROLE ${SIGNALS} LOGIN NOINHERIT`,
          `GRANT ${CONSUMER} TO ${SIGNALS} WITH INHERIT FALSE, SET TRUE`,
          `ALTER ROLE ${SIGNALS} SET role = '${CONSUMER}'`,
        ])
      )
      writes.length = 0
      expect(await ensurePlatformRoles(dbs, [BOTH[0]!], roles)).toEqual({
        created: [COMMAND, CONSUMER, FILES, RUNTIME, SIGNALS].map((name) => ({
          server: "target",
          name,
          outcome: "present",
        })),
      })
      expect(writes.map((w) => w.sql)).toEqual([
        "SET LOCAL createrole_self_grant = ''",
      ])
    })

    // Брак ADMIN на батьку однієї ролі входу зупиняє лише її
    it("creates the runtime login role when the session lacks ADMIN on the consumer role only", async () => {
      const { dbs, writes } = fakeCluster({
        canCreate: { [TARGET.url]: true },
        roles: {
          [TARGET.url]: [
            row({ members: [member()] }),
            row({ name: CONSUMER, members: [member()] }),
            row({ name: "simetra_user" }),
            row({ name: "simetra_anon" }),
          ],
        },
        admin: [COMMAND, "simetra_user", "simetra_anon"],
      })
      expect(await ensurePlatformRoles(dbs, [BOTH[0]!], roles)).toEqual({
        created: [
          { server: "target", name: COMMAND, outcome: "present" },
          { server: "target", name: CONSUMER, outcome: "present" },
          { server: "target", name: FILES, outcome: "created" },
          { server: "target", name: RUNTIME, outcome: "created" },
        ],
        refusal: [
          expect.objectContaining({
            code: "roles.admin-option-missing",
            params: { role: CONSUMER, server: "target" },
          }),
        ],
      })
      expect(writes.map((w) => w.sql)).toContain(
        `CREATE ROLE ${RUNTIME} LOGIN NOINHERIT`
      )
      expect(writes.filter((w) => w.sql.includes(SIGNALS))).toEqual([])
    })

    it("refuses a present signals login role without its role setting and writes nothing", async () => {
      const { dbs, writes } = fakeCluster({
        canCreate: { [TARGET.url]: true },
        roles: {
          [TARGET.url]: [
            row({
              name: CONSUMER,
              members: [
                member(),
                member({
                  role: SIGNALS,
                  admin: false,
                  set: true,
                  manager: false,
                }),
              ],
            }),
            row({
              name: SIGNALS,
              attributes: { login: true },
              memberOf: [pair(CONSUMER)],
              members: [member()],
            }),
          ],
        },
      })
      const outcome = await ensurePlatformRoles(dbs, [BOTH[0]!], {
        names: [CONSUMER],
        login: roles.login.filter((l) => l.name === SIGNALS),
      })
      expect(
        (outcome.refusal ?? []).map((d) => [
          d.params?.role,
          d.params?.violation,
        ])
      ).toEqual([[SIGNALS, "setting:role"]])
      expect(writes).toEqual([])
    })
  })

  it("refuses the login role when a parent the call does not create is absent", async () => {
    const { dbs, writes } = fakeCluster({ canCreate: { [TARGET.url]: true } })
    expect(
      await ensurePlatformRoles(dbs, [BOTH[0]!], WITH_LOGIN)
    ).toMatchObject({
      refusal: [
        {
          code: "roles.admin-option-missing",
          params: { role: "authenticated" },
        },
      ],
    })
    expect(writes.filter((w) => w.sql.includes(RUNTIME))).toEqual([])
  })

  it("checks ADMIN on a present grant role that is a parent of the login role", async () => {
    const { dbs, writes } = fakeCluster({
      canCreate: { [TARGET.url]: true },
      roles: {
        [TARGET.url]: [
          row({ members: [member()] }),
          row({ name: "authenticated" }),
        ],
      },
      admin: ["authenticated"],
    })
    expect(await ensurePlatformRoles(dbs, [BOTH[0]!], WITH_LOGIN)).toEqual({
      created: [{ server: "target", name: COMMAND, outcome: "present" }],
      refusal: [
        expect.objectContaining({
          code: "roles.admin-option-missing",
          params: { role: COMMAND, server: "target" },
        }),
      ],
    })
    expect(writes.filter((w) => w.sql.includes(RUNTIME))).toEqual([])
  })

  it("refuses an absent login role without CREATEROLE", async () => {
    const { dbs, writes } = fakeCluster({
      canCreate: { [TARGET.url]: false },
      roles: { [TARGET.url]: [row({ members: [member()] })] },
      admin: [COMMAND, "authenticated"],
    })
    expect(
      await ensurePlatformRoles(dbs, [BOTH[0]!], WITH_LOGIN)
    ).toMatchObject({
      refusal: [
        {
          code: "roles.create-role-denied",
          params: { role: RUNTIME, server: "target" },
        },
      ],
    })
    expect(writes).toEqual([])
  })

  // Доповнення наявної ролі входу: справжня форма й право — у DB-тесті
  // roles-upgrade; тут — рішення над рядками каталогу
  describe("an existing login role without a membership of its profile", () => {
    const AUTH_PAIR = `GRANT authenticated TO ${RUNTIME} WITH INHERIT FALSE, SET TRUE`
    const lacking = (over: Parameters<typeof loginRow>[0] = {}) =>
      fakeCluster({
        canCreate: { [TARGET.url]: true },
        roles: {
          [TARGET.url]: [
            commandWith(),
            row({ name: "authenticated" }),
            loginRow({ memberOf: [pair(COMMAND)], ...over }),
          ],
        },
        admin: ["authenticated"],
      })
    const violations = (
      outcome: Awaited<ReturnType<typeof ensurePlatformRoles>>
    ) => (outcome.refusal ?? []).map((d) => [d.code, d.params?.violation])

    it("adds the missing pair, names it, and adds nothing on a second run", async () => {
      const { dbs, writes } = lacking()
      expect(await ensurePlatformRoles(dbs, [BOTH[0]!], WITH_LOGIN)).toEqual({
        created: [
          { server: "target", name: COMMAND, outcome: "present" },
          {
            server: "target",
            name: RUNTIME,
            outcome: "present",
            added: ["authenticated"],
          },
        ],
      })
      expect(writes.map((w) => w.sql)).toEqual([
        "SET LOCAL createrole_self_grant = ''",
        "SAVEPOINT platform_membership",
        AUTH_PAIR,
        "RELEASE SAVEPOINT platform_membership",
      ])
      writes.length = 0
      expect(await ensurePlatformRoles(dbs, [BOTH[0]!], WITH_LOGIN)).toEqual({
        created: [
          { server: "target", name: COMMAND, outcome: "present" },
          { server: "target", name: RUNTIME, outcome: "present" },
        ],
      })
      expect(writes.map((w) => w.sql)).toEqual([
        "SET LOCAL createrole_self_grant = ''",
      ])
    })

    it.each([
      {
        case: "INHERIT TRUE on a present parent",
        memberOf: [pair(COMMAND, { inherit: true })],
        violation: `membership-option:${COMMAND}`,
      },
      {
        case: "ADMIN on a present parent",
        memberOf: [pair(COMMAND, { admin: true })],
        violation: `membership-option:${COMMAND}`,
      },
      {
        case: "a parent outside its profile",
        memberOf: [pair(COMMAND), pair("stranger")],
        violation: "member-of:stranger",
      },
      {
        case: "a login attribute out of shape",
        memberOf: [pair(COMMAND)],
        attributes: { inherit: true },
        violation: "inherit",
      },
    ])(
      "refuses $case instead of adding the missing pair",
      async ({ memberOf, attributes, violation }) => {
        const { dbs, writes } = lacking({ memberOf, attributes })
        const outcome = await ensurePlatformRoles(dbs, [BOTH[0]!], WITH_LOGIN)
        expect(outcome.created).toEqual([])
        expect(violations(outcome)).toEqual([
          ["plan.platform-role-shape", violation],
        ])
        expect(writes).toEqual([])
      }
    )

    it("refuses with the exact GRANT when the session lacks ADMIN on the parent", async () => {
      const { dbs, writes } = fakeCluster({
        canCreate: { [TARGET.url]: true },
        roles: {
          [TARGET.url]: [
            commandWith(),
            row({ name: "authenticated" }),
            loginRow({ memberOf: [pair(COMMAND)] }),
          ],
        },
      })
      expect(await ensurePlatformRoles(dbs, [BOTH[0]!], WITH_LOGIN)).toEqual({
        created: [{ server: "target", name: COMMAND, outcome: "present" }],
        refusal: [
          expect.objectContaining({
            code: "roles.membership-grant-denied",
            params: {
              role: RUNTIME,
              parent: "authenticated",
              server: "target",
              statement: AUTH_PAIR,
            },
          }),
        ],
      })
      expect(writes.filter((w) => w.sql.includes(RUNTIME))).toEqual([])
    })

    it("refuses with the exact GRANT when the grant fails between the phases", async () => {
      const { dbs } = fakeCluster({
        canCreate: { [TARGET.url]: true },
        roles: {
          [TARGET.url]: [
            commandWith(),
            row({ name: "authenticated" }),
            loginRow({ memberOf: [pair(COMMAND)] }),
          ],
        },
        admin: ["authenticated"],
        grantDenied: "authenticated",
      })
      expect(await ensurePlatformRoles(dbs, [BOTH[0]!], WITH_LOGIN)).toEqual({
        created: [
          { server: "target", name: COMMAND, outcome: "present" },
          { server: "target", name: RUNTIME, outcome: "present" },
        ],
        refusal: [
          expect.objectContaining({
            code: "roles.membership-grant-denied",
            params: expect.objectContaining({ statement: AUTH_PAIR }),
          }),
        ],
      })
    })

    it("never adds a membership to a check-only login role", async () => {
      const { dbs, writes } = lacking()
      expect(await ensurePlatformRoles(dbs, [BOTH[0]!], CHECK_ONLY)).toEqual({
        created: [{ server: "target", name: COMMAND, outcome: "present" }],
      })
      expect(writes.filter((w) => w.sql.includes(RUNTIME))).toEqual([])
    })
  })
})
