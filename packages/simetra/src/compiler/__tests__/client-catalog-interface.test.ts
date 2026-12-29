import { beforeAll, describe, expect, it } from "vitest"
import {
  buildClientCatalog,
  buildRuntimeCatalog,
  compile,
  type CompiledModel,
} from "simetra/compiler"
import {
  FORM_ELEMENT_TYPES,
  LOGICAL_TYPES,
  clientCatalogSchema,
  type ClientCatalog,
  type RuntimeCatalog,
} from "simetra/model"
import {
  INTERFACE as ID,
  NESTED_CONDITION,
  REMOVED_REASON,
  interfaceProject,
} from "./fixtures/interface"
import { attribute, expectClean, uuid } from "./helpers"

// Розділ `interface` клієнтського каталогу: склад і інваріанти безпеки
// (docs/architecture/client-data.md «Клієнтський каталог»): зайвий ключ —
// помилка збірки, жодного серверного значення, `removed` без причини. Усе — через `buildClientCatalog`, як у збірці.

type Json = Record<string, unknown>

let model: CompiledModel
let runtime: RuntimeCatalog
let client: ClientCatalog
beforeAll(async () => {
  const result = await compile(interfaceProject())
  expectClean(result, { allow: ["interface.not-shown-yet"] })
  model = result.model!
  runtime = buildRuntimeCatalog(model)
  client = buildClientCatalog(runtime, model)
})

const isJson = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const text = (name: string) => ({ uk: `${name} (uk)`, en: `${name} (en)` })
const objectOf = (id: string) =>
  client.interface!.objects.find((o) => o.id === id)!

describe("the interface section", () => {
  it("has one record per catalog object, in the catalog order", () => {
    expect(client.interface!.objects.map((o) => o.id)).toEqual(
      client.objects.map((o) => o.id)
    )
  })

  it("is absent in a catalog without objects", () => {
    const empty = buildClientCatalog({ ...runtime, objects: [] }, model)
    expect(empty).not.toHaveProperty("interface")
  })

  it("carries the declared form by ids of the model", () => {
    const movable = true
    expect(objectOf(ID.Party).form).toStrictEqual({
      arrangement: "tabs",
      threshold: 6,
      customizable: false,
      elements: [
        {
          type: "group",
          id: ID.group,
          title: text("group"),
          collapsible: true,
          movable,
          children: [
            {
              type: "field",
              attribute: ID.fullName,
              pinned: true,
              editor: { rows: 3, wide: true },
              movable,
            },
            {
              type: "group",
              id: ID.nested,
              movable,
              children: [
                {
                  type: "field",
                  attribute: `${ID.Party}#description`,
                  pinned: true,
                  movable,
                },
              ],
            },
          ],
        },
        {
          type: "tabs",
          id: ID.tabs,
          movable,
          children: [
            {
              type: "tab",
              id: ID.tab,
              title: text("tab"),
              movable,
              children: [
                {
                  type: "field",
                  attribute: ID.rating,
                  readOnly: true,
                  movable,
                },
                {
                  type: "text",
                  id: ID.text,
                  text: text("hint"),
                  visibleWhen: NESTED_CONDITION,
                  movable,
                },
              ],
            },
          ],
        },
        {
          type: "table",
          section: ID.contacts,
          movable,
          children: [
            {
              type: "column",
              attribute: ID.phone,
              readOnly: true,
              movable: false,
            },
          ],
        },
        {
          type: "relatedList",
          id: ID.relatedList,
          object: ID.Order,
          attribute: ID.party,
          movable,
        },
        { type: "slot", id: ID.slot, key: "extra", movable },
        {
          type: "component",
          id: ID.component,
          component: ID.PartyPanel,
          params: { integer: 10 },
          movable,
        },
      ],
    })
  })

  it("carries the declared icon and name of one record; the icon of the kind without them", () => {
    const { icon, singularTitle } = objectOf(ID.Party)
    expect([icon, singularTitle]).toStrictEqual(["users", text("singular")])
    expect(objectOf(ID.Contract).icon).toBe("book")
    expect(objectOf(ID.Order).icon).toBe("file-text")
  })

  it("carries the contributions, the list and the open mode", () => {
    const { contributions, list, openMode } = objectOf(ID.Party)
    const slot = "extra"
    const movable = true
    expect(contributions).toStrictEqual([
      { slot, element: { type: "field", attribute: ID.stage, movable } },
      {
        slot,
        element: {
          type: "relatedList",
          id: ID.contributedList,
          object: ID.Contract,
          attribute: `${ID.Contract}#owner`,
          movable,
        },
      },
      {
        slot,
        element: {
          type: "component",
          id: ID.contributedComponent,
          component: ID.PartyPanel,
          params: { integer: 1 },
          movable,
        },
      },
      {
        slot,
        element: {
          type: "text",
          id: ID.contributedText,
          text: text("contributed"),
          movable,
        },
      },
    ])
    expect(list).toStrictEqual({
      columns: [`${ID.Party}#description`, ID.fullName],
      sort: [{ attribute: ID.fullName, direction: "asc" }],
      groupBy: ID.stage,
      filterFields: [ID.stage, ID.rating],
      views: ["board"],
      variants: [
        {
          id: ID.variant,
          title: text("variant"),
          columns: [ID.fullName],
          sort: [{ attribute: ID.rating, direction: "desc" }],
          groupBy: ID.stage,
          filter: NESTED_CONDITION,
          view: "board",
        },
      ],
    })
    expect(openMode).toBe("window")
  })

  it("an object without a presentation gets the default form and the order of its kind", () => {
    const order = objectOf(ID.Order)
    expect(Object.keys(order).sort()).toEqual([
      "commands",
      "elements",
      "form",
      "icon",
      "id",
      "list",
    ])
    expect(order.list).toStrictEqual({
      sort: [{ attribute: `${ID.Order}#date`, direction: "desc" }],
    })
    // Довідник — за головним реквізитом, від А.
    expect(objectOf(ID.Contract).list?.sort).toEqual([
      { attribute: `${ID.Contract}#description`, direction: "asc" },
    ])
    expect(order.form.arrangement).toBe("auto")
    expect(order.form.elements).toContainEqual({
      type: "field",
      attribute: ID.amount,
      movable: true,
    })
  })

  // `memo` і `secretContract` мають `offerToUser: false`; службові й системні
  // поля відсікає правило типової форми.
  it("the element catalog offers fields and related lists", () => {
    expect(objectOf(ID.Party).elements).toStrictEqual({
      attributes: [
        `${ID.Party}#code`,
        `${ID.Party}#description`,
        ID.fullName,
        ID.rating,
        ID.stage,
      ],
      relatedLists: [
        { object: ID.Contract, attribute: `${ID.Contract}#owner` },
        { object: ID.Order, attribute: ID.party },
        { object: ID.Order, attribute: ID.subject },
      ],
    })
    expect(objectOf(ID.Contract).elements.relatedLists).toEqual([
      { object: ID.Order, attribute: ID.subject },
    ])
  })

  // Пропущений елемент мовчки зник би з форми, тож адреси без посилання
  // індексу бути не може.
  it("an address outside the reference index is an internal error", () => {
    const references = model.references.filter(
      (r) => r.role !== "presentation.column"
    )
    expect(references.length).toBeLessThan(model.references.length)
    expect(() => buildClientCatalog(runtime, { ...model, references })).toThrow(
      /^internal: no presentation\.column reference at Party/
    )
  })

  it("carries the component with its parameters and read queries", () => {
    const { parameters, ...component } = client.interface!.components[0]!
    expect(component).toStrictEqual({
      id: ID.PartyPanel,
      name: "PartyPanel",
      title: text("PartyPanel"),
      offerToUser: true,
      readQueries: [
        { object: ID.Order, keyAttribute: ID.party },
        { object: ID.Contract, keyAttribute: `${ID.Contract}#owner` },
      ],
    })
    const named = (name: string) => parameters.find((p) => p.name === name)
    expect(named("integer")).toStrictEqual({
      name: "integer",
      type: "Integer",
      required: true,
      defaultValue: 5,
    })
    expect(named("string")).toMatchObject({ maxLength: 20 })
    expect(named("numeric")).toMatchObject({ precision: 10, scale: 2 })
    expect(named("dateTime")).toMatchObject({ defaultValue: null })
    expect(named("party")).toStrictEqual({
      name: "party",
      type: "Ref",
      ref: ID.Party,
      required: false,
    })
    expect(named("stage")).toMatchObject({
      ref: ID.Stage,
      defaultValue: "Done",
    })
  })

  it("carries the subsystems with every item by id", () => {
    expect(client.interface!.subsystems).toStrictEqual([
      { id: ID.Reports, name: "Reports", items: [] },
      {
        id: ID.Sales,
        name: "Sales",
        title: text("Sales"),
        icon: "shopping-cart",
        items: [
          { type: "object", object: ID.Party },
          { type: "command", object: ID.Party, command: ID.approveCommand },
          {
            type: "command",
            object: ID.Order,
            command: `${ID.Order}#command:create`,
          },
          { type: "page", page: "home" },
          { type: "subsystem", subsystem: ID.Reports },
        ],
      },
    ])
  })

  // Опора решти файлу: фікстура справді має кожну форму.
  it("the fixture has every element type and every parameter type", () => {
    const types = new Set<unknown>()
    const collect = (value: unknown): void => {
      if (Array.isArray(value)) value.forEach(collect)
      else if (isJson(value)) {
        types.add(value.type)
        Object.values(value).forEach(collect)
      }
    }
    collect(client.interface!.objects)
    // Звіту потрібен регістр: його елемент доводить `report-element.test.ts`.
    expect(FORM_ELEMENT_TYPES.filter((type) => !types.has(type))).toEqual([
      "report",
    ])
    const parameters = client.interface!.components[0]!.parameters
    expect(new Set(parameters.map((p) => p.type))).toEqual(
      new Set(LOGICAL_TYPES)
    )
  })
})

// Закріплений елемент (спека UI-1 §5.1): ознаку на полі обов'язкового
// реквізиту ставить компілятор, бо `requiredOnPost` до клієнта не йде.
describe("the field of a required attribute is pinned", () => {
  const PARTY = "catalogs/Party/Party.meta.json"
  const ORDER = "documents/Order/Order.meta.json"
  const byName: Record<string, string> = {
    needed: uuid(8201),
    unpinned: uuid(8202),
    slotted: uuid(8203),
    byCode: uuid(8204),
    preset: uuid(8205),
    free: uuid(8206),
    reason: uuid(8207),
    comment: uuid(8208),
  }
  const added = (name: string, rest: Json = {}) =>
    attribute(name, { id: byName[name], ...rest })
  const required = { required: true }
  const field = (name: string, rest: Json = {}) => ({
    type: "field",
    attribute: name,
    ...rest,
  })

  let section: ClientCatalog["interface"]
  beforeAll(async () => {
    const files = interfaceProject()
    const change = (file: string, edit: (data: Json) => void) => {
      const data = JSON.parse(files.get(file)!) as Json
      edit(data)
      files.set(file, JSON.stringify(data))
    }
    change(PARTY, (data) => {
      ;(data.attributes as Json[]).push(
        added("needed", required),
        added("unpinned", required),
        added("slotted", required),
        added("byCode", { ...required, filledByCode: true }),
        added("preset", { ...required, defaultValue: true }),
        added("free")
      )
      data.presentation = {
        form: {
          elements: [
            {
              type: "group",
              id: ID.group,
              children: [
                field("needed"),
                field("unpinned", { pinned: false }),
                field("byCode"),
                field("preset"),
                field("free", { pinned: true }),
                field("description"),
              ],
            },
            { type: "slot", id: ID.slot, key: "extra" },
          ],
        },
        contributions: [{ slot: "extra", element: field("slotted") }],
      }
    })
    // Документ без подання: форма типова, обов'язковість — при проведенні.
    change(ORDER, (data) => {
      ;(data.attributes as Json[]).push(
        added("reason", required),
        added("comment")
      )
    })
    // Пункт підсистеми називав команду, яку прибрано разом з поданням `Party`.
    change("subsystems/Sales/Sales.meta.json", (data) => {
      data.items = []
    })
    const result = await compile(files)
    expectClean(result, { allow: ["interface.not-shown-yet"] })
    section = buildClientCatalog(
      buildRuntimeCatalog(result.model!),
      result.model!
    ).interface
  })

  const pinnedOf = (elements: readonly unknown[]): Json => {
    const found: Json = {}
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) return value.forEach(walk)
      if (!isJson(value)) return
      if (value.type === "field") {
        const id = value.attribute as string
        const name = Object.keys(byName).find((n) => byName[n] === id)
        found[name ?? id.split("#")[1] ?? id] = value.pinned
      }
      walk(value.children)
    }
    walk(elements)
    return found
  }
  const party = () => section!.objects.find((o) => o.id === ID.Party)!

  it("in a declared form; a declared pinned stays", () => {
    expect(pinnedOf(party().form.elements)).toEqual({
      needed: true,
      // Оголошене `false` обов'язкового реквізиту не відкріплює.
      unpinned: true,
      byCode: undefined,
      preset: undefined,
      free: true,
      // Стандартний, а вимагає його налаштування довідника.
      description: true,
    })
  })

  it("in a contribution", () => {
    expect(pinnedOf(party().contributions!.map((c) => c.element))).toEqual({
      slotted: true,
    })
  })

  it("in the default form, also for an attribute required on posting", () => {
    const order = section!.objects.find((o) => o.id === ID.Order)!
    expect(pinnedOf(order.form.elements)).toMatchObject({
      reason: true,
      date: true,
      number: undefined,
      comment: undefined,
    })
  })
})

/** Шлях кожного об'єкта значення; відкриті записи `editor` і `params` — ні. */
function objectPaths(value: unknown, path: (string | number)[] = []) {
  const found: (string | number)[][] = []
  if (Array.isArray(value)) {
    value.forEach((item, i) => found.push(...objectPaths(item, [...path, i])))
  } else if (isJson(value)) {
    found.push(path)
    for (const [key, child] of Object.entries(value)) {
      if (key === "editor" || key === "params") continue
      found.push(...objectPaths(child, [...path, key]))
    }
  }
  return found
}

const at = (root: unknown, path: readonly (string | number)[]) =>
  path.reduce<unknown>(
    (value, key) => (value as Record<string | number, unknown>)[key],
    root
  )

describe("an extra key is a build error", () => {
  it("the schema refuses it in every object of the section", () => {
    const paths = objectPaths(client.interface)
    const passed = paths.filter((path) => {
      const copy = structuredClone(client)
      ;(at(copy.interface, path) as Json).extra = "value"
      return clientCatalogSchema.safeParse(copy).success
    })
    expect(passed).toEqual([])
    // Опора: обхід дійшов до вузлів умови, вкладених елементів і кожної форми
    // команди.
    const seen = new Set(paths.flat())
    expect(
      ["visibleWhen", "and", "or", "not", "children", "filter", "commands"]
        .concat(["contributions", "parameters", "readQueries", "items"])
        .filter((key) => !seen.has(key))
    ).toEqual([])
  })

  // Значення, скопійовані цілим, проєкція не розбирає: їх тримає лише розбір
  // виходу.
  it.each<[string, (data: Json) => void]>([
    [
      "a value of the open record editor",
      (data) => {
        const form = (data.presentation as Json).form as { elements: Json[] }
        const group = form.elements[0] as { children: Json[] }
        group.children[0]!.editor = { nested: { column: "pt_full_name" } }
      },
    ],
    [
      "a title",
      (data) => {
        const commands = (data.presentation as Json).commands as Json[]
        commands[2]!.title = { en: "Approve", internal: "note" }
      },
    ],
  ])("the build refuses an extra key inside %s", (_case, change) => {
    const objects = model.objects.map((object) => {
      if (object.id !== ID.Party) return object
      const data = structuredClone(object.data) as Json
      change(data)
      return { ...object, data }
    })
    expect(() => buildClientCatalog(runtime, { ...model, objects })).toThrow()
  })

  it("the build refuses a function inside the operation facts", () => {
    const [first, ...rest] = structuredClone(runtime.objects)
    Object.assign(first!.operationFacts!.update!, { function: "core" })
    expect(() =>
      buildClientCatalog({ ...runtime, objects: [first!, ...rest] }, model)
    ).toThrow()
  })
})

describe("removed is a mark without the reason", () => {
  it("the section has the mark and no reason", () => {
    const removed = objectOf(ID.Party).commands.filter((c) => "removed" in c)
    expect(removed).toStrictEqual([
      {
        id: `${ID.Party}#command:markDeletion:unmark`,
        operation: "markDeletion",
        mark: false,
        right: "markDeletion",
        removed: true,
      },
    ])
    expect(JSON.stringify(model.objects)).toContain(REMOVED_REASON)
    expect(JSON.stringify(client)).not.toContain(REMOVED_REASON)
  })

  it("the schema refuses a reason", () => {
    const copy = structuredClone(client)
    const { commands } = copy.interface!.objects.find((o) => o.id === ID.Party)!
    const command = commands.find((c) => "removed" in c)!
    Object.assign(command, { removed: { reason: { en: REMOVED_REASON } } })
    expect(clientCatalogSchema.safeParse(copy).success).toBe(false)
  })
})

/**
 * Серверні рядки замінено сторожами в усьому, що читає побудова розділу.
 * Заміна — за місцем: рядок лишається собою, лише якщо його ключ названо
 * серед дозволених, тож нове серверне поле стає сторожем саме. Мапа одна —
 * те саме значення дає той самий сторож, бо каталог звіряє колонки між собою.
 * Сторож відповідає схемі імені, тож витік бачить твердження, а не розбір.
 */
class Sentinels {
  private readonly byValue = new Map<string, string>()

  of(value: string): string {
    const known = this.byValue.get(value)
    if (known !== undefined) return known
    const sentinel = `zzserver${this.byValue.size}zz`
    this.byValue.set(value, sentinel)
    return sentinel
  }

  has(value: string): boolean {
    return this.byValue.has(value)
  }

  /** Рядки під `keep` лишаються; гілки під `closed` — сторожі цілком. */
  replace<T>(value: T, keep: readonly string[], closed: readonly string[]): T {
    const walk = (node: unknown, key: string, shut: boolean): unknown => {
      if (typeof node === "string") {
        return !shut && keep.includes(key) ? node : this.of(node)
      }
      if (Array.isArray(node)) return node.map((item) => walk(item, key, shut))
      if (!isJson(node)) return node
      return Object.fromEntries(
        Object.entries(node).map(([k, child]) => [
          k,
          walk(child, k, shut || closed.includes(k)),
        ])
      )
    }
    return walk(value, "", false) as T
  }

  get all(): string[] {
    return [...this.byValue.values()]
  }
}

const LOGICAL = ["id", "kind", "name", "type"]

function tamperedData(sentinels: Sentinels, kind: string, data: unknown) {
  const { presentation, ...rest } = data as Json
  // Усе в цих видах — самі дані подання.
  if (kind === "InterfaceComponent" || kind === "Subsystem") return data
  return {
    ...sentinels.replace(rest, [...LOGICAL, "role"], []),
    ...(presentation === undefined ? {} : { presentation }),
  }
}

function tampered(sentinels: Sentinels): {
  model: CompiledModel
  runtime: RuntimeCatalog
} {
  const { naming, ...project } = model.project
  return {
    model: {
      ...model,
      // Мова інтерфейсу — слово закритого переліку, яке звіряє схема каталогу
      project: {
        ...sentinels.replace(project, ["defaultLocale"], []),
        naming,
      },
      objects: model.objects.map((object) => ({
        ...object,
        file: sentinels.of(object.file),
        module: sentinels.of(object.module),
        data: tamperedData(sentinels, object.kind, object.data),
      })),
      references: model.references.map((reference) => ({
        ...reference,
        from: { ...reference.from, file: sentinels.of(reference.from.file) },
      })),
      physical: {
        ...model.physical,
        tables: model.physical.tables.map(({ origin, columns, ...table }) => ({
          ...sentinels.replace(table, [], []),
          origin,
          columns: columns.map(({ origin: from, ...column }) => ({
            ...sentinels.replace(column, [], []),
            origin: from,
          })),
        })),
      },
    },
    runtime: {
      ...runtime,
      objects: runtime.objects.map(({ rights, ...object }) => ({
        ...sentinels.replace(
          object,
          [
            ...LOGICAL,
            "keyName",
            "versionName",
            "parentName",
            "lineNumberName",
            // Слова закритих переліків і хеш, які звіряє схема каталогу
            "kernelHash",
            "right",
            "saveMode",
            "load",
            "role",
            // Поля пошуку запису: логічні імена й режим. Фізична колонка
            // пошуку реквізиту стоїть під `search` і лишається сторожем.
            "fields",
            "mode",
            // Логічне ім'я реквізиту представлення й id цілі
            "attribute",
            "object",
          ],
          ["table", "function", "constraints"]
        ),
        // Права — серверний контракт: сторожем стає кожен вільний рядок (дія,
        // реквізит-носій, вид скоупу); слова переліків і guid лишаються.
        ...(rights === undefined
          ? {}
          : {
              rights: sentinels.replace(
                rights,
                [
                  "form",
                  "readBoundary",
                  "scopeSet",
                  "dimensionId",
                  "containerId",
                ],
                []
              ),
            }),
      })),
    },
  }
}

describe("no server value in the section", () => {
  let guarded: ClientCatalog
  let sentinels: Sentinels
  beforeAll(() => {
    sentinels = new Sentinels()
    const changed = tampered(sentinels)
    guarded = buildClientCatalog(changed.runtime, changed.model)
  })

  /** Ключі, під якими стоїть сторож (масив прозорий). */
  const guardedKeys = (value: unknown, key = ""): string[] => {
    if (typeof value === "string") {
      return sentinels.all.some((s) => value.includes(s)) ? [key] : []
    }
    if (Array.isArray(value)) return value.flatMap((v) => guardedKeys(v, key))
    if (!isJson(value)) return []
    return Object.entries(value).flatMap(([k, v]) =>
      guardedKeys(v, key === "" ? k : `${key}.${k}`)
    )
  }

  it("plants a sentinel for every kind of server value", () => {
    // Колонка оголошеного реквізиту й стандартного поля, таблиця, мітка виду,
    // мітка значення перерахування, колонка міток пари, FK, опис, назва.
    const foreignKey = runtime.objects
      .flatMap((o) => o.attributes)
      .find((a) => a.id === ID.party)!.ref!.constraint
    expect(
      [
        "pt_rating",
        "description",
        "party_tbl",
        "party_label",
        "stage_done",
        "od_subject_type",
        foreignKey,
        "Party description (en)",
        "fullName (en)",
      ].filter((value) => !sentinels.has(value))
    ).toEqual([])
  })

  it("the section holds no sentinel and does not change", () => {
    const json = JSON.stringify(guarded.interface)
    expect(sentinels.all.filter((s) => json.includes(s))).toEqual([])
    expect(guarded.interface).toStrictEqual(client.interface)
  })

  // Фізичні імена спільна частина несе свідомо (`docs/architecture/client-data.md`
  // «Клієнтський каталог»); нове місце тут — рішення, а не побічний наслідок.
  it("the shared part holds them only in its physical fields and titles", () => {
    const { interface: section, ...shared } = guarded
    expect(section).toBeDefined()
    expect([...new Set(guardedKeys(shared.objects))].sort()).toEqual([
      "attributes.column",
      "attributes.enumValues.label",
      "attributes.pair.targets.label",
      "attributes.pair.typeColumn",
      "attributes.ref.constraint",
      "attributes.title.en",
      "attributes.title.uk",
      "key",
      "kindLabel",
      // Контракт прав спільної частини: логічні слова, підмінені сторожами,
      // щоб копію `entry.rights` у розділ було видно.
      "rights.actions.action",
      "rights.ownership.carrier.attribute",
      "table.name",
      "table.schema",
      "tabularSections.attributes.column",
      "tabularSections.attributes.title.en",
      "tabularSections.attributes.title.uk",
      "tabularSections.key",
      "tabularSections.lineNumber",
      "tabularSections.parent",
      "tabularSections.parentConstraint",
      "tabularSections.table.name",
      "tabularSections.table.schema",
      "tabularSections.title.en",
      "tabularSections.title.uk",
      "title.en",
      "title.uk",
      "versionColumn",
    ])
  })
})
