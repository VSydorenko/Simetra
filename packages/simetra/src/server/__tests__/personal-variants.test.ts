import { beforeAll, describe, expect, it } from "vitest"
import { z } from "zod"
import { buildRuntimeCatalog } from "simetra/compiler"
import {
  CommandFailure,
  DOCUMENT_BODY_SCHEMAS,
  type MetadataRef,
  type Operation,
  type RuntimeCatalog,
  type RuntimeObject,
} from "simetra/model"
import {
  VARIANTS,
  VARIANTS_FILE,
  VARIANTS_ID,
  personalVariants,
} from "../../compiler/__tests__/fixtures/personal-variants"
import {
  ROLE_FILE,
  compileRights,
  grant,
  withRoles,
} from "../../compiler/__tests__/fixtures/rights"
import {
  createAgentCore,
  AgentUnknownObject,
  AgentWriteRefused,
} from "../agent"
import { mapDatabaseError } from "../errors"
import { encodeItem, type RowOperation } from "../values"
import { ID } from "./fixtures"

/**
 * Довідник ролі `personalVariants` на сервері й в агента (#1405): суд тіла на
 * записі, відмова тригера формату й закритість для агента. Каталог — зі
 * справжнього компілятора.
 */

let catalog: RuntimeCatalog
let object: RuntimeObject
let ordinary: RuntimeObject

beforeAll(async () => {
  const result = await compileRights(
    withRoles({
      [VARIANTS_FILE]: personalVariants(),
      [ROLE_FILE("Everyone")]: {
        grants: [
          grant(
            [VARIANTS],
            ["read", "create", "update", "markDeletion"],
            "own"
          ),
        ],
      },
    })
  )
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  catalog = buildRuntimeCatalog(result.model!)
  object = catalog.objects.find((o) => o.id === VARIANTS_ID)!
  ordinary = catalog.objects.find((o) => o.role === undefined)!
  expect(ordinary).toBeDefined()
})

const REF: MetadataRef = { kind: "Catalog", name: VARIANTS.name }

const SECRET = "secret-value-91"
const body = (extra: Record<string, unknown> = {}) => ({
  kind: "defaultVariant",
  format: 1,
  variant: SECRET,
  ...extra,
})

const operation = (action: "create" | "update"): RowOperation => ({
  action,
  object: REF,
  id: ID,
  ...(action === "update" ? { expectedVersion: 1 } : {}),
})

const encode = (
  values: Record<string, unknown>,
  action: "create" | "update" = "create",
  schemas?: Parameters<typeof encodeItem>[3]
) => encodeItem(object, operation(action), { values }, schemas)

const refused = (reason: string, detail?: string) => ({
  error: {
    code: "command.invalid",
    path: "body",
    pathKind: "attribute",
    reason,
    ...(detail === undefined ? {} : { detail }),
  },
})

describe("the server judges a document body on every write that carries it", () => {
  it.each<[string, unknown, string, string | undefined]>([
    ["an unknown kind", body({ kind: "nope" }), "body-shape", "kind"],
    ["an unknown field", body({ color: SECRET }), "body-shape", "color"],
    ["a wrong type", body({ variant: 5 }), "body-shape", "variant"],
    ["a body that is not an object", [SECRET], "body-shape", undefined],
    ["a null body", null, "body-shape", undefined],
    ["an unknown format", body({ format: 2 }), "format-unknown", "format"],
    [
      "a body over the limit",
      body({ variant: "x".repeat(70_000) }),
      "too-large",
      undefined,
    ],
  ])("%s", (_, value, reason, detail) => {
    for (const action of ["create", "update"] as const) {
      const result = encode({ body: value }, action)
      expect(result).toStrictEqual(refused(reason, detail))
      expect(JSON.stringify(result)).not.toContain(SECRET)
    }
  })

  it("passes a valid body as is, and a write without the body is not judged", () => {
    expect(encode({ body: body() })).toMatchObject({
      item: { body: body() },
    })
    expect(encode({ description: "renamed" }, "update")).toMatchObject({
      item: { description: "renamed" },
    })
  })

  it("judges by the schemas it is given: a format of another registry passes", () => {
    const schemas = {
      ...DOCUMENT_BODY_SCHEMAS,
      defaultVariant: {
        2: z.strictObject({ kind: z.string(), format: z.literal(2) }),
      },
    }
    const value = { kind: "defaultVariant", format: 2 }
    expect(encode({ body: value }, "create", schemas)).toMatchObject({
      item: { body: value },
    })
  })

  it("names the body in the refusal of the format trigger", () => {
    expect(
      mapDatabaseError(
        {
          code: "22023",
          message: "command.invalid",
          detail: "format-older",
          connectionLost: false,
        },
        catalog,
        { kind: "write", object, operation: "update" }
      )
    ).toStrictEqual({
      ...refused("format-older", "format").error,
      object: REF,
    })
  })
})

describe("the agent does not see an object closed to act", () => {
  const calls: unknown[] = []
  const agent = () =>
    createAgentCore({
      runtime: {
        catalog,
        report: () => Promise.reject(new Error("no report is expected")),
        run: async (_, input) => {
          calls.push(input)
          return { operations: [], changes: [], epoch: "0" }
        },
        read: async (_, query) => {
          calls.push(query)
          return { rows: [] }
        },
      },
    })
  const session = { sub: ID }
  const failureOf = async (promise: Promise<unknown>) => {
    const error = await promise.then(
      () => undefined,
      (e: unknown) => e
    )
    expect(error).toBeInstanceOf(CommandFailure)
    return (error as CommandFailure).error
  }
  const unknownObject = {
    code: "command.invalid",
    path: "object",
    pathKind: "structural",
  }
  const ref = (): MetadataRef => ({
    kind: ordinary.kind,
    name: ordinary.name,
  })

  it("leaves it out of the list", () => {
    const listed = agent()
      .describe()
      .objects.map((o) => o.object.name)
    expect(listed).toContain(ordinary.name)
    expect(listed).not.toContain(VARIANTS.name)
    expect(listed).toHaveLength(catalog.objects.length - 1)
  })

  it("describes it as an unknown object", () => {
    expect(() => agent().describe(REF)).toThrow(AgentUnknownObject)
    expect(agent().describe(ref()).object).toEqual(ref())
  })

  it.each([
    ["a list", { limit: 1 }],
    ["a card", { id: ID }],
    ["a count", { count: true }],
  ])("refuses %s read before the runtime", async (_, form) => {
    calls.length = 0
    const query = { object: REF, ...form } as never
    expect(await failureOf(agent().read(session, query))).toStrictEqual(
      unknownObject
    )
    expect(calls).toEqual([])
  })

  // Охоронець прав судить дію раніше за каталог, тож і відповідь на закритий
  // об'єкт мусить бути його, а не «невідомий».
  it("leaves an action the rights guard refuses to the guard", async () => {
    const issue = {
      action: "issueInvitation",
      object: REF,
      id: ID,
    } as unknown as RowOperation
    await expect(agent().execute(session, [issue])).rejects.toThrow(
      AgentWriteRefused
    )
  })

  // `write` шукає ціль серед регістрів: рантайм відмовляє на закритий об'єкт так
  // само, як на невідомий, а власна відмова тут іншої форми видала б його.
  it("leaves a write of a register to the runtime", async () => {
    calls.length = 0
    const write: Operation = {
      action: "write",
      object: REF,
      mode: "keepExisting",
      filter: {},
      records: [{}],
    }
    await agent().execute(session, [write])
    expect(calls).toHaveLength(1)
  })

  it("refuses a batch with it in any place before the runtime", async () => {
    calls.length = 0
    const first: RowOperation = { action: "create", object: ref(), id: ID }
    expect(
      await failureOf(agent().execute(session, [first, operation("create")]))
    ).toStrictEqual({
      ...unknownObject,
      path: "1.object",
      fate: "not_applied",
    })
    expect(calls).toEqual([])
    await agent().execute(session, [first])
    expect(calls).toHaveLength(1)
  })
})
