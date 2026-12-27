import { describe, expect, it } from "vitest"
import {
  buildClientCatalog,
  buildRuntimeCatalog,
  compile,
  emitObjectForms,
} from "simetra/compiler"
import {
  catalog,
  document,
  expectClean,
  metaFiles,
  project,
  uuid,
} from "./helpers"

const FORM = "export default {}"
const presentation = { changeHandler: true }

// Без цих ролей немає функцій прав, а з ними жодного запису каталогу клієнта.
const RIGHTS = Object.fromEntries(
  Object.entries({
    Users: "users",
    GlobalRoles: "rightsRoles",
    GlobalRoleAssignments: "roleAssignments",
  }).map(([name, role]) => [
    `catalogs/${name}/${name}.meta.json`,
    catalog(name, { role }),
  ])
)
Object.assign(RIGHTS, {
  "roles/Administrator/Administrator.meta.json": {
    id: uuid(1),
    kind: "Role",
    name: "Administrator",
    assignedOn: "global",
    fullAccess: true,
  },
})

async function modelOf(entries: Record<string, unknown>) {
  const result = await compile(
    metaFiles({ "project.meta.json": project(), ...RIGHTS, ...entries })
  )
  expectClean(result)
  return result.model!
}

/** The lines of the object literal of `objectForms`. */
const entriesOf = (file: string): string[] =>
  file.split("\n").filter((line) => line.startsWith("  "))

describe("object-forms.ts", () => {
  it("lists a lazy import of each form, ordered by the object", async () => {
    const model = await modelOf({
      "documents/Invoice/Invoice.meta.json": document("Invoice", {
        presentation,
      }),
      "documents/Invoice/Invoice.form.ts": FORM,
      "catalogs/Party/Party.meta.json": catalog("Party", {
        presentation,
        saveMode: "explicit",
      }),
      "catalogs/Party/Party.form.ts": FORM,
      "catalogs/Unit/Unit.meta.json": catalog("Unit"),
    })
    const file = emitObjectForms(model)
    expect(file).toContain(
      'import type { ObjectForms } from "simetra/ui/model"'
    )
    expect(file).toContain("export const objectForms = {")
    // Без цього ключа збірка застосунку не знайде жодного шляху.
    expect(file).toContain('"imports": { "#metadata/*": "./metadata/*" }')
    expect(file).toContain("} satisfies ObjectForms")
    expect(entriesOf(file)).toEqual([
      '  "Catalog.Party": () => import("#metadata/catalogs/Party/Party.form.ts"),',
      '  "Document.Invoice": () => import("#metadata/documents/Invoice/Invoice.form.ts"),',
    ])

    // Застосунок звіряє цей перелік із клієнтським каталогом під час старту.
    const client = buildClientCatalog(buildRuntimeCatalog(model), model)
    const marked = client
      .interface!.objects.filter((o) => o.changeHandler)
      .map((o) => o.id)
    expect(
      client.objects
        .filter((o) => marked.includes(o.id))
        .map((o) => `${o.kind}.${o.name}`)
        .sort()
    ).toEqual(["Catalog.Party", "Document.Invoice"])
  })

  it("leaves out an object the client catalog does not list", async () => {
    // Без ролей прав каталог не має об'єктів, тож і імпорту бути не може:
    // `simetraApp` відмовив би зайвому.
    const result = await compile(
      metaFiles({
        "project.meta.json": project(),
        "documents/Invoice/Invoice.meta.json": document("Invoice", {
          presentation,
        }),
        "documents/Invoice/Invoice.form.ts": FORM,
      })
    )
    expectClean(result)
    const model = result.model!
    expect(
      buildClientCatalog(buildRuntimeCatalog(model), model).objects
    ).toEqual([])
    expect(entriesOf(emitObjectForms(model))).toEqual([])
  })

  it("is an empty object without forms", async () => {
    const model = await modelOf({
      "catalogs/Unit/Unit.meta.json": catalog("Unit"),
    })
    expect(emitObjectForms(model)).toContain(
      "export const objectForms = {} satisfies ObjectForms\n"
    )
  })
})
