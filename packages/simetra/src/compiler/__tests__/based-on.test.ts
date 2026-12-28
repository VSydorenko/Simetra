import { beforeAll, describe, expect, it } from "vitest"
import {
  applyChanges,
  compile,
  deleteElement,
  renameElement,
  type CompiledModel,
} from "simetra/compiler"
import { judgeCatalogCompatibility } from "simetra/model"
import { buildClientCatalog } from "../client-catalog"
import { buildRuntimeCatalog } from "../runtime-catalog"
import {
  TASK_FILE,
  TICKET_FILE,
  commandCoreLayer,
  compileRights,
  policyDomain,
  writeRoles,
} from "./fixtures/rights"
import {
  attribute,
  catalog,
  document,
  expectClean,
  metaFiles,
  project,
  uuid,
} from "./helpers"

// `basedOn` (спека життєвого циклу §5.5): з чого створюють об'єкт. Відмови
// компілятора, обидва напрямки в каталогах, перейменування й видалення джерела.

const PAY = "documents/Payment/Payment.meta.json"
const PARTY = "catalogs/Party/Party.meta.json"
const RATE = "information-registers/Rate/Rate.meta.json"

const ORDER = { kind: "Document", name: "Order" }
const FILLING = { events: [{ event: "filling" }] }

const files = (
  payment: Record<string, unknown>,
  more: Record<string, unknown> = {}
) =>
  metaFiles({
    "project.meta.json": project(),
    "documents/Order/Order.meta.json": document("Order"),
    [PARTY]: catalog("Party", { id: uuid(7702), physicalName: "party" }),
    [RATE]: {
      ...{ id: uuid(7703), kind: "InformationRegister", name: "Rate" },
      ...{ physicalName: "rate", kindLabel: "rate" },
      writeMode: "Independent",
      resources: [attribute("value", { type: "Integer" })],
    },
    [PAY]: document("Payment", {
      ...{ id: uuid(7701), physicalName: "payment" },
      ...payment,
    }),
    "documents/Payment/Payment.module.ts": "",
    ...more,
  })

const errorsOf = async (given: Map<string, string>) =>
  (await compile(given)).diagnostics
    .filter((d) => d.severity === "error")
    .map((d) => `${d.code} ${d.file} ${d.pointer}`)

describe("basedOn diagnostics", () => {
  it.each<[string, unknown[]]>([
    ["a document", [ORDER]],
    ["a catalog and a document", [{ kind: "Catalog", name: "Party" }, ORDER]],
    ["the object itself", [{ kind: "Document", name: "Payment" }]],
  ])("takes %s", async (_case, basedOn) => {
    expect(await errorsOf(files({ ...FILLING, basedOn }))).toEqual([])
  })

  it.each<[string, Record<string, unknown>, string]>([
    [
      "a source that does not exist",
      { ...FILLING, basedOn: [{ kind: "Document", name: "Nope" }] },
      "reference.unresolved /basedOn/0",
    ],
    [
      "a source without a card",
      {
        ...FILLING,
        basedOn: [ORDER, { kind: "InformationRegister", name: "Rate" }],
      },
      "based-on.source-kind /basedOn/1",
    ],
    [
      "a source named twice",
      { ...FILLING, basedOn: [ORDER, ORDER] },
      "based-on.duplicate /basedOn/1",
    ],
    [
      "no filling to copy the values",
      { basedOn: [ORDER] },
      "based-on.filling-missing /basedOn",
    ],
    ["an empty list", { ...FILLING, basedOn: [] }, "file.schema /basedOn"],
  ])("refuses %s", async (_case, payment, refusal) => {
    const [code, pointer] = refusal.split(" ")
    expect(await errorsOf(files(payment))).toEqual([
      `${code} ${PAY} ${pointer}`,
    ])
  })

  // Форми, яку заповнювати, в них немає: рядок створює провізія, завантаження
  // чи запис набору.
  it.each<[string, string, Record<string, unknown>, string]>([
    [
      "users",
      PARTY,
      catalog("Party", {
        ...{ id: uuid(7702), role: "users", scope: "none" },
        ...{ ...FILLING, basedOn: [ORDER] },
      }),
      "file.unknown-key",
    ],
    [
      "files",
      PARTY,
      catalog("Party", {
        ...{ id: uuid(7702), scope: "none" },
        storage: { maxBytes: 2048, mediaTypes: ["image/png"] },
        ...{ ...FILLING, basedOn: [ORDER] },
      }),
      "storage.incompatible",
    ],
  ])(
    "an object people do not create in a form: %s",
    async (_c, file, data, code) => {
      const given = files(
        {},
        {
          [file]: data,
          "catalogs/Party/Party.module.ts": "",
        }
      )
      expect(await errorsOf(given)).toEqual([`${code} ${file} /basedOn`])
    }
  )
})

describe("basedOn in the catalogs", () => {
  async function compiled(declares: boolean): Promise<CompiledModel> {
    const events = FILLING
    const given = policyDomain(writeRoles(), commandCoreLayer(), {
      [TASK_FILE]: declares
        ? {
            ...events,
            basedOn: [
              { kind: "Document", name: "Task" },
              { kind: "Catalog", name: "Ticket" },
            ],
          }
        : events,
      [TICKET_FILE]: declares
        ? { ...events, basedOn: [{ kind: "Catalog", name: "Ticket" }] }
        : events,
    })
    given.set("documents/Task/Task.module.ts", "")
    given.set("catalogs/Ticket/Ticket.module.ts", "")
    const result = await compileRights(given)
    expectClean(result)
    return result.model!
  }

  let plain: CompiledModel
  let declared: CompiledModel
  beforeAll(async () => {
    plain = await compiled(false)
    declared = await compiled(true)
  })

  it("the server gets the sources of a target, the client the targets of a source", () => {
    const runtime = buildRuntimeCatalog(declared)
    const client = buildClientCatalog(runtime, declared)
    const nameOf = new Map(runtime.objects.map((o) => [o.id, o.name]))
    const names = (
      objects: readonly { name: string }[],
      idsOf: (o: never) => readonly string[] | undefined
    ) =>
      Object.fromEntries(
        objects.flatMap((o) => {
          const ids = idsOf(o as never)
          return ids === undefined
            ? []
            : [[o.name, ids.map((id) => nameOf.get(id))]]
        })
      )
    expect(
      names(runtime.objects, (o: { basedOn?: string[] }) => o.basedOn)
    ).toEqual({ Task: ["Task", "Ticket"], Ticket: ["Ticket"] })
    expect(
      names(client.objects, (o: { basisOf?: string[] }) => o.basisOf)
    ).toEqual({
      Task: ["Task"],
      Ticket: runtime.objects
        .map((o) => o.name)
        .filter((name) => name === "Task" || name === "Ticket"),
    })
    // Кожен бік має лише своє.
    expect(client.objects.some((o) => "basedOn" in o)).toBe(false)
    expect(runtime.objects.some((o) => "basisOf" in o)).toBe(false)
  })

  it("no SQL and no kernelHash moves; an old host stays compatible", () => {
    const [before, after] = [plain, declared].map((m) => buildRuntimeCatalog(m))
    expect(declared.sqlUnits.map(({ sql }) => sql)).toEqual(
      plain.sqlUnits.map(({ sql }) => sql)
    )
    expect(after!.objects.map((o) => o.kernelHash)).toEqual(
      before!.objects.map((o) => o.kernelHash)
    )
    for (const [a, b] of [
      [before!, after!],
      [after!, before!],
    ] as const)
      expect(judgeCatalogCompatibility(a, b)).toEqual({ status: "compatible" })
  })
})

describe("the source of basedOn", () => {
  const target = { kind: "Document", name: "Order" } as const
  it("a rename rewrites it", async () => {
    const source = files({ ...FILLING, basedOn: [ORDER] })
    const result = await renameElement(source, { target, newName: "Invoice" })
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    const after = applyChanges(source, result.changes)
    expect(JSON.parse(after.get(PAY)!)).toMatchObject({
      basedOn: [{ kind: "Document", name: "Invoice" }],
    })
  })

  it("a delete refuses while it is used", async () => {
    const source = files({ ...FILLING, basedOn: [ORDER] })
    const result = await deleteElement(source, { target })
    expect(
      result.diagnostics
        .filter((d) => d.severity === "error")
        .map((d) => `${d.file} ${d.pointer}`)
    ).toContain(`${PAY} /basedOn/0`)
  })
})
