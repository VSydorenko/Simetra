import { beforeAll, describe, expect, it } from "vitest"
import { compile, type CompiledModel } from "simetra/compiler"
import { postsMovements, type RuntimeCatalog } from "simetra/model"
import { buildRuntimeCatalog } from "../runtime-catalog"
import {
  commandCoreLayer,
  compileRights,
  policyDomain,
  writeRoles,
} from "./fixtures/rights"
import { postingK3Layer } from "./fixtures/posting-k3"
import { catalog, document, metaFiles, project, uuid } from "./helpers"

// Режим збереження (спека П2 §5): діагностика повторного відкриття на стадії 4
// і звірка її предиката з `operations.unpost.reopen` каталогу рантайму.

const DOC = "documents/Invoice/Invoice.meta.json"
const PARTY = "catalogs/Party/Party.meta.json"
const RATE = "constants/Rate/Rate.meta.json"

async function codesOf(entries: Record<string, unknown>) {
  const result = await compile(
    metaFiles({ "project.meta.json": project(), ...entries })
  )
  return result.diagnostics
    .filter((d) => d.severity === "error")
    .map((d) => `${d.code} ${d.file} ${d.pointer}`)
}

describe("saveMode.reopen-autosave", () => {
  it("документ з autosave — помилка на /saveMode", async () => {
    expect(
      await codesOf({ [DOC]: document("Invoice", { saveMode: "autosave" }) })
    ).toEqual([`saveMode.reopen-autosave ${DOC} /saveMode`])
  })

  it("документ без saveMode (типовий explicit) і з явним explicit — чисто", async () => {
    expect(await codesOf({ [DOC]: document("Invoice") })).toEqual([])
    expect(
      await codesOf({ [DOC]: document("Invoice", { saveMode: "explicit" }) })
    ).toEqual([])
  })

  it("довідник з autosave (типовим і явним) не проводиться — чисто", async () => {
    expect(await codesOf({ [PARTY]: catalog("Party") })).toEqual([])
    expect(
      await codesOf({ [PARTY]: catalog("Party", { saveMode: "autosave" }) })
    ).toEqual([])
  })

  it("повідомлення називає об'єкт, правило й виправлення", async () => {
    const result = await compile(
      metaFiles({
        "project.meta.json": project(),
        [DOC]: document("Invoice", { saveMode: "autosave" }),
      })
    )
    const d = result.diagnostics.find(
      (x) => x.code === "saveMode.reopen-autosave"
    )!
    expect(d.message).toContain('"Invoice"')
    expect(d.hint).toContain('saveMode: "explicit"')
  })
})

describe("вид без факту saveMode (T1)", () => {
  it("Constant із saveMode — file.unknown-key на /saveMode", async () => {
    expect(
      await codesOf({
        [RATE]: {
          id: uuid(901),
          kind: "Constant",
          name: "Rate",
          physicalName: "rate",
          kindLabel: "rate",
          type: "Numeric",
          precision: 9,
          scale: 4,
          saveMode: "explicit",
        },
      })
    ).toEqual([`file.unknown-key ${RATE} /saveMode`])
  })
})

describe("предикат діагностики ⇔ operations.unpost.reopen каталогу рантайму", () => {
  let model: CompiledModel
  let runtime: RuntimeCatalog
  beforeAll(async () => {
    const { model: compiled, diagnostics } = await compileRights(
      policyDomain(writeRoles(), commandCoreLayer(), postingK3Layer())
    )
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
    model = compiled!
    runtime = buildRuntimeCatalog(model)
  })

  it("збігаються для кожного об'єкта, обидві сторони непорожні", () => {
    const withReopen: string[] = []
    const without: string[] = []
    for (const entry of runtime.objects) {
      const source = model.objects.find((o) => o.id === entry.id)!
      const predicate = postsMovements(source.kind, source.data)
      const reopen = entry.operations?.unpost?.reopen !== undefined
      expect(reopen, entry.name).toBe(predicate)
      ;(reopen ? withReopen : without).push(entry.name)
    }
    expect(withReopen).toContain("TaskReport")
    expect(without.length).toBeGreaterThan(0)
  })
})
