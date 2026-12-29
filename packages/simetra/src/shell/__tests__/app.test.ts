// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { CatalogProvider, RefusalText, useCatalogEntry } from "simetra/ui"
import { en, uk, type ObjectForms, type Translate } from "simetra/ui/model"
import type { ClientCatalog } from "simetra/model"
import { SUBJECT } from "../../data/__tests__/support"
import { useObjectFormLoader } from "../../ui/catalog"
import { simetraApp } from "../app"
import { catalog, formOf } from "./support"

// Спостерігаємо фабрику рантайму з пропуском до справжньої: тотожність
// каталогу видно лише в аргументі виклику.
const created = vi.hoisted(() => ({ catalogs: [] as unknown[] }))
vi.mock("simetra/data", async (importOriginal) => {
  const actual = await importOriginal<typeof import("simetra/data")>()
  return {
    ...actual,
    createDataRuntime: (options: { catalog: unknown }) => {
      created.catalogs.push(options.catalog)
      return actual.createDataRuntime(
        options as Parameters<typeof actual.createDataRuntime>[0]
      )
    },
  }
})

afterEach(cleanup)

describe("simetraApp", () => {
  it("returns the descriptor { ref, id } of a known object", () => {
    const entity = simetraApp(catalog).object({ kind: "Catalog", name: "Task" })
    expect(entity).toEqual({
      ref: "Catalog.Task",
      id: catalog.objects[0]!.id,
    })
  })

  it("throws TypeError for an object outside the catalog", () => {
    expect(() =>
      simetraApp(catalog).object({ kind: "Catalog", name: "Nope" })
    ).toThrow(TypeError)
  })

  it("throws TypeError for a report outside the catalog", () => {
    expect(() => simetraApp(catalog).report("Nope")).toThrow(
      "(shell.report-unknown)"
    )
  })

  it("throws TypeError for menu items of a report outside the catalog", () => {
    expect(() =>
      simetraApp(catalog, { reportItems: { Nope: () => [] } })
    ).toThrow("(shell.report-items-unknown)")
  })

  it("throws TypeError for a register outside the catalog", () => {
    expect(() =>
      simetraApp(catalog).register({
        ...{ kind: "InformationRegister", name: "Nope" },
      })
    ).toThrow("(shell.register-unknown)")
  })

  it("gives the runtime factory and the provider the same catalog object", () => {
    const app = simetraApp(catalog)
    app
      .createRuntime({
        transport: () => Promise.reject(new Error("unused")),
        subject: SUBJECT,
        log: () => {},
      })
      .dispose()
    expect(created.catalogs).toHaveLength(1)
    expect(created.catalogs[0]).toBe(catalog)

    const mounted = app.Provider({})
    expect(mounted.type).toBe(CatalogProvider)
    expect((mounted.props as { catalog: unknown }).catalog).toBe(catalog)
  })

  it("provides the catalog to the hosts below it", () => {
    const app = simetraApp(catalog)
    let seen: string | undefined
    function Probe() {
      seen = useCatalogEntry("Catalog.Task").name
      return null
    }
    render(createElement(app.Provider, null, createElement(Probe)))
    expect(seen).toBe("Task")
  })

  it("gives the hosts the language of the project and the text function", () => {
    const seen = (locale: "uk" | "en", translate?: Translate) => {
      const app = simetraApp(
        { ...catalog, defaultLocale: locale },
        { translate }
      )
      const error = { code: "command.forbidden" } as const
      const { container } = render(
        createElement(app.Provider, null, createElement(RefusalText, { error }))
      )
      return container.textContent
    }
    expect(seen("uk")).toBe(uk["outcome.forbidden"])
    expect(seen("en")).toBe(en["outcome.forbidden"])
    expect(seen("uk", () => "own")).toBe("own")
  })

  it("names an object as the hosts do: translate, title, title.en, name", () => {
    const task = { kind: "Catalog", name: "Task" } as const
    const title = (
      own: { uk?: string; en?: string } | undefined,
      translate?: Translate
    ) => {
      const objects = [{ ...catalog.objects[0]!, title: own }]
      return simetraApp(
        { ...catalog, defaultLocale: "uk", objects },
        { translate }
      ).title(task)
    }
    expect(title({ uk: "Завдання", en: "Tasks" })).toBe("Завдання")
    expect(title({ en: "Tasks" })).toBe("Tasks")
    expect(title(undefined)).toBe("Task")
    expect(title({ uk: "Завдання" }, (key) => `<${key}>`)).toBe(
      "<catalog.Catalog.Task>"
    )
    expect(() =>
      simetraApp(catalog).title({ kind: "Catalog", name: "Nope" })
    ).toThrow(TypeError)
  })
})

describe("simetraApp: object form code", () => {
  const task = catalog.objects[0]!
  const name = `${task.kind}.${task.name}`
  const declaring = (changeHandler: boolean): ClientCatalog => ({
    ...catalog,
    interface: {
      objects: [
        {
          id: task.id,
          icon: "book",
          form: formOf(task),
          commands: [],
          ...(changeHandler && { changeHandler: true }),
          elements: { attributes: [], relatedLists: [] },
        },
      ],
      components: [],
      subsystems: [],
    },
  })
  const load = () => Promise.reject(new Error("not loaded here"))
  const refusal = (catalog: ClientCatalog, forms?: ObjectForms) => () =>
    simetraApp(catalog, { forms })

  it.each([
    ["no forms option", undefined],
    ["no key of the object", {}],
  ])("refuses a declared form without a loader: %s", (_, forms) => {
    const create = refusal(declaring(true), forms)
    expect(create).toThrow(TypeError)
    expect(create).toThrow(/Catalog\.Task.*\(ui\.object-form-missing\)$/)
  })

  it.each([
    ["an object without form code", declaring(false), name],
    ["a name outside the catalog", declaring(true), "Catalog.Nope"],
    ["a catalog without the section", catalog, name],
  ])("refuses an undeclared loader: %s", (_, own, key) => {
    const forms = { [name]: load, [key]: load }
    const create = refusal(own, forms)
    expect(create).toThrow(TypeError)
    expect(create).toThrow(/\(ui\.object-form-undeclared\)$/)
    expect(create).toThrow(key)
  })

  it("gives the hosts the loader of an object by its name", () => {
    const seen = (app: ReturnType<typeof simetraApp>) => {
      const found: unknown[] = []
      function Probe() {
        found.push(useObjectFormLoader(name))
        found.push(useObjectFormLoader("Catalog.Nope"))
        return null
      }
      render(createElement(app.Provider, null, createElement(Probe)))
      return found
    }
    const app = simetraApp(declaring(true), { forms: { [name]: load } })
    expect(seen(app)).toEqual([load, undefined])
    expect(seen(simetraApp(catalog))).toEqual([undefined, undefined])
  })
})
