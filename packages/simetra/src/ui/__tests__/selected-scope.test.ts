// @vitest-environment jsdom
import { cleanup, render, renderHook } from "@testing-library/react"
import { createElement, type ReactNode } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  catalogIndex,
  type CatalogEntry,
  type ClientCatalog,
} from "simetra/model"
import { S, org, task } from "../../data/store/__tests__/core-support"
import { testCatalog } from "../../data/store/testing/test-runtime"
import { CatalogProvider } from "../catalog"
import { listQuery } from "../list/list-host"
import {
  SelectedScopeProvider,
  useNewRecordScope,
  type SelectedScope,
} from "../selected-scope"

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

// Умову `include` ці випадки не судять.
const none = catalogIndex([])

describe("listQuery і вибраний скоуп", () => {
  // Ім'я виду навмисно не дорівнює імені поля: поле дає носій, а не вид.
  const scoped: CatalogEntry = { ...task, scopeKindName: "tenant" }
  const byScope = { attribute: "org", op: "eq", value: S }
  const byTitle = { attribute: "title", op: "ne" as const, value: "t2" }

  it("умова стоїть на носії скоупу й діє разом із where застосунку", () => {
    const selectedScope = { tenant: S }
    expect(listQuery(scoped, none, { selectedScope }).where).toEqual(byScope)
    expect(
      listQuery(scoped, none, { selectedScope, where: byTitle }).where
    ).toEqual({
      and: [byScope, byTitle],
    })
  })

  it.each<[string, CatalogEntry, SelectedScope]>([
    [
      "об'єкт без скоупу",
      {
        ...task,
        scopeKindId: undefined,
        scopeKindName: undefined,
        scopeColumn: undefined,
      },
      { tenant: S },
    ],
    ["вид, якого у значенні немає", scoped, { region: S }],
    [
      "вид з іменем успадкованого члена",
      { ...task, scopeKindName: "constructor" },
      {},
    ],
    ["корінь скоупу", { ...org, scopeKindName: "tenant" }, { tenant: S }],
  ])("не звужує: %s", (_, entry, selectedScope) => {
    expect(listQuery(entry, none, { selectedScope })).not.toHaveProperty(
      "where"
    )
    expect(
      listQuery(entry, none, { selectedScope, where: byTitle }).where
    ).toEqual(byTitle)
  })
})

describe("SelectedScopeProvider", () => {
  const mount = (objects: ClientCatalog["objects"], value: SelectedScope) =>
    render(
      createElement(
        CatalogProvider,
        { catalog: testCatalog(objects) },
        createElement(SelectedScopeProvider, { value }, "shown")
      )
    )

  it("вид, якого немає в жодного об'єкта каталогу, — помилка з кодом і відомими видами", () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    expect(() => mount([task, org], { orgs: S })).toThrow(
      /"orgs".*Use one of: org;.*\(ui\.scope-kind-unknown\)/
    )
    // Вид оголошено в проєкті, але об'єктів у нього немає: звузити нічого, і
    // каталог його не знає — та сама відмова каже, що зробити.
    const free = { ...task, scopeKindName: undefined }
    expect(() => mount([free], { org: S })).toThrow(
      /scope an object to it.*\(ui\.scope-kind-unknown\)/
    )
  })

  it("вид, до якого належить лише корінь, відомий", () => {
    expect(mount([org], { org: S }).container.textContent).toBe("shown")
  })
})

describe("скоуп нового запису, який дає викликач", () => {
  const free: CatalogEntry = {
    ...task,
    scopeKindId: undefined,
    scopeKindName: undefined,
    scopeColumn: undefined,
  }
  it.each<[string, CatalogEntry, string | undefined]>([
    ["об'єкт зі скоупом — дістає", task, S],
    ["корінь виду скоупу — ні", org, undefined],
    ["об'єкт без скоупу — ні", free, undefined],
  ])("%s", (_, entry, scope) => {
    const { result } = renderHook(() => useNewRecordScope(entry, S), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(
          CatalogProvider,
          { catalog: testCatalog([task, org]) },
          children
        ),
    })
    expect(result.current).toEqual({ scope, missing: undefined })
  })
})
