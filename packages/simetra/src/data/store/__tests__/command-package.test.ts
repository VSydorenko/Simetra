import { STANDARD_ACTIONS, type MetadataRef } from "simetra/model"
import { describe, expect, it } from "vitest"
import { DataError, ident } from "../../errors"
import {
  MARK_COLUMN,
  WRITER_ACTIONS,
  commandPackage,
  performableAction,
  type CommandPackage,
  type PackageExecutor,
  type TargetFacts,
} from "../command-package"

const object = { kind: "catalog", name: "Item" } as unknown as MetadataRef
const row = { key: "k1", expectedVersion: 3 }
const idle: TargetFacts = { confirmed: true, mark: true, ownMutation: false }

const mark = (
  mark: boolean,
  facts?: TargetFacts,
  target: { key: string; expectedVersion: number } = row
) =>
  commandPackage({
    action: "markDeletion",
    object,
    target,
    payload: { mark },
    facts,
  })

describe("command package: operations", () => {
  it("update gives one operation by id and version", () => {
    const pkg = commandPackage({
      action: "update",
      object,
      target: row,
      payload: { values: { title: "x" }, mark: true },
    })
    expect(pkg).toEqual([
      {
        action: "update",
        object,
        id: "k1",
        expectedVersion: 3,
        values: { title: "x" },
      },
    ])
  })

  it("create gives one operation with the creatorMember of the target", () => {
    const pkg = commandPackage({
      action: "create",
      object,
      target: { new: true, creatorMember: { role: "r" } },
      payload: { values: { title: "x" } },
    })
    expect(pkg).toEqual([
      {
        action: "create",
        object,
        values: { title: "x" },
        creatorMember: { role: "r" },
      },
    ])
  })

  it("markDeletion gives one operation with the direction", () => {
    expect(mark(false, { ...idle, mark: true })).toEqual([
      {
        action: "markDeletion",
        object,
        id: "k1",
        expectedVersion: 3,
        mark: false,
      },
    ])
  })

  it("markDeletion ignores values and a draft of tabular sections", () => {
    const pkg = commandPackage({
      action: "markDeletion",
      object,
      target: row,
      payload: { mark: true, values: { a: 1 }, tabularSections: { s: [] } },
    })
    expect(pkg).toHaveLength(1)
  })
})

describe("command package: local noop (Р-811-7)", () => {
  it("is empty for a confirmed row already in the target state", () => {
    expect(mark(true, idle)).toHaveLength(0)
  })

  it("does not flip a row in the target state: it is skipped", () => {
    expect(mark(true, idle)).not.toEqual([
      expect.objectContaining({ mark: false }),
    ])
  })

  it("sends when the mark differs", () => {
    expect(mark(false, idle)).toHaveLength(1)
  })

  it("sends when the row is not confirmed", () => {
    expect(mark(true, { ...idle, confirmed: false })).toHaveLength(1)
    expect(mark(true)).toHaveLength(1)
  })

  it("sends when the key has a mutation of its own", () => {
    expect(mark(true, { ...idle, ownMutation: true })).toHaveLength(1)
  })

  it("checks the version before the noop, whatever the row", () => {
    for (const expectedVersion of [0, -1, 1.5, Number.NaN]) {
      expect(() => mark(true, idle, { key: "k1", expectedVersion })).toThrow(
        DataError
      )
    }
  })
})

describe("command package: DataErrors", () => {
  const code = (fn: () => unknown): string => {
    try {
      fn()
    } catch (e) {
      expect(e).toBeInstanceOf(DataError)
      return (e as DataError).code
    }
    throw new Error("did not throw")
  }

  it("markDeletion without a boolean mark", () => {
    for (const payload of [undefined, {}, { mark: "yes" }]) {
      expect(
        code(() =>
          commandPackage({
            action: "markDeletion",
            object,
            target: row,
            payload,
          })
        )
      ).toBe("data.perform-mark-required")
    }
  })

  it("update and create refuse tabularSections", () => {
    const payload = { tabularSections: {} }
    expect(
      code(() =>
        commandPackage({ action: "update", object, target: row, payload })
      )
    ).toBe("data.perform-tabular-sections-pending")
    expect(
      code(() =>
        commandPackage({
          action: "create",
          object,
          target: { new: true },
          payload,
        })
      )
    ).toBe("data.perform-tabular-sections-pending")
  })

  it("action and target must match", () => {
    expect(
      code(() => commandPackage({ action: "create", object, target: row }))
    ).toBe("data.perform-target-mismatch")
    for (const action of ["update", "markDeletion"] as const)
      expect(
        code(() =>
          commandPackage({
            action,
            object,
            target: { new: true },
            payload: { mark: true },
          })
        )
      ).toBe("data.perform-target-mismatch")
  })

  it("a word outside the vocabulary, delete and unperformed words", () => {
    expect(code(() => performableAction(ident("customThing")))).toBe(
      "data.perform-unknown-action"
    )
    expect(code(() => performableAction(ident("delete")))).toBe(
      "data.perform-delete-pending"
    )
    for (const a of ["read", "post", "unpost", "publish"])
      expect(code(() => performableAction(ident(a)))).toBe(
        "data.perform-not-performable"
      )
  })

  it("the messages carry the code and the fix", () => {
    expect(() => performableAction(ident("post"))).toThrow(
      /perform got the action post\b.*does not perform.*\(data\.perform-not-performable\)$/
    )
  })
})

describe("action table", () => {
  it("covers the whole vocabulary and performs the three actions", () => {
    expect(Object.keys(WRITER_ACTIONS).sort()).toEqual(
      [...STANDARD_ACTIONS].sort()
    )
    for (const a of ["update", "create", "markDeletion"])
      expect(performableAction(ident(a))).toBe(a)
  })

  it("reads the mark column from the registry", () => {
    expect(MARK_COLUMN).toBe("deletionMark")
  })
})

describe("CommandPackage brand", () => {
  const run: PackageExecutor<number> = (pkg) => pkg.length
  const plain = [
    {
      action: "markDeletion",
      object,
      id: "k1",
      expectedVersion: 1,
      mark: true,
    },
  ] as const

  it("the executor takes a package, not a plain operation array", () => {
    const pkg: CommandPackage = mark(true)
    expect(run(pkg)).toBe(1)
    // @ts-expect-error — звичайний масив операцій без бренду не пакет
    expect(run(plain)).toBe(1)
  })
})
