import { beforeAll, describe, expect, it } from "vitest"
import { compile, type CompiledModel } from "simetra/compiler"
import {
  DOCUMENT_DAY_LOCK_SPACE,
  documentGroups,
  documentMomentNames,
} from "../document-moment-units"
import { REGISTER_WRITE_LOCK_SPACE } from "../register-write-units"
import { HIERARCHY_LOCK_SPACE } from "../hierarchy-units"
import { INVITATION_LOCK_SPACE } from "../rights/invitation-accept-units"
import { CREW_TABLE, postingK3Layer } from "./fixtures/posting-k3"
import {
  commandCoreLayer,
  compileRights,
  compiledPolicyDomain,
  policyDomain,
  writeRoles,
} from "./fixtures/rights"
import {
  bodyShape,
  expectedFunction,
  loadShapeParsers,
} from "./fixtures/sql-shape"
import { catalog, document, expectClean, metaFiles, project } from "./helpers"

const movement = (document: string, register: string) =>
  ({
    role: "document.registerMovement",
    from: { file: "", pointer: "", objectId: document },
    to: { kind: "AccumulationRegister", id: register },
  }) as const

/** Функція, гранти й тригер моменту таблиці. */
const unitsOf = (model: CompiledModel, table: string) => {
  const { row } = documentMomentNames({ schema: "public", name: table })
  return model.sqlUnits.filter((u) => u.identity.includes(row))
}
const functionOf = (model: CompiledModel, table: string) =>
  unitsOf(model, table).find((u) => u.class === "function")!

describe("documentGroups", () => {
  it.each([
    ["no registers", [], { a: ["a"], b: ["b"], c: ["c"] }],
    [
      "a shared register",
      [movement("b", "r1"), movement("a", "r1")],
      { a: ["a", "b"], b: ["a", "b"], c: ["c"] },
    ],
    [
      "through a third document",
      [
        movement("c", "r1"),
        movement("b", "r1"),
        movement("b", "r2"),
        movement("a", "r2"),
      ],
      { a: ["a", "b", "c"], b: ["a", "b", "c"], c: ["a", "b", "c"] },
    ],
    [
      "different registers",
      [movement("a", "r1"), movement("b", "r2")],
      { a: ["a"], b: ["b"], c: ["c"] },
    ],
    [
      "another reference to one object",
      [
        { ...movement("a", "r1"), role: "posting.register" as const },
        movement("b", "r1"),
      ],
      { a: ["a"], b: ["b"], c: ["c"] },
    ],
  ])("%s", (_, references, expected) => {
    // Порядок документів не важить: ключ — найменший id групи
    for (const documents of [
      ["a", "b", "c"],
      ["c", "b", "a"],
    ]) {
      const groups = documentGroups(documents, references)
      expect(
        Object.fromEntries(Object.keys(expected).map((d) => [d, groups.get(d)]))
      ).toEqual(
        Object.fromEntries(
          Object.entries(expected).map(([d, members]) => [
            d,
            { key: members[0], members },
          ])
        )
      )
    }
  })
})

describe("the document moment trigger", () => {
  let plain: CompiledModel
  let rights: CompiledModel
  let roots: CompiledModel
  beforeAll(async () => {
    await loadShapeParsers()
    const compiled = await compile(
      metaFiles({
        "project.meta.json": project(),
        "documents/Invoice/Invoice.meta.json": document("Invoice"),
        "catalogs/Item/Item.meta.json": catalog("Item"),
      })
    )
    expectClean(compiled)
    plain = compiled.model!
    const withRights = await compiledPolicyDomain({})
    expectClean(withRights, { allow: ["rights.scope-kind-unread"] })
    rights = withRights.model!
    const withRoots = await compileRights(
      policyDomain(writeRoles(), commandCoreLayer(), postingK3Layer())
    )
    expectClean(withRoots, { allow: ["rights.scope-kind-unread"] })
    roots = withRoots.model!
  })

  it("is on every document and on no other kind; EXECUTE is granted to nobody", () => {
    const { row } = documentMomentNames({ schema: "public", name: "invoice" })
    expect(row).toBe("invoice_simetra_moment")
    expect(unitsOf(plain, "item")).toEqual([])
    const trigger = unitsOf(plain, "invoice").find((u) => u.class === "trigger")
    expect(trigger!.sql).toBe(
      "CREATE TRIGGER invoice_simetra_moment BEFORE INSERT OR UPDATE ON public.invoice FOR EACH ROW WHEN (NEW.date IS NULL) EXECUTE FUNCTION public.invoice_simetra_moment();"
    )
    const grants = unitsOf(plain, "invoice").filter((u) => u.class === "grant")
    expect(grants.length).toBeGreaterThan(0)
    for (const grant of grants) expect(grant.sql).toMatch(/^REVOKE /)
  })

  it("the date column stays NOT NULL without a default", () => {
    const table = plain.physical.tables.find((t) => t.name === "invoice")!
    const date = table.columns.find((c) => c.name === "date")!
    expect(date.notNull).toBe(true)
    expect(date.default).toBeUndefined()
  })

  // Стерта дата збереженого лишається порожньою: її відхиляє `NOT NULL`
  it("a project without the rights functions sets only the date of a new document", () => {
    expect(bodyShape(functionOf(plain, "invoice").sql)).toEqual(
      bodyShape(
        expectedFunction(
          "public.invoice_simetra_moment",
          [
            "BEGIN",
            "  IF TG_OP = 'INSERT' THEN",
            "    NEW.date := clock_timestamp();",
            "  END IF;",
            "  RETURN NEW;",
            "END",
          ].join("\n")
        )
      )
    )
  })

  // Документ без мітки мовчки дістав би сьогодні замість названого дня
  it("with the rights functions every document reads the command context", () => {
    const functions = [rights, roots].flatMap((model) =>
      model.sqlUnits.filter(
        (u) => u.class === "function" && u.name.endsWith("_simetra_moment")
      )
    )
    expect(functions.length).toBeGreaterThan(3)
    for (const fn of functions)
      expect(fn.requires, fn.identity).toContainEqual({
        type: "unit",
        identity: "function:simetra.command_current()",
      })
  })

  // У базі Simetra власник обходить RLS сам, тож DB-кейс цього рядка не бачить: він
  // дає гучну відмову там, де власник RLS не обходить, замість збігу часу
  it("the function runs as the owner past RLS with an empty search_path", () => {
    expect(functionOf(rights, "task").sql).toContain(
      "LANGUAGE plpgsql SECURITY DEFINER\nSET search_path = ''\nSET row_security = off\nAS "
    )
  })

  // Корінь виду скоупу колонки скоупу не має: його скоуп — власний ключ. Без
  // нього документи різних тенантів бачили б час один одного.
  it.each([
    ["the scope column", "task", "d.org_id = NEW.org_id"],
    ["the key of a scope root", CREW_TABLE, "d.id = NEW.id"],
  ])("a scoped document compares the scope: %s", (_, table, condition) => {
    expect(functionOf(roots, table).sql).toContain(`WHERE ${condition} AND `)
  })

  it("has its own lock space", () => {
    expect(
      new Set([
        DOCUMENT_DAY_LOCK_SPACE,
        HIERARCHY_LOCK_SPACE,
        INVITATION_LOCK_SPACE,
        REGISTER_WRITE_LOCK_SPACE,
      ]).size
    ).toBe(4)
  })
})
