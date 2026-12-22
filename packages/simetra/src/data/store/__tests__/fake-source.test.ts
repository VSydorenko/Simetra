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
import { WRITE_SCENARIOS } from "../testing/write-scenarios"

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
  // Таблиця спільна з DB-тестом (issue #1113): звірка версії, CAS за
  // полями й beforeWrite йдуть з одного джерела правди.
  it.each(WRITE_SCENARIOS)("$name", async (scenario) => {
    const { fake, version, run } = setup(scenario.beforeWrite === true)
    const current = fake.edit(TASK, key(1), scenario.foreignEdit)
    const call = run({
      expectedVersion: version,
      values: scenario.values,
      ...(scenario.expectedValues === undefined
        ? {}
        : { expectedValues: scenario.expectedValues }),
    })
    if (scenario.expect.outcome === "ok") {
      await call
      expect(fake.row(TASK, key(1))!.values).toMatchObject(scenario.expect.row)
      return
    }
    await expect(call).rejects.toMatchObject({
      error: {
        code: scenario.expect.code,
        reason: scenario.expect.reason,
        ...(scenario.expect.reason === "fields"
          ? { currentVersion: current }
          : {}),
      },
    })
    // Відмова не змінює рядок: він лишається таким, яким його зробив `foreignEdit`.
    expect(fake.row(TASK, key(1))!.values).toMatchObject(scenario.foreignEdit)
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
