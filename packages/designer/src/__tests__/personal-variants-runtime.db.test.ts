import { randomUUID } from "node:crypto"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { buildRuntimeCatalog, compile } from "simetra/compiler"
import {
  CommandFailure,
  PLATFORM_ROLES,
  type MetadataRef,
  type Operation,
  type ReadQuery,
  type RuntimeCatalog,
  type SessionClaims,
} from "simetra/model"
import {
  createAgentToolCatalog,
  createCommandRuntime,
  fromPgPool,
  readRoleOf,
  type CommandRuntime,
  type CommandRuntimeOptions,
} from "simetra/server"
import {
  VARIANTS,
  VARIANTS_FILE,
  personalVariants,
} from "../../../simetra/src/compiler/__tests__/fixtures/personal-variants"
import {
  EVERYONE_ID,
  grant,
  role,
  singleTenantRights,
  USERS_FILE,
} from "../../../simetra/src/compiler/__tests__/fixtures/rights"
import { ROLE_FILE, signUp } from "../../../simetra/test/support"
import {
  heldResource,
  seedUnderMaintenance,
  sessionOf,
  withModelTarget,
  withRuntimeLogin,
} from "./support/db"

/**
 * Особистий документ (#1405) крізь справжній рантайм: суд тіла, відмова
 * тригера формату у формі команди, читання тіла як збереженого й закритість
 * для агента. DB-рівень: ядро, гранти, `CHECK` і тригер вирішує сервер.
 */

const REF: MetadataRef = { kind: "Catalog", name: VARIANTS.name }
const USERS: MetadataRef = { kind: "Catalog", name: "Users" }
const UNKNOWN: MetadataRef = { kind: "Catalog", name: "NoSuchObject" }
const KIND = "defaultVariant"
const SECRET = "secret-value-91"

function files(): Map<string, string> {
  return singleTenantRights({
    [VARIANTS_FILE]: personalVariants(),
    [ROLE_FILE("Everyone")]: role(EVERYONE_ID, "Everyone", "everyUser", {
      grants: [
        grant([VARIANTS], ["read", "create", "update", "markDeletion"], "own"),
      ],
    }),
    [USERS_FILE]: {},
  })
}

interface Env {
  catalog: RuntimeCatalog
  owner: pg.Client
  pool: pg.Pool
  user: string
}

const heldEnv = () =>
  heldResource<Env>(async (use) => {
    const result = await compile(files())
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    const model = result.model!
    await withModelTarget(model, async (url) => {
      const owner = new pg.Client({ connectionString: url })
      await owner.connect()
      try {
        let user = ""
        await seedUnderMaintenance(owner, async () => {
          user = await signUp(owner)
        })
        await withRuntimeLogin(
          url,
          [PLATFORM_ROLES.command, readRoleOf()!],
          async (login) => {
            const pool = new pg.Pool({ connectionString: login })
            try {
              await use({
                catalog: buildRuntimeCatalog(model),
                owner,
                pool,
                user,
              })
            } finally {
              await pool.end()
            }
          }
        )
      } finally {
        await owner.end()
      }
    })
  })

const target = heldEnv()
let env: Env
let session: SessionClaims

beforeAll(async () => {
  env = await target.open()
  session = sessionOf(env.user)
}, 120_000)
afterAll(() => target.close(), 60_000)

const runtimeOf = (options: Partial<CommandRuntimeOptions> = {}) =>
  createCommandRuntime({
    database: fromPgPool(env.pool),
    catalog: env.catalog,
    ...options,
  })

const body = (extra: Record<string, unknown> = {}) => ({
  kind: KIND,
  format: 1,
  variant: SECRET,
  ...extra,
})

const create = (
  id: string,
  values: Record<string, unknown> = {}
): Operation => ({
  action: "create",
  object: REF,
  id,
  values: {
    description: "mine",
    documentKind: KIND,
    target: randomUUID(),
    body: body(),
    ...values,
  },
})

const update = (
  id: string,
  expectedVersion: number,
  values: Record<string, unknown>
): Operation => ({
  action: "update",
  object: REF,
  id,
  expectedVersion,
  values,
})

const failureOf = async (promise: Promise<unknown>) => {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e
  )
  expect(error).toBeInstanceOf(CommandFailure)
  return (error as CommandFailure).error
}

const refusalOf = async (runtime: CommandRuntime, op: Operation) => {
  const error = await failureOf(runtime.run(session, [op]))
  expect(JSON.stringify(error)).not.toContain(SECRET)
  return error
}

const card = async (runtime: CommandRuntime, id: string) =>
  (await runtime.read(session, { object: REF, id })).rows[0] as
    { version: number; [name: string]: unknown } | undefined

/** Рядок повз сервер: тіло формату, якого сервер не знає. */
async function seed(format: number): Promise<string> {
  const id = randomUUID()
  await seedUnderMaintenance(env.owner, async () => {
    await env.owner.query(
      "INSERT INTO public.personal_variants (id, description, document_kind, target_id, body, created_by_id) VALUES ($1, 'seeded', $2, $3, $4::jsonb, $5)",
      [
        id,
        KIND,
        randomUUID(),
        JSON.stringify({ kind: KIND, format, future: true }),
        env.user,
      ]
    )
  })
  return id
}

const invalidBody = (reason: string, detail?: string) => ({
  code: "command.invalid",
  path: "body",
  pathKind: "attribute",
  reason,
  ...(detail === undefined ? {} : { detail }),
  object: REF,
  fate: "not_applied",
})

describe("personal document body through the command runtime", () => {
  it("creates without sharing and reads the body back; the list has updatedAt and no body", async () => {
    const runtime = await runtimeOf()
    const id = randomUUID()
    const targetId = randomUUID()
    await runtime.run(session, [create(id, { target: targetId })])
    expect(await card(runtime, id)).toMatchObject({
      sharing: "personal",
      body: body(),
      createdBy: env.user,
    })
    const [row] = (
      await runtime.read(session, {
        object: REF,
        where: { attribute: "target", op: "eq", value: targetId },
        limit: 5,
      })
    ).rows
    expect(row).not.toHaveProperty("body")
    expect(row).toHaveProperty("updatedAt", expect.any(String))
  })

  it.each<[string, Record<string, unknown>, string, string | undefined]>([
    [
      "an unknown kind",
      { documentKind: "nope", body: body({ kind: "nope" }) },
      "body-shape",
      "kind",
    ],
    ["an unknown field", { body: body({ color: 1 }) }, "body-shape", "color"],
    [
      "an unknown format",
      { body: body({ format: 2 }) },
      "format-unknown",
      "format",
    ],
    [
      "a body over the limit",
      { body: body({ variant: "x".repeat(70_000) }) },
      "too-large",
      undefined,
    ],
  ])("refuses %s on create", async (_, values, reason, detail) => {
    const runtime = await runtimeOf()
    expect(
      await refusalOf(runtime, create(randomUUID(), values))
    ).toStrictEqual(invalidBody(reason, detail))
  })

  it("leaves a body of another kind to the CHECK and a missing body to NOT NULL", async () => {
    const runtime = await runtimeOf()
    expect(
      await refusalOf(
        runtime,
        create(randomUUID(), { documentKind: "reportVariant" })
      )
    ).toMatchObject({
      code: "command.constraint",
      kind: "check",
      attributes: ["body"],
    })
    const withoutBody = create(randomUUID())
    delete (withoutBody as { values: Record<string, unknown> }).values.body
    expect(await refusalOf(runtime, withoutBody)).toMatchObject({
      code: "command.constraint",
      kind: "notNull",
      attributes: ["body"],
    })
  })

  it("judges what a beforeWrite hook returns", async () => {
    const runtime = await runtimeOf({
      objectModules: {
        [`Catalog.${REF.name}`]: {
          beforeWrite: ({ draft }) => ({
            ...draft,
            values: { ...draft.values, body: body({ color: 1 }) },
          }),
        },
      },
    })
    expect(await refusalOf(runtime, create(randomUUID()))).toStrictEqual(
      invalidBody("body-shape", "color")
    )
  })

  it("refuses a body of a lower format than the stored one, by the path of the body", async () => {
    const runtime = await runtimeOf()
    const id = await seed(3)
    const { version } = (await card(runtime, id))!
    expect(
      await refusalOf(runtime, update(id, version, { body: body() }))
    ).toStrictEqual(invalidBody("format-older", "format"))
  })

  it("renames and marks a row of an unknown format and reads its body as stored", async () => {
    const runtime = await runtimeOf()
    const id = await seed(9)
    const stored = { kind: KIND, format: 9, future: true }
    const seeded = (await card(runtime, id))!
    expect(seeded.body).toEqual(stored)
    await runtime.run(session, [
      update(id, seeded.version, { description: "renamed" }),
    ])
    const { version } = (await card(runtime, id))!
    await runtime.run(session, [
      {
        action: "markDeletion",
        object: REF,
        id,
        mark: true,
        expectedVersion: version,
      },
    ])
    expect(await card(runtime, id)).toMatchObject({
      description: "renamed",
      deletionMark: true,
      body: stored,
    })
  })

  it.each<[string, (id: string, expectedVersion: number) => Operation]>([
    [
      "an update of the body",
      (id, v) => update(id, v, { body: body({ variant: "other" }) }),
    ],
    ["a rename", (id, v) => update(id, v, { description: "renamed" })],
    [
      "a mark for deletion",
      (id, expectedVersion) => ({
        action: "markDeletion",
        object: REF,
        id,
        mark: true,
        expectedVersion,
      }),
    ],
  ])("refuses %s of the owner with a stale version", async (_, operation) => {
    const runtime = await runtimeOf()
    const id = randomUUID()
    await runtime.run(session, [create(id)])
    const stale = (await card(runtime, id))!.version
    await runtime.run(session, [update(id, stale, { description: "moved" })])
    const stored = (await card(runtime, id))!
    expect(stored.version).not.toBe(stale)
    expect(await refusalOf(runtime, operation(id, stale))).toMatchObject({
      code: "command.conflict",
      reason: "version",
    })
    expect(await card(runtime, id)).toStrictEqual(stored)
  })

  it("filters and sorts by the standard attributes of the list", async () => {
    const runtime = await runtimeOf()
    const targetId = randomUUID()
    const ids = [randomUUID(), randomUUID()]
    for (const id of ids)
      await runtime.run(session, [create(id, { target: targetId })])
    const found = async (query: Record<string, unknown>) => {
      const { rows } = (await runtime.read(session, {
        object: REF,
        limit: 50,
        ...query,
      } as ReadQuery)) as { rows: { ref: string }[] }
      return rows.map((r) => r.ref)
    }
    const where = {
      and: [
        { attribute: "documentKind", op: "eq", value: KIND },
        { attribute: "target", op: "eq", value: targetId },
        { attribute: "deletionMark", op: "eq", value: false },
        { attribute: "updatedAt", op: "gt", value: "2000-01-01T00:00:00Z" },
      ],
    }
    expect(
      await found({
        where,
        orderBy: [{ attribute: "updatedAt", direction: "asc" }],
      })
    ).toEqual(ids)
    expect(
      await found({
        where,
        orderBy: [{ attribute: "updatedAt", direction: "desc" }],
      })
    ).toEqual([...ids].reverse())
    for (const field of ["documentKind", "deletionMark"])
      expect(
        (
          await found({
            where,
            orderBy: [{ attribute: field, direction: "asc" }],
          })
        ).sort()
      ).toEqual([...ids].sort())
    // UUID порядку не має (правило фільтрів платформи), тож за `target` лише
    // умова.
    expect(
      await failureOf(
        found({ where, orderBy: [{ attribute: "target", direction: "asc" }] })
      )
    ).toMatchObject({ code: "command.invalid", reason: "equality-only" })
  })
})

describe("the agent tools and a personal document", () => {
  const call = async (name: string, input: unknown) =>
    createAgentToolCatalog({ runtime: await runtimeOf() }).call(
      session,
      name,
      input
    )
  /** Відповідь без імені об'єкта: закритий і невідомий — одна відповідь. */
  const anonymous = (result: unknown, ref: MetadataRef) =>
    JSON.stringify(result).replaceAll(ref.name, "?")

  it.each<[string, (object: MetadataRef) => unknown]>([
    ["describe", (object) => ({ object })],
    ["read", (object) => ({ query: { object, limit: 1 } })],
    ["read", (object) => ({ query: { object, id: randomUUID() } })],
    [
      "write",
      (object) => ({
        operations: [
          { action: "create", object, id: randomUUID(), values: {} },
        ],
      }),
    ],
    [
      "remove",
      (object) => ({
        operations: [
          {
            action: "markDeletion",
            object,
            id: randomUUID(),
            mark: true,
            expectedVersion: 1,
          },
        ],
      }),
    ],
  ])("%s answers as for an unknown object", async (name, input) => {
    const closed = await call(name, input(REF))
    const unknown = await call(name, input(UNKNOWN))
    expect(closed).toHaveProperty("code")
    expect(anonymous(closed, REF)).toBe(anonymous(unknown, UNKNOWN))
  })

  it("lists the other objects and not this one", async () => {
    const listed = await call("describe", {})
    expect(JSON.stringify(listed)).toContain(USERS.name)
    expect(JSON.stringify(listed)).not.toContain(REF.name)
  })
})
