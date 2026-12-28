import { describe, expect, it } from "vitest"
import { isAttributeEmpty, isFilledByDatabase } from "../emptiness"
import type { RuntimeAttribute } from "../catalog"
import { EMPTINESS_CASES } from "./emptiness-cases"

describe("isAttributeEmpty", () => {
  it.each(EMPTINESS_CASES)("$name: $empty", ({ attribute, value, empty }) => {
    expect(isAttributeEmpty(attribute, value)).toBe(empty)
  })

  it("takes an absent value for an empty one", () => {
    expect(isAttributeEmpty({ type: "String" }, undefined)).toBe(true)
  })
})

describe("isFilledByDatabase", () => {
  const facts = { required: false }

  // Стовпці: `create` без ключа, `create` з `null`, `update` з `null`, `post`.
  it.each<
    [string, Partial<RuntimeAttribute> & { required: boolean }, string, string]
  >([
    ["required", { required: true, notNull: true }, "none", ""],
    ["nothing said", facts, "none", ""],
    // `required: false` тут — не типове значення: вимагає проведення чи елемент.
    ["required on post", { ...facts, requiredOnPost: true }, "none", ""],
    [
      "required for an item",
      { ...facts, requiredForItem: true, notNullForItem: true },
      "none",
      "",
    ],
    ["a literal default", { ...facts, defaultValue: "a" }, "absent", ""],
    ["a default false", { ...facts, defaultValue: false }, "absent", ""],
    ["a computed default", { ...facts, notNull: true }, "absent", ""],
    [
      "a computed default of an item",
      { ...facts, notNullForItem: true },
      "absent",
      "",
    ],
    // `fill` (`now`, `today`, `newUuid`): кандидат його не несе.
    [
      "a default of the database, required on post",
      { ...facts, requiredOnPost: true, filledByDefault: true },
      "absent",
      "",
    ],
    ["generated", { ...facts, generated: true }, "create", ""],
    ["a number", { ...facts, autonumber: true }, "create", "update"],
    ["a document date", { ...facts, autotime: true }, "create", "update"],
    [
      "a handler",
      { required: true, notNull: true, filledByHandler: true },
      "create",
      "update",
    ],
  ])("%s", (_, attribute, onCreate, onUpdate) => {
    expect({
      absent: isFilledByDatabase(attribute, "create", false),
      createNull: isFilledByDatabase(attribute, "create", true),
      update: isFilledByDatabase(attribute, "update", true),
      updateAbsent: isFilledByDatabase(attribute, "update", false),
      post: isFilledByDatabase(attribute, "post", false),
    }).toEqual({
      absent: onCreate !== "none",
      createNull: onCreate === "create",
      update: onUpdate === "update",
      updateAbsent: onUpdate === "update",
      post: false,
    })
  })
})
