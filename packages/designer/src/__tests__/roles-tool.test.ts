import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { compile } from "simetra/compiler"
import { PLATFORM_LOGIN_ROLES, PLATFORM_ROLES } from "simetra/model"
import {
  platformRoleSet,
  postgresClusterSet,
  type ApplyDatabase,
} from "simetra/schema"
import { describe, expect, it } from "vitest"
import { renderResult } from "../cli/render"
import { toolByName } from "../tools/catalog"
import {
  clusterRoles,
  DEV_PASSWORD_VARIABLES,
  devPasswordsFrom,
  projectRoleSet,
  runRoles,
  type RolesData,
} from "../tools/roles-tool"
import { project, useTmpProjects } from "./helpers/catalog"

useTmpProjects()

const RUNTIME = PLATFORM_LOGIN_ROLES.runtime
const SIGNALS = PLATFORM_LOGIN_ROLES.signals

async function emptyDir(): Promise<{ dir: string; dispose(): Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "simetra-roles-"))
  return { dir, dispose: () => rm(dir, { recursive: true }) }
}

describe("roles: the project file", () => {
  it("skips the login role, out loud, without a project file", async () => {
    const empty = await emptyDir()
    try {
      const set = await projectRoleSet(empty.dir)
      expect(set).toEqual({
        ok: true,
        roles: {
          names: Object.values(PLATFORM_ROLES),
          login: [],
          // Роль входу не створюють, але наявну звіряють за батьками всіх профілів
          checkLogin: [
            {
              name: RUNTIME,
              memberOf: [
                "anon",
                "authenticated",
                "simetra_anon",
                PLATFORM_ROLES.command,
                PLATFORM_ROLES.files,
                "simetra_user",
              ],
              checkOnly: true,
            },
            {
              name: SIGNALS,
              memberOf: [PLATFORM_ROLES.signalConsumer],
              settings: { role: PLATFORM_ROLES.signalConsumer },
              checkOnly: true,
            },
          ],
        },
        skipped: [
          { name: RUNTIME, reason: "no-project-file" },
          { name: SIGNALS, reason: "no-project-file" },
        ],
      })
      const data: RolesData = {
        roles: [
          {
            server: "target",
            name: PLATFORM_ROLES.command,
            outcome: "created",
          },
        ],
        skipped: set.ok ? set.skipped : [],
      }
      const text = renderResult(
        toolByName("roles")!,
        { ok: true, changes: [], diagnostics: [], data, written: false },
        { dir: empty.dir, locale: "en", format: "text" }
      ).stdout
      expect(text.split("\n")).toEqual([
        `target: ${PLATFORM_ROLES.command} created`,
        ...[RUNTIME, SIGNALS].map((name) =>
          expect.stringMatching(
            new RegExp(
              `^target: ${name} skipped: .*project\\.meta\\.json.*database\\.provider`
            )
          )
        ),
      ])
      const json = JSON.parse(
        renderResult(
          toolByName("roles")!,
          { ok: true, changes: [], diagnostics: [], data, written: false },
          { dir: empty.dir, locale: "en", format: "json" }
        ).stdout
      ) as { skipped: unknown }
      expect(json.skipped).toEqual([
        { name: RUNTIME, reason: "no-project-file" },
        { name: SIGNALS, reason: "no-project-file" },
      ])
    } finally {
      await empty.dispose()
    }
  })

  it("names a missing identity table with its own line, not the project file", () => {
    const data: RolesData = {
      roles: [],
      skipped: [
        { name: "better_auth.user:TRIGGER", reason: "identity-table-missing" },
      ],
    }
    const text = renderResult(
      toolByName("roles")!,
      { ok: true, changes: [], diagnostics: [], data, written: false },
      { dir: ".", locale: "en", format: "text" }
    ).stdout
    expect(text.split("\n")).toEqual([
      "target: better_auth.user: TRIGGER not granted yet — run the Better Auth migration, then simetra roles again",
    ])
  })

  it("names a membership added to an existing login role", () => {
    const data: RolesData = {
      roles: [
        {
          server: "target",
          name: RUNTIME,
          outcome: "present",
          added: ["simetra_anon"],
        },
      ],
      skipped: [],
    }
    const text = renderResult(
      toolByName("roles")!,
      { ok: true, changes: [], diagnostics: [], data, written: false },
      { dir: ".", locale: "en", format: "text" }
    ).stdout
    expect(text.split("\n")).toEqual([
      `target: ${RUNTIME} present; added membership in simetra_anon`,
    ])
  })

  it("reports a parent added by the cluster path on the login role line, not as a role", () => {
    const data: RolesData = {
      roles: clusterRoles({
        created: [],
        present: [RUNTIME, PLATFORM_ROLES.files],
        skipped: [],
        added: [{ role: RUNTIME, parents: [PLATFORM_ROLES.files] }],
      }),
      skipped: [],
    }
    expect(data.roles).toEqual([
      {
        server: "target",
        name: RUNTIME,
        outcome: "present",
        added: [PLATFORM_ROLES.files],
      },
      { server: "target", name: PLATFORM_ROLES.files, outcome: "present" },
    ])
    const text = renderResult(
      toolByName("roles")!,
      { ok: true, changes: [], diagnostics: [], data, written: false },
      { dir: ".", locale: "en", format: "text" }
    ).stdout
    expect(text.split("\n")).toEqual([
      `target: ${RUNTIME} present; added membership in ${PLATFORM_ROLES.files}`,
      `target: ${PLATFORM_ROLES.files} present`,
    ])
  })

  it("adds the login role with the provider's request role from the project file", async () => {
    expect(await projectRoleSet(await project())).toEqual({
      ok: true,
      provider: "postgres",
      roles: {
        names: Object.values(PLATFORM_ROLES),
        login: [
          {
            name: RUNTIME,
            memberOf: [
              PLATFORM_ROLES.command,
              PLATFORM_ROLES.files,
              "simetra_user",
              "simetra_anon",
            ],
          },
          {
            name: SIGNALS,
            memberOf: [PLATFORM_ROLES.signalConsumer],
            settings: { role: PLATFORM_ROLES.signalConsumer },
          },
        ],
        checkLogin: [],
      },
      skipped: [],
    })
  })

  it("refuses a broken project file with the diagnostics of compile", async () => {
    const empty = await emptyDir()
    try {
      const text = JSON.stringify({ name: "App" })
      await writeFile(join(empty.dir, "project.meta.json"), text)
      const set = await projectRoleSet(empty.dir)
      expect(set.ok).toBe(false)
      const compiled = await compile(new Map([["project.meta.json", text]]))
      const codes = (ds: readonly { code: string }[]) => ds.map((d) => d.code)
      expect(set.ok ? [] : codes(set.diagnostics)).toEqual(
        codes(
          compiled.diagnostics.filter((d) => d.file === "project.meta.json")
        )
      )
      expect(set.ok ? [] : set.diagnostics).not.toEqual([])
    } finally {
      await empty.dispose()
    }
  })
})

// Гілка інструмента за провайдером проєкту: підставний порт бачить, куди й що
// йшло, без жодної бази
describe("roles: the branch by provider", () => {
  function recordingPort(answers: Record<string, unknown>[] = []) {
    const calls: { kind: string; url: string; sql: string[] }[] = []
    const dbs: ApplyDatabase = {
      async transaction(db, _end, fn) {
        const call = { kind: "transaction", url: db.url, sql: [] as string[] }
        calls.push(call)
        return fn({
          query: (async (sql: string) => {
            call.sql.push(sql)
            return answers
          }) as never,
          extract: () => Promise.reject(new Error("no extract")),
        })
      },
      async statement(db, sql) {
        calls.push({ kind: "statement", url: db.url, sql: [sql] })
      },
    }
    return { dbs, calls }
  }
  const target = {
    target: { url: "postgres://su:pw@host:5432/app" },
    describe: "host:5432/app",
  }

  it("prepares the cluster of the postgres profile through the maintenance database", async () => {
    // Сесія не суперкористувач: відмова фази читання, нічого не записано
    const { dbs, calls } = recordingPort([{ ok: false, database: "postgres" }])
    const ran = await runRoles(dbs, target, {
      provider: "postgres",
      roles: platformRoleSet("postgres"),
    })
    expect(ran.roles).toEqual([])
    expect(ran.diagnostics.map((d) => d.code)).toEqual([
      "roles.superuser-required",
    ])
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe("postgres://su:pw@host:5432/postgres")
  })

  it("refuses a separate shadow server for the postgres profile before any connection", async () => {
    const { dbs, calls } = recordingPort()
    const ran = await runRoles(
      dbs,
      { ...target, shadowBase: { url: "postgres://su:pw@other:5432/x" } },
      { provider: "postgres", roles: platformRoleSet("postgres") }
    )
    expect(ran.diagnostics.map((d) => d.code)).toEqual([
      "plan.shadow-base-unsupported",
    ])
    expect(calls).toEqual([])
  })

  it("takes the existing path for supabase and for a project without a file", async () => {
    for (const provider of ["supabase", undefined] as const) {
      const { dbs, calls } = recordingPort([{ allowed: false }])
      await runRoles(dbs, target, {
        provider,
        roles: platformRoleSet(provider),
      })
      // Ролі на цілі за наявним шляхом: звірка права ролі сесії, а не кластер
      expect(calls[0]!.url).toBe(target.target.url)
      expect(calls[0]!.sql[0]).toContain("rolcreaterole")
    }
  })
})

// Паролі розробника (спека профілю §3.4): відмови — до будь-якого з'єднання,
// значення паролів не потрапляють у жодну діагностику
describe("roles: dev passwords", () => {
  const SECRET = "dev-secret-value"
  const env = Object.fromEntries(
    DEV_PASSWORD_VARIABLES.map((v) => [v.variable, SECRET])
  )
  const local = "postgres://su:pw@127.0.0.1:5432/app"

  it("names a variable for every login role the postgres profile creates", () => {
    const set = postgresClusterSet("app")
    expect(DEV_PASSWORD_VARIABLES.map((v) => v.role).sort()).toEqual(
      [set.owner, set.auth, ...set.roles.login.map((l) => l.name)].sort()
    )
    expect(DEV_PASSWORD_VARIABLES.map((v) => v.variable)).toEqual([
      "SIMETRA_OWNER_DEV_PASSWORD",
      "SIMETRA_AUTH_DEV_PASSWORD",
      "SIMETRA_RUNTIME_DEV_PASSWORD",
      "SIMETRA_SIGNALS_DEV_PASSWORD",
    ])
  })

  it.each([
    ["localhost", "postgres://su:pw@localhost/app"],
    ["an address of 127.0.0.0/8", "postgres://su:pw@127.1.2.3:5432/app"],
    ["::1", "postgres://su:pw@[::1]:5432/app"],
    ["a unix socket", "postgres://su:pw@/app?host=/var/run/postgresql"],
  ])("takes %s as this machine", (_title, url) => {
    const dev = devPasswordsFrom(env, url)
    expect(dev.ok).toBe(true)
    expect(dev.ok && [...dev.passwords.values()]).toEqual(
      DEV_PASSWORD_VARIABLES.map(() => SECRET)
    )
  })

  it.each([
    ["a remote name", "postgres://su:pw@db.example.com/app", "db.example.com"],
    ["a private address", "postgres://su:pw@10.0.0.5:5432/app", "10.0.0.5"],
    [
      "a host parameter that overrides localhost",
      "postgres://su:pw@localhost/app?host=db.example.com",
      "db.example.com",
    ],
    [
      "a name that only starts like 127",
      "postgres://su:pw@127.0.0.1.nip.io/app",
      "127.0.0.1.nip.io",
    ],
  ])("refuses %s", (_title, url, host) => {
    const dev = devPasswordsFrom(env, url)
    expect(dev).toEqual({
      ok: false,
      diagnostics: [
        expect.objectContaining({
          code: "roles.dev-passwords-remote",
          params: { host },
        }),
      ],
    })
    expect(JSON.stringify(dev)).not.toContain("pw@")
  })

  it("refuses every missing or empty variable by name, without any value", () => {
    const dev = devPasswordsFrom(
      {
        ...env,
        SIMETRA_AUTH_DEV_PASSWORD: undefined,
        SIMETRA_SIGNALS_DEV_PASSWORD: "",
      },
      local
    )
    expect(dev.ok).toBe(false)
    expect(!dev.ok && dev.diagnostics.map((d) => [d.code, d.params])).toEqual([
      ["roles.dev-password-missing", { variable: "SIMETRA_AUTH_DEV_PASSWORD" }],
      [
        "roles.dev-password-missing",
        { variable: "SIMETRA_SIGNALS_DEV_PASSWORD" },
      ],
    ])
    expect(JSON.stringify(dev)).not.toContain(SECRET)
  })

  function noPort() {
    const calls: string[] = []
    const dbs: ApplyDatabase = {
      async transaction(db) {
        calls.push(db.url)
        throw new Error("no database in this test")
      },
      async statement(db) {
        calls.push(db.url)
      },
    }
    return { dbs, calls }
  }

  it.each([["supabase"], [undefined]] as const)(
    "refuses devPasswords for the provider %s before any connection",
    async (provider) => {
      const { dbs, calls } = noPort()
      const ran = await runRoles(
        dbs,
        { target: { url: local }, describe: "127.0.0.1:5432/app" },
        { provider, roles: platformRoleSet(provider) },
        { devPasswords: env }
      )
      expect(ran.diagnostics.map((d) => [d.code, d.params])).toEqual([
        [
          "roles.dev-passwords-unsupported",
          provider === undefined ? undefined : { provider },
        ],
      ])
      expect(calls).toEqual([])
    }
  )

  it("refuses a remote postgres target before any connection", async () => {
    const { dbs, calls } = noPort()
    const ran = await runRoles(
      dbs,
      {
        target: { url: "postgres://su:pw@db.example.com/app" },
        describe: "db.example.com:5432/app",
      },
      { provider: "postgres", roles: platformRoleSet("postgres") },
      { devPasswords: env }
    )
    expect(ran.diagnostics.map((d) => d.code)).toEqual([
      "roles.dev-passwords-remote",
    ])
    expect(calls).toEqual([])
  })

  it("prints the role and the variable of a password, never the value", () => {
    const data: RolesData = {
      roles: [],
      skipped: [],
      passwords: [DEV_PASSWORD_VARIABLES[0]!],
    }
    const text = renderResult(
      toolByName("roles")!,
      { ok: true, changes: [], diagnostics: [], data, written: false },
      { dir: "meta", locale: "en", format: "text" }
    ).stdout
    expect(text.split("\n")).toContain(
      `target: ${DEV_PASSWORD_VARIABLES[0]!.role} password set from SIMETRA_OWNER_DEV_PASSWORD`
    )
  })
})
