import { readFileSync } from "node:fs"
import pg from "pg"
import {
  PROVIDER_API_ROLES,
  PROVIDER_IDENTITY_SOURCES,
  PROVIDER_LOGIN_ROLES,
  PROVIDER_OWNER_ROLES,
  RIGHTS_MAINTENANCE_SETTING,
  SESSION_CLAIMS_SETTING,
} from "simetra/model"
import { afterEach, describe, expect, it, vi } from "vitest"
import { signUp } from "./auth"
import {
  asRole,
  asSessionLogin,
  asStackSuperuser,
  claimsFor,
  expectClientRole,
  isRunTag,
  loginUrl,
  newRunTag,
  RUN_TAG_ENV,
  runObjectPatterns,
  runObjectStatementPattern,
  runTag,
  runTagOf,
  SHADOW_PREFIX,
  shadowAgeMinutes,
  shadowSuffix,
  testDatabaseName,
  testDatabaseUrl,
  testPoolerUrl,
  testUrlOverrideSet,
  rollbackChecked,
  setLocalSetting,
  type SwitchClient,
  testOwnerLoginUrl,
  testRoleFor,
  testRoleName,
  testSuperuserUrl,
  trackClient,
  useTestHooks,
  withRollback,
  withSessionOptions,
} from "./connection"
import { PROVIDER_ENV, profileStack } from "./profile"

describe("shadowAgeMinutes", () => {
  const NOW = Date.UTC(2026, 9, 14, 12, 0, 0)

  it("reads the age in minutes from the base36 millisecond stamp", () => {
    const created = NOW - 90 * 60_000
    expect(
      shadowAgeMinutes(`${SHADOW_PREFIX}${created.toString(36)}_x`, NOW)
    ).toBeCloseTo(90, 5)
  })

  it("treats a name of another shape as unknown, not as old", () => {
    expect(shadowAgeMinutes("pgdelta_shadow_zz")).toBeUndefined()
    expect(shadowAgeMinutes("other")).toBeUndefined()
  })
})

describe("connection.ts weight", () => {
  // globalSetup і прибиральник вантажать цей модуль у головному процесі та в
  // spawnSync, тож він має лишатися легким
  it("imports nothing from the package sources", () => {
    const source = readFileSync(
      new URL("./connection.ts", import.meta.url),
      "utf8"
    )
    expect(source).not.toMatch(/from\s+"\.\.\/\.\.\/src/)
  })
})

describe("run tag names", () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("generates a tag of 6 chars [0-9a-z]", () => {
    expect(newRunTag()).toMatch(/^[0-9a-z]{6}$/)
  })

  it("refuses to work without the tag set by the stack-guard", () => {
    vi.stubEnv(RUN_TAG_ENV, "")
    delete process.env[RUN_TAG_ENV]
    expect(() => runTag()).toThrow(/stack-guard/)
  })

  it("builds role names from the label and the tag", () => {
    vi.stubEnv(RUN_TAG_ENV, "abc123")
    expect(testRoleName("build_plan_owner")).toBe(
      "simetra_build_plan_owner_abc123"
    )
    expect(() => testRoleName("Bad-Label")).toThrow()
  })

  it("matches own names with the run patterns", () => {
    vi.stubEnv(RUN_TAG_ENV, "abc123")
    const { databases, roles } = runObjectPatterns("abc123")
    expect(testDatabaseName("copy")).toMatch(databases)
    expect(SHADOW_PREFIX + shadowSuffix()).toMatch(databases)
    expect(testRoleName("x")).toMatch(roles)
  })

  it("reads the shadow age from the tagged name", () => {
    vi.stubEnv(RUN_TAG_ENV, "abc123")
    expect(shadowAgeMinutes(SHADOW_PREFIX + shadowSuffix())).toBeLessThan(1)
  })

  it("does not match foreign names", () => {
    const { databases, roles } = runObjectPatterns("abc123")
    for (const name of [
      "pgdelta_shadow_mv9rieqo_6uepn5",
      "metahub_copy",
      "metahub_copy_rehearsal",
      "p3_3_spike_a",
      "simetra_build_plan_owner",
      "simetra_copy_zzz999_k3j2h1",
      "postgres",
    ]) {
      expect(name).not.toMatch(databases)
      expect(name).not.toMatch(roles)
    }
  })
})

describe("runObjectStatementPattern", () => {
  const statement = runObjectStatementPattern("abc123")

  it("matches statements that create the run's objects", () => {
    for (const sql of [
      'CREATE DATABASE "simetra_copy_abc123_k3j2h1" TEMPLATE x',
      'create database "pgdelta_shadow_mv9rieqo_abc123_6uepn5" template template0',
      "CREATE ROLE simetra_x_abc123 nologin",
      "CREATE ROLE simetra_x_abc123",
    ])
      expect(sql).toMatch(statement)
  })

  it("does not match another run's or untagged names", () => {
    for (const sql of [
      'CREATE DATABASE "simetra_copy_zzz999_k3j2h1" TEMPLATE x',
      'create database "pgdelta_shadow_mv9rieqo_zzz999_6uepn5" template template0',
      "CREATE ROLE simetra_x_zzz999 nologin",
      'CREATE DATABASE "pgdelta_shadow_mv9rieqo_6uepn5"',
      "CREATE ROLE simetra_build_plan_owner",
      "CREATE ROLE simetra_x_abc1234 nologin",
      'CREATE DATABASE "metahub_copy" TEMPLATE x',
      "DROP DATABASE simetra_copy_abc123_k3j2h1",
    ])
      expect(sql).not.toMatch(statement)
  })
})

describe("runTagOf", () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("reads the tag from the run's own databases, shadows and roles", () => {
    vi.stubEnv(RUN_TAG_ENV, "abc123")
    expect(runTagOf("database", testDatabaseName("copy"))).toBe("abc123")
    expect(runTagOf("database", testDatabaseName("build_plan_owner"))).toBe(
      "abc123"
    )
    expect(runTagOf("database", SHADOW_PREFIX + shadowSuffix())).toBe("abc123")
    expect(runTagOf("role", testRoleName("build_plan_owner"))).toBe("abc123")
  })

  it("agrees with the run patterns of the tag it returns", () => {
    vi.stubEnv(RUN_TAG_ENV, "zz9zz9")
    const { databases, roles } = runObjectPatterns("zz9zz9")
    for (const name of [testDatabaseName("x"), SHADOW_PREFIX + shadowSuffix()])
      expect(runTagOf("database", name) !== undefined).toBe(
        databases.test(name)
      )
    expect(runTagOf("role", testRoleName("x"))).toBe("zz9zz9")
    expect(testRoleName("x")).toMatch(roles)
  })

  it("finds no tag in untagged names", () => {
    for (const name of [
      "pgdelta_shadow_mv9rieqo_6uepn5",
      "metahub_copy",
      "metahub_copy_rehearsal",
      "p3_3_spike_a",
      "simetra_build_plan_owner",
      "postgres",
    ]) {
      expect(runTagOf("database", name)).toBeUndefined()
      expect(runTagOf("role", name)).toBeUndefined()
    }
  })

  it("reads a name by the shape of its own catalog", () => {
    // Ім'я ролі — без випадкового хвоста бази, тож як база воно не тегове
    expect(runTagOf("database", "simetra_x_abc123")).toBeUndefined()
    expect(runTagOf("database", "simetra_copy_abc123_k3j2h1")).toBe("abc123")
  })
})

describe("isRunTag", () => {
  it("accepts only 6 characters [0-9a-z]", () => {
    expect(isRunTag(newRunTag())).toBe(true)
    for (const value of ["", "abc12", "abc1234", "ABC123", "abc.12", ".*"])
      expect(isRunTag(value)).toBe(false)
  })
})

describe("testUrlOverrideSet (Р-POOL-7)", () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  const NAMES = [
    "SIMETRA_TEST_DATABASE_URL",
    "SIMETRA_TEST_POOLER_URL",
    "SIMETRA_TEST_SUPERUSER_URL",
  ]

  it("is false when no override is set, empty counts as unset", () => {
    for (const name of NAMES) vi.stubEnv(name, undefined)
    expect(testUrlOverrideSet()).toBe(false)
    for (const name of NAMES) vi.stubEnv(name, "")
    expect(testUrlOverrideSet()).toBe(false)
  })

  it.each(NAMES)("is true when only %s is set", (name) => {
    for (const other of NAMES) vi.stubEnv(other, undefined)
    vi.stubEnv(name, "postgresql://x@127.0.0.1:1/db")
    expect(testUrlOverrideSet()).toBe(true)
  })

  it("reads the env it is given", () => {
    expect(testUrlOverrideSet({ SIMETRA_TEST_DATABASE_URL: "x" })).toBe(true)
    expect(testUrlOverrideSet({})).toBe(false)
  })
})

describe("stack addresses by profile", () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("takes the defaults from the profile", () => {
    vi.stubEnv(PROVIDER_ENV, "postgres")
    vi.stubEnv("SIMETRA_TEST_DATABASE_URL", "")
    vi.stubEnv("SIMETRA_TEST_SUPERUSER_URL", "")
    delete process.env.SIMETRA_TEST_DATABASE_URL
    delete process.env.SIMETRA_TEST_SUPERUSER_URL
    expect(testDatabaseUrl()).toBe(profileStack("postgres").databaseUrl)
    expect(testSuperuserUrl()).toBe(profileStack("postgres").superuserUrl)
  })

  it("the default addresses follow SIMETRA_STACK on each call", () => {
    vi.stubEnv(PROVIDER_ENV, "postgres")
    vi.stubEnv("SIMETRA_TEST_DATABASE_URL", "")
    vi.stubEnv("SIMETRA_TEST_SUPERUSER_URL", "")
    delete process.env.SIMETRA_TEST_DATABASE_URL
    delete process.env.SIMETRA_TEST_SUPERUSER_URL
    vi.stubEnv("SIMETRA_STACK", "2")
    expect(new URL(testDatabaseUrl()).port).toBe("54432")
    expect(new URL(testSuperuserUrl()).port).toBe("54432")
  })

  it("refuses a pooler address on a profile without a pooler", () => {
    vi.stubEnv(PROVIDER_ENV, "postgres")
    vi.stubEnv("SIMETRA_TEST_POOLER_URL", "")
    delete process.env.SIMETRA_TEST_POOLER_URL
    expect(() => testPoolerUrl()).toThrow(/no pooler/)
  })

  it("lets SIMETRA_TEST_* variables override the profile", () => {
    vi.stubEnv(PROVIDER_ENV, "postgres")
    vi.stubEnv("SIMETRA_TEST_DATABASE_URL", "postgresql://a@h/db")
    vi.stubEnv("SIMETRA_TEST_SUPERUSER_URL", "postgresql://b@h/db")
    vi.stubEnv("SIMETRA_TEST_POOLER_URL", "postgresql://c@h/db")
    expect(testDatabaseUrl()).toBe("postgresql://a@h/db")
    expect(testSuperuserUrl()).toBe("postgresql://b@h/db")
    expect(testPoolerUrl()).toBe("postgresql://c@h/db")
  })
})

/**
 * Підставний клієнт: записує оператори з параметрами й відповідає рядками
 * `answer`; стан транзакції — `tx`.
 */
function fakeClient(
  answer: (sql: string) => Record<string, unknown>[] = () => [],
  tx: () => string | null = () => "T"
): SwitchClient & { sql: string[] } {
  const sql: string[] = []
  return {
    sql,
    getTransactionStatus: tx,
    query: async <R>(text: string, params?: unknown[]) => {
      sql.push(
        params === undefined ? text : `${text} ${JSON.stringify(params)}`
      )
      return { rows: answer(text) as R[] }
    },
  }
}

describe("login and session options of a URL", () => {
  const tests = profileStack("postgres").databaseUrl

  it("loginUrl drops the options parameter and sets the login", () => {
    const url = new URL(loginUrl(tests, "simetra_auth", "p@ss"))
    expect(url.searchParams.has("options")).toBe(false)
    expect(url.username).toBe("simetra_auth")
    expect(decodeURIComponent(url.password)).toBe("p@ss")
    expect(url.pathname).toBe("/simetra")
  })

  it("withSessionOptions keeps -c role= and appends the extra settings", () => {
    const url = new URL(withSessionOptions(tests, "-c bytea_output=escape"))
    expect(url.searchParams.getAll("options")).toEqual([
      `-c role=${PROVIDER_OWNER_ROLES.postgres} -c bytea_output=escape`,
    ])
    const plain = new URL(
      withSessionOptions("postgresql://u@h/db", "-c jit=off")
    )
    expect(plain.searchParams.getAll("options")).toEqual(["-c jit=off"])
  })

  // У pg-connection-string перемагає останній параметр, і роль губиться
  it("withSessionOptions refuses a URL with two options parameters", () => {
    expect(() =>
      withSessionOptions(`${tests}&options=-c%20jit%3Doff`, "-c x=y")
    ).toThrow(/several options/)
  })
})

describe("testOwnerLoginUrl", () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("postgres: a direct login of the owner, without options", () => {
    vi.stubEnv(PROVIDER_ENV, "postgres")
    vi.stubEnv("SIMETRA_TEST_DATABASE_URL", "")
    delete process.env.SIMETRA_TEST_DATABASE_URL
    const url = new URL(testOwnerLoginUrl())
    expect(url.username).toBe(PROVIDER_OWNER_ROLES.postgres)
    expect(url.password).not.toBe("")
    expect(url.searchParams.has("options")).toBe(false)
    expect(url.pathname).toBe("/simetra")
  })

  it("supabase: the owner is the login, so it is the test URL itself", () => {
    vi.stubEnv(PROVIDER_ENV, "supabase")
    expect(testOwnerLoginUrl()).toBe(testDatabaseUrl())
  })
})

describe("role switch helpers", () => {
  const roles = (sql: string): Record<string, unknown>[] =>
    sql.startsWith("SELECT session_user")
      ? [{ session: "postgres", role: "simetra_command", path: "public" }]
      : sql.startsWith("SELECT current_user")
        ? [{ role: "simetra_command", path: '"$user", public' }]
        : []

  it("asStackSuperuser restores the previous role and search_path before RELEASE", async () => {
    const client = fakeClient(roles)
    expect(await asStackSuperuser(client, async () => 7)).toBe(7)
    expect(client.sql).toEqual([
      "SAVEPOINT stack_superuser",
      "SELECT current_user AS role, current_setting('search_path') AS path",
      "SET LOCAL ROLE NONE",
      "SET LOCAL search_path = pg_catalog, pg_temp",
      `SELECT set_config('role', $1, true), set_config('search_path', $2, true) ["simetra_command","\\"$user\\", public"]`,
      "RELEASE SAVEPOINT stack_superuser",
    ])
  })

  it("asStackSuperuser rolls the savepoint back and rethrows on failure", async () => {
    const client = fakeClient(roles)
    await expect(
      asStackSuperuser(client, () => Promise.reject(new Error("boom")))
    ).rejects.toThrow("boom")
    expect(client.sql.slice(-1)).toEqual([
      "ROLLBACK TO SAVEPOINT stack_superuser",
    ])
  })

  it("the helpers refuse to run outside a transaction", async () => {
    const client = fakeClient(roles, () => "I")
    await expect(asStackSuperuser(client, async () => 1)).rejects.toThrow(
      /only inside a transaction/
    )
    await expect(
      asSessionLogin(client, "simetra_owner", async () => 1)
    ).rejects.toThrow(/only inside a transaction/)
    expect(client.sql).toEqual([])
  })

  // Відновлюється попередня роль (тут — команд), а не роль власника: інакше
  // решта транзакції йшла б від власника з BYPASSRLS
  it.each<[string, () => Promise<number>]>([
    ["success", async (): Promise<number> => 1],
    ["failure", (): Promise<number> => Promise.reject(new Error("boom"))],
  ])(
    "asSessionLogin restores the previous session_user, current_user and search_path on %s",
    async (_path, fn) => {
      const client = fakeClient(roles)
      const run = asSessionLogin(client, "simetra_owner", fn)
      if (_path === "failure") await expect(run).rejects.toThrow("boom")
      else expect(await run).toBe(1)
      const restore = [
        "SET LOCAL SESSION AUTHORIZATION postgres",
        "SET LOCAL ROLE simetra_command",
        `SELECT set_config('search_path', $1, true) ["public"]`,
      ]
      expect(client.sql).toEqual([
        "SAVEPOINT session_login",
        "SELECT session_user AS session, current_user AS role, current_setting('search_path') AS path",
        "SET LOCAL SESSION AUTHORIZATION simetra_owner",
        ...(_path === "success"
          ? [...restore, "RELEASE SAVEPOINT session_login"]
          : ["ROLLBACK TO SAVEPOINT session_login", ...restore]),
      ])
    }
  )

  it("setLocalSetting sets a named platform setting for the transaction", async () => {
    const client = fakeClient()
    await setLocalSetting(client, SESSION_CLAIMS_SETTING, "{}")
    await setLocalSetting(client, RIGHTS_MAINTENANCE_SETTING, "on")
    expect(client.sql).toEqual([
      `SELECT set_config($1, $2, true) ["${SESSION_CLAIMS_SETTING}","{}"]`,
      `SELECT set_config($1, $2, true) ["${RIGHTS_MAINTENANCE_SETTING}","on"]`,
    ])
  })
})

describe("role drift checks", () => {
  const owner = { role: "simetra_owner", superuser: false }

  // Підставний клієнт перевірок `withRollback`: `superuser` — чи поточна роль
  // до відкату суперкористувач, `after` — роль після відкату
  const rollbackClient = (o: {
    superuser?: boolean | "aborted"
    after?: string
  }) =>
    fakeClient((sql) => {
      if (sql.startsWith("SELECT NOT rolsuper")) {
        if (o.superuser === "aborted")
          throw new Error("current transaction is aborted")
        return [{ ok: o.superuser !== true }]
      }
      if (sql.startsWith("SELECT current_user"))
        return [{ role: o.after ?? "simetra_owner" }]
      return []
    })

  it("a legal request or command role until the end of the transaction passes", async () => {
    const client = rollbackClient({ superuser: false })
    expect(await rollbackChecked(client, owner)).toBeNull()
    expect(client.sql).toContain("ROLLBACK")
  })

  it("a superuser before ROLLBACK is a drift", async () => {
    expect(
      await rollbackChecked(rollbackClient({ superuser: true }), owner)
    ).toMatch(/ends as a superuser/)
  })

  it("a role other than the start one after ROLLBACK is a drift", async () => {
    expect(
      await rollbackChecked(rollbackClient({ after: "postgres" }), owner)
    ).toMatch(/after ROLLBACK the client runs as postgres/)
  })

  // Помилка перевірки в перерваній транзакції не підміняє першопричину
  it("swallows the check error of an aborted transaction", async () => {
    expect(
      await rollbackChecked(rollbackClient({ superuser: "aborted" }), owner)
    ).toBeNull()
  })

  it("a client started as a superuser is not checked before ROLLBACK", async () => {
    const client = rollbackClient({ superuser: true, after: "postgres" })
    expect(
      await rollbackChecked(client, { role: "postgres", superuser: true })
    ).toBeNull()
    expect(client.sql.some((sql) => sql.startsWith("SELECT NOT"))).toBe(false)
  })

  it("a helper client left as another role outside a transaction fails the check", async () => {
    const left = fakeClient(
      () => [{ role: "postgres" }],
      () => "I"
    )
    await expect(expectClientRole(left, "simetra_owner")).rejects.toThrow(
      /left as postgres outside a transaction/
    )
  })

  it("a helper client inside a transaction is skipped", async () => {
    const busy = fakeClient(
      () => [{ role: "simetra_command" }],
      () => "T"
    )
    await expect(expectClientRole(busy, "simetra_owner")).resolves.toBe(
      undefined
    )
    expect(busy.sql).toEqual([])
  })
})

describe("withRollback", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  // Підставний `pg.Client`: стартова роль — власник, а перед відкатом поточна
  // роль — суперкористувач (дрейф)
  const driftingClient = (): string[] => {
    const sql: string[] = []
    vi.spyOn(pg.Client.prototype, "connect").mockResolvedValue(undefined)
    vi.spyOn(pg.Client.prototype, "end").mockResolvedValue(undefined)
    vi.spyOn(pg.Client.prototype, "query").mockImplementation((async (
      text: string
    ) => {
      sql.push(text)
      if (text.startsWith("SELECT current_user AS role, rolsuper"))
        return { rows: [{ role: "simetra_owner", superuser: false }] }
      if (text.startsWith("SELECT NOT rolsuper"))
        return { rows: [{ ok: false }] }
      if (text.startsWith("SELECT current_user"))
        return { rows: [{ role: "simetra_owner" }] }
      return { rows: [] }
    }) as never)
    return sql
  }

  it("fails a successful fn whose transaction ends as a superuser", async () => {
    const sql = driftingClient()
    await expect(
      withRollback(async () => 1, "postgresql://u@h/db")
    ).rejects.toThrow(/ends as a superuser/)
    expect(sql).toContain("ROLLBACK")
  })

  it("rethrows the error of a failed fn, not the drift", async () => {
    driftingClient()
    await expect(
      withRollback(
        () => Promise.reject(new Error("root cause")),
        "postgresql://u@h/db"
      )
    ).rejects.toThrow("root cause")
  })
})

describe("trackClient", () => {
  afterEach(() => {
    useTestHooks({ current: () => undefined, onFinished: () => undefined })
  })

  // Регресія з двох тестів: перший лишає сесійну роль на клієнті хелпера, і
  // падати має саме він — перевірка реєструється в тесті, що відкрив клієнт
  it("binds the check to the sequential test that opened the client", async () => {
    let role = "simetra_owner"
    const checks: (() => Promise<void>)[] = []
    useTestHooks({
      current: () => ({ concurrent: false }),
      onFinished: (check) => checks.push(check),
    })
    const client = fakeClient(
      () => [{ role }],
      () => "I"
    )
    await trackClient(
      Object.assign(client, { once: () => client }) as unknown as pg.Client
    )
    expect(checks).toHaveLength(1)
    role = "postgres"
    await expect(checks[0]!()).rejects.toThrow(/left as postgres/)
  })

  it("does not bind a client of a concurrent test", async () => {
    const checks: (() => Promise<void>)[] = []
    useTestHooks({
      current: () => ({ concurrent: true }),
      onFinished: (check) => checks.push(check),
    })
    const client = fakeClient(
      () => [{ role: "simetra_owner" }],
      () => "I"
    )
    await trackClient(
      Object.assign(client, { once: () => client }) as unknown as pg.Client
    )
    expect(checks).toEqual([])
  })
})

describe("request roles of the run profile", () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it.each(["supabase", "postgres"] as const)(
    "%s: testRoleFor reads PROVIDER_API_ROLES of the profile",
    (provider) => {
      vi.stubEnv(PROVIDER_ENV, provider)
      for (const purpose of ["user", "anonymous", "service"] as const)
        expect(testRoleFor(purpose)).toBe(PROVIDER_API_ROLES[provider][purpose])
    }
  )

  it("supabase: claims carry the role name, as PostgREST reads it", () => {
    vi.stubEnv(PROVIDER_ENV, "supabase")
    expect(claimsFor("user", "u1")).toEqual({
      sub: "u1",
      role: PROVIDER_API_ROLES.supabase.user,
    })
    expect(claimsFor("anonymous")).toEqual({
      role: PROVIDER_API_ROLES.supabase.anonymous,
    })
    expect(claimsFor("service")).toEqual({
      role: PROVIDER_API_ROLES.supabase.service,
    })
  })

  // `docs/architecture/host-template.md` «Сесія й claims»: роль ставить
  // сервер, а не claim
  it("postgres: claims carry sub and is_anonymous, no role", () => {
    vi.stubEnv(PROVIDER_ENV, "postgres")
    expect(claimsFor("user", "u1")).toEqual({ sub: "u1", is_anonymous: false })
    expect(claimsFor("anonymous")).toEqual({ is_anonymous: true })
    expect(() => claimsFor("service")).toThrow(
      "no service role in postgres profile"
    )
  })

  it("postgres: asRole of the service purpose refuses before any statement", async () => {
    vi.stubEnv(PROVIDER_ENV, "postgres")
    const client = fakeClient()
    await expect(asRole(client, "service", {})).rejects.toThrow(
      "no service role in postgres profile"
    )
    expect(client.sql).toEqual([])
  })

  it("asRole sets the claims, switches the role and checks it", async () => {
    vi.stubEnv(PROVIDER_ENV, "postgres")
    const client = fakeClient(() => [
      { role: PROVIDER_API_ROLES.postgres.user },
    ])
    await asRole(client, "user", { sub: "u1" })
    expect(client.sql).toEqual([
      `SELECT set_config($1, $2, true) ["${SESSION_CLAIMS_SETTING}","{\\"sub\\":\\"u1\\"}"]`,
      `SET LOCAL ROLE ${PROVIDER_API_ROLES.postgres.user}`,
      "SELECT current_user AS role",
    ])
  })

  // Поза транзакцією `SET LOCAL` — лише WARNING: запит пішов би від власника
  it("asRole throws when the role did not switch", async () => {
    vi.stubEnv(PROVIDER_ENV, "supabase")
    const client = fakeClient(() => [{ role: "postgres" }])
    await expect(asRole(client, "user", {})).rejects.toThrow(
      /runs as postgres, not authenticated/
    )
  })
})

describe("signUp on the postgres profile", () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  const auth = PROVIDER_LOGIN_ROLES.postgres[0]!
  const { schema, name } = PROVIDER_IDENTITY_SOURCES.postgres.table
  const caller = (sql: string): Record<string, unknown>[] =>
    sql.startsWith("SELECT session_user")
      ? [{ session: "simetra_owner", role: "simetra_command" }]
      : sql.startsWith("INSERT")
        ? [{ id: "11111111-1111-4111-8111-111111111111" }]
        : []

  it.each<[string, Record<string, unknown>]>([
    ["email", { email: null }],
    ["phone", { phone: "+380" }],
    ["meta", { meta: { name: "x" } }],
  ])(
    "refuses %s, which Better Auth cannot hold, before any statement",
    async (field, account) => {
      vi.stubEnv(PROVIDER_ENV, "postgres")
      const client = fakeClient(caller)
      await expect(signUp(client, account)).rejects.toThrow(field)
      expect(client.sql).toEqual([])
    }
  )

  // Відновлюється стан викликача (тут — роль команд під входом власника), а
  // не суперкористувач входу: інакше решта засіву йшла б суперкористувачем
  it.each(["success", "failure"] as const)(
    "inserts as the auth login and restores the caller's session_user and current_user on %s",
    async (path) => {
      vi.stubEnv(PROVIDER_ENV, "postgres")
      const client = fakeClient((sql) => {
        if (path === "failure" && sql.startsWith("INSERT"))
          throw new Error("duplicate email")
        return caller(sql)
      })
      const run = signUp(client, { email: "a@example.test" })
      if (path === "failure") await expect(run).rejects.toThrow("duplicate")
      else expect(await run).toBe("11111111-1111-4111-8111-111111111111")
      const restore = [
        "SET LOCAL SESSION AUTHORIZATION simetra_owner",
        "SET LOCAL ROLE simetra_command",
      ]
      expect(client.sql.map((sql) => sql.split("\n")[0]!)).toEqual([
        "SAVEPOINT sign_up",
        "SELECT session_user AS session, current_user AS role",
        "SET LOCAL SESSION AUTHORIZATION DEFAULT",
        `SET LOCAL ROLE ${auth}`,
        `INSERT INTO ${schema}."${name}" (id, name, email, "emailVerified", "createdAt", "updatedAt", "isAnonymous")`,
        ...(path === "success"
          ? [...restore, "RELEASE SAVEPOINT sign_up"]
          : ["ROLLBACK TO SAVEPOINT sign_up", ...restore]),
      ])
    }
  )
})
