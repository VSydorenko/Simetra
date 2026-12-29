import { describe, expect, it } from "vitest"
import {
  buildClientCatalog,
  buildRuntimeCatalog,
  compile,
} from "simetra/compiler"
import type { CompileResult } from "simetra/compiler"
import type { RuntimeObject } from "simetra/model"
// Внутрішній шов компілятора: з `simetra/compiler` навмисно не експортується.
import { interfaceDiagnostics } from "../interface/checks"
import { formDiagnostics } from "../interface/form-checks"
import { holderDimensionLayer, postingK3Layer } from "./fixtures/posting-k3"
import {
  REGION_FILE,
  commandCoreLayer,
  compileRights,
  policyDomain,
  writeRoles,
} from "./fixtures/rights"
import {
  attribute,
  catalog,
  document,
  metaFiles,
  project,
  uuid,
} from "./helpers"

// Діагностики форми (спека UI-1 §5.2). Обов'язковість судиться на домені з
// ролями: її дає запис каталогу клієнта; решта правил — на простому проєкті.

type Json = Record<string, unknown>

const errors = (result: CompileResult) =>
  result.diagnostics.filter((d) => d.severity === "error")

const found = (result: CompileResult) =>
  errors(result).map((d) => `${d.code} ${d.file} ${d.pointer}`)

const PARTY = "catalogs/Party/Party.meta.json"
const PANEL = "interface-components/Panel/Panel.meta.json"
const COLOR = "enumerations/Color/Color.meta.json"

const party = (presentation: unknown) =>
  catalog("Party", { attributes: [attribute("title")], presentation })

const files = (entries: Record<string, unknown>) =>
  metaFiles({
    "project.meta.json": project(),
    ...entries,
  })

const form = (elements: unknown[]) => ({ form: { elements } })
const slot = (n: number, key: string) => ({
  type: "slot",
  id: uuid(n),
  key,
})
const AT = "/presentation/form/elements"
/** Поле, якого кожна оголошена форма довідника мусить мати. */
const DESCRIPTION = { type: "field", attribute: "description" }

describe("slots and contributions", () => {
  const contribution = (to: string) => ({
    slot: to,
    element: { type: "field", attribute: "title" },
  })

  it.each<[string, Json, string[]]>([
    [
      "a key repeated across the form",
      form([
        slot(1, "side"),
        { type: "group", id: uuid(2), children: [slot(3, "side")] },
      ]),
      [`form.slot-duplicate ${PARTY} ${AT}/1/children/0/key`],
    ],
    [
      "a contribution into a slot of the form",
      { ...form([slot(1, "side")]), contributions: [contribution("side")] },
      [],
    ],
    [
      "a contribution outside the slots",
      { ...form([slot(1, "side")]), contributions: [contribution("foot")] },
      [
        `form.contribution-slot-unknown ${PARTY} /presentation/contributions/0/slot`,
      ],
    ],
    [
      "a contribution without a declared form",
      { contributions: [contribution("side")] },
      [
        `form.contribution-slot-unknown ${PARTY} /presentation/contributions/0/slot`,
      ],
    ],
  ])("%s", async (_case, presentation, expected) => {
    expect(
      found(await compile(files({ [PARTY]: party(presentation) })))
    ).toEqual(expected)
  })

  it("tells an object without a form apart", async () => {
    const [only] = errors(
      await compile(
        files({
          [PARTY]: party({ contributions: [contribution("side")] }),
        })
      )
    )
    expect(only!.params).toMatchObject({ slot: "side", declared: "no-form" })
  })
})

describe("pinned with visibleWhen", () => {
  const condition = { attribute: "title", op: "isNull" }
  const field = (extra: Json) => ({
    type: "field",
    attribute: "title",
    ...extra,
  })

  it.each<[string, Json, string[]]>([
    ["pinned alone", form([field({ pinned: true })]), []],
    ["a condition alone", form([field({ visibleWhen: condition })]), []],
    [
      "pinned: false with a condition",
      form([field({ pinned: false, visibleWhen: condition })]),
      [],
    ],
    [
      "both on an element of the form",
      form([field({ pinned: true, visibleWhen: condition })]),
      [`form.pinned-conditional ${PARTY} ${AT}/0/pinned`],
    ],
    [
      "both on a contribution",
      {
        ...form([slot(1, "side")]),
        contributions: [
          {
            slot: "side",
            element: field({ pinned: true, visibleWhen: condition }),
          },
        ],
      },
      [
        `form.pinned-conditional ${PARTY} /presentation/contributions/0/element/pinned`,
      ],
    ],
  ])("%s", async (_case, presentation, expected) => {
    expect(
      found(await compile(files({ [PARTY]: party(presentation) })))
    ).toEqual(expected)
  })
})

describe("component params", () => {
  const panel = {
    id: uuid(10),
    kind: "InterfaceComponent",
    name: "Panel",
    parameters: {
      count: { type: "Integer", required: true },
      code: { type: "String", length: 3 },
      price: { type: "Numeric", precision: 4, scale: 2 },
      day: { type: "Date" },
      tone: { type: "Ref", ref: { kind: "Enumeration", name: "Color" } },
      blob: { type: "Json" },
      raw: { type: "Bytes", required: true },
      limit: { type: "Integer", required: true, defaultValue: 5 },
    },
  }
  const color = {
    id: uuid(11),
    kind: "Enumeration",
    name: "Color",
    physicalName: "color",
    values: [{ id: uuid(12), name: "Red", physicalName: "red" }],
  }
  const compiled = (params: unknown, parameters: Json = panel.parameters) =>
    compile(
      files({
        [PARTY]: party(
          form([
            { type: "component", id: uuid(13), component: "Panel", params },
          ])
        ),
        [PANEL]: { ...panel, parameters },
        [COLOR]: color,
      })
    )
  // Без `raw`: обов'язковий безлітеральний параметр не має чинного значення.
  const fillable = Object.fromEntries(
    Object.entries(panel.parameters).filter(([name]) => name !== "raw")
  )
  const at = `${AT}/0/params`

  it("accepts fitting values, null and omitted optional parameters", async () => {
    expect(
      found(
        await compiled(
          {
            count: 1,
            code: "abc",
            price: "12.34",
            day: "2026-02-28",
            tone: "Red",
            blob: null,
            limit: null,
          },
          fillable
        )
      )
    ).toEqual([])
  })

  it.each<[string, unknown]>([
    ["code", "abcd"],
    ["price", 123],
    ["day", "2026-02-30"],
    ["count", "1"],
    ["tone", "Blue"],
    ["blob", "{}"],
  ])("refuses %s = %j", async (name, value) => {
    expect(
      found(await compiled({ count: 1, [name]: value }, fillable))
    ).toEqual([`form.component-param-invalid ${PARTY} ${at}/${name}`])
  })

  it.each<[string, Json]>([
    ["an absent", {}],
    ["a null", { count: null }],
  ])("refuses %s required parameter without a default", async (_c, params) => {
    expect(found(await compiled(params, fillable))).toEqual([
      `form.component-param-missing ${PARTY} ${at}`,
    ])
  })

  it("escapes an unknown key in the pointer", async () => {
    expect(found(await compiled({ count: 1, "a/b": 1 }, fillable))).toEqual([
      `form.component-param-unknown ${PARTY} ${at}/a~1b`,
    ])
  })

  it("its advice compiles clean: add, remove, make optional", async () => {
    const before = errors(await compiled({ extra: 1, blob: 2, tone: "Blue" }))
    expect(before.map((d) => [d.code, d.params?.param])).toEqual(
      expect.arrayContaining([
        ["form.component-param-unknown", "extra"],
        ["form.component-param-invalid", "blob"],
        ["form.component-param-invalid", "tone"],
        ["form.component-param-missing", "count"],
        ["form.component-param-missing", "raw"],
      ])
    )
    const of = (param: string) =>
      before.find((d) => d.params?.param === param)!.params!
    expect(of("blob").literal).toBe("none")
    expect(of("raw").literal).toBe("none")
    expect(of("tone").values).toBe("Red")
    // Порада: прибрати зайвий і безлітеральний, назвати значення
    // перерахування, дати число, а безлітеральний обов'язковий зробити
    // необов'язковим.
    expect(
      found(
        await compiled(
          { tone: of("tone").values, count: 1 },
          {
            ...panel.parameters,
            raw: { type: "Bytes", required: false },
          }
        )
      )
    ).toEqual([])
  })
})

describe("related lists of a form", () => {
  const CARD = "catalogs/Card/Card.meta.json"
  const refTo = (name: string) => ({
    type: "Ref",
    ref: { kind: "Catalog", name },
  })
  /** `Link` посилається на `Card`; `hidden` — без пропозиції користувачу. */
  const domain = (attributeName: string, contributed = false) => {
    const element = {
      type: "relatedList",
      id: uuid(50),
      object: { kind: "Catalog", name: "Link" },
      attribute: attributeName,
    }
    return policyDomain(
      {
        [CARD]: catalog("Card", {
          id: uuid(51),
          scope: "none",
          hierarchyType: "FoldersAndItems",
          presentation: contributed
            ? {
                ...form([slot(52, "side"), DESCRIPTION]),
                contributions: [{ slot: "side", element }],
              }
            : form([element, DESCRIPTION]),
        }),
        "catalogs/Link/Link.meta.json": catalog("Link", {
          id: uuid(53),
          scope: "none",
          trackAuthor: true,
          owners: [{ kind: "Catalog", name: "Card" }],
          attributes: [
            attribute("card", { id: uuid(54), ...refTo("Card") }),
            attribute("hidden", {
              id: uuid(55),
              ...refTo("Card"),
              offerToUser: false,
            }),
            attribute("foreign", { id: uuid(56), ...refTo("Users") }),
            attribute("cards", { id: uuid(57), ...refTo("Card"), array: true }),
            attribute("note", { id: uuid(58) }),
          ],
        }),
      },
      writeRoles(),
      commandCoreLayer()
    )
  }

  it.each(["card", "hidden", "owner"])(
    "accepts a reference to the object (%s)",
    async (name) => {
      expect(found(await compileRights(domain(name)))).toEqual([])
    }
  )

  // Стандартні посилання: підлеглі елементи ієрархії й посилання на
  // «Користувачів» (авторство, проведення).
  it.each([
    ["Card", "Catalog", "Card", "parent"],
    ["Users", "Catalog", "Link", "createdBy"],
    ["Users", "Catalog", "Link", "updatedBy"],
    ["Users", "Document", "Task", "postedBy"],
    ["Users", "Catalog", "GlobalRoleAssignments", "subject"],
  ])(
    "accepts on the form of %s a standard reference %s %s.%s",
    async (host, kind, name, attributeName) => {
      const files = domain("card")
      const path = `catalogs/${host}/${host}.meta.json`
      const data = JSON.parse(files.get(path)!) as Json
      const element = {
        type: "relatedList",
        id: uuid(59),
        object: { kind, name },
        attribute: attributeName,
      }
      files.set(
        path,
        JSON.stringify({ ...data, presentation: form([element, DESCRIPTION]) })
      )
      expect(found(await compileRights(files))).toEqual([])
    }
  )

  it.each(["foreign", "cards", "note", "createdBy"])(
    "refuses %s and names the attributes that reference the object",
    async (name) => {
      const refused = errors(await compileRights(domain(name)))
      expect(refused.map((d) => `${d.code} ${d.file} ${d.pointer}`)).toEqual([
        `form.related-list-target ${CARD} ${AT}/0/attribute`,
      ])
      expect(refused[0]!.params).toEqual({
        kind: "Catalog",
        object: "Card",
        sourceKind: "Catalog",
        source: "Link",
        attribute: name,
        attributes: "owner, card, hidden",
      })
    }
  )

  it("judges a contribution", async () => {
    expect(found(await compileRights(domain("foreign", true)))).toEqual([
      `form.related-list-target ${CARD} /presentation/contributions/0/element/attribute`,
    ])
  })
})

describe("registers on a form", () => {
  const HOURS = { kind: "AccumulationRegister", name: "TaskHours" }
  const RATE = { kind: "InformationRegister", name: "HolderRate" }
  const NOTE = { kind: "InformationRegister", name: "ReportNote" }
  const ORG2 = "catalogs/Org2/Org2.meta.json"
  const on = (file: string, object: Json, attributeName: string) =>
    compileRights(
      policyDomain(
        writeRoles(),
        commandCoreLayer(),
        postingK3Layer(),
        holderDimensionLayer(),
        {
          [file]: {
            presentation: form([
              {
                type: "relatedList",
                id: uuid(50),
                object,
                attribute: attributeName,
              },
              DESCRIPTION,
            ]),
          },
        }
      )
    )

  it.each([
    ["a dimension", REGION_FILE, HOURS, "region"],
    ["a dimension that takes several kinds", ORG2, RATE, "holder"],
  ])("accepts %s that references the object", async (_, file, object, name) => {
    const result = await on(file, object, name)
    expect(errors(result)).toEqual([])
    const model = result.model!
    const client = buildClientCatalog(buildRuntimeCatalog(model), model)
    const source = client.registers!.find((r) => r.name === object.name)!
    expect(
      client.interface!.objects.flatMap(({ form }) =>
        form.elements.filter((one) => "id" in one && one.id === uuid(50))
      )
    ).toEqual([
      expect.objectContaining({
        type: "relatedList",
        object: source.id,
        attribute: source.fields.find((f) => f.name === name)!.id,
      }),
    ])
  })

  it.each([
    ["a resource", REGION_FILE, HOURS, "hours", "region"],
    ["a dimension of another object", REGION_FILE, HOURS, "holder", "region"],
    ["a dimension of another object", ORG2, HOURS, "region", "holder"],
  ])("refuses %s", async (_, file, object, name, dimensions) => {
    const refused = errors(await on(file, object, name))
    expect(refused.map((d) => `${d.code} ${d.file} ${d.pointer}`)).toEqual([
      `form.related-list-target ${file} ${AT}/0/attribute`,
    ])
    expect(refused[0]!.params).toMatchObject({
      attribute: name,
      attributes: dimensions,
      register: "yes",
    })
  })

  // Без діагностики вкладка мовчки зникла б.
  it("refuses a register the client catalog leaves out", async () => {
    const { model } = await on(REGION_FILE, HOURS, "region")
    const bare = { ...model!, catalogCommands: [] }
    const runtime = buildRuntimeCatalog(bare)
    // Сам довідник у каталозі лишається: форму судять лише для нього.
    const { objects } = buildRuntimeCatalog(model!)
    expect(
      interfaceDiagnostics(bare, { ...runtime, objects })
        .filter((d) => d.code.startsWith("form.related-list"))
        .map((d) => [d.code, d.pointer, d.params])
    ).toEqual([["form.related-list-register-unread", `${AT}/0/object`, HOURS]])
  })

  it("reads the fields of a register that documents write", async () => {
    const result = await on(REGION_FILE, NOTE, "note")
    // Регістр прочитно, а поле — не вимір.
    expect(errors(result).map((d) => d.code)).toEqual([
      "form.related-list-target",
    ])
  })
})

describe("required attributes of a declared form", () => {
  const CARD = "catalogs/Card/Card.meta.json"
  const SCAN = "catalogs/Scan/Scan.meta.json"
  const NOTE = "documents/Note/Note.meta.json"

  const card = (elements: unknown[], extra: Json = {}) =>
    catalog("Card", {
      id: uuid(20),
      scope: "none",
      attributes: [
        attribute("title", { id: uuid(21), type: "Integer", required: true }),
        attribute("auto", {
          id: uuid(22),
          required: true,
          filledByCode: true,
        }),
        attribute("preset", {
          id: uuid(23),
          required: true,
          defaultValue: true,
        }),
        attribute("free", { id: uuid(24) }),
      ],
      presentation: { form: { elements }, ...extra },
    })

  /** Домен політик з формою `elements` на кожному довіднику й документі. */
  const domain = (
    elements: (file: string) => unknown[] | undefined,
    extra: Json = {},
    note: Json = {}
  ) => {
    const base = policyDomain(
      {
        [CARD]: card([]),
        [SCAN]: catalog("Scan", {
          id: uuid(30),
          scope: "none",
          storage: { maxBytes: 2048, mediaTypes: ["image/png"] },
        }),
        [NOTE]: document("Note", { id: uuid(40), scope: "none", ...note }),
      },
      writeRoles(),
      commandCoreLayer()
    )
    for (const [path, text] of base) {
      if (!/^(catalogs|documents)\/.*\.meta\.json$/.test(path)) continue
      const chosen = elements(path)
      if (chosen === undefined) continue
      const data = JSON.parse(text) as Json
      base.set(
        path,
        JSON.stringify({
          ...data,
          presentation: {
            ...(data.presentation as Json | undefined),
            form: { elements: chosen },
            ...(path === CARD ? extra : {}),
          },
        })
      )
    }
    return base
  }
  const empty = () => []
  const required = async (result: CompileResult) =>
    errors(result).map((d) => ({
      code: d.code,
      file: d.file,
      pointer: d.pointer,
      params: d.params!,
    }))

  it("demands declared and standard attributes, and the advised fields compile clean", async () => {
    const before = await required(await compileRights(domain(empty)))
    expect(new Set(before.map((d) => `${d.code} ${d.pointer}`))).toEqual(
      new Set(["form.required-missing /presentation/form"])
    )
    const demanded = (file: string) =>
      before.filter((d) => d.file === file).map((d) => d.params.attribute)
    expect(demanded(CARD)).toEqual(["description", "title"])
    expect(demanded(SCAN)).toEqual(["fileName"])
    expect(demanded(NOTE)).toEqual(["date"])
    const paramsOf = (file: string, name: string) =>
      before.find((d) => d.file === file && d.params.attribute === name)!.params
    const title = paramsOf(CARD, "title")
    expect(title).not.toHaveProperty("builtIn")
    expect(title.requiredOn).toBe("create")
    // Пораду «зняти вимогу» дістає лише реквізит, який вимагає налаштування.
    expect(paramsOf(CARD, "description")).toMatchObject({
      ...{ requiredOn: "create", builtIn: "yes" },
      setting: "descriptionRequired",
    })
    for (const [file, name] of [
      [NOTE, "date"],
      [SCAN, "fileName"],
    ] as const) {
      expect(paramsOf(file, name).builtIn).toBe("yes")
      expect(paramsOf(file, name)).not.toHaveProperty("setting")
    }

    // Порада про кожен реквізит кожного об'єкта домену, зокрема довідників
    // прав: поле на нього ставиться, і модель чиста.
    const after = await compileRights(
      domain((file) =>
        demanded(file).map((name) => ({ type: "field", attribute: name }))
      )
    )
    expect(found(after)).toEqual([])
  })

  it("counts a field of a contribution and a filledByCode", async () => {
    const result = await compileRights(
      domain(
        (file) => (file === CARD ? [slot(25, "side"), DESCRIPTION] : undefined),
        {
          contributions: [
            { slot: "side", element: { type: "field", attribute: "title" } },
          ],
        }
      )
    )
    expect(found(result)).toEqual([])
  })

  // Реквізит документа, обов'язковий при проведенні, у схемі nullable: чернетка
  // може бути неповною, але без поля людина документа не проведе.
  const field = (attribute: string) => ({ type: "field", attribute })
  it.each([
    ["without a field", {}, [], ["form.required-missing reason posting"]],
    ["with a field", {}, [field("reason")], []],
    ["with filledByCode", { filledByCode: true }, [], []],
    [
      "with a fill",
      { type: "DateTime", defaultValue: { fill: "now" } },
      [],
      [],
    ],
    ["with a literal default", { defaultValue: 5 }, [], []],
    [
      "with an empty value",
      { type: "Json", defaultValue: { empty: "object" } },
      [],
      [],
    ],
  ])(
    "an attribute required on posting, %s",
    async (_case, flags, elements, expected) => {
      const reason = attribute("reason", {
        id: uuid(41),
        type: "Integer",
        required: true,
        ...flags,
      })
      const result = await compileRights(
        domain(
          (file) =>
            file === NOTE
              ? [field("date"), ...elements]
              : file === CARD
                ? [field("title"), DESCRIPTION]
                : undefined,
          {},
          { attributes: [reason] }
        )
      )
      expect(
        errors(result).map(
          (d) => `${d.code} ${d.params!.attribute} ${d.params!.requiredOn}`
        )
      ).toEqual(expected)
    }
  )

  // Рядок людина вводить колонками: реквізит ТЧ судиться тим самим правилом.
  const rows = (extra: Json = {}) => ({
    id: uuid(60),
    name: "lines",
    physicalName: "form_lines",
    attributes: [
      attribute("qty", {
        id: uuid(61),
        type: "Integer",
        required: true,
        ...extra,
      }),
      attribute("memo", { id: uuid(62) }),
      attribute("preset", {
        id: uuid(63),
        required: true,
        defaultValue: true,
      }),
    ],
  })
  const table = (...columns: string[]) => ({
    type: "table",
    section: "lines",
    children: columns.map((name) => ({ type: "column", attribute: name })),
  })
  /** Шапка чиста: під судом лише `table` форми об'єкта `file`. */
  const withRows = (
    file: string,
    elements: unknown[],
    extra: Json = {}
  ): Map<string, string> => {
    const base = domain(
      (path) =>
        path === file
          ? file === NOTE
            ? [field("date"), ...elements]
            : [field("title"), ...elements, DESCRIPTION]
          : path === CARD
            ? [field("title"), DESCRIPTION]
            : undefined,
      {},
      file === NOTE ? { tabularSections: [rows(extra)] } : {}
    )
    if (file === CARD) {
      const data = JSON.parse(base.get(CARD)!) as Json
      base.set(
        CARD,
        JSON.stringify({ ...data, tabularSections: [rows(extra)] })
      )
    }
    return base
  }

  describe.each([
    ["a catalog", CARD, "create"],
    ["a document", NOTE, "posting"],
  ])("columns of a table of %s", (_owner, file, requiredOn) => {
    it("demands a column for a required attribute of the section", async () => {
      const result = await compileRights(withRows(file, [table("memo")]))
      expect(found(result)).toEqual([`form.required-missing ${file} ${AT}/1`])
      expect(errors(result)[0]!.params).toMatchObject({
        section: "lines",
        attribute: "qty",
        requiredOn,
      })
      expect(errors(result)[0]!.params).not.toHaveProperty("builtIn")
    })

    it.each<[string, unknown[], Json]>([
      ["the advised column", [table("memo", "qty")], {}],
      ["filledByCode", [table("memo")], { filledByCode: true }],
      ["a table without columns", [table()], {}],
      ["a form without the table", [], {}],
    ])("accepts %s", async (_case, elements, extra) => {
      expect(
        found(await compileRights(withRows(file, elements, extra)))
      ).toEqual([])
    })
  })

  it("points at a table inside a group", async () => {
    const group = { type: "group", id: uuid(64), children: [table("memo")] }
    expect(found(await compileRights(withRows(CARD, [group])))).toEqual([
      `form.required-missing ${CARD} ${AT}/1/children/0`,
    ])
  })

  it("the date of a document has its own reason: a hidden one is a day nobody can give", async () => {
    const result = await compileRights(
      domain((file) => (file === NOTE ? [] : undefined))
    )
    expect(
      errors(result)
        .filter(({ params }) => params!.attribute === "date")
        .map(({ code, params }) => [code, params!.requiredOn, params!.autotime])
    ).toEqual([["form.required-missing", "create", "yes"]])
  })

  describe("a read-only element", () => {
    const closed = (attribute: string) => ({
      ...field(attribute),
      readOnly: true,
    })
    /** Форма документа з реквізитом `reason`. */
    const reasoned = (flags: Json) =>
      domain(
        (file) =>
          file === NOTE
            ? [field("date"), closed("reason")]
            : file === CARD
              ? [field("title"), DESCRIPTION]
              : undefined,
        {},
        {
          attributes: [
            attribute("reason", {
              ...{ id: uuid(41), type: "Integer", required: true },
              ...flags,
            }),
          ],
        }
      )
    const refused = async (files: Map<string, string>) =>
      errors(await compileRights(files)).map(
        ({ code, pointer, params }): Record<string, unknown> => ({
          ...{ code, pointer },
          ...params,
        })
      )
    const UNFILLED = "form.read-only-unfilled"

    // Порада називає типове значення лише там, де його можна оголосити.
    it.each<[string, Json, Json | undefined]>([
      ["a number", {}, { defaultValue: 5 }],
      ["an array", { array: true }, undefined],
      [
        "a reference",
        { type: "Ref", ref: { kind: "Catalog", name: "Card" } },
        undefined,
      ],
    ])(
      "of a required attribute nothing fills, %s; its advice compiles clean",
      async (_case, flags, preset) => {
        const [found, ...rest] = await refused(reasoned(flags))
        expect(rest).toEqual([])
        expect(found).toMatchObject({
          ...{ code: UNFILLED, pointer: `${AT}/1/readOnly` },
          ...{ attribute: "reason", requiredOn: "posting" },
        })
        expect(found!.literal).toBe(preset === undefined ? "none" : undefined)
        for (const advice of [
          { filledByCode: true },
          ...(preset === undefined ? [] : [preset]),
        ])
          expect(await refused(reasoned({ ...flags, ...advice }))).toEqual([])
      }
    )

    it("of an optional attribute is accepted", async () => {
      expect(await refused(reasoned({ required: false }))).toEqual([])
    })

    it("of a contribution", async () => {
      const found = await refused(
        domain(
          (file) =>
            file === CARD ? [slot(25, "side"), DESCRIPTION] : undefined,
          {
            contributions: [{ slot: "side", element: closed("title") }],
          }
        )
      )
      expect(found).toMatchObject([
        {
          code: UNFILLED,
          pointer: "/presentation/contributions/0/element/readOnly",
          requiredOn: "create",
        },
      ])
    })

    it("of a column", async () => {
      const columns = (extra: Json) => ({
        ...table("memo"),
        children: [
          { type: "column", attribute: "memo", readOnly: true },
          { type: "column", attribute: "qty", ...extra },
        ],
      })
      const of = (extra: Json, flags: Json = {}) =>
        refused(withRows(CARD, [columns(extra)], flags))
      expect(await of({ readOnly: true })).toMatchObject([
        {
          ...{ code: UNFILLED, pointer: `${AT}/1/children/1/readOnly` },
          ...{ section: "lines", attribute: "qty", requiredOn: "create" },
        },
      ])
      expect(await of({ readOnly: false })).toEqual([])
      expect(await of({ readOnly: true }, { filledByCode: true })).toEqual([])
    })

    it("of the date of a document has its own reason", async () => {
      const found = await refused(
        domain((file) => (file === NOTE ? [closed("date")] : undefined))
      )
      expect(found.filter(({ code }) => code === UNFILLED)).toMatchObject([
        { attribute: "date", autotime: "yes", builtIn: "yes" },
      ])
    })
  })

  // Типову форму будує компілятор: судиться лише оголошена (тут — Card).
  it("judges only a declared form (here Card alone)", async () => {
    const result = await compileRights(domain(() => undefined))
    expect(found(result)).toEqual([
      // Найменування й `title`.
      `form.required-missing ${CARD} /presentation/form`,
      `form.required-missing ${CARD} /presentation/form`,
    ])
  })

  it("a description beforeWrite composes needs no field, a read-only one is allowed", async () => {
    const composed = async (elements: unknown[], extra: Json = {}) => {
      const files = domain((file) => (file === CARD ? elements : undefined))
      const data = JSON.parse(files.get(CARD)!) as Json
      files.set(CARD, JSON.stringify({ ...data, ...extra }))
      return errors(await compileRights(files)).map(
        ({ code, params }) => `${code} ${params!.attribute} ${params!.setting}`
      )
    }
    const shown = { ...DESCRIPTION, readOnly: true }
    const off = { descriptionRequired: false }
    expect(await composed([field("title")])).toEqual([
      "form.required-missing description descriptionRequired",
    ])
    expect(await composed([field("title"), shown])).toEqual([
      "form.read-only-unfilled description descriptionRequired",
    ])
    expect(await composed([field("title")], off)).toEqual([])
    expect(await composed([field("title"), shown], off)).toEqual([])
  })

  // NOT NULL колонки номера дає лише прийнята таблиця, тож запис каталогу
  // тут підмінено: решта — з чистої моделі.
  it.each([
    [true, []],
    [false, ["code"]],
  ])(
    "a number is demanded only without autonumbering (autonumber %s)",
    async (autonumber, expected) => {
      const result = await compileRights(
        domain((file) =>
          file === CARD
            ? [{ type: "field", attribute: "title" }, DESCRIPTION]
            : undefined
        )
      )
      const model = result.model!
      const object = model.objects.find((o) => o.name === "Card")!
      const entry = buildRuntimeCatalog(model).objects.find(
        (o) => o.id === object.id
      )!
      const patched: RuntimeObject = {
        ...entry,
        attributes: entry.attributes.map((a) =>
          a.name === "code" ? { ...a, required: true } : a
        ),
      }
      const numbering = model.contracts.numbering.map((n) =>
        n.objectId === object.id ? { ...n, autonumber } : n
      )
      const withForm = {
        ...object,
        data: {
          ...(object.data as Json),
          presentation: {
            form: {
              elements: [{ type: "field", attribute: "title" }],
            },
          },
        },
      }
      const diagnostics = formDiagnostics(
        { ...model, contracts: { ...model.contracts, numbering } },
        withForm,
        patched
      )
      expect(
        diagnostics
          .map((d) => d.params?.attribute)
          .filter((name) => name === "code")
      ).toEqual(expected)
    }
  )
})
