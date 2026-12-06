import { describe, expect, it } from "vitest"
import { standardElementId } from "../../schemas/element-id"
import { catalogIndex } from "../mapping"
import type { ErrorPathKind } from "../errors"
import { pathFromWire, pathToWire } from "../path"
import {
  MEMBERSHIP_ID,
  OBJECT_ID,
  SECTION_ID,
  catalogEntry,
  catalogEntryAttribute,
  catalogEntrySection,
} from "./entries"

const ODD_ID = "00000000-0000-4000-8000-000000000201"
const ROLES_ID = standardElementId(OBJECT_ID, { logicalName: "roles" })

// Колонки відмінні від імен: тест бачить, що сегмент справді змапився.
const root = catalogEntry({
  versionColumn: "version_no",
  creatorMembership: MEMBERSHIP_ID,
  attributes: [
    catalogEntryAttribute({ name: "title", column: "title_col" }),
    catalogEntryAttribute({ name: "tags", column: "tag_list", array: true }),
    catalogEntryAttribute({
      name: "subject",
      column: "subject_id",
      type: "Ref",
      maxLength: undefined,
      pair: {
        typeColumn: "subject_type",
        targets: [
          { object: { kind: "Catalog", name: "Project" }, label: "project" },
        ],
      },
    }),
  ],
  tabularSections: [
    catalogEntrySection({
      attributes: [
        catalogEntryAttribute({ name: "qty", column: "qty_col" }),
        catalogEntryAttribute({
          name: "marks",
          column: "mark_list",
          array: true,
        }),
      ],
    }),
    catalogEntrySection({
      id: ROLES_ID,
      name: "roles",
      table: { schema: "public", name: "task_roles" },
      attributes: [catalogEntryAttribute({ name: "role", column: "role_id" })],
    }),
  ],
})

const membership = catalogEntry({
  id: MEMBERSHIP_ID,
  name: "Member",
  key: "member_id",
  attributes: [catalogEntryAttribute({ name: "user", column: "user_id" })],
  tabularSections: [],
})

// Об'єкт без реквізитів і без членства: його шляхи проходять без змін.
const odd = catalogEntry({
  id: ODD_ID,
  name: "Odd",
  attributes: [],
  tabularSections: [],
})

const index = catalogIndex([root, membership, odd])

describe("pathToWire / pathFromWire", () => {
  it.each<[string, ErrorPathKind, string, string]>([
    ["a header attribute", "attribute", "title", "title_col"],
    ["an array item", "attribute", "tags.1", "tag_list.1"],
    ["a pair by its id column", "attribute", "subject", "subject_id"],
    ["the key", "attribute", "ref", "id"],
    ["the version", "attribute", "version", "version_no"],
    ["a section", "attribute", "lines", SECTION_ID],
    ["a section line", "attribute", "lines.0", `${SECTION_ID}.0`],
    ["a line attribute", "attribute", "lines.0.qty", `${SECTION_ID}.0.qty_col`],
    ["a line key", "attribute", "lines.0.ref", `${SECTION_ID}.0.id`],
    [
      "a line array item",
      "attribute",
      "lines.0.marks.2",
      `${SECTION_ID}.0.mark_list.2`,
    ],
    [
      "a section attribute without index",
      "attribute",
      "lines.qty",
      `${SECTION_ID}.qty_col`,
    ],
    [
      "a standard section",
      "attribute",
      "roles.1.role",
      `${ROLES_ID}.1.role_id`,
    ],
    [
      "an unknown line name",
      "attribute",
      "lines.0.nope",
      `${SECTION_ID}.0.nope`,
    ],
    ["__proto__", "attribute", "__proto__", "__proto__"],
    [
      "a line __proto__",
      "attribute",
      "lines.0.__proto__",
      `${SECTION_ID}.0.__proto__`,
    ],
    [
      "a member attribute",
      "creatorMember",
      "creatorMember.user",
      "creatorMember.user_id",
    ],
    [
      "the member key",
      "creatorMember",
      "creatorMember.ref",
      "creatorMember.member_id",
    ],
    [
      "a base value",
      "expectedValues",
      "expectedValues.title",
      "expectedValues.title_col",
    ],
    [
      "a base pair",
      "expectedValues",
      "expectedValues.subject",
      "expectedValues.subject_id",
    ],
    [
      "a base array item",
      "expectedValues",
      "expectedValues.tags.1",
      "expectedValues.tag_list.1",
    ],
    [
      "an unknown base name",
      "expectedValues",
      "expectedValues.nope",
      "expectedValues.nope",
    ],
    [
      "the creatorMember container",
      "structural",
      "creatorMember",
      "creatorMember",
    ],
    ["the values container", "structural", "values", "values"],
    [
      "the expectedValues container",
      "structural",
      "expectedValues",
      "expectedValues",
    ],
    ["a read path", "structural", "orderBy.0.attribute", "orderBy.0.attribute"],
    ["expectedVersion", "structural", "expectedVersion", "expectedVersion"],
    ["an application path", "structural", "invoice.total.1", "invoice.total.1"],
  ])("maps %s (%s)", (_, kind, logical, wire) => {
    expect(pathToWire(index, OBJECT_ID, kind, logical)).toBe(wire)
    expect(pathFromWire(index, OBJECT_ID, kind, wire)).toBe(logical)
  })

  it.each<[ErrorPathKind, string]>([
    ["structural", "action"],
    ["structural", "values"],
    ["structural", "tabularSections"],
    ["structural", "creatorMember"],
    ["structural", "orderBy.0.attribute"],
    ["structural", "include.0"],
    ["structural", "tabularSections.0"],
    ["structural", "tabularSection"],
    ["structural", "expectedVersion"],
    ["attribute", "title"],
    ["attribute", "lines.0.qty"],
    ["creatorMember", "creatorMember.user"],
    ["expectedValues", "expectedValues.title"],
    // Ключ запису: T3 називає його лише `keyName` (колонка `id` на дроті).
    ["attribute", "ref"],
    ["attribute", "lines.0.ref"],
  ])("pathFromWire inverts pathToWire for %s %s", (kind, path) => {
    expect(
      pathFromWire(
        index,
        OBJECT_ID,
        kind,
        pathToWire(index, OBJECT_ID, kind, path)
      )
    ).toBe(path)
  })

  // Вид задає виробник, тож реквізит з іменем структурного слова не губиться,
  // а структурний шлях не мапиться як реквізит (#349).
  describe("names equal to structural heads", () => {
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
    const named = catalogEntry({
      id: ODD_ID,
      name: "Odd",
      creatorMembership: MEMBERSHIP_ID,
      attributes: [
        catalogEntryAttribute({ name: "title", column: "title_col" }),
        ...WORDS.map((w) =>
          catalogEntryAttribute({ name: w, column: `${w}_col` })
        ),
      ],
      tabularSections: [],
    })
    const own = catalogIndex([named, membership])

    it.each(WORDS)(
      "maps the attribute %s and keeps the structural path",
      (w) => {
        expect(pathToWire(own, ODD_ID, "attribute", w)).toBe(`${w}_col`)
        expect(pathFromWire(own, ODD_ID, "attribute", `${w}_col`)).toBe(w)
        expect(pathToWire(own, ODD_ID, "attribute", `${w}.1`)).toBe(
          `${w}_col.1`
        )
        expect(pathToWire(own, ODD_ID, "structural", w)).toBe(w)
        expect(pathFromWire(own, ODD_ID, "structural", w)).toBe(w)
        expect(pathToWire(own, ODD_ID, "structural", `${w}.1`)).toBe(`${w}.1`)
        expect(pathFromWire(own, ODD_ID, "structural", `${w}_col`)).toBe(
          `${w}_col`
        )
      }
    )

    it("maps expectedValues.<attr> by kind with an attribute expectedValues", () => {
      expect(
        pathToWire(own, ODD_ID, "expectedValues", "expectedValues.title")
      ).toBe("expectedValues.title_col")
      expect(
        pathFromWire(
          own,
          ODD_ID,
          "expectedValues",
          "expectedValues.expectedValues_col"
        )
      ).toBe("expectedValues.expectedValues")
      expect(
        pathToWire(own, ODD_ID, "expectedValues", "expectedValues.values")
      ).toBe("expectedValues.values_col")
    })

    it("maps creatorMember.<attr> by kind with an attribute creatorMember", () => {
      expect(
        pathToWire(own, ODD_ID, "creatorMember", "creatorMember.user")
      ).toBe("creatorMember.user_id")
      expect(
        pathFromWire(own, ODD_ID, "creatorMember", "creatorMember.user_id")
      ).toBe("creatorMember.user")
    })

    it("never maps a structural path, whatever the columns are called", () => {
      expect(
        pathToWire(own, ODD_ID, "structural", "expectedValues.title")
      ).toBe("expectedValues.title")
      expect(pathToWire(own, ODD_ID, "structural", "creatorMember.user")).toBe(
        "creatorMember.user"
      )
    })
  })

  it("keeps the path of an unknown object", () => {
    const unknown = "00000000-0000-4000-8000-000000000999"
    expect(pathToWire(index, unknown, "attribute", "lines.0.qty")).toBe(
      "lines.0.qty"
    )
    expect(pathFromWire(index, unknown, "attribute", `${SECTION_ID}.0`)).toBe(
      `${SECTION_ID}.0`
    )
  })

  it("keeps creatorMember paths of an object without a membership catalog", () => {
    expect(
      pathToWire(index, ODD_ID, "creatorMember", "creatorMember.user")
    ).toBe("creatorMember.user")
  })

  it("leaves a path of another form alone under creatorMember and expectedValues", () => {
    expect(pathToWire(index, OBJECT_ID, "creatorMember", "title")).toBe("title")
    expect(pathToWire(index, OBJECT_ID, "expectedValues", "title")).toBe(
      "title"
    )
  })
})
