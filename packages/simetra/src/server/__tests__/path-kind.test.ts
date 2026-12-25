import {
  CommandFailure,
  runtimeCatalogSchema,
  type CommandError,
  type RuntimeAttribute,
  type RuntimeCatalog,
} from "simetra/model"
import { describe, expect, it } from "vitest"
import { prepareInput } from "../phase"
import { prepareRead } from "../read"
import { PREPARE, commandObject, ID, rootCatalog } from "./fixtures"
import { ORGANIZATION } from "./harness"

/**
 * Вид шляху помилки задає виробник (#349): реквізит, названий як голова
 * конверта, не змінює виду шляху відмови конверта.
 */

const WORDS = [
  "action",
  "object",
  "mark",
  "values",
  "expectedValues",
  "creatorMember",
  "where",
  "owner",
]
const attribute = (name: string): RuntimeAttribute => ({
  name,
  column: `${name}_col`,
  pgType: "text",
  castType: "text",
  type: "String",
  required: false,
  insert: true,
  update: true,
  maxLength: 3,
})

const ODD = { kind: "Catalog" as const, name: "Odd" }
// Реквізити названі як голови конверта: вид шляху — єдине, що їх розрізняє.
const oddCatalog: RuntimeCatalog = runtimeCatalogSchema.parse({
  format: 1,
  sortLanguage: "en-US",
  timezone: "UTC",
  platformVersion: "0.0.0-test",
  scopeKinds: false,
  snapshotHash: "hash-1",
  objects: [
    commandObject({
      name: "Odd",
      table: "odd",
      attributes: WORDS.map(attribute),
    }),
  ],
})

const refusalOf = (
  input: unknown,
  on: RuntimeCatalog = oddCatalog
): CommandError | undefined => {
  try {
    prepareInput(on, input, PREPARE)
  } catch (e) {
    if (e instanceof CommandFailure) return e.error
    throw e
  }
  return undefined
}

describe("pathKind of the refusals of prepareInput", () => {
  it("an unknown object is structural", () => {
    expect(
      refusalOf({
        action: "create",
        object: { kind: "Catalog", name: "Nope" },
        values: {},
      })
    ).toEqual({
      code: "command.invalid",
      path: "object",
      pathKind: "structural",
    })
  })

  it("an action the object does not have is structural", () => {
    expect(
      refusalOf({ action: "publish", object: ODD, id: ID, expectedVersion: 1 })
    ).toMatchObject({
      code: "command.invalid",
      path: "action",
      pathKind: "structural",
      object: ODD,
    })
  })

  // Схема операції називає шлях `action` навіть для відомого об'єкта, у якого
  // є реквізит `action`: мапер не повинен прийняти його за реквізит.
  it("a schema refusal stays structural beside an attribute of the same name", () => {
    expect(refusalOf({ action: "nope", object: ODD, id: ID })).toMatchObject({
      code: "command.invalid",
      path: "action",
      pathKind: "structural",
      object: ODD,
    })
  })

  it("a value error is an attribute path, whatever the attribute is called", () => {
    for (const word of WORDS) {
      expect(
        refusalOf({
          action: "create",
          object: ODD,
          id: ID,
          values: { [word]: 1 },
        })
      ).toEqual({
        code: "command.invalid",
        path: word,
        pathKind: "attribute",
        object: ODD,
      })
    }
  })

  it("a base value error is an expectedValues path", () => {
    expect(
      refusalOf({
        action: "update",
        object: ODD,
        id: ID,
        expectedVersion: 1,
        values: { values: "a" },
        expectedValues: { values: 1 },
      })
    ).toEqual({
      code: "command.invalid",
      path: "expectedValues.values",
      pathKind: "expectedValues",
      object: ODD,
    })
  })

  it("the expectedValues container is structural", () => {
    expect(
      refusalOf({
        action: "update",
        object: ODD,
        id: ID,
        expectedVersion: 1,
        values: { values: "a" },
        expectedValues: {},
      })
    ).toMatchObject({
      path: "expectedValues",
      pathKind: "structural",
    })
  })

  it("a section over the limit is an attribute path", () => {
    expect(
      refusalOf(
        {
          action: "create",
          object: ORGANIZATION,
          tabularSections: {
            lines: Array.from({ length: 100_000 }, () => ({})),
          },
        },
        rootCatalog
      )
    ).toMatchObject({
      reason: "tabular-too-large",
      path: "lines",
      pathKind: "attribute",
    })
  })
})

describe("pathKind of the refusals of prepareRead", () => {
  it("a bad where is structural", () => {
    const refused = prepareRead(oddCatalog, {
      object: ODD,
      where: { attribute: "nope", op: "eq", value: "a" },
      limit: 10,
    })
    expect(refused).toMatchObject({
      error: {
        code: "command.invalid",
        path: "where.attribute",
        pathKind: "structural",
        object: ODD,
      },
    })
  })

  it("an envelope refusal beside an attribute of the same name is structural", () => {
    const refused = prepareRead(oddCatalog, { object: ODD, where: 1 })
    expect(refused).toMatchObject({
      error: { path: expect.stringMatching(/^where/), pathKind: "structural" },
    })
  })
})
