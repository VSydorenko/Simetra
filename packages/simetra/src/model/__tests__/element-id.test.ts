import { describe, expect, it } from "vitest"
import { TWO_WAY_ACTIONS } from "../kinds/actions"
import { KIND_REGISTRY } from "../kinds/registry"
import {
  elementIdSchema,
  isStandardCommandId,
  parseStandardElementId,
  relatedListId,
  standardCommandId,
  standardElementId,
} from "../schemas/element-id"
import { METADATA_KINDS } from "../schemas/metadata-kind"

const OWNER = "00000000-0000-4000-8000-000000000101"

describe("elementIdSchema", () => {
  // Схема розбирає той самий формат, що будує `standardElementId`: інший
  // роздільник, крапка в імені (вона ділить `path`) чи не-UUID власника —
  // уже не id елемента.
  it.each([
    [
      "a synthetic id",
      standardElementId(OWNER, { logicalName: "delta" }),
      true,
    ],
    ["a UUID", OWNER, true],
    ["a non-UUID owner", "lines#delta", false],
    ["an empty name", `${OWNER}#`, false],
    ["a dot in the name", `${OWNER}#a.b`, false],
    ["two separators", `${OWNER}#a#b`, false],
    ["an empty string", "", false],
  ])("%s", (_, id, ok) => {
    expect(elementIdSchema.safeParse(id).success).toBe(ok)
  })
})

describe("elementIdSchema error", () => {
  it("names the rule, the two accepted forms and the fix, not a generic Invalid input", () => {
    for (const bad of ["lines#delta", "total", 5]) {
      const result = elementIdSchema.safeParse(bad)
      expect(result.success).toBe(false)
      const message = result.error?.issues[0]?.message ?? ""
      expect(message).not.toBe("Invalid input")
      expect(message).toContain("elementId.invalid")
      expect(message).toContain("<ownerUUID>#<name>")
      expect(message).toContain("UUID of a declared element")
      expect(message).toContain("not the logical name")
    }
  })
})

describe("parseStandardElementId", () => {
  // Розбір і будова — одна пара: те, що будує `standardElementId`, розбирається
  // назад; UUID оголошеного елемента й зіпсований id — не стандартний елемент.
  it.each([
    [
      "a synthetic id",
      standardElementId(OWNER, { logicalName: "delta" }),
      { ownerId: OWNER, name: "delta" },
    ],
    ["a UUID", OWNER, undefined],
    ["a non-UUID owner", "lines#delta", undefined],
    ["an empty name", `${OWNER}#`, undefined],
    ["a dot in the name", `${OWNER}#a.b`, undefined],
    ["two separators", `${OWNER}#a#b`, undefined],
    ["an empty string", "", undefined],
  ])("%s", (_, id, parsed) => {
    expect(parseStandardElementId(id)).toEqual(parsed)
  })
})

describe("isStandardCommandId", () => {
  const command = { action: "markDeletion", mark: true }
  it.each([
    ["a command of the owner", standardCommandId(OWNER, command), true],
    [
      "a command of another object",
      standardCommandId("00000000-0000-4000-8000-000000000103", command),
      false,
    ],
    [
      "a standard attribute of the owner",
      standardElementId(OWNER, { logicalName: "command" }),
      false,
    ],
    ["a UUID", OWNER, false],
  ])("%s", (_, id, expected) => {
    expect(isStandardCommandId(OWNER, id)).toBe(expected)
  })
})

describe("ids of derived presentation elements", () => {
  const ATTRIBUTE = "00000000-0000-4000-8000-000000000102"

  // Літерали — контракт §5.1: шар налаштувань і пункт підсистеми зберігають
  // ці рядки, тож зміна формату ламає збережене.
  it.each([
    [
      "a standard command",
      standardCommandId(OWNER, { action: "create" }),
      `${OWNER}#command:create`,
    ],
    [
      "the setting direction",
      standardCommandId(OWNER, { action: "markDeletion", mark: true }),
      `${OWNER}#command:markDeletion:mark`,
    ],
    [
      "the clearing direction",
      standardCommandId(OWNER, { action: "markDeletion", mark: false }),
      `${OWNER}#command:markDeletion:unmark`,
    ],
    [
      "a related list of a declared attribute",
      relatedListId(ATTRIBUTE),
      `${ATTRIBUTE}#related`,
    ],
    [
      "a related list of a standard field",
      relatedListId(standardElementId(OWNER, { logicalName: "owner" })),
      `${OWNER}#related:owner`,
    ],
  ])("%s", (_, id, expected) => {
    expect(id).toBe(expected)
    expect(elementIdSchema.safeParse(id).success).toBe(true)
  })

  // Самопосилання: `field` і `relatedList` одного реквізиту — різні адреси.
  it("keeps the related list apart from the field of the same attribute", () => {
    const field = standardElementId(OWNER, { logicalName: "parent" })
    expect(relatedListId(field)).not.toBe(field)
    expect(relatedListId(ATTRIBUTE)).not.toBe(ATTRIBUTE)
  })

  it("does not collide with a standard element on any kind of the registry", () => {
    let commands = 0
    let elements = 0
    for (const kind of METADATA_KINDS) {
      const def = KIND_REGISTRY[kind]
      // Найширший вигляд об'єкта: кожна умовна стандартна колонка й дія.
      const data = {
        kind,
        name: "Sample",
        hierarchical: true,
        owners: [{ kind: "Catalog", name: "Owner" }],
        registrationRequired: true,
        posting: { mode: "none" },
        publishable: true,
        registerType: "balance",
        periodicity: "day",
        writeMode: "independent",
        attributes: [],
        customActions: [],
        tabularSections: [],
      } as never
      const names = [
        ...def.standardColumns(data, undefined),
        ...(def.standardTabularSections?.(data) ?? []),
      ].map((e) => standardElementId(OWNER, e))
      const ids = def
        .actions(data)
        .flatMap(({ name }) =>
          TWO_WAY_ACTIONS.has(name)
            ? [true, false].map((mark) =>
                standardCommandId(OWNER, { action: name, mark })
              )
            : [standardCommandId(OWNER, { action: name })]
        )
      expect(new Set(ids).size, kind).toBe(ids.length)
      expect(
        ids.filter((id) => names.includes(id)),
        kind
      ).toEqual([])
      commands += ids.length
      elements += names.length
    }
    expect(commands).toBeGreaterThan(0)
    expect(elements).toBeGreaterThan(0)
  })
})
