import {
  STANDARD_ACTIONS,
  type CatalogEntry,
  type MetadataRef,
} from "simetra/model"
import { describe, expect, it } from "vitest"
import {
  catalogEntry,
  catalogEntryAttribute,
  catalogEntrySection,
} from "../../../model/runtime/__tests__/entries"
import { DataError, ident } from "../../errors"
import {
  MARK_COLUMN,
  WRITER_ACTIONS,
  checkCall,
  checkVersion,
  commandPackage,
  isMarkNoop,
  performableAction,
  performsOn,
  readsRow,
  type WriterCommand,
} from "../command-package"

const object = { kind: "Document", name: "Item" } as unknown as MetadataRef
const row = { key: "k1", expectedVersion: 3 }
const over = { object, id: "k1", expectedVersion: 3 }
const values = { title: "x" }
const document = catalogEntry()
/** Ключ рядка ТЧ: UUID малими літерами, літера в ньому є завжди. */
const lineKey = (n: number) =>
  `a0000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const line = { ref: lineKey(1), qty: 1 }
const other = { ref: lineKey(2), qty: 2 }

/*
 * Склад — таблиця спеки пакета §5.2, рядок за рядком. Версію викликача несе
 * рівно перша операція над ключем: друга з версією дала б відмову ланцюга, а
 * перша без неї — запис поверх чужої зміни.
 */
describe("command package: the composition", () => {
  const update = { action: "update", ...over, values }
  const post = { action: "post", object, id: "k1" }
  const posted = { posted: true }
  const cases: [string, WriterCommand, unknown[]][] = [
    ["post with values", { action: "post", ...over, values }, [update, post]],
    [
      "post without values",
      { action: "post", ...over, values: {} },
      [{ ...post, expectedVersion: 3 }],
    ],
    [
      "post of a new row",
      { action: "post", object, id: "k1", expectedVersion: undefined, values },
      [{ action: "create", object, id: "k1", values }, post],
    ],
    // Рядки несе лише створення: `post` над тим самим ключем їх не повторює.
    [
      "post of a new row with lines",
      {
        ...{ action: "post", object, id: "k1", expectedVersion: undefined },
        ...{ values, tabularSections: { lines: [line], notes: [] } },
      },
      [
        {
          ...{ action: "create", object, id: "k1", values },
          tabularSections: { lines: [line], notes: [] },
        },
        post,
      ],
    ],
    [
      "update over a posted row",
      { action: "update", ...over, values, row: posted },
      [update, post],
    ],
    [
      "update over a draft",
      { action: "update", ...over, values, row: { posted: false } },
      [update],
    ],
    [
      "update that does not read the row",
      { action: "update", ...over, values, expectedValues: { title: "a" } },
      [{ ...update, expectedValues: { title: "a" } }],
    ],
    [
      "unpost",
      { action: "unpost", ...over, values: {} },
      [{ action: "unpost", ...over }],
    ],
    // Проведення позначеного скасовує сервер, а не друга операція клієнта.
    [
      "markDeletion of a posted row",
      { action: "markDeletion", ...over, values: {}, mark: true, row: posted },
      [{ action: "markDeletion", ...over, mark: true }],
    ],
    [
      "create",
      {
        action: "create",
        object,
        id: undefined,
        expectedVersion: undefined,
        values,
        creatorMember: { role: "r" },
      },
      [{ action: "create", object, values, creatorMember: { role: "r" } }],
    ],
  ]
  it.each(cases)("%s", (_, command, operations) => {
    expect(commandPackage(command)).toStrictEqual(operations)
  })
})

describe("command package: facts of the object", () => {
  const entry = (operationFacts?: unknown) =>
    ({ operationFacts }) as unknown as CatalogEntry
  const right = { right: "post" }

  it("post and unpost need their core; the other actions do not ask", () => {
    const document = entry({ post: right, unpost: right })
    for (const action of ["post", "unpost"] as const) {
      expect(performsOn(document, action)).toBe(true)
      expect(performsOn(entry({}), action)).toBe(false)
      expect(performsOn(entry(), action)).toBe(false)
    }
    expect(performsOn(entry(), "update")).toBe(true)
  })

  it("only an update over an object with reopening depends on the row", () => {
    const reopens = entry({ unpost: { ...right, reopen: true } })
    expect(readsRow(reopens, "update")).toBe(true)
    expect(readsRow(entry({ unpost: right }), "update")).toBe(false)
    for (const action of ["post", "unpost", "markDeletion", "create"] as const)
      expect(readsRow(reopens, action)).toBe(false)
  })
})

describe("command package: local noop", () => {
  const idle = { confirmed: true, mark: true, ownMutation: false }

  it("only for a confirmed row already in the target state without an own mutation", () => {
    expect(isMarkNoop(idle, true)).toBe(true)
    expect(isMarkNoop(idle, false)).toBe(false)
    expect(isMarkNoop({ ...idle, confirmed: false }, true)).toBe(false)
    expect(isMarkNoop({ ...idle, ownMutation: true }, true)).toBe(false)
  })
})

describe("command package: DataErrors", () => {
  const code = (fn: () => unknown): string | undefined => {
    try {
      fn()
    } catch (e) {
      expect(e).toBeInstanceOf(DataError)
      return (e as DataError).code
    }
    return undefined
  }

  it("markDeletion without a boolean mark", () => {
    for (const payload of [undefined, {}, { mark: "yes" }])
      expect(
        code(() => checkCall(document, "markDeletion", row, payload))
      ).toBe("data.perform-mark-required")
  })

  it("the lines go only to a new row; the actions without values ignore them", () => {
    const payload = { tabularSections: { lines: [line] }, mark: true }
    const pending = "data.perform-tabular-sections-pending"
    for (const action of ["update", "post"] as const)
      for (const target of [row, [row], []])
        expect(code(() => checkCall(document, action, target, payload))).toBe(
          pending
        )
    const fresh = { new: true, key: "k1" }
    for (const action of ["create", "post"] as const)
      expect(
        code(() => checkCall(document, action, fresh, payload))
      ).toBeUndefined()
    for (const action of ["markDeletion", "unpost"] as const)
      expect(
        code(() => checkCall(document, action, row, payload))
      ).toBeUndefined()
  })

  it.each<[string, unknown, string | undefined]>([
    ["no section", {}, undefined],
    ["an empty array", { lines: [] }, undefined],
    ["a line of its key alone", { lines: [{ ref: lineKey(1) }] }, undefined],
    ["null", null, "data.perform-payload-invalid"],
    ["an array of sections", [], "data.perform-payload-invalid"],
    ["one line, no array", { lines: line }, "data.perform-payload-invalid"],
    ["a null line", { lines: [line, null] }, "data.perform-payload-invalid"],
    // eslint-disable-next-line no-sparse-arrays
    ["a hole", { lines: [line, , other] }, "data.perform-payload-invalid"],
    ["an unknown section", { other: [] }, "data.unknown-section"],
    [
      "a line without its key",
      { lines: [line, { qty: 1 }] },
      "data.line-key-invalid",
    ],
    [
      "a key of another name",
      { lines: [{ id: lineKey(1) }] },
      "data.line-key-invalid",
    ],
    ["an empty key", { lines: [{ ref: "" }] }, "data.line-key-invalid"],
    [
      "a key that is not a UUID",
      { lines: [line, { ref: "abc" }] },
      "data.line-key-invalid",
    ],
    [
      "a key that is not a string",
      { lines: [{ ref: 1 }] },
      "data.line-key-invalid",
    ],
    // Сервер його прийняв би, а віддав би малими: для клієнта це інший рядок.
    [
      "a key in upper case",
      { lines: [{ ref: lineKey(1).toUpperCase() }] },
      "data.line-key-invalid",
    ],
    [
      "one key in two lines of a section",
      { lines: [line, other, { ...line, qty: 3 }] },
      "data.line-key-invalid",
    ],
    [
      "one key in lines of two sections",
      { lines: [line], notes: [line] },
      undefined,
    ],
    ["sections that are a Map", new Map(), "data.perform-payload-invalid"],
    [
      "an unknown field",
      { lines: [line, { ...other, other: 1 }] },
      "data.unknown-attribute",
    ],
    // Шлях на дріт ці два імена знає, а сервер відмовив би за списком вставки.
    [
      "the line number",
      { lines: [{ ...line, lineNumber: 1 }] },
      "data.unknown-attribute",
    ],
    [
      "the owner",
      { lines: [{ ...line, parent: "k1" }] },
      "data.unknown-attribute",
    ],
    [
      "an attribute without the insert grant",
      { lines: [{ ...line, stamp: "s" }] },
      "data.unknown-attribute",
    ],
  ])("the lines of a new row: %s", (_, tabularSections, expected) => {
    const stamp = { name: "stamp", column: "stamp", insert: false }
    const section = catalogEntrySection()
    const entry = catalogEntry({
      tabularSections: [
        {
          ...section,
          attributes: [...section.attributes, catalogEntryAttribute(stamp)],
        },
        { ...section, id: lineKey(9), name: "notes" },
      ],
    })
    expect(
      code(() => checkCall(entry, "create", { new: true }, { tabularSections }))
    ).toBe(expected)
  })

  // Три випадки одного коду: який саме, каже лише текст.
  it.each([
    ["without its key ref", [{ qty: 1 }]],
    ["whose key ref is not a lowercase UUID", [{ ref: "abc" }]],
    ["two lines with one key ref", [line, line]],
  ])("the text names the case: %s", (text, lines) => {
    const payload = { tabularSections: { lines } }
    expect(() => checkCall(document, "create", { new: true }, payload)).toThrow(
      `${text}. `
    )
  })

  it("a new scope kind root takes no lines", () => {
    const root = catalogEntry({ rootCreate: true })
    const payload = { tabularSections: { lines: [line] } }
    expect(code(() => checkCall(root, "create", { new: true }, payload))).toBe(
      "data.perform-root-tabular-sections"
    )
  })

  // `post` нового рядка без ключа: повтор після втраченої відповіді провів би
  // другий документ.
  it("action and target must match", () => {
    const payload = { mark: true }
    const mismatch = "data.perform-target-mismatch"
    const fresh = { new: true, key: "k1" }
    const targets = { row, rows: [row], fresh, keyless: { new: true } }
    const taken = {
      create: ["fresh", "keyless"],
      update: ["row", "rows"],
      markDeletion: ["row", "rows"],
      unpost: ["row", "rows"],
      post: ["row", "rows", "fresh"],
    } as const
    for (const [action, fits] of Object.entries(taken))
      for (const [name, target] of Object.entries(targets))
        expect(
          code(() =>
            checkCall(document, action as keyof typeof taken, target, payload)
          ),
          `${action} over ${name}`
        ).toBe(
          (fits as readonly string[]).includes(name) ? undefined : mismatch
        )
  })

  it("the version pair of a row, and none of a new one", () => {
    for (const expectedVersion of [0, -1, 1.5, Number.NaN])
      expect(
        code(() => checkVersion("post", object, { key: "k1", expectedVersion }))
      ).toBe("data.version-required")
    expect(
      code(() => checkVersion("post", object, { ...row, versionEpoch: "no" }))
    ).toBe("data.version-required")
    expect(code(() => checkVersion("post", object, row))).toBeUndefined()
    expect(
      code(() => checkVersion("post", object, { new: true }))
    ).toBeUndefined()
  })

  it("a word outside the vocabulary, delete and unperformed words", () => {
    expect(code(() => performableAction(ident("customThing")))).toBe(
      "data.perform-unknown-action"
    )
    expect(code(() => performableAction(ident("delete")))).toBe(
      "data.perform-delete-pending"
    )
    for (const a of ["read", "write", "publish", "use"])
      expect(code(() => performableAction(ident(a)))).toBe(
        "data.perform-not-performable"
      )
  })
})

describe("action table", () => {
  it("covers the whole vocabulary and performs its actions", () => {
    expect(Object.keys(WRITER_ACTIONS).sort()).toEqual(
      [...STANDARD_ACTIONS].sort()
    )
    for (const a of ["update", "create", "markDeletion", "post", "unpost"])
      expect(performableAction(ident(a))).toBe(a)
  })

  it("reads the mark column from the registry", () => {
    expect(MARK_COLUMN).toBe("deletionMark")
  })
})
