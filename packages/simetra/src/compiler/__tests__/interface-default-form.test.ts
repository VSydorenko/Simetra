import { beforeAll, describe, expect, it } from "vitest"
import { buildRuntimeCatalog, type CompiledModel } from "simetra/compiler"
import type { RuntimeCatalog } from "simetra/model"
// Внутрішні шви компілятора: з `simetra/compiler` навмисно не експортуються.
import { defaultForm, type DefaultFormElement } from "../interface/default-form"
import { relatedLists, type RelatedList } from "../interface/related-lists"
import {
  PROJECT_FILE,
  adminRoles,
  catalog,
  commandCoreLayer,
  compileRights,
  policyDomain,
  refAttribute,
  writeRoles,
} from "./fixtures/rights"
import { expectClean, uuid } from "./helpers"

const ref = (name: string) => ({ kind: "Catalog", name })
const FOLDER = uuid(9950)
const RELATED = uuid(9951)
const HIDDEN = uuid(9952)

/** Ієрархія з самопосиланням і довідники з одним та кількома власниками. */
const files = () =>
  policyDomain(
    { [PROJECT_FILE]: { database: { provider: "postgres" } } },
    writeRoles(),
    adminRoles(),
    commandCoreLayer(),
    {
      "catalogs/Folder/Folder.meta.json": catalog(FOLDER, "Folder", "folder", {
        hierarchyType: "FoldersAndItems",
        attributes: [
          refAttribute(9951, "related", "related_id", ref("Folder")),
          {
            ...refAttribute(9952, "hidden", "hidden_id", ref("Region")),
            offerToUser: false,
          },
        ],
      }),
      "catalogs/Contract/Contract.meta.json": catalog(
        uuid(9960),
        "Contract",
        "contract",
        { owners: [ref("Project")] }
      ),
      "catalogs/Note/Note.meta.json": catalog(uuid(9970), "Note", "note", {
        owners: [ref("Project"), ref("Region")],
      }),
    }
  )

interface Built {
  model: CompiledModel
  runtime: RuntimeCatalog
  lists: ReadonlyMap<string, readonly RelatedList[]>
}

async function build(): Promise<Built> {
  const result = await compileRights(files())
  expectClean(result)
  const model = result.model!
  const runtime = buildRuntimeCatalog(model)
  return { model, runtime, lists: relatedLists(model, runtime.objects) }
}

let built: Built
beforeAll(async () => {
  built = await build()
})

const entryOf = (name: string) =>
  built.runtime.objects.find((o) => o.name === name)!
const nameOf = (id: string) =>
  built.runtime.objects.find((o) => o.id === id)!.name

/** Ім'я реквізиту об'єкта за id — для читабельних літералів. */
const attributeOf = (object: string, id: string) =>
  entryOf(object).attributes.find((a) => a.id === id)!.name

/** Пов'язані списки цілі у вигляді `Об'єкт.реквізит`. */
const listsOf = (target: string) =>
  (built.lists.get(entryOf(target).id) ?? []).map(({ object, attribute }) => {
    const source = nameOf(object)
    return `${source}.${attributeOf(source, attribute)}`
  })

const formOf = (name: string) => defaultForm(entryOf(name), built.lists)

const ofType = <T extends DefaultFormElement["type"]>(name: string, type: T) =>
  formOf(name).elements.filter(
    (e): e is Extract<DefaultFormElement, { type: T }> => e.type === type
  )

const fieldsOf = (name: string) =>
  ofType(name, "field").map((e) => attributeOf(name, e.attribute))

describe("relatedLists", () => {
  it.each<[string, string[]]>([
    // Оголошений реквізит і власник (один та поліморфний), за порядком
    // `model.objects`; реквізити з рядків ТЧ і масиви списку не дають.
    [
      "Project",
      [
        "Contract.owner",
        "Note.owner",
        "Task.project",
        "Ticket.project",
        "Ticket.subject",
      ],
    ],
    // `Folder.hidden` має `offerToUser: false`.
    [
      "Region",
      ["Note.owner", "Task.region", "Ticket.region", "Ticket.subject"],
    ],
    // Самопосилання — пара; `parent` — ні.
    ["Folder", ["Folder.related"]],
    // Авторство й `postedBy` посилаються на «Користувачів», але списку не дають.
    ["Users", ["OrgMember.user"]],
  ])("lists what references %s", (target, expected) => {
    expect(listsOf(target).sort()).toEqual(expected)
  })

  it("orders the lists by model objects", () => {
    const order = built.model.objects.map((o) => o.id)
    const sources = built.lists
      .get(entryOf("Project").id)!
      .map((l) => order.indexOf(l.object))
    expect(sources).toEqual([...sources].sort((a, b) => a - b))
  })

  it("has a document with authorship to leave out of Users", () => {
    expect(entryOf("Task").attributes.map((a) => a.name)).toEqual(
      expect.arrayContaining(["createdBy", "updatedBy", "postedBy"])
    )
  })
})

describe("defaultForm", () => {
  it.each<[string, string, string[]]>([
    [
      "a hierarchical catalog",
      "Folder",
      ["code", "description", "parent", "isFolder", "related", "hidden"],
    ],
    ["a catalog with an owner", "Contract", ["code", "description", "owner"]],
    ["a catalog with several owners", "Note", ["code", "description", "owner"]],
    ["a document", "Task", ["number", "date", "assignee", "project", "region"]],
    ["Users", "Users", ["code", "description"]],
  ])("shows the fields of %s", (_case, name, expected) => {
    expect(fieldsOf(name)).toEqual(expected)
  })

  it("is automatic: fields, then tables, then related lists", () => {
    const form = formOf("Users")
    expect(form.arrangement).toBe("auto")
    expect(form.elements.map((e) => e.type)).toEqual([
      "field",
      "field",
      "table",
      "relatedList",
    ])
  })

  it("shows a standard tabular section as a table without columns", () => {
    const id = entryOf("OrgRoles").id
    expect(ofType("OrgRoles", "table")).toStrictEqual([
      { type: "table", section: `${id}#delta` },
    ])
  })

  it("addresses a self-reference field and its related list apart", () => {
    expect(formOf("Folder").elements).toContainEqual({
      type: "field",
      attribute: RELATED,
    })
    expect(ofType("Folder", "relatedList")).toStrictEqual([
      {
        type: "relatedList",
        id: `${RELATED}#related`,
        object: FOLDER,
        attribute: RELATED,
      },
    ])
    expect(formOf("Folder").elements).toContainEqual({
      type: "field",
      attribute: HIDDEN,
    })
  })

  it("derives the id of an owner list from the owned object", () => {
    const contract = entryOf("Contract").id
    expect(ofType("Project", "relatedList")).toContainEqual({
      type: "relatedList",
      id: `${contract}#related:owner`,
      object: contract,
      attribute: `${contract}#owner`,
    })
  })

  it("keeps the ids between two compiles of the same files", async () => {
    const forms = ({ runtime, lists }: Built) =>
      runtime.objects.map((entry) => defaultForm(entry, lists))
    expect(forms(await build())).toStrictEqual(forms(built))
  })
})
