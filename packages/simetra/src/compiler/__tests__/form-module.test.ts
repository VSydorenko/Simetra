import { describe, expect, it } from "vitest"
import {
  buildClientCatalog,
  buildRuntimeCatalog,
  compile,
  renderMessage,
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

// Код форми об'єкта оголошує сам супутній файл `<Name>.form.ts` (спека життєвого
// циклу §5.5).

const DOC = "documents/Invoice/Invoice.meta.json"
const DOC_FORM = "documents/Invoice/Invoice.form.ts"
const PARTY = "catalogs/Party/Party.meta.json"
const PARTY_FORM = "catalogs/Party/Party.form.ts"
const FORM = "export default {}"

async function diagnosticsOf(entries: Record<string, unknown>) {
  const result = await compile(
    metaFiles({ "project.meta.json": project(), ...entries })
  )
  return result.diagnostics.filter((d) => d.severity === "error")
}
const codesOf = async (entries: Record<string, unknown>) =>
  (await diagnosticsOf(entries)).map((d) => `${d.code} ${d.file} ${d.pointer}`)

describe("the form code of an object", () => {
  it("the file alone declares it", async () => {
    expect(
      await codesOf({
        [DOC]: document("Invoice"),
        [DOC_FORM]: FORM,
        [PARTY]: catalog("Party", { saveMode: "explicit" }),
        [PARTY_FORM]: FORM,
      })
    ).toEqual([])
  })

  it("the removed key is an unknown one: its text names it and says to remove it", async () => {
    const found = await diagnosticsOf({
      [DOC]: document("Invoice", { presentation: { changeHandler: true } }),
      [DOC_FORM]: FORM,
    })
    expect(found.map((d) => `${d.code} ${d.file} ${d.pointer}`)).toEqual([
      `file.unknown-key ${DOC} /presentation/changeHandler`,
    ])
    const { message, hint } = renderMessage(found[0]!)
    expect(message).toContain('"changeHandler"')
    expect(hint).toContain("remove it")
  })

  it("beside an object without a card the file is refused", async () => {
    const [found, ...rest] = await diagnosticsOf({
      "custom-tables/Log/Log.meta.json": customTable("Log"),
      "custom-tables/Log/Log.form.ts": FORM,
    })
    expect(rest).toEqual([])
    expect(found!.code).toBe("form.module-unused")
    expect(found!.file).toBe("custom-tables/Log/Log.form.ts")
    expect(renderMessage(found!).hint).toContain("Delete the file")
  })

  it("a file without its object is an orphan, as a module is", async () => {
    expect(await codesOf({ "documents/Ghost/Ghost.form.ts": FORM })).toEqual([
      "file.orphan documents/Ghost/Ghost.form.ts ",
    ])
  })

  it.each([
    ["the default of the kind", {}, ""],
    ["declared", { saveMode: "autosave" }, "/saveMode"],
  ])("autosave refuses form code: %s", async (_, overrides, pointer) => {
    const found = await diagnosticsOf({
      [PARTY]: catalog("Party", overrides),
      [PARTY_FORM]: FORM,
    })
    expect(found.map((d) => `${d.code} ${d.file} ${d.pointer}`)).toEqual([
      `form.change-autosave ${PARTY} ${pointer}`,
    ])
    const { hint } = renderMessage(found[0]!)
    expect(hint).toContain('"saveMode": "explicit"')
    expect(hint).toContain("beforeWrite")
  })
})

describe("changeHandler in the client catalog", () => {
  it("is on the object with the file only", async () => {
    const files = interfaceProject()
    const path = [...files.keys()].find((p) => p.endsWith("/Order.meta.json"))!
    const order = JSON.parse(files.get(path)!) as Record<string, unknown>
    files.set(path, JSON.stringify({ ...order, saveMode: "explicit" }))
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
