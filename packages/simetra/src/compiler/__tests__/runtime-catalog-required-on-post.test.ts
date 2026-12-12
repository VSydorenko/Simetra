import { beforeAll, describe, expect, it } from "vitest"
import { PLATFORM_VERSION, runtimeCatalogSchema } from "simetra/model"
import type { CompiledModel } from "simetra/compiler"
import { buildRuntimeCatalog } from "../runtime-catalog"
import {
  commandCoreLayer,
  compileRights,
  policyDomain,
  writeRoles,
  TASK_REPORT_FILE,
} from "./fixtures/rights"
import { uuid } from "./helpers"
import { postingK3Layer } from "./fixtures/posting-k3"

// `platformVersion` і `requiredOnPost` каталогу рантайму (М2p Б1): суддя
// сумісності порівнює каталоги за ними, тож вони йдуть з тих самих фактів, що
// контракт проведення, а не з окремого джерела.

const requiredHeaderLayer = () => {
  const layer = postingK3Layer()
  const attributes = layer[TASK_REPORT_FILE]!.attributes as {
    name: string
    required?: boolean
  }[]
  attributes.find((a) => a.name === "text")!.required = true
  return layer
}

let model: CompiledModel
beforeAll(async () => {
  const { model: compiled, diagnostics } = await compileRights(
    policyDomain(writeRoles(), commandCoreLayer(), requiredHeaderLayer())
  )
  expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
  model = compiled!
})

describe("platformVersion", () => {
  it("is the platform version and passes the T0 schema", () => {
    const catalog = buildRuntimeCatalog(model)
    expect(catalog.platformVersion).toBe(PLATFORM_VERSION)
    expect(runtimeCatalogSchema.safeParse(catalog).success).toBe(true)
  })
})

describe("requiredOnPost", () => {
  const report = () =>
    buildRuntimeCatalog(model).objects.find((o) => o.name === "TaskReport")!

  it("marks the required header attribute and the required row attribute of a section, and no other", () => {
    const header = report().attributes.filter((a) => a.requiredOnPost)
    expect(header.map((a) => a.name)).toEqual(["text"])
    const lines = report().tabularSections.find((s) => s.name === "lines")!
    expect(
      lines.attributes.filter((a) => a.requiredOnPost).map((a) => a.name)
    ).toEqual(["spent"])
  })

  it("matches the posting contract facts column for column", () => {
    const contract = model.contracts.posting.find(
      (p) => p.documentId === report().id
    )!
    const catalog = report()
    const headerColumns = contract.requiredOnPost.header.flatMap(
      (h) => h.columns
    )
    expect(
      catalog.attributes.filter((a) => a.requiredOnPost).map((a) => a.column)
    ).toEqual(headerColumns)
    const rows = contract.requiredOnPost.sections.flatMap((s) =>
      s.columns.flatMap((c) => c.columns)
    )
    expect(
      catalog.tabularSections
        .flatMap((s) => s.attributes)
        .filter((a) => a.requiredOnPost)
        .map((a) => a.column)
    ).toEqual(rows)
  })
})

describe("a CustomTable column", () => {
  it("does not change the runtime catalog (I-8)", async () => {
    const table = (extra: boolean) => ({
      "custom-tables/Note/Note.meta.json": {
        id: uuid(9901),
        kind: "CustomTable",
        name: "Note",
        physicalName: "note",
        kindLabel: "note",
        scope: "none",
        columns: [
          {
            id: uuid(9902),
            name: "id",
            physicalName: "id",
            type: "UUID",
            notNull: true,
          },
          ...(extra
            ? [
                {
                  id: uuid(9903),
                  name: "body",
                  physicalName: "body",
                  type: "Text",
                },
              ]
            : []),
        ],
        primaryKey: { name: "note_pk", columns: ["id"] },
      },
    })
    const build = async (extra: boolean) => {
      const { model: m, diagnostics } = await compileRights(
        policyDomain(
          writeRoles(),
          commandCoreLayer(),
          requiredHeaderLayer(),
          table(extra)
        )
      )
      expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
      return m!
    }
    const [without, withColumn] = [await build(false), await build(true)]
    // Знімок моделі інший, решта каталогу — та сама.
    expect(withColumn.hash).not.toBe(without.hash)
    const { snapshotHash: a, ...left } = buildRuntimeCatalog(without)
    const { snapshotHash: b, ...right } = buildRuntimeCatalog(withColumn)
    expect(a).not.toBe(b)
    expect(right).toEqual(left)
  })
})
