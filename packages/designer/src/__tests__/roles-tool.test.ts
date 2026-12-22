import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { compile } from "simetra/compiler"
import { PLATFORM_LOGIN_ROLES, PLATFORM_ROLES } from "simetra/model"
import { postgresClusterSet, type ApplyDatabase } from "simetra/schema"
import { describe, expect, it, vi } from "vitest"
import { renderResult } from "../cli/render"
import { toolByName } from "../tools/catalog"
import {
  clusterRoles,
  DEV_PASSWORD_VARIABLES,
  devPasswordsFrom,
  readRolesProject,
  rolesTool,
  runRoles,
  type RolesData,
} from "../tools/roles-tool"
import { useTmpProjects } from "./helpers/catalog"

// Порт виконання для запуску самого інструмента; без підміни — справжній
const port = vi.hoisted(() => ({ current: undefined as unknown }))
vi.mock("../schema-engine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../schema-engine")>()
  return {
    ...actual,
    createApplyDatabase: (
      ...args: Parameters<typeof actual.createApplyDatabase>
    ) =>
      (port.current as ApplyDatabase | undefined) ??
      actual.createApplyDatabase(...args),
  }
})

useTmpProjects()

const RUNTIME = PLATFORM_LOGIN_ROLES.runtime

async function emptyDir(): Promise<{ dir: string; dispose(): Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "simetra-roles-"))
  return { dir, dispose: () => rm(dir, { recursive: true }) }
}

describe("roles: the project file", () => {
  // Відмова — до ресурсу бази: `connect`, який падає, доводить, що кластер не
  // зачеплено жодним оператором
  it("refuses a folder without project.meta.json and never opens the database", async () => {
    const empty = await emptyDir()
    try {
      for (const dir of [empty.dir, join(empty.dir, "absent")]) {
        let connected = 0
        const outcome = await rolesTool.run(
          {
            dir,
            root: dir,
            database: {
              describe: "host:5432/app",
              connect: () => {
                connected++
                return Promise.reject(new Error("no connection expected"))
              },
            },
          },
          {}
        )
        expect(outcome.ok).toBe(false)
        expect(outcome.data).toBeUndefined()
        expect(outcome.diagnostics.map((d) => [d.code, d.file])).toEqual([
          ["project.missing", "project.meta.json"],
        ])
        expect(connected).toBe(0)
      }
    } finally {
      await empty.dispose()
    }
  })

  // Маршрут прийому (ADR-0179) кличе `roles` першим кроком: у теці є лише
  // файл проєкту, решту напише `introspect`
  it("a folder with only project.meta.json reaches the database", async () => {
    const only = await emptyDir()
    try {
      await writeFile(
        join(only.dir, "project.meta.json"),
        JSON.stringify({ name: "App", title: { en: "App" } })
      )
      expect(await readRolesProject(only.dir)).toEqual({
        ok: true,
        sortLanguage: "en-US",
      })
      let connected = 0
      const run = rolesTool.run(
        {
          dir: only.dir,
          root: only.dir,
          database: {
            describe: "host:5432/app",
            connect: () => {
              connected++
              return Promise.reject(new TypeError("reached"))
            },
          },
        },
        {}
      )
      await expect(run).rejects.toThrow("reached")
      expect(connected).toBe(1)
    } finally {
      await only.dispose()
    }
  })

  it("names a missing identity table with its own line", () => {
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

  it("refuses a broken project file with the diagnostics of compile", async () => {
    const empty = await emptyDir()
    try {
      const text = JSON.stringify({
        name: "App",
        database: { provider: "postgres" },
      })
      await writeFile(join(empty.dir, "project.meta.json"), text)
      const read = await readRolesProject(empty.dir)
      const refusal = read.ok ? [] : read.diagnostics
      const compiled = await compile(new Map([["project.meta.json", text]]))
      const codes = (ds: readonly { code: string }[]) => ds.map((d) => d.code)
      expect(codes(refusal)).toEqual(
        codes(
          compiled.diagnostics.filter((d) => d.file === "project.meta.json")
        )
      )
      expect(refusal).not.toEqual([])
    } finally {
      await empty.dispose()
    }
  })
})

// Підготовка кластера: підставний порт бачить, куди й що
// йшло, без жодної бази
describe("roles: the cluster", () => {
  function recordingPort(
    answers: (sql: string) => Record<string, unknown>[] = () => []
  ) {
    const calls: { kind: string; url: string; sql: string[] }[] = []
    const dbs: ApplyDatabase = {
      async transaction(db, _end, fn) {
        const call = { kind: "transaction", url: db.url, sql: [] as string[] }
        calls.push(call)
        return fn({
          query: (async (sql: string) => {
            call.sql.push(sql)
            return answers(sql)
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
    const { dbs, calls } = recordingPort(() => [
      { ok: false, database: "postgres" },
    ])
    const ran = await runRoles(dbs, target, "en-US")
    expect(ran.roles).toEqual([])
    expect(ran.diagnostics.map((d) => d.code)).toEqual([
      "roles.superuser-required",
    ])
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe("postgres://su:pw@host:5432/postgres")
  })

  // Через сам інструмент, від тексту файлу до SQL: мова, передана руками, не
  // показала б, що її загублено між читачем проєкту і `CREATE DATABASE`
  it("creates both databases with the sort language of the project file", async () => {
    const only = await emptyDir()
    const { dbs, calls } = recordingPort((sql) => {
      if (sql.includes("session_user")) return [{ ok: true, database: "x" }]
      if (sql.includes("server_version_num"))
        return [{ num: 170000, version: "17.0" }]
      return sql.includes("AS available") ? [{ available: true }] : []
    })
    port.current = dbs
    try {
      await writeFile(
        join(only.dir, "project.meta.json"),
        JSON.stringify({ name: "App", sortLanguage: "uk" })
      )
      const outcome = await rolesTool.run(
        {
          dir: only.dir,
          root: only.dir,
          database: {
            describe: target.describe,
            connect: () => Promise.resolve(target),
          },
        },
        {}
      )
      expect(outcome.diagnostics).toEqual([])
      const created = calls
        .flatMap((c) => c.sql)
        .filter((sql) => sql.startsWith("CREATE DATABASE"))
      expect(created).toHaveLength(2)
      for (const sql of created) expect(sql).toMatch(/ ICU_LOCALE 'uk'$/)
    } finally {
      port.current = undefined
      await only.dispose()
    }
  })

  // Відмова читача проєкту — до ресурсу бази
  it.each(["xx", "iw", "en-us"])(
    "refuses the sort language %s and never opens the database",
    async (sortLanguage) => {
      const only = await emptyDir()
      try {
        await writeFile(
          join(only.dir, "project.meta.json"),
          JSON.stringify({ name: "App", sortLanguage })
        )
        let connected = 0
        const outcome = await rolesTool.run(
          {
            dir: only.dir,
            root: only.dir,
            database: {
              describe: "host:5432/app",
              connect: () => {
                connected++
                return Promise.reject(new Error("no connection expected"))
              },
            },
          },
          {}
        )
        expect(outcome.ok).toBe(false)
        expect(outcome.diagnostics.map((d) => [d.code, d.pointer])).toEqual([
          ["project.sort-language-invalid", "/sortLanguage"],
        ])
        expect(connected).toBe(0)
      } finally {
        await only.dispose()
      }
    }
  )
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
    const set = postgresClusterSet("app", "en-US")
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

  it("refuses a remote postgres target before any connection", async () => {
    const { dbs, calls } = noPort()
    const ran = await runRoles(
      dbs,
      {
        target: { url: "postgres://su:pw@db.example.com/app" },
        describe: "db.example.com:5432/app",
      },
      "en-US",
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
