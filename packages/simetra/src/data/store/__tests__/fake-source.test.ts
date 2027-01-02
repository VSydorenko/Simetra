import {
  operationToWire,
  catalogIndex,
  readPartToWire,
  readResultFromWire,
  CommandFailure,
  decodeRow,
  keysetFilter,
  type CatalogEntry,
  type MetadataRef,
  type Operation,
  type ReadRows,
  type ServerReadQuery,
  type WireRow,
  type WireReadParts,
} from "simetra/model"
import { describe, expect, it } from "vitest"
import {
  catalogEntry,
  catalogEntryAttribute,
  catalogEntryRecords,
  catalogEntryRegister,
  catalogEntrySection,
} from "../../../model/runtime/__tests__/entries"
import {
  OBJECTS,
  POSTING_OBJECTS,
  ORG,
  ROOT_OBJECTS,
  S,
  TASK,
  key,
  taskValues,
} from "./core-support"
import {
  DEAL_OBJECTS,
  HIDDEN_ORG,
  addClient,
  addDeal,
  byClient,
} from "./foreign-support"
import { createFakeSource, type FakeSource } from "../testing/fake-source"
import {
  RUN_SCENARIOS,
  judgeScenario,
  type ScenarioStand,
  type ScenarioStep,
  type StoredDocument,
} from "../../../../test/run-scenarios"

const index = catalogIndex(OBJECTS)
const task = OBJECTS[0]!

const setup = (beforeWrite = false) => {
  const fake = createFakeSource({
    objects: OBJECTS,
    ...(beforeWrite ? { beforeWrite: [TASK] } : {}),
  })
  const version = fake.insert(TASK, taskValues(1))
  const run = (op: Record<string, unknown>, versionEpoch?: string) => {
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
      ...(versionEpoch === undefined ? {} : { versionEpoch }),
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

  describe("the version epoch of the request, as T3 judges it", () => {
    const E1 = "1".repeat(64)
    const E2 = "2".repeat(64)
    const kernels = { [task.id]: task.kernelHash }

    it("restore: a new epoch and other values under the same version number", () => {
      const { fake, version } = setup()
      fake.epoch = E1
      expect(fake.restore(E2, TASK, key(1), { title: "theirs" })).toBe(version)
      expect(fake.row(TASK, key(1))).toMatchObject({
        version,
        values: { title: "theirs", notes: "body 1" },
      })
      expect(fake).toMatchObject({ epoch: E2, primaryEpoch: E2 })
    })

    it("an equal number of another epoch: refused without currentVersion, nothing written", async () => {
      const { fake, version, run } = setup()
      fake.epoch = E1
      fake.restore(E2, TASK, key(1), { title: "theirs" })
      const refusal = run(
        { expectedVersion: version, values: { title: "new" } },
        E1
      )
      await expect(refusal).rejects.toMatchObject({
        error: {
          code: "command.conflict",
          reason: "version",
          object: { kind: "Catalog", name: "Task" },
          fate: "not_applied",
        },
      })
      const error = await refusal.catch((e: { error: object }) => e.error)
      expect(error).not.toHaveProperty("currentVersion")
      expect(fake.row(TASK, key(1))).toMatchObject({
        version,
        values: { title: "theirs" },
      })
    })

    it("the phase refuses first: another number carries currentVersion", async () => {
      const { fake, version, run } = setup()
      fake.epoch = E1
      const current = fake.edit(TASK, key(1), { title: "theirs" })
      fake.epoch = E2
      await expect(
        run({ expectedVersion: version, values: { title: "new" } }, E1)
      ).rejects.toMatchObject({ error: { currentVersion: current } })
    })

    it("a replica without an epoch is not a mismatch: the primary keeps its own", async () => {
      const { fake, version, run } = setup()
      fake.epoch = E1
      fake.epoch = null
      expect(fake.primaryEpoch).toBe(E1)
      const op = { expectedVersion: version, values: { title: "new" } }
      await expect(run(op, E2)).rejects.toMatchObject({
        error: { code: "command.conflict" },
      })
      await run(op, E1)
      expect(fake.row(TASK, key(1))!.values.title).toBe("new")
    })

    it("the envelope is parsed by the T0 schema: a value that is not an epoch is command.invalid", async () => {
      const { version, run } = setup()
      await expect(
        run({ expectedVersion: version, values: { title: "new" } }, "x")
      ).rejects.toMatchObject({ error: { code: "command.invalid" } })
    })

    it("create has no version: another epoch does not refuse it", async () => {
      const { fake } = setup()
      fake.epoch = E2
      const mapped = operationToWire(fake.index, {
        action: "create",
        object: { kind: "Catalog", name: "Task" },
        id: key(5),
        values: { org: S, title: "new" },
      } as never)
      if (!mapped.ok) throw new Error("fixture: operation does not map")
      await fake.server.run({
        operation: mapped.value,
        kernels,
        versionEpoch: E1,
      })
      expect(fake.row(TASK, key(5))!.values.title).toBe("new")
    })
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
    })
    expect(fake.linesOf(TASK, key(1), "lines")).toEqual([
      { ref: key(11), qty: 5 },
    ])
    expect(fake.row(TASK, key(1))!.version).toBeGreaterThan(
      Math.max(owner, version)
    )
  })

  it("a create keeps its lines; a refused posting after it takes them back", async () => {
    const fake = createFakeSource({ objects: POSTING_OBJECTS })
    const entry = POSTING_OBJECTS[0]!
    const object = { kind: "Catalog", name: "Task" }
    const line = { ref: key(11), qty: 1 }
    const run = (id: string) => {
      const batch = [
        {
          ...{ action: "create", object, id },
          values: { org: S, title: "new" },
          tabularSections: { lines: [line] },
        },
        { action: "post", object, id },
      ].map((op) => {
        const mapped = operationToWire(fake.index, op as never)
        if (!mapped.ok) throw new Error("fixture: operation does not map")
        return mapped.value
      })
      return fake.server.run({
        batch,
        kernels: { [entry.id]: entry.kernelHash },
      } as never)
    }
    await run(key(5))
    expect(fake.linesOf(TASK, key(5), "lines")).toEqual([line])
    fake.postingRefuses = true
    await expect(run(key(6))).rejects.toMatchObject({
      error: { code: "command.rejected" },
    })
    expect(fake.row(TASK, key(6))).toBeUndefined()
    expect(fake.linesOf(TASK, key(6), "lines")).toEqual([])
  })

  // Сервер: `encodeRows` (`server/values.ts`) судить форму ключа, ядро
  // `save` — повтор як uuid, а віддає Postgres ключ малими літерами.
  describe.each(["create", "update"] as const)(
    "the line keys of %s",
    (action) => {
      const low = (n: number) => key(n).replace(/^0/, "a")
      const send = (lines: readonly Record<string, unknown>[]) => {
        const { fake, version } = setup()
        const object = { kind: "Catalog", name: "Task" }
        const id = key(action === "create" ? 5 : 1)
        const mapped = operationToWire(fake.index, {
          ...{ action, object, id, tabularSections: { lines } },
          ...(action === "create"
            ? { values: { org: S, title: "new" } }
            : { expectedVersion: version }),
        } as never)
        if (!mapped.ok) throw new Error("fixture: operation does not map")
        const done = fake.server.run({
          operation: mapped.value,
          kernels: { [task.id]: task.kernelHash },
        })
        return { done, stored: () => fake.linesOf(TASK, id, "lines") }
      }

      it.each([
        ["not a UUID", [{ ref: low(11) }, { ref: "abc" }], "lines.1.ref"],
        ["absent", [{ qty: 1 }], "lines.0.ref"],
        ["repeated", [{ ref: low(11) }, { ref: low(11) }], "lines"],
        [
          "repeated in another case",
          [{ ref: low(11) }, { ref: low(11).toUpperCase() }],
          "lines",
        ],
      ])("%s: refused, no line is written", async (_, lines, path) => {
        const { done, stored } = send(lines)
        await expect(done).rejects.toMatchObject({
          error: { code: "command.invalid", path, pathKind: "attribute" },
        })
        expect(stored()).toEqual([])
      })

      it("upper case is taken and stored lower", async () => {
        const { done, stored } = send([{ ref: low(11).toUpperCase(), qty: 1 }])
        await done
        expect(stored()).toEqual([{ ref: low(11), qty: 1 }])
      })
    }
  )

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

    // Конверт T0 `deleteIds` не пускає взагалі: відмова ще до схеми операції.
    it("refuses deleteIds, which the envelope does not take", async () => {
      const { run, version } = setup(beforeWrite)
      await expect(
        run({
          expectedVersion: version,
          values: { title: "new" },
          expectedValues: { title: "t1" },
          tabularSections: { lines: [] },
          deleteIds: { lines: [key(11)] },
        })
      ).rejects.toMatchObject({ error: { code: "command.invalid" } })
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
describe("fake server: previousVersion and writtenVersion", () => {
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
      operations: [
        {
          previousVersion: foreign,
          writtenVersion: fake.row(TASK, key(1))!.version,
        },
      ],
    })
    expect(fake.row(TASK, key(1))!.version).toBeGreaterThan(foreign)
  })

  it("an update by version and a markDeletion give the checked version", async () => {
    const { fake, version, run } = setup()
    expect(
      await run({ expectedVersion: version, values: { title: "new" } })
    ).toMatchObject({
      operations: [
        {
          previousVersion: version,
          writtenVersion: fake.row(TASK, key(1))!.version,
        },
      ],
    })
    const current = fake.row(TASK, key(1))!.version
    expect(
      await run({
        action: "markDeletion",
        expectedVersion: current,
        mark: true,
      })
    ).toMatchObject({
      operations: [
        {
          previousVersion: current,
          writtenVersion: fake.row(TASK, key(1))!.version,
        },
      ],
    })
    expect(fake.row(TASK, key(1))!.version).toBeGreaterThan(current)
  })
})

describe("fake server: the shared scenarios of posting batches", () => {
  const REPORT: MetadataRef = { kind: "Document", name: "Report" }
  const flag = (name: string, column: string) =>
    catalogEntryAttribute({
      name,
      column,
      type: "Boolean",
      required: false,
      insert: false,
      update: false,
    })
  const report = catalogEntry({
    kind: "Document",
    name: "Report",
    attributes: [
      ...task.attributes,
      flag("posted", "posted"),
      flag("deletionMark", "deletion_mark"),
    ],
    tabularSections: [],
    operationFacts: {
      create: { right: "create" },
      update: { right: "update" },
      markDeletion: { right: "markDeletion" },
      post: { right: "post" },
      unpost: { right: "unpost" },
    },
  })
  const reports = catalogIndex([report])

  const stand = (): ScenarioStand => {
    const fake = createFakeSource({ objects: [report], epoch: "1" })
    let rows = 0
    const operation = (
      id: string,
      { action, own, base, mark }: ScenarioStep,
      version: number | undefined
    ) => {
      const mapped = operationToWire(reports, {
        action,
        object: REPORT,
        id,
        ...(own && version !== undefined ? { expectedVersion: version } : {}),
        ...(action === "create"
          ? { values: { org: S, title: "new" } }
          : action === "update"
            ? {
                values: { title: "new" },
                ...(base === undefined
                  ? {}
                  : { expectedValues: { title: base } }),
              }
            : {}),
        ...(mark === undefined ? {} : { mark }),
      } as Operation)
      if (!mapped.ok) throw new Error("fixture: operation does not map")
      return mapped.value
    }
    const documentOf = (values: Record<string, unknown>): StoredDocument => ({
      state: values.posted
        ? "posted"
        : values.deletionMark
          ? "marked"
          : "draft",
      value: values.title as StoredDocument["value"],
      version: values.version as number,
    })
    return {
      async prepare(state) {
        const id = key(++rows)
        if (state !== "absent")
          fake.insert(REPORT, {
            ref: id,
            org: S,
            title: "old",
            posted: state === "posted",
            deletionMark: state === "marked",
          })
        return id
      },
      async changeByOther(id) {
        fake.edit(REPORT, id, { title: "foreign" })
      },
      async read(id) {
        const values = fake.row(REPORT, id)?.values
        if (values === undefined) return undefined
        return {
          state: values.posted
            ? "posted"
            : values.deletionMark
              ? "marked"
              : "draft",
          value: values.title as "old" | "new" | "foreign",
          version: values.version as number,
        }
      },
      async run(id, batch, { version, hookRefuses, versionEpoch }) {
        fake.postingRefuses = hookRefuses
        const wires = batch.map((step) => operation(id, step, version))
        try {
          const answer = (await fake.server.run({
            ...(wires.length === 1
              ? { operation: wires[0]! }
              : { batch: wires }),
            kernels: { [report.id]: report.kernelHash },
            ...(versionEpoch === undefined ? {} : { versionEpoch }),
          })) as {
            operations: {
              row: WireRow
              previousVersion: number
              writtenVersion: number
            }[]
          }
          return {
            ok: true,
            operations: answer.operations.map((o) => ({
              ...o,
              row: documentOf(decodeRow(report, o.row)),
            })),
          }
        } catch (error) {
          if (error instanceof CommandFailure)
            return { ok: false, error: error.error }
          throw error
        }
      },
    }
  }

  it.each(RUN_SCENARIOS)("$name", (scenario) =>
    judgeScenario(stand(), scenario)
  )

  // Однаковий id іншого документа — інший ключ, як у носія версій T3.
  it("a later unpost of another object under the same id does not refuse the update", async () => {
    const other = {
      ...report,
      id: "00000000-0000-4000-8000-0000000000f1",
      name: "Other",
      table: { ...report.table, name: "other" },
    }
    const both = catalogIndex([report, other])
    const fake = createFakeSource({ objects: [report, other], epoch: "1" })
    const OTHER: MetadataRef = { kind: "Document", name: "Other" }
    const values = { ref: key(1), org: S, title: "old", posted: true }
    const first = fake.insert(REPORT, values)
    const second = fake.insert(OTHER, values)
    const batch = [
      {
        action: "update",
        object: REPORT,
        id: key(1),
        expectedVersion: first,
        values: { title: "new" },
      },
      {
        action: "unpost",
        object: OTHER,
        id: key(1),
        expectedVersion: second,
      },
    ].map((op) => {
      const mapped = operationToWire(both, op as Operation)
      if (!mapped.ok) throw new Error("fixture: operation does not map")
      return mapped.value
    })
    await fake.server.run({
      batch,
      kernels: { [report.id]: report.kernelHash, [other.id]: other.kernelHash },
    })
    expect(fake.row(REPORT, key(1))!.values).toMatchObject({
      title: "new",
      posted: true,
    })
    expect(fake.row(OTHER, key(1))!.values).toMatchObject({ posted: false })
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
      operations: {
        row: Record<string, unknown>
        previousVersion: number | null
        writtenVersion: number | null
      }[]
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
    expect(answer.operations).toMatchObject([
      { previousVersion: null, writtenVersion: row.version },
    ])
    // Рядок `run` — без лінивої колонки.
    expect(answer.operations[0]!.row).not.toHaveProperty("notes")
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
    expect(answer.operations[0]!.row.id).toBe(id)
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

describe("fake server: register pages", () => {
  const STOCK = { kind: "AccumulationRegister", name: "Stock" } as const
  // Мітки видів упорядковані навпаки до логічних імен: порядок ключа — за
  // міткою колонки типу, а не за іменем документа. Колонка типу — `COLLATE "C"`:
  // за кодовими одиницями `order2` раніше за `order_2`, а мова бази дала б
  // навпаки.
  const recorder = catalogEntryAttribute({
    name: "recorder",
    column: "recorder_id",
    pair: {
      typeColumn: "recorder_type",
      targets: [
        { object: { kind: "Document", name: "Receipt" }, label: "order_2" },
        { object: { kind: "Document", name: "Shipment" }, label: "order2" },
      ],
    },
  })
  const line = catalogEntryAttribute({
    name: "line",
    column: "line_number",
    type: "Integer",
  })
  const qty = catalogEntryAttribute({
    name: "qty",
    column: "qty",
    type: "Numeric",
  })
  // Порядок оголошення навпаки до алфавітного.
  const grade = catalogEntryAttribute({
    name: "grade",
    column: "grade",
    type: "Ref",
    enumValues: [
      { name: "Low", label: "low" },
      { name: "High", label: "high" },
    ],
  })
  // Посилання `orderBy` не впорядковує, а в ключі джерела воно буває.
  const org = catalogEntryAttribute({
    name: "org",
    column: "org_id",
    type: "Ref",
  })
  const stock = catalogEntryRegister({
    movements: {
      columns: [recorder, line, qty],
      key: ["recorder_type", "recorder_id", "line_number"],
    },
    virtualTables: [
      {
        kind: "balance",
        parameters: ["at"],
        columns: [line, qty],
        key: ["line_number"],
      },
      {
        kind: "turnovers",
        parameters: ["from", "to"],
        columns: [grade, qty],
        key: ["grade"],
      },
      {
        kind: "balanceAndTurnovers",
        parameters: ["from", "to"],
        columns: [org, qty],
        key: ["org_id"],
      },
    ],
  })
  const shipment = (n: number) => ({ type: "Document.Shipment", id: key(n) })
  const receipt = (n: number) => ({ type: "Document.Receipt", id: key(n) })
  const A = { recorder: shipment(2), line: 1, qty: "2" }
  const B = { recorder: shipment(1), line: 2, qty: "10" }
  const C = { recorder: shipment(1), line: 1, qty: "1" }
  const D = { recorder: receipt(0), line: 1, qty: "3" }

  const registerSetup = (init: { responseRows?: number } = {}) => {
    const fake = createFakeSource({
      objects: OBJECTS,
      registers: [stock],
      ...init,
    })
    fake.setRegisterRows(STOCK, "movements", [D, A, B, C])
    return fake
  }
  type Query = Extract<ServerReadQuery, { register: unknown }>
  const page = (over: Record<string, unknown> = {}) =>
    ({
      register: STOCK,
      source: "movements",
      limit: 10,
      ...over,
    }) as Query
  const send = (fake: FakeSource, query: Query) => {
    const mapped = readPartToWire(fake.index, { type: "query", query })
    if (!mapped.ok) throw new Error("fixture: query does not map")
    return fake.server.read([mapped.value])
  }
  const answer = (fake: FakeSource, query: Query, { items }: WireReadParts) => {
    const [item] = items
    if (!item!.ok) return item!.error
    return readResultFromWire(fake.index, query, item!.value as never)
  }
  const read = async (fake: FakeSource, query: Query) =>
    answer(fake, query, await send(fake, query))

  it.each<[string, Record<string, unknown>, unknown[]]>([
    ["by every column of the source key", {}, [C, B, A, D]],
    [
      "by orderBy first, then by the key columns it does not name",
      { orderBy: [{ attribute: "line", direction: "desc" }] },
      [B, C, A, D],
    ],
    [
      "after where, orderBy, offset and limit",
      {
        where: { attribute: "qty", op: "gt", value: "1.5" },
        orderBy: [{ attribute: "qty", direction: "desc" }],
        offset: 1,
        limit: 2,
      },
      [D, A],
    ],
  ])("orders the rows %s", async (_name, over, rows) => {
    const fake = registerSetup()
    expect(await read(fake, page(over))).toStrictEqual({ rows })
  })

  it("serves the rows of the named source; a source without rows is empty", async () => {
    const fake = registerSetup()
    const balance = page({ source: { virtualTable: "balance" } })
    expect(await read(fake, balance)).toStrictEqual({ rows: [] })
    fake.setRegisterRows(STOCK, "balance", [
      { line: 2, qty: "5" },
      { line: 1, qty: "7" },
    ])
    expect(await read(fake, balance)).toStrictEqual({
      rows: [
        { line: 1, qty: "7" },
        { line: 2, qty: "5" },
      ],
    })
    expect(await read(fake, page({ limit: 1 }))).toStrictEqual({ rows: [C] })
  })

  it("serves the records of an information register", async () => {
    const RATES = { kind: "InformationRegister", name: "Rates" } as const
    const fake = createFakeSource({
      objects: OBJECTS,
      registers: [
        catalogEntryRecords({
          records: { columns: [org, qty], key: ["org_id"] },
        }),
      ],
    })
    fake.setRegisterRows(RATES, "records", [
      { org: key(2), qty: "1" },
      { org: key(1), qty: "2" },
    ])
    expect(
      await read(fake, page({ register: RATES, source: "records" }))
    ).toStrictEqual({
      rows: [
        { org: key(1), qty: "2" },
        { org: key(2), qty: "1" },
      ],
    })
    expect(() => fake.setRegisterRows(RATES, "movements", [])).toThrow(
      "fake: unknown source InformationRegister.Rates movements"
    )
  })

  it("orders by an enumeration as declared, and its bare key column by the label", async () => {
    const fake = registerSetup()
    fake.setRegisterRows(STOCK, "turnovers", [
      { grade: "Low", qty: "2" },
      { grade: "High", qty: "1" },
    ])
    const source = { virtualTable: "turnovers", from: null, to: null }
    const high = { grade: "High", qty: "1" }
    const low = { grade: "Low", qty: "2" }
    expect(await read(fake, page({ source }))).toStrictEqual({
      rows: [high, low],
    })
    const orderBy = [{ attribute: "grade", direction: "asc" }]
    expect(await read(fake, page({ source, orderBy }))).toStrictEqual({
      rows: [low, high],
    })
  })

  it("orders a reference key column, which orderBy cannot name", async () => {
    const fake = registerSetup()
    fake.setRegisterRows(STOCK, "balanceAndTurnovers", [
      { org: key(2), qty: "1" },
      { org: key(1), qty: "2" },
    ])
    const source = {
      virtualTable: "balanceAndTurnovers",
      from: null,
      to: null,
    }
    expect(await read(fake, page({ source }))).toStrictEqual({
      rows: [
        { org: key(1), qty: "2" },
        { org: key(2), qty: "1" },
      ],
    })
  })

  const tooLarge = {
    code: "command.invalid",
    reason: "response-too-large",
  }
  const byRecorder = {
    attribute: "recorder",
    op: "eq",
    value: shipment(1),
  }

  it.each<[string, Record<string, unknown>, unknown]>([
    ["cuts a page to the budget", {}, { rows: [C, B], more: true }],
    [
      "cuts a page whose filter covers only part of the key",
      { where: { attribute: "line", op: "in", value: [1, 2] } },
      { rows: [C, B], more: true },
    ],
  ])("%s", async (_name, over, expected) => {
    const fake = registerSetup({ responseRows: 2 })
    expect(await read(fake, page(over))).toStrictEqual(expected)
  })

  it.each<[string, number, Record<string, unknown>]>([
    [
      "a read by every key column",
      1,
      {
        where: {
          and: [byRecorder, { attribute: "line", op: "in", value: [1, 2] }],
        },
      },
    ],
    ["a page no row of which fits", 0, {}],
  ])("refuses over the budget %s", async (_name, responseRows, over) => {
    const fake = registerSetup({ responseRows })
    expect(await read(fake, page(over))).toMatchObject(tooLarge)
  })

  // Дзеркало `isSourcePage` сервера: порожнє значення — теж значення ключа.
  it.each<[string, object, unknown]>([
    [
      "refuses a key column with isNull",
      { attribute: "line", op: "isNull" },
      tooLarge,
    ],
    [
      "refuses a key column with isNull under a double not",
      { not: { not: { attribute: "line", op: "isNull" } } },
      tooLarge,
    ],
    [
      "cuts a key column that is not empty",
      { not: { attribute: "line", op: "isNull" } },
      { rows: [C], more: true },
    ],
  ])("over the budget %s", async (_name, line, expected) => {
    const fake = registerSetup({ responseRows: 1 })
    fake.setRegisterRows(STOCK, "movements", [
      { ...A, line: null },
      { ...B, line: null },
      A,
      C,
    ])
    const recorders = {
      attribute: "recorder",
      op: "in",
      value: [shipment(1), shipment(2)],
    }
    expect(
      await read(fake, page({ where: { and: [recorders, line] } }))
    ).toMatchObject(expected as object)
  })

  it("refuses the groups of a register", async () => {
    const groups: Query = { register: STOCK, source: "movements", groupBy: [] }
    await expect(send(registerSetup(), groups)).rejects.toThrow(
      "groups are not served"
    )
  })

  it("holds a register read and answers it at an earlier moment", async () => {
    const fake = registerSetup()
    fake.hold = (r) => r.register !== undefined
    const query = page({ limit: 1 })
    const first = send(fake, query)
    const second = send(fake, query)
    const stale = fake.take()
    expect(stale.object).toBe("AccumulationRegister.Stock")
    expect(stale.register).toStrictEqual(query)
    expect(stale.query).toBeUndefined()
    fake.setRegisterRows(STOCK, "movements", [A])
    stale.answer(stale.issuedAt)
    fake.take().answer()
    expect(answer(fake, query, await first)).toStrictEqual({ rows: [C] })
    expect(answer(fake, query, await second)).toStrictEqual({ rows: [A] })
  })

  it("answers the version with the register hashes a test can change", async () => {
    const fake = registerSetup()
    const version = async () =>
      (await fake.server.read([{ type: "version" }])).items[0]
    expect(await version()).toMatchObject({
      value: { registers: { [stock.id]: stock.readHash } },
    })
    fake.registerHashes[stock.id] = "changed"
    expect(await version()).toMatchObject({
      value: { registers: { [stock.id]: "changed" } },
    })
  })
})

describe("fake server: a list ordered through references", () => {
  const object = { kind: "Catalog", name: "Deal" } as const
  const setup = () => {
    const fake = createFakeSource({ objects: DEAL_OBJECTS })
    fake.setVisibleScopes([S, null])
    addClient(fake, 1, { name: "b" })
    addClient(fake, 2, { name: "a" })
    addClient(fake, 3, { name: "hidden", org: HIDDEN_ORG })
    addDeal(fake, 1, 3)
    addDeal(fake, 2, null)
    addDeal(fake, 3, 1)
    addDeal(fake, 4, 2)
    addDeal(fake, 5, 3)
    return fake
  }
  const read = async (fake: FakeSource, over: object = {}) => {
    const query: ServerReadQuery = {
      object,
      limit: 10,
      orderBy: byClient(),
      ...over,
    }
    const mapped = readPartToWire(fake.index, { type: "query", query })
    if (!mapped.ok) throw new Error("fixture: query does not map")
    const [item] = (await fake.server.read([mapped.value])).items
    if (!item?.ok) throw new Error(JSON.stringify(item))
    return readResultFromWire(
      fake.index,
      query,
      item.value as Parameters<typeof readResultFromWire>[2]
    ) as ReadRows
  }
  const keysOf = ({ rows }: ReadRows) => rows.map((row) => row.ref)
  const ORDER = [4, 3, 2, 1, 5].map(key)
  const cell = (name: string | null) => ({ values: { "client.name": name } })
  const hidden = { ...cell(null), hidden: ["client.name"] }

  it("answers the cells beside the rows: a value, empty, no access", async () => {
    const answer = await read(setup())
    expect(keysOf(answer)).toEqual(ORDER)
    expect(answer.cells).toEqual([
      cell("a"),
      cell("b"),
      cell(null),
      hidden,
      hidden,
    ])
    // Рядок відповіді чужого поля не несе.
    expect(answer.rows[0]).not.toHaveProperty(["client.name"])
  })

  it("cuts the cells together with the rows", async () => {
    const fake = setup()
    fake.responseRows = 2
    expect(await read(fake)).toMatchObject({
      rows: [{ ref: key(4) }, { ref: key(3) }],
      cells: [cell("a"), cell("b")],
      more: true,
    })
  })

  it("reads on from a cursor of every state, both ways", async () => {
    const fake = setup()
    const { rows, cells } = await read(fake)
    for (const [at, row] of rows.entries()) {
      const after = (direction: "after" | "before") =>
        keysetFilter(
          byClient(),
          { ...cells![at]!, key: row.ref as string, direction },
          "ref",
          () => false,
          () => true
        )
      expect(keysOf(await read(fake, { where: after("after") }))).toEqual(
        ORDER.slice(at + 1)
      )
      expect(keysOf(await read(fake, { where: after("before") }))).toEqual(
        ORDER.slice(0, at)
      )
    }
  })
})

describe("fake server: groups of an object", () => {
  it("are refused, as a count is", async () => {
    const fake = createFakeSource({ objects: OBJECTS })
    const send = (query: ServerReadQuery) => {
      const mapped = readPartToWire(fake.index, { type: "query", query })
      if (!mapped.ok) throw new Error("fixture: query does not map")
      return fake.server.read([mapped.value])
    }
    const object = { kind: "Catalog", name: "Task" } as const
    await expect(send({ object, groupBy: [] })).rejects.toThrow(
      "groups are not served"
    )
    await expect(send({ object, count: true })).rejects.toThrow(
      "counts are not served"
    )
  })
})
