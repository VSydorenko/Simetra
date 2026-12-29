import { beforeAll, describe, expect, it } from "vitest"
import { buildClientCatalog, buildRuntimeCatalog } from "simetra/compiler"
import {
  clientCatalogSchema,
  runtimeCatalogSchema,
  type ClientCatalog,
  type RuntimeCatalog,
} from "simetra/model"
import {
  PROJECT_CATALOG_FILE,
  commandCoreLayer,
  compileRights,
  policyDomain,
  writeRoles,
} from "./fixtures/rights"
import { postingK3Layer } from "./fixtures/posting-k3"

// Довідник з явним autosave; решта довідників — без поля; документ TaskReport.
const OVERRIDDEN = "Project"

let runtime: RuntimeCatalog
let client: ClientCatalog
beforeAll(async () => {
  const files = policyDomain(writeRoles(), commandCoreLayer(), postingK3Layer())
  const meta = JSON.parse(files.get(PROJECT_CATALOG_FILE)!)
  expect(meta.saveMode).toBeUndefined()
  files.set(
    PROJECT_CATALOG_FILE,
    JSON.stringify({ ...meta, saveMode: "autosave" })
  )
  const { model, diagnostics } = await compileRights(files)
  expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
  runtime = buildRuntimeCatalog(model!)
  client = buildClientCatalog(runtime, model!)
})

const modeOf = (c: RuntimeCatalog | ClientCatalog, name: string) =>
  c.objects.find((o) => o.name === name)?.saveMode

describe("saveMode у записі каталогу", () => {
  it("довідник без поля — explicit (факт виду), не явне поле іншого об'єкта", () => {
    expect(modeOf(runtime, "TaskComment")).toBe("explicit")
    expect(modeOf(client, "TaskComment")).toBe("explicit")
  })

  it("довідник з явним autosave — autosave, а не факт виду", () => {
    expect(modeOf(runtime, OVERRIDDEN)).toBe("autosave")
    expect(modeOf(client, OVERRIDDEN)).toBe("autosave")
  })

  it("документ без поля — explicit", () => {
    expect(modeOf(runtime, "TaskReport")).toBe("explicit")
    expect(modeOf(client, "TaskReport")).toBe("explicit")
  })

  it("обидва каталоги проходять схему T0", () => {
    expect(runtimeCatalogSchema.parse(runtime)).toEqual(runtime)
    expect(clientCatalogSchema.parse(client)).toEqual(client)
  })
})
