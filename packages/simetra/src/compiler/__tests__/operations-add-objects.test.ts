import { describe, expect, it } from "vitest"
import {
  addElement,
  applyChanges,
  compile,
  type AddElementInput,
  type SchemaPathResolver,
} from "simetra/compiler"
import { catalog, metaFiles, project, uuid } from "./helpers"

/** Детерміноване джерело id у формі UUID v4. */
function counter(start = 710_000): () => string {
  let n = start
  return () => uuid(++n)
}

const schemaPath: SchemaPathResolver = (file, schemaFile) =>
  `schemas-of/${file}/${schemaFile}`

const options = () => ({ schemaPath, newId: counter() })

const PROJECT_FILE = "project.meta.json"
const ORGANIZATION = "catalogs/Organization/Organization.meta.json"
const MEMBER = "catalogs/OrgMember/OrgMember.meta.json"

/** Проєкт без видів скоупу: лише «Користувачі», як після шаблону. */
function folder(): Map<string, string> {
  return metaFiles({
    [PROJECT_FILE]: project(),
    "catalogs/Users/Users.meta.json": catalog("Users", {
      role: "users",
      scope: "none",
    }),
  })
}

const orgKind = {
  name: "org",
  root: { object: { kind: "Catalog", name: "Organization" } },
  setFunction: "membership",
}

const ROOT = { kind: "Catalog", name: "Organization", data: { scope: "org" } }
const MEMBERSHIP = {
  kind: "Catalog",
  name: "OrgMember",
  data: {
    scope: "org",
    membership: { user: "user" },
    attributes: [
      { name: "user", type: "Ref", ref: { kind: "Catalog", name: "Users" } },
    ],
  },
}

const addOrg = (
  objects: unknown[],
  overrides: Partial<AddElementInput> = {}
): AddElementInput =>
  ({
    target: { kind: "Project" },
    collection: "scopeKinds",
    element: orgKind,
    objects,
    ...overrides,
  }) as AddElementInput

const errors = (result: {
  diagnostics: { severity: string; code: string }[]
}) => result.diagnostics.filter((d) => d.severity === "error")

describe("addElement: objects", () => {
  // Окремими кроками вид не додати: корінь без скоупу свого виду й вид без
  // довідника членства — помилки, а скоуп невідомого виду — теж.
  it("is refused without the objects: the intermediate state does not compile", async () => {
    const files = metaFiles({
      [PROJECT_FILE]: project(),
      "catalogs/Users/Users.meta.json": catalog("Users", {
        role: "users",
        scope: "none",
      }),
      [ORGANIZATION]: catalog("Organization", { scope: "none" }),
    })
    const result = await addElement(
      files,
      addOrg([], { objects: undefined }),
      options()
    )
    expect(result.ok).toBe(false)
    expect(errors(result).map((d) => d.code)).toEqual(
      expect.arrayContaining([
        "scope.root-declaration",
        "scope.membership-missing",
      ])
    )
  })

  it("adds the scope kind with its root and membership in one change", async () => {
    const files = folder()
    const result = await addElement(
      files,
      addOrg([ROOT, MEMBERSHIP]),
      options()
    )
    expect(errors(result)).toEqual([])
    expect(result.ok).toBe(true)
    expect(result.changes.map((c) => c.path).sort()).toEqual(
      [MEMBER, ORGANIZATION, PROJECT_FILE].sort()
    )
    const after = applyChanges(files, result.changes)
    // Нові файли проходять те саме доповнення, що й `create`: id, фізичні
    // імена, `$schema`.
    for (const file of [ORGANIZATION, MEMBER]) {
      const raw = JSON.parse(after.get(file)!) as Record<string, unknown>
      expect(raw).toMatchObject({
        id: expect.any(String),
        physicalName: expect.any(String),
        $schema: schemaPath(file, "catalogs.schema.json"),
        scope: "org",
      })
    }
    expect((await compile(after)).ok).toBe(true)
  })

  it.each([
    [
      "another collection",
      addOrg([ROOT], {
        target: { kind: "Catalog", name: "Users" },
        collection: "attributes",
        element: { name: "x", type: "Boolean" },
      }),
      "operation.input-invalid",
      { objects: "target", at: "/objects" },
    ],
    [
      "an existing object",
      addOrg([{ kind: "Catalog", name: "Users", data: {} }, MEMBERSHIP]),
      "operation.object-exists",
      { kind: "Catalog", name: "Users" },
    ],
    [
      "the same object twice",
      addOrg([ROOT, ROOT, MEMBERSHIP]),
      "operation.object-exists",
      { kind: "Catalog", name: "Organization" },
    ],
    [
      "a supplied id",
      addOrg([{ ...ROOT, data: { scope: "org", id: uuid(1) } }, MEMBERSHIP]),
      "operation.input-invalid",
      { at: "/objects/0/data/id" },
    ],
  ])("refuses %s and changes nothing", async (_, input, code, params) => {
    const result = await addElement(folder(), input, options())
    expect(result.ok).toBe(false)
    expect(result.changes).toEqual([])
    expect(result.diagnostics.map((d) => d.code)).toEqual([code])
    expect(result.diagnostics[0]!.params).toMatchObject(params)
  })
})
