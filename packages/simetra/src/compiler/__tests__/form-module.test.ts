import { describe, expect, it } from "vitest"
import {
  buildClientCatalog,
  buildRuntimeCatalog,
  compile,
  localize,
} from "simetra/compiler"
import { INTERFACE, interfaceProject } from "./fixtures/interface"
import {
  catalog,
  customTable,
  document,
  expectClean,
  metaFiles,
  project,
} from "./helpers"

// Код форми об'єкта: ключ `presentation.changeHandler` і супутній файл
// `<Name>.form.ts` мусять бути разом (спека життєвого циклу §5.5).

const DOC = "documents/Invoice/Invoice.meta.json"
const DOC_FORM = "documents/Invoice/Invoice.form.ts"
const PARTY = "catalogs/Party/Party.meta.json"
const PARTY_FORM = "catalogs/Party/Party.form.ts"
const FORM = "export default {}"
const presentation = { changeHandler: true }

async function diagnosticsOf(entries: Record<string, unknown>) {
  const result = await compile(
    metaFiles({ "project.meta.json": project(), ...entries })
  )
  return result.diagnostics.filter((d) => d.severity === "error")
}
const codesOf = async (entries: Record<string, unknown>) =>
  (await diagnosticsOf(entries)).map((d) => `${d.code} ${d.file} ${d.pointer}`)

describe("the change handler of a form and its file", () => {
  it("both present on an object saved explicitly are clean", async () => {
    expect(
      await codesOf({
        [DOC]: document("Invoice", { presentation }),
        [DOC_FORM]: FORM,
        [PARTY]: catalog("Party", { presentation, saveMode: "explicit" }),
        [PARTY_FORM]: FORM,
      })
    ).toEqual([])
  })

  it("the key without the file is form.module-missing", async () => {
    expect(
      await codesOf({ [DOC]: document("Invoice", { presentation }) })
    ).toEqual([`form.module-missing ${DOC} /presentation/changeHandler`])
  })

  it.each([
    ["without a presentation", {}],
    ["with another presentation key", { presentation: { openMode: "page" } }],
  ])("the file without the key is undeclared: %s", async (_, overrides) => {
    expect(
      await codesOf({
        [DOC]: document("Invoice", overrides),
        [DOC_FORM]: FORM,
      })
    ).toEqual([`form.module-undeclared ${DOC_FORM} `])
  })

  it("an object without a form is told to delete the file, not to declare it", async () => {
    const [found, ...rest] = await diagnosticsOf({
      "custom-tables/Log/Log.meta.json": customTable("Log"),
      "custom-tables/Log/Log.form.ts": FORM,
    })
    expect(rest).toEqual([])
    expect(found!.code).toBe("form.module-undeclared")
    for (const locale of ["en", "uk"] as const) {
      expect(localize(found!, locale).hint).not.toContain("changeHandler")
    }
  })

  it("a file without its object is an orphan, as a module is", async () => {
    expect(await codesOf({ "documents/Ghost/Ghost.form.ts": FORM })).toEqual([
      "file.orphan documents/Ghost/Ghost.form.ts ",
    ])
  })

  it.each([
    ["the default of the kind", {}],
    ["declared", { saveMode: "autosave" }],
  ])("autosave refuses the change handler: %s", async (_, overrides) => {
    const found = await diagnosticsOf({
      [PARTY]: catalog("Party", { presentation, ...overrides }),
      [PARTY_FORM]: FORM,
    })
    expect(found.map((d) => `${d.code} ${d.file} ${d.pointer}`)).toEqual([
      `form.change-autosave ${PARTY} /presentation/changeHandler`,
    ])
    for (const locale of ["en", "uk"] as const) {
      const { hint } = localize(found[0]!, locale)
      expect(hint).toContain('"saveMode": "explicit"')
      expect(hint).toContain("beforeWrite")
    }
  })
})

describe("changeHandler in the client catalog", () => {
  it("is on the declaring object only", async () => {
    const files = interfaceProject()
    const path = [...files.keys()].find((p) => p.endsWith("/Order.meta.json"))!
    const order = JSON.parse(files.get(path)!) as Record<string, unknown>
    files.set(
      path,
      JSON.stringify({ ...order, saveMode: "explicit", presentation })
    )
    files.set(path.replace(".meta.json", ".form.ts"), FORM)
    const result = await compile(files)
    expectClean(result)
    const model = result.model!
    const { objects } = buildClientCatalog(
      buildRuntimeCatalog(model),
      model
    ).interface!
    expect(
      objects.filter((o) => "changeHandler" in o).map((o) => o.id)
    ).toEqual([INTERFACE.Order])
    expect(objects.find((o) => o.id === INTERFACE.Order)!.changeHandler).toBe(
      true
    )
  })
})
