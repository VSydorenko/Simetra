import { readFileSync, readdirSync } from "node:fs"
import { join, relative } from "node:path"
import { describe, expect, it } from "vitest"
import { operationSchema } from "simetra/model"
import type { CommandRuntime } from "simetra/server"
import runtimeCatalog from "../../template/generated/runtime-catalog.json" with { type: "json" }
import {
  grantRole,
  revokeRole,
  seedStand,
  type SeedPorts,
  type SeedSpec,
} from "./seed.mts"

const SPEC: SeedSpec = {
  admin: { email: "admin@x", name: "Admin", role: "Administrator" },
  users: [
    {
      email: "a@x",
      name: "A",
      roles: [],
      rows: { kind: "shared", count: 5 },
    },
    {
      email: "r@x",
      name: "R",
      roles: ["ClientReader"],
      rows: { kind: "own", count: 2, prefix: "R", description: "R row" },
    },
  ],
}

/** Порти, що пишуть усе в один журнал: перевіряються і вміст, і порядок. */
function recordingPorts(log: string[]): SeedPorts {
  return {
    createUser: async ({ email }) => {
      log.push(`user ${email}`)
      return { id: `id-${email}`, email, password: "pw" }
    },
    firstGlobalAssignment: async (user, role) => {
      log.push(`first ${user} ${role}`)
    },
    grantRole: async (admin, user, role) => {
      log.push(`grant by ${admin}: ${user} ${role}`)
    },
    sharedRows: async (owner, count) => {
      log.push(`shared ${owner} ${count}`)
    },
    ownRows: async (owner, rows) => {
      log.push(`own ${owner} ${rows.count} ${rows.prefix}`)
    },
  }
}

describe("seedStand", () => {
  it("creates users, then the admin's first assignment, then grants by the admin, then rows", async () => {
    const log: string[] = []
    const result = await seedStand(recordingPorts(log), SPEC)
    expect(log).toEqual([
      "user admin@x",
      "user a@x",
      "user r@x",
      "first id-admin@x Administrator",
      // Єдине командне призначення: R — ClientReader; A, B лише `everyUser`
      "grant by id-admin@x: id-r@x ClientReader",
      "shared id-a@x 5",
      "own id-r@x 2 R",
    ])
    expect(result.admin.id).toBe("id-admin@x")
    expect(result.users.get("r@x")?.id).toBe("id-r@x")
  })
})

type Op = Parameters<CommandRuntime["run"]>[1]
const ASSIGNMENTS = { kind: "Catalog", name: "GlobalRoleAssignments" }
const readerId = runtimeCatalog.roles.find((r) => r.name === "ClientReader")!.id

const ROW_2 = "33333333-3333-4333-8333-333333333333"
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/**
 * Перевірка операції так, як її судить сервер: схема T0 і правило T3 «create
 * над об'єктом без `operations.create.root` потребує `id`» з згенерованого
 * каталогу.
 */
function checkOp(op: unknown): void {
  const parsed = operationSchema.parse(op)
  if (parsed.action !== "create") return
  const object = runtimeCatalog.objects.find(
    (o) => o.name === parsed.object.name
  ) as { operations?: { create?: { root?: unknown } } } | undefined
  if (object?.operations?.create?.root === undefined && parsed.id === undefined)
    throw new Error(`create of ${parsed.object.name} needs an id`)
}

/** Фейковий рантайм: перевіряє й записує `run`, віддає задані рядки призначень. */
function fakeRuntime(rows: Array<Record<string, unknown>>) {
  const runs: Array<{ sub: string; op: Op }> = []
  const runtime = {
    catalog: runtimeCatalog,
    run: async (claims: { sub: string }, op: Op) => {
      checkOp(op)
      runs.push({ sub: claims.sub, op })
      return {}
    },
    read: async () => ({ rows }),
  } as unknown as CommandRuntime
  return { runtime, runs }
}

describe("grantRole / revokeRole", () => {
  it("grant: one `create` over GlobalRoleAssignments from the admin's claims", async () => {
    const { runtime, runs } = fakeRuntime([])
    await grantRole(runtime, "admin-id", "user-id", "ClientReader")
    expect(runs).toEqual([
      {
        sub: "admin-id",
        op: {
          action: "create",
          object: ASSIGNMENTS,
          id: expect.stringMatching(UUID),
          values: { subject: "user-id", archetype: readerId },
        },
      },
    ])
  })

  it("revoke: `delete` of that user's row of that role with the version just read", async () => {
    const { runtime, runs } = fakeRuntime([
      {
        ref: "22222222-2222-4222-8222-222222222222",
        version: "9",
        subject: "user-id",
        archetype: "x",
      },
      {
        ref: "11111111-1111-4111-8111-111111111111",
        version: "4",
        subject: "other-user",
        archetype: readerId,
      },
      {
        ref: ROW_2,
        version: "7",
        subject: "USER-ID",
        archetype: readerId.toUpperCase(),
      },
    ])
    await revokeRole(runtime, "admin-id", "user-id", "ClientReader")
    expect(runs).toEqual([
      {
        sub: "admin-id",
        op: {
          action: "delete",
          object: ASSIGNMENTS,
          id: ROW_2,
          expectedVersion: 7,
        },
      },
    ])
  })

  it("revoke: no assignment → refusal, nothing deleted", async () => {
    const { runtime, runs } = fakeRuntime([])
    await expect(
      revokeRole(runtime, "admin-id", "user-id", "ClientReader")
    ).rejects.toThrow(/no assignment/)
    expect(runs).toEqual([])
  })

  it("an unknown role is refused before any command", async () => {
    const { runtime, runs } = fakeRuntime([])
    await expect(
      grantRole(runtime, "admin-id", "user-id", "Nope")
    ).rejects.toThrow(/no role "Nope"/)
    expect(runs).toEqual([])
  })
})

// І5: призначення ролей — лише командами. Текстова перевірка: жодне джерело
// скриптів (не тести) не називає таблиці призначень, тож `INSERT` у неї
// з `scripts/` не пройде.
describe("І5: no SQL over the role assignment tables in scripts", () => {
  const packageRoot = join(import.meta.dirname, "../..")
  const roots = [
    join(packageRoot, "scripts"),
    join(packageRoot, "template/scripts"),
    join(packageRoot, "e2e"),
  ]
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]
    )
  const sources = roots
    .flatMap(walk)
    .filter((f) => /\.m?[jt]s$/.test(f) && !/\.(test|spec)\.[jt]s$/.test(f))

  it("scans the script sources", () => {
    expect(
      sources.map((f) => relative(packageRoot, f)).filter((f) => /seed/.test(f))
    ).toEqual(
      expect.arrayContaining([
        "scripts/lib/seed.mts",
        "template/scripts/seed.mjs",
      ])
    )
  })

  it.each(sources.map((f) => [relative(packageRoot, f), f]))(
    "%s does not name the assignment tables",
    (_, file) => {
      expect(readFileSync(file as string, "utf8")).not.toMatch(
        /role_assignments/i
      )
    }
  )
})
