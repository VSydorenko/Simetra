import { operationToWire, catalogIndex, type CatalogEntry } from "simetra/model"
import { describe, expect, it } from "vitest"
import {
  catalogEntryAttribute,
  catalogEntrySection,
} from "../../../model/runtime/__tests__/entries"
import {
  OBJECTS,
  ORG,
  ROOT_OBJECTS,
  S,
  TASK,
  key,
  taskValues,
} from "./core-support"
import { createFakeSource, type FakeSource } from "../testing/fake-source"

const index = catalogIndex(OBJECTS)
const task = OBJECTS[0]!

const setup = (beforeWrite = false) => {
  const fake = createFakeSource({
    objects: OBJECTS,
    ...(beforeWrite ? { beforeWrite: [TASK] } : {}),
  })
  const version = fake.insert(TASK, taskValues(1))
  const run = (op: Record<string, unknown>) => {
    const mapped = operationToWire(index, {
      action: "update",
      object: { kind: "Catalog", name: "Task" },
      id: key(1),
      ...op,
    } as never)
    if (!mapped.ok) throw new Error("fixture: operation does not map")
    return fake.server.run({
      operation: mapped.value,
      kernels: { [task.id]: task.kernelHash },
    })
  }
  return { fake, version, run }
}

describe("fake server: ADR-0096", () => {
  it("CAS by fields ignores a stale version when the changed field matches", async () => {
    const { fake, version, run } = setup()
    fake.edit(TASK, key(1), { notes: "other" })
    await run({
      expectedVersion: version,
      values: { title: "new" },
      expectedValues: { title: "t1" },
    })
    expect(fake.row(TASK, key(1))!.values).toMatchObject({
      title: "new",
      notes: "other",
    })
  })

  it("CAS by fields refuses a diverged changed field with reason fields", async () => {
    const { fake, version, run } = setup()
    const current = fake.edit(TASK, key(1), { title: "theirs" })
    await expect(
      run({
        expectedVersion: version,
        values: { title: "new" },
        expectedValues: { title: "t1" },
      })
    ).rejects.toMatchObject({
      error: {
        code: "command.conflict",
        reason: "fields",
        currentVersion: current,
      },
    })
    expect(fake.row(TASK, key(1))!.values.title).toBe("theirs")
  })

  it("an object with beforeWrite checks the version and refuses with reason version", async () => {
    const { fake, version, run } = setup(true)
    fake.edit(TASK, key(1), { notes: "other" })
    await expect(
      run({
        expectedVersion: version,
        values: { title: "new" },
        expectedValues: { title: "t1" },
      })
    ).rejects.toMatchObject({
      error: { code: "command.conflict", reason: "version" },
    })
    expect(fake.row(TASK, key(1))!.values.title).toBe("t1")
  })

  it("without expectedValues the version decides", async () => {
    const { fake, version, run } = setup()
    fake.edit(TASK, key(1), { notes: "other" })
    await expect(
      run({ expectedVersion: version, values: { title: "new" } })
    ).rejects.toMatchObject({ error: { reason: "version" } })
  })

  it("a section array replaces the section whole and raises the owner version", async () => {
    const { fake, version, run } = setup()
    fake.setLines(TASK, key(1), "lines", [
      { ref: key(11), qty: 1 },
      { ref: key(12), qty: 2 },
    ])
    const owner = fake.row(TASK, key(1))!.version
    await run({
      expectedVersion: owner,
      tabularSections: { lines: [{ ref: key(11), qty: 5 }] },
      deleteIds: { lines: [key(12)] },
    })
    expect(fake.linesOf(TASK, key(1), "lines")).toEqual([
      { ref: key(11), qty: 5 },
    ])
    expect(fake.row(TASK, key(1))!.version).toBeGreaterThan(
      Math.max(owner, version)
    )
  })

  it("a section line with a field outside its insert list is a stale client; the section stays", async () => {
    // `stamp` рядок читає, але не вставляє: T3 звіряє рядок з ключами
    // вставки (`sectionLineFields`), тож таке поле шле лише застарілий клієнт.
    const stamped: CatalogEntry = {
      ...task,
      tabularSections: [
        catalogEntrySection({
          attributes: [
            ...task.tabularSections[0]!.attributes,
            catalogEntryAttribute({
              name: "stamp",
              column: "stamp",
              insert: false,
              update: false,
            }),
          ],
        }),
      ],
    }
    const objects = [stamped, ...OBJECTS.slice(1)]
    const fake = createFakeSource({ objects })
    fake.insert(TASK, taskValues(1))
    const owner = fake.setLines(TASK, key(1), "lines", [
      { ref: key(11), qty: 1 },
    ])
    const run = (line: Record<string, unknown>) => {
      const mapped = operationToWire(catalogIndex(objects), {
        action: "update",
        object: { kind: "Catalog", name: "Task" },
        id: key(1),
        expectedVersion: owner,
        tabularSections: { lines: [line] },
      })
      if (!mapped.ok) throw new Error("fixture: operation does not map")
      return fake.server.run({
        operation: mapped.value,
        kernels: { [stamped.id]: stamped.kernelHash },
      })
    }
    await expect(
      run({ ref: key(11), qty: 5, stamp: "s" })
    ).rejects.toMatchObject({ error: { code: "command.stale-client" } })
    expect(fake.linesOf(TASK, key(1), "lines")).toEqual([
      { ref: key(11), qty: 1 },
    ])
    await run({ ref: key(11), qty: 5 })
    expect(fake.linesOf(TASK, key(1), "lines")).toEqual([
      { ref: key(11), qty: 5 },
    ])
  })

  describe.each([
    ["a plain object", false],
    ["an object with beforeWrite", true],
  ])("expectedValues shape on %s", (_name, beforeWrite) => {
    const invalid = {
      error: { code: "command.invalid", path: "expectedValues" },
    }

    it("refuses expectedValues with a section array", async () => {
      const { run, version } = setup(beforeWrite)
      await expect(
        run({
          expectedVersion: version,
          values: { title: "new" },
          expectedValues: { title: "t1" },
          tabularSections: { lines: [{ ref: key(11), qty: 1 }] },
        })
      ).rejects.toMatchObject(invalid)
    })

    it("refuses expectedValues with deleteIds", async () => {
      const { run, version } = setup(beforeWrite)
      await expect(
        run({
          expectedVersion: version,
          values: { title: "new" },
          expectedValues: { title: "t1" },
          tabularSections: { lines: [] },
          deleteIds: { lines: [key(11)] },
        })
      ).rejects.toMatchObject(invalid)
    })

    it("refuses a key set of expectedValues that differs from values", async () => {
      const { run, version } = setup(beforeWrite)
      await expect(
        run({
          expectedVersion: version,
          values: { title: "new" },
          expectedValues: { title: "t1", notes: "body 1" },
        })
      ).rejects.toMatchObject(invalid)
    })

    it("refuses empty expectedValues", async () => {
      const { run, version } = setup(beforeWrite)
      await expect(
        run({ expectedVersion: version, values: {}, expectedValues: {} })
      ).rejects.toMatchObject(invalid)
    })
  })
})

// «До» — версія рядка перед записом, а не `expectedVersion` клієнта: чужу
// зміну між читанням і записом фейк мусить показати, як і сервер.
describe("fake server: previousVersions", () => {
  it("an update by fields after a foreign change gives the foreign version", async () => {
    const { fake, version, run } = setup()
    const foreign = fake.edit(TASK, key(1), { notes: "other" })
    expect(foreign).toBeGreaterThan(version)
    expect(
      await run({
        expectedVersion: version,
        values: { title: "new" },
        expectedValues: { title: "t1" },
      })
    ).toMatchObject({
      reconciliation: ["fields"],
      previousVersions: [foreign],
    })
  })

  it("an update by version and a markDeletion give the checked version", async () => {
    const { fake, version, run } = setup()
    expect(
      await run({ expectedVersion: version, values: { title: "new" } })
    ).toMatchObject({ previousVersions: [version] })
    const current = fake.row(TASK, key(1))!.version
    expect(
      await run({
        action: "markDeletion",
        expectedVersion: current,
        mark: true,
      })
    ).toMatchObject({ previousVersions: [current] })
  })
})

describe("fake server: create (P4 spec §6.13)", () => {
  const rootIndex = catalogIndex(ROOT_OBJECTS)
  const kernels = Object.fromEntries(
    ROOT_OBJECTS.map((entry) => [entry.id, entry.kernelHash])
  )
  const create = (fake: FakeSource, op: Record<string, unknown>) => {
    const mapped = operationToWire(rootIndex, {
      action: "create",
      ...op,
    } as never)
    if (!mapped.ok) throw new Error("fixture: operation does not map")
    return fake.server.run({ operation: mapped.value, kernels }) as Promise<{
      rows: Record<string, unknown>[]
      changes: { id: string; version: number; operation: string }[]
      previousVersions: (number | null)[]
    }>
  }
  const TASK_REF = { kind: "Catalog", name: "Task" }
  const ORG_REF = { kind: "Catalog", name: "Organization" }

  it("creates a row under the client id and answers it with its change", async () => {
    const fake = createFakeSource({ objects: ROOT_OBJECTS })
    const answer = await create(fake, {
      object: TASK_REF,
      id: key(7),
      values: { org: S, title: "new", notes: "body" },
    })
    const row = fake.row(TASK, key(7))!
    expect(row.values).toMatchObject({ org: S, title: "new", notes: "body" })
    expect(answer.changes).toEqual([
      expect.objectContaining({
        id: key(7),
        version: row.version,
        operation: "create",
      }),
    ])
    expect(answer.previousVersions).toEqual([null])
    // Рядок `run` — без лінивої колонки.
    expect(answer.rows[0]).not.toHaveProperty("notes")
  })

  it("a root takes no client id: the server generates it, creatorMember accepted", async () => {
    const fake = createFakeSource({ objects: ROOT_OBJECTS })
    const answer = await create(fake, {
      object: ORG_REF,
      values: {},
      creatorMember: { user: "u1" },
    })
    const id = answer.changes[0]!.id
    expect(fake.row(ORG, id)).toBeDefined()
    expect(answer.rows[0]!.id).toBe(id)
  })

  it.each([
    [
      "a root with a client id",
      { object: ORG_REF, id: key(8), values: {} },
      "id",
    ],
    [
      "a non-root without an id",
      { object: TASK_REF, values: { org: S, title: "x" } },
      "id",
    ],
  ])("refuses %s", async (_, op, path) => {
    const fake = createFakeSource({ objects: ROOT_OBJECTS })
    await expect(create(fake, op)).rejects.toMatchObject({
      error: { code: "command.invalid", path },
    })
  })
})
