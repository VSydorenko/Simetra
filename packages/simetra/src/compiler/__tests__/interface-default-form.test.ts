import { beforeAll, describe, expect, it } from "vitest"
import { buildRuntimeCatalog, type CompiledModel } from "simetra/compiler"
import type {
  CatalogFormElement,
  CatalogRelatedList,
  RuntimeCatalog,
} from "simetra/model"
// Внутрішні шви компілятора: з `simetra/compiler` навмисно не експортуються.
import { objectEntity } from "../entity-fields"
import { defaultForm } from "../interface/default-form"
import { relatedLists } from "../interface/related-lists"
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
import { attribute, expectClean, uuid } from "./helpers"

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
      // Схема повтору цілі не забороняє.
      "catalogs/Twice/Twice.meta.json": catalog(uuid(9980), "Twice", "twice", {
        owners: [ref("Region"), ref("Region")],
        attributes: [
          attribute("about", {
            id: uuid(9981),
            type: "Ref",
            allowedTypes: [ref("Project"), ref("Region"), ref("Project")],
          }),
        ],
      }),
    }
  )

interface Built {
  model: CompiledModel
  runtime: RuntimeCatalog
  lists: ReadonlyMap<string, readonly CatalogRelatedList[]>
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

const NONE: ReadonlySet<string> = new Set()
const formOf = (name: string) => defaultForm(entryOf(name), built.lists, NONE)

const ofType = <T extends CatalogFormElement["type"]>(name: string, type: T) =>
  formOf(name).elements.filter(
    (e): e is Extract<CatalogFormElement, { type: T }> => e.type === type
  )

const fieldsOf = (name: string) =>
  ofType(name, "field").map((e) => attributeOf(name, e.attribute))

describe("relatedLists", () => {
  it.each<[string, string[]]>([
    // Оголошений реквізит і власник (один та поліморфний), за порядком
    // `model.objects`, далі реквізитів; реквізити з рядків ТЧ і масиви списку не дають.
    [
      "Project",
      [
        "Contract.owner",
        "Note.owner",
        "Ticket.project",
        "Ticket.subject",
        "Twice.about",
        "Task.project",
      ],
    ],
    // `Folder.hidden` має `offerToUser: false`.
    [
      "Region",
      [
        "Note.owner",
        "Ticket.region",
        "Ticket.subject",
        "Twice.owner",
        "Twice.about",
        "Task.region",
      ],
    ],
    // Самопосилання — пара; `parent` — ні.
    ["Folder", ["Folder.related"]],
    // Авторство й `postedBy` посилаються на «Користувачів», але списку не дають.
    ["Users", ["OrgMember.user"]],
  ])("lists what references %s", (target, expected) => {
    expect(listsOf(target)).toEqual(expected)
  })

  // Без цього випадок «Users» не доводить нічого: авторство мусить туди вести.
  it("has authorship fields of a document that point at Users", () => {
    const task = built.model.objects.find((o) => o.name === "Task")!
    const { standard } = objectEntity(built.model, task)!
    expect(
      ["createdBy", "updatedBy", "postedBy"].map((n) => standard.get(n)?.ref)
    ).toEqual(["users", "users", "users"])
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
    expect(form).toMatchObject({
      arrangement: "auto",
      threshold: 4,
      customizable: true,
    })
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
      {
        type: "table",
        section: `${id}#delta`,
        children: [],
        movable: true,
      },
    ])
  })

  it("addresses a self-reference field and its related list apart", () => {
    expect(formOf("Folder").elements).toContainEqual({
      type: "field",
      attribute: RELATED,
      movable: true,
    })
    expect(ofType("Folder", "relatedList")).toStrictEqual([
      {
        type: "relatedList",
        id: `${RELATED}#related`,
        object: FOLDER,
        attribute: RELATED,
        movable: true,
      },
    ])
    expect(formOf("Folder").elements).toContainEqual({
      type: "field",
      attribute: HIDDEN,
      movable: true,
    })
  })

  it("derives the id of an owner list from the owned object", () => {
    const contract = entryOf("Contract").id
    expect(ofType("Project", "relatedList")).toContainEqual({
      type: "relatedList",
      id: `${contract}#related:owner`,
      object: contract,
      attribute: `${contract}#owner`,
      movable: true,
    })
  })

  it("keeps the ids between two compiles of the same files", async () => {
    const forms = ({ runtime, lists }: Built) =>
      runtime.objects.map((entry) => defaultForm(entry, lists, NONE))
    expect(forms(await build())).toStrictEqual(forms(built))
  })
})
